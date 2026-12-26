import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { authenticate } from '../accounts.ts'
import { tokenizeQuery, tokenMatchKind } from '../commerce/catalog.ts'
import { commandFor, usesHinglish, replyInHinglish } from './hinglish.ts'
import type { Cart, Dish, Preview, ToolName } from '../commerce/schemas.ts'
import { pool } from '../db.ts'
import { Fault } from '../errors.ts'
import { localRank } from './local-ranker.ts'
import { constrainedTools, localTools } from './local-tools.ts'
import { parseList, prepareList, spokenDish } from './meal-list.ts'
import { nvidiaAction } from './nvidia.ts'
import { continueRequest, explainMiss, rankAlternatives, similarBranch, type Candidate, type Preference } from './recovery.ts'
import { withGenieTools, type CallTool } from '../mcp-client.ts'
import { DELIVERY_FEE_PAISE, HIGH_VALUE_THRESHOLD_PAISE } from '../policy-constants.ts'
import {
  activeProvider,
  clean,
  count,
  mealTier,
  plan,
  runAgentLoop,
  type Emit,
  type Request,
} from './planner.ts'
import {
  load,
  save,
  SUGGESTION_TTL_MS,
  usual,
  type Conversation,
  type Suggestion,
  type Trace,
} from './state.ts'

export const turnSchema = z.union([
  z.strictObject({ text: z.string().trim().min(1).max(500), pending_id: z.uuid().optional() }),
  z.strictObject({ action: z.enum(['confirm', 'decline']), pending_id: z.uuid() }),
])

const affirm = new Set([
  'haan',
  'haan ji',
  'yes',
  'yes please',
  'confirm',
  'confirm order',
  'proceed',
  'place the order',
  'go ahead',
])
const declines = new Set(['nahi', 'nahin', 'no', 'no thanks', 'decline', 'never mind', 'cancel review'])

const fmt = (paiseAmount: number) => '₹' + (paiseAmount / 100).toFixed(2)

const explanations: Record<string, string> = {
  LIST_LIMIT: 'I can check up to eight dishes at once. Could you split the list into smaller groups?',
  UNCLEAR_LIST: 'Could you repeat the list with a quantity before each dish? Your cart is unchanged.',
  QUANTITY_LIMIT: 'Please choose between one and twenty of each dish.',
  EMPTY_CART: 'Your cart is empty. Which dish would you like to add?',
  ALLERGEN_CONFLICT: 'That dish contains an allergen you must avoid.',
  ALLERGEN_UNKNOWN: 'The allergen information is missing, so I cannot safely add it.',
  DIET_CONFLICT: 'That dish conflicts with your diet.',
  BUDGET_EXCEEDED: 'That exceeds your budget including delivery. Would you like a smaller quantity or a cheaper option?',
  ETA_EXCEEDED: 'That exceeds your delivery time limit. Would you like faster options?',
  UNKNOWN_ALLERGEN: 'Which specific ingredient or allergen should I avoid?',
  UNCLEAR_REQUEST: 'What dish, cuisine, or dietary preference do you have in mind?',
  INVALID_LIMIT: 'Could you clarify the budget or delivery time?',
  RESTAURANT_CLOSED: 'That restaurant is closed. Would you like an open alternative?',
  STALE_PREVIEW: 'Your cart or profile changed. Please ask for a fresh review.',
  CONFIRMATION_EXPIRED: 'That review expired. Please request a fresh one.',
  CART_CHANGED: 'The cart changed. Review again before approving.',
  CANCEL_TOO_LATE: 'The cancellation window has ended.',
  PROVIDER_ERROR: 'The configured model could not complete the request. No order was placed; check the cart before retrying.',
}

const ordinalIndex: Record<string, number> = {
  '1': 0, one: 0, first: 0,
  '2': 1, two: 1, second: 1,
  '3': 2, three: 2, third: 2,
}

let activeChats = 0

export async function lockUser<T>(id: string, work: () => Promise<T>): Promise<T> {
  if (activeChats >= 8) throw new Fault('CHAT_BUSY', 429)
  activeChats++
  let db: import('pg').PoolClient | undefined
  let locked = false
  let broken = false
  try {
    db = await pool.connect()
    locked = (await db.query('SELECT pg_try_advisory_lock(hashtextextended($1, 94732)) AS locked', [id])).rows[0].locked
    if (!locked) throw new Fault('CHAT_BUSY', 409)
    return await work()
  } finally {
    try {
      if (locked && db) {
        await db.query('SELECT pg_advisory_unlock(hashtextextended($1, 94732))', [id])
      }
    } catch {
      broken = true
    }
    db?.release(broken)
    activeChats--
  }
}

function clearPending(c: Conversation) {
  c.state.pending = null
  c.confirmation = undefined
  c.stale = false
}

function clearSuggestions(c: Conversation) {
  c.remaining = undefined
  c.recovery = undefined
  c.suggestions = undefined
  c.suggestions_expires_at = undefined
}

function caps(r: Request) {
  return {
    diet: r.filters.diet,
    exclude_allergens: r.filters.exclude_allergens,
    max_total_inr: r.filters.max_price_inr,
    max_eta_minutes: r.filters.max_eta_minutes,
  }
}

// Numbered branches must match the whole number. A different branch is an
// alternative, even if it begins with the requested restaurant's name.
function matchesBranch(name: string, requested: string) {
  const normalized = name.toLowerCase()
  return /\d$/.test(requested) ? normalized === requested : normalized.includes(requested)
}

function relatedSearch(r: Request) {
  if (r.restaurant) return r.filters.query
  const words = tokenizeQuery(r.filters.query)
  if (words.length < 2) return
  // Preserve the requested main ingredient, never silently change the protein.
  return words.find(t => /^(chicken|paneer|mutton|fish|tofu|prawn|egg)$/.test(t))
}

function toolSummary(name: ToolName, result: any): string {
  if (name === 'search_restaurants') return `${result.restaurants.length} eligible restaurants`
  if (name === 'get_menu') return `${result.dishes.length} eligible dishes`
  if (name === 'view_cart' || name === 'add_to_cart') return `${result.items.length} items • ${fmt(result.total_paise)}`
  if (name === 'preview_order') return `Quote ready • ${fmt(result.cart.total_paise)}`
  return `Order status: ${result.status}`
}

function previewReply(p: Preview, mixed: boolean): string {
  if (p.cart.deliveries) {
    const lines = p.cart.deliveries.map(d=>{
      const food = p.cart.items.filter(i=>d.dish_ids.includes(i.dish_id)).map(i=>i.quantity+' × '+i.name).join(', ')
      return d.restaurant_name+' · '+food+' · '+fmt(d.total_paise)+' · ~'+d.eta_minutes+' min'
    })
    const total = fmt(p.cart.total_paise)
    const fees = fmt(p.cart.fees_paise)
    const question = mixed
      ? 'Delivery '+fees+' mila kar total '+total+' hai. Sabhi demo orders ke liye “haan” boliye.'
      : 'The total is '+total+', including '+fees+' for delivery. Type “yes” or say “yes place order” in voice chat to approve all simulated orders.'
    return [mixed ? 'Alag deliveries aayengi' : 'These deliveries will arrive separately',...lines,question,
      ...(p.requires_second_confirmation ? [mixed ? 'Do baar confirmation chahiye.' : 'You’ll need to confirm twice.'] : [])].join('\n')
  }
  const items = p.cart.items.map(x => `${x.quantity} × ${x.name}`).join(', ')
  if (mixed) {
    const more = p.requires_second_confirmation ? ' Iske liye do baar confirmation chahiye.' : ''
    return `${p.cart.restaurant_name} se ${items}. Delivery mila kar total ${fmt(p.cart.total_paise)}, lagbhag ${p.cart.eta_minutes} minute. Demo order ke liye “haan” ya rokne ke liye “nahi” boliye.${more}`
  }
  const suffix = p.requires_second_confirmation ? ' This requires a separate second confirmation.' : ''
  return `Review ${items} from ${p.cart.restaurant_name}. Total ${fmt(p.cart.total_paise)} including delivery, estimated ${p.cart.eta_minutes} minutes. Confirm to place this simulated order.${suffix}`
}

function suggestionReply(items: Suggestion[], hasCart: boolean): string {
  const heading = hasCart
    ? 'Here are eligible options (your current cart was left unchanged):\n'
    : 'Here are eligible options (nothing added to your cart yet):\n'
  const lines = items.map((x, idx) => {
    const qty = x.quantity > 1 ? `${x.quantity} × ` : ''
    return `${idx + 1}. ${qty}${x.name} from ${x.restaurant_name} — ${fmt(x.total_paise)} incl. delivery, ~${x.eta_minutes} min`
  })
  return `${heading}${lines.join('\n')}\nReply with an option number (for example, "add option 1" or "order 2") to add it to your cart and review before confirming.`
}

// Stream assistant text incrementally over NDJSON (G1).
function streamAnswer(text: string, emit: Emit) {
  if (!text) return
  const chunks = text.match(/\S+\s*/g) ?? [text]
  const batchSize = 6
  for (let i = 0; i < chunks.length; i += batchSize) {
    emit({ type: 'text', text: chunks.slice(i, i + batchSize).join('') })
  }
}

function setPendingFromPreview(c: Conversation, p: Preview) {
  c.state.pending = {
    id: randomUUID(),
    kind: 'place',
    cart: p.cart,
    order: null,
    expires_at: p.expires_at,
  }
  c.confirmation = p.confirmation_id
  c.stale = false
}

export async function runTurn(userId: string, session: string, input: unknown, emit: Emit) {
  const turn = turnSchema.parse(input)
  return lockUser(userId, async () => {
    const c = await load(userId, session)
    const trace: Trace[] = []
    const priorHistory = c.state.messages.map(m => ({ role: m.role, text: m.text }))
    const text = 'text' in turn ? turn.text : turn.action === 'confirm' ? 'Confirm' : 'Decline'
    const normalized = clean(text)
    const command = commandFor(normalized)
    const mixed = usesHinglish(text) || (priorHistory.filter(m=>m.role==='user').slice(-2).some(m=>usesHinglish(m.text))
      && /^(?:confirm|decline|yes|no|review cart|track order|[123]|add option [123]|make it \w+)$/.test(command))
    c.state.messages.push({ id: randomUUID(), role: 'user', text, trace: [] })

    let answer = ''
    const approve = ('action' in turn && turn.action === 'confirm') || ('text' in turn && affirm.has(normalized))
    const reject = ('action' in turn && turn.action === 'decline') || ('text' in turn && declines.has(command))

    try {
      await withGenieTools(userId, session, async raw => {
        const call: CallTool = async (name, args) => {
          const at = performance.now()
          const id = randomUUID()
          try {
            const result = await raw(name, args)
            const entry: Trace = {
              id,
              name,
              ms: Math.round(performance.now() - at),
              ok: true,
              summary: toolSummary(name, result),
            }
            trace.push(entry)
            emit({ type: 'tool', trace: entry })
            return result
          } catch (error) {
            const entry: Trace = {
              id,
              name,
              ms: Math.round(performance.now() - at),
              ok: false,
              summary: 'Request declined',
              code: error instanceof Fault ? error.code : 'TOOL_FAILURE',
            }
            trace.push(entry)
            emit({ type: 'tool', trace: entry })
            throw error
          }
        }

        async function review() {
          const p = await call('preview_order', {})
          setPendingFromPreview(c, p)
          answer = previewReply(p, mixed)
        }

        // 1. Deterministic server-side approval / decline boundary (never delegated to LLM).
        if (approve || reject) {
          const p = c.state.pending
          if (!p && c.remaining) {
            if (reject) clearSuggestions(c)
            answer = reject ? 'Okay, your cart is unchanged.' : 'Say “add the rest” to review the available dishes first.'
            return
          }
          if (!p && (c.suggestions?.length || c.recovery)) {
            if (reject) {
              clearSuggestions(c)
              answer = 'No problem — nothing was added to your cart. Let me know if you want different options.'
              return
            }
            answer = c.suggestions?.length
              ? 'No matching review is active. Choose an option number (for example, "add option 1") to add it to your cart and review it first.'
              : 'No review is active. Which other dish or quantity would you like me to check?'
            return
          }
          if (!p || !turn.pending_id || turn.pending_id !== p.id) {
            answer = 'No matching review is active. Ask me to review your cart.'
            return
          }
          if (c.stale || Date.parse(p.expires_at) <= Date.now()) {
            clearPending(c)
            answer = 'This review expired or changed. Ask for a fresh review.'
            return
          }
          if (reject) {
            const isCancel = p.kind === 'cancel'
            clearPending(c)
            clearSuggestions(c)
            answer = isCancel ? 'Cancellation declined. Your order is unchanged.' : 'Declined. No order was placed.'
            return
          }
          await authenticate(session, ['web'])
          if (p.kind === 'cancel' && p.order) {
            const cancelled = await call('cancel_order', { order_id: p.order.order_id })
            const receipt = c.state.order
            if (receipt?.additional_orders && [receipt,...receipt.additional_orders].some(o=>o.order_id===cancelled.order_id)) {
              c.state.order = {...(receipt.order_id===cancelled.order_id ? cancelled : receipt),
                additional_orders:receipt.additional_orders.map(o=>o.order_id===cancelled.order_id ? cancelled : o)}
            } else c.state.order = cancelled
            clearPending(c)
            clearSuggestions(c)
            answer = 'Simulated order cancelled.'
            return
          }
          if (!p.cart || !c.confirmation) {
            clearPending(c)
            throw new Fault('STALE_PREVIEW')
          }
          if (p.kind === 'place' && p.cart.total_paise > HIGH_VALUE_THRESHOLD_PAISE) {
            c.state.pending = { ...p, id: randomUUID(), kind: 'second' }
            answer = mixed ? `Total ${fmt(p.cart.total_paise)} hai. Is bade demo order ke liye dobara “haan” boliye.`
              : `The total is ${fmt(p.cart.total_paise)}. Confirm a second time to place this high-value simulated order.`
            return
          }
          // Only this bound, separate authenticated approval path commits an order.
          c.state.order = await call('place_order', { confirmation_id: c.confirmation })
          clearPending(c)
          clearSuggestions(c)
          if (c.state.order.additional_orders) {
            const all = [c.state.order,...c.state.order.additional_orders]
            answer = mixed ? all.length+' demo orders place ho gaye. Total '+fmt(p.cart.total_paise)+'. Har delivery alag track karein.'
              : 'Placed '+all.length+' simulated orders for '+fmt(p.cart.total_paise)+'. Track each delivery separately below.'
            return
          }
          answer = `Simulated order placed successfully: ${c.state.order.restaurant_name} • ${fmt(c.state.order.total_paise)}. Track it live.`
          return
        }

        if (/^(?:hi|hello|hey|namaste)(?: genie)?$/.test(command)) {
          answer = command.startsWith('namaste') ? 'Namaste! Aaj kya khana pasand karenge?' : 'Hi! What would you like to eat today?'
          return
        }
        if (/^(?:thanks|thank you|thank you so much|thanks genie|shukriya)$/.test(command)) {
          answer = c.state.pending ? 'You’re welcome. Your review is still waiting for approval.' : 'You’re welcome!'
          return
        }
        if (/^(?:how much is (?:that|it|my cart)|what(?:s| is) (?:the |my )?total|kitna hua)$/.test(command)) {
          const cart = await call('view_cart',{})
          const total = fmt(cart.total_paise)
          const fee = fmt(cart.fees_paise)
          answer = command==='kitna hua' ? 'Delivery '+fee+' mila kar total '+total+' hai.'
            : 'Your cart comes to '+total+', including '+fee+' for delivery.'
          return
        }
        clearPending(c)

        // 2. Order cancellation always enters explicit human confirmation (never delegated to LLM).
        const cancel = /^cancel (?:my |the )?order(?: ([0-9a-f-]{36}))?$/.exec(command)
        if (cancel) {
          clearSuggestions(c)
          if (!cancel[1] && c.state.order?.additional_orders) {
            answer = mixed ? 'Kaunsi delivery cancel karni hai? Uska Cancel button dabaiye.' : 'Which delivery do you want to cancel? Use Cancel on its tracking card.'
            return
          }
          const id = cancel[1] || c.state.order?.order_id
          if (!id) {
            answer = 'Which order do you want to cancel?'
            return
          }
          const order = await call('track_order', { order_id: id })
          if (!['PLACED', 'ACCEPTED'].includes(order.status)) throw new Fault('CANCEL_TOO_LATE')
          c.state.pending = {
            id: randomUUID(),
            kind: 'cancel',
            order,
            cart: null,
            expires_at: new Date(Date.now() + 300_000).toISOString(),
          }
          answer = 'Confirm cancellation of this simulated order?'
          return
        }

        const rest = /^(?:please )?(?:add|order|review|get) (?:the )?(?:rest|remaining (?:items|dishes)|available (?:items|dishes))(?: please)?$/.test(command)
        const remaining = c.remaining
        c.remaining = undefined
        if (rest && !remaining) {
          answer = 'That list is no longer active. Which dishes should I check?'
          return
        }
        const list = rest && remaining ? { ...remaining, suggest: false }
          : /^make it /.test(command) ? undefined : parseList(text)
        if (list) {
          clearSuggestions(c)
          const cart = await call('view_cart', {})
          if (rest && remaining?.version !== cart.cart_version) throw new Fault('CART_CHANGED')
          const result = await prepareList(list, rest ? '' : text, cart, call, emit)
          if ('preview' in result) {
            setPendingFromPreview(c, result.preview)
            answer = previewReply(result.preview, mixed)
          } else {
            answer = result.answer
            c.remaining = result.remaining
          }
          return
        }

        // 3. Live LLM tool-calling agent path when a hosted or local model provider is configured.
        const llmConfig = /^(?:order|press order|place order|place my order|order now|order kar do|review cart|track order)$/.test(command) ? null : activeProvider()
        if (llmConfig) {
          clearSuggestions(c)
          const currentCart = await call('view_cart', {})
          let cartChanged = false
          let latestQuote: Preview | undefined
          const modelCall: CallTool = async (name, args) => {
            if (name === 'add_to_cart' || name === 'preview_order') {
              if (/\b(?:suggest|show|recommend|list|browse|find|dikhao|sujhao)\b/.test(command)) {
                throw new Fault('DISCOVERY_ONLY')
              }
              if (name === 'add_to_cart' && ['clear','switch'].includes((args as {operation?: string}).operation ?? '')
                && !/^(?:clear|empty) (?:my |the )?cart$/.test(command)) {
                throw new Fault('EXPLICIT_CLEAR_REQUIRED')
              }
            }
            const result = await call(name, args)
            if (name === 'add_to_cart') {
              cartChanged = (result as Cart).items.length > 0
              latestQuote = undefined
            }
            return result
          }
          answer = await runAgentLoop({
            config: llmConfig,
            userText: text,
            history: priorHistory,
            profile: c.profile,
            cart: currentCart,
            call: modelCall,
            onPreview: preview => { latestQuote = preview },
            emit,
          })
          // Always render the server's exact quote after a model edit, even if
          // the model omitted preview_order or edited again after a preview.
          if (latestQuote) {
            setPendingFromPreview(c, latestQuote)
            answer = previewReply(latestQuote, mixed)
          } else if (cartChanged) {
            await review()
          }
          return
        }

        // 4. Deterministic offline fallback path (rules-v1).
        if (/^(track|track order|where is my order|order status)$/.test(command)) {
          clearSuggestions(c)
          if (!c.state.order) {
            answer = 'Which order would you like to track?'
            return
          }
          if (c.state.order.additional_orders) {
            const all = [c.state.order,...c.state.order.additional_orders]
            const updates = []
            for (const item of all.slice(0,10)) updates.push(await call('track_order',{order_id:item.order_id}))
            answer = (mixed ? 'Aapki deliveries' : 'Your deliveries')+'\n'+updates.map(o=>o.restaurant_name+' · '+o.status.toLowerCase().replaceAll('_',' ')).join('\n')+
              (all.length>updates.length ? '\nShowing the first ten here.' : '')+
              (mixed ? '\nLive status neeche dekhiye.' : '\nSee each live status below.')
            return
          }
          c.state.order = await call('track_order', { order_id: c.state.order.order_id })
          answer = `Your order is ${c.state.order.status.toLowerCase().replaceAll('_', ' ')}.`
          return
        }

        if (/^(?:order|press order|place order|place my order|order now|order kar do|review(?: my)? (?:order|cart)|checkout|preview(?: order)?)$/.test(command)) {
          clearSuggestions(c)
          await review()
          return
        }

        const cart: Cart = await call('view_cart', {})
        const recovery = c.recovery
        if (recovery && recovery.version !== cart.cart_version) {
          clearSuggestions(c)
          throw new Fault('CART_CHANGED')
        }
        if (recovery && /^(?:start over|forget that|stop|stop here|cancel|none of these)$/.test(command)) {
          clearSuggestions(c)
          answer = 'I stopped that search. Your cart is unchanged.'
          return
        }

        if (/^(?:clear|empty)\s+(?:my\s+|the\s+)?cart$/.test(command)) {
          clearSuggestions(c)
          await call('add_to_cart', { operation: 'clear', expected_cart_version: cart.cart_version })
          answer = 'Your cart is now empty. What would you like to order?'
          return
        }

        const removeMatch = /^(?:yes\s*,?\s*but\s+)?(?:remove|delete|drop)\s+(?:the\s+)?(.+)$/.exec(command)
        if (removeMatch) {
          clearSuggestions(c)
          const target = spokenDish(removeMatch[1].replace(/\s+from\s+(?:my\s+|the\s+)?cart$/, '').trim())
          const matches = cart.items.filter(d => d.name.toLowerCase().includes(target))
          if (matches.length !== 1) {
            answer = cart.items.length
              ? 'Which cart item should I remove?'
              : 'Your cart is already empty.'
            return
          }
          const updated = await call('add_to_cart', {
            operation: 'remove',
            dish_id: matches[0].dish_id,
            expected_cart_version: cart.cart_version,
          })
          if (updated.items.length) {
            await review()
          } else {
            answer = `Removed ${matches[0].name}. Your cart is now empty.`
          }
          return
        }

        const qty = /^(?:yes\s*,?\s*but\s+)?(?:make it|change (?:it |quantity )?to|set(?: it)? to)\s+(one|two|three|four|five|six|seven|eight|nine|ten|\d+)$/.exec(command)
        const namedQty = /^(?:make (?:the )?|change (?:the )?)(.+?) (?:to )?(one|two|three|four|five|six|seven|eight|nine|ten|\d+)$/.exec(command)
        if ((qty || namedQty) && !recovery) {
          clearSuggestions(c)
          const matching = qty ? cart.items : cart.items.filter(d=>d.name.toLowerCase().includes(spokenDish(namedQty![1])))
          if (matching.length !== 1) {
            answer = 'Which dish would you like to change the quantity of?'
            return
          }
          const newQty = count(qty ? qty[1] : namedQty![2])
          const line = matching[0]
          // A quantity change never authorizes relaxing existing cart constraints.
          await call('add_to_cart', {
            dish_id: line.dish_id,
            quantity: newQty,
            operation: 'set',
            expected_cart_version: cart.cart_version,
          })
          await review()
          return
        }

        const budgetEdit = recovery && /^(?:change|raise|increase|lower|reduce|revise|update|set) (?:my |the )?budget\b(?: to)?\s*(.*)$/.exec(command)
        let revised: Request | undefined
        if (budgetEdit) {
          const previous = Math.min(cart.max_total, recovery.request.filters.max_price_inr ?? Infinity)
          const amount = /^₹?\s*(\d+(?:\.\d{1,2})?)$/.exec(budgetEdit[1])
          if (!amount || !Number(amount[1]) || Number(amount[1]) > previous) {
            answer = 'I kept your current limit of ' + fmt(Math.round(previous * 100)) + '. To raise your profile budget, edit your profile. To change a request limit, say “start over” and give me a new request.'
            return
          }
          revised = { filters: { max_price_inr: Number(amount[1]) }, mode: 'suggest' }
        }
        const swap = /^(?:yes\s*,?\s*but\s+)?(?:swap|replace|change)\s+(?:the\s+)?(.+?)\s+(?:for|with|to)\s+(.+)$/.exec(command)
        if (swap && !revised) {
          clearSuggestions(c)
          const targetLines = cart.items.filter(d => d.name.toLowerCase().includes(swap[1]))
          if (targetLines.length !== 1) {
            answer = 'Which cart item should I replace?'
            return
          }
          const oldLine = targetLines[0]
          const desired = await plan(swap[2], emit)
          const otherSubtotal = cart.items
            .filter(d => d.dish_id !== oldLine.dish_id)
            .reduce((sum, d) => sum + d.line_total_paise, 0)
          const swapQty = desired.quantity ?? oldLine.quantity
          const capPaise = Math.round(Math.min(cart.max_total, desired.filters.max_price_inr ?? Infinity) * 100)
          const fitsBudget = (d: Dish) => otherSubtotal + d.price_paise * swapQty + cart.fees_paise <= capPaise

          const kitchen = cart.deliveries?.find(d=>d.dish_ids.includes(oldLine.dish_id))?.restaurant_id ?? cart.restaurant_id
          let menu = await call('get_menu', {
            restaurant_id: kitchen,
            ...desired.filters,
            limit: 25,
          })
          let pick = menu.dishes.find(d => d.dish_id !== oldLine.dish_id && fitsBudget(d))
          if (!pick && desired.filters.spice === 'mild' && oldLine.spice_level === 'hot') {
            menu = await call('get_menu', {
              restaurant_id: kitchen,
              ...desired.filters,
              spice: 'medium',
              limit: 25,
            })
            pick = menu.dishes.find(d => d.dish_id !== oldLine.dish_id && fitsBudget(d))
          }
          if (!pick) {
            answer = 'No eligible replacement at this restaurant fits your limits. Keep the current cart?'
            return
          }
          await call('add_to_cart', {
            operation: 'swap',
            // The menu above binds the replacement to the original kitchen.
            allow_split: Boolean(cart.deliveries),
            dish_id: pick.dish_id,
            replace_dish_id: oldLine.dish_id,
            quantity: swapQty,
            ...caps(desired),
            expected_cart_version: cart.cart_version,
          })
          await review()
          return
        }

        if (/^(?:my usual|order my usual|usual)$/.test(command)) {
          clearSuggestions(c)
          const found = await usual(userId)
          if (!found) {
            answer = 'No eligible usual saved yet. What would you like?'
            return
          }
          const menu = await call('get_menu', { restaurant_id: found.restaurant_id, limit: 25 })
          if (!menu.dishes.some(d => d.dish_id === found.dish_id)) {
            answer = 'Your usual is not eligible now. What would you like instead?'
            return
          }
          await call('add_to_cart', { allow_split:true, dish_id: found.dish_id, expected_cart_version: cart.cart_version })
          await review()
          return
        }

        if (c.suggestions?.length) {
          const pickIdx = /^(?:(?:please\s+)?(?:add|order|pick|select|choose|get|ill take|i want|go with)\s+)?(?:the\s+)?(?:option|choice|number|#)?\s*(1|2|3|one|two|three|first|second|third)(?:\s+one)?(?:\s+(?:please|to my cart|to cart))?$/.exec(command)
          const namedPick = !pickIdx
            ? /^(?:please\s+)?(?:add|order|pick|select|choose|get|ill take|i want|go with)\s+(?:the\s+)?(.+?)(?:\s+(?:please|to my cart|to cart))?$/.exec(command)
            : null
          let chosen: Suggestion | undefined
          if (pickIdx) {
            const idx = ordinalIndex[pickIdx[1]]
            if (idx >= c.suggestions.length) {
              answer = `Please pick one of the listed options (1–${c.suggestions.length}).`
              return
            }
            chosen = c.suggestions[idx]
          } else if (recovery?.request.restaurant && c.suggestions.some(s => s.restaurant_name.toLowerCase() === command)) {
            const matches = c.suggestions.filter(s => s.restaurant_name.toLowerCase() === command)
            if (matches.length === 1) chosen = matches[0]
          } else if (namedPick) {
            const matches = c.suggestions.filter(s =>
              s.name.toLowerCase().includes(namedPick[1]) ||
              s.restaurant_name.toLowerCase().includes(namedPick[1])
            )
            if (matches.length === 1) chosen = matches[0]
          }
          if (chosen) {
            const menu = await call('get_menu', {
              restaurant_id: chosen.restaurant_id,
              diet: chosen.caps.diet,
              exclude_allergens: chosen.caps.exclude_allergens,
              max_eta_minutes: chosen.caps.max_eta_minutes,
              limit: 25,
            })
            const choice = menu.dishes.find(d => d.dish_id === chosen.dish_id)
            const covered = cart.deliveries?.some(d=>d.restaurant_id===chosen.restaurant_id) ?? (cart.restaurant_id===chosen.restaurant_id)
            const limit = 100*Math.min(cart.max_total,chosen.caps.max_total_inr ?? Infinity)
            if (choice && cart.items.length && cart.total_paise + choice.price_paise*chosen.quantity + (covered?0:DELIVERY_FEE_PAISE)>Math.round(limit)) {
              answer = 'That would exceed your limit including delivery. Nothing changed. Would you like to clear your current cart and start over?'
              return
            }
            if (!choice) {
              clearSuggestions(c)
              answer = 'That option is no longer eligible under your current limits. Ask me for fresh suggestions.'
              return
            }
            await call('add_to_cart', {
              dish_id: chosen.dish_id, allow_split:true,
              quantity: chosen.quantity,
              ...chosen.caps,
              expected_cart_version: cart.cart_version,
            })
            clearSuggestions(c)
            await review()
            return
          }
        }

        if (/^(?:(?:add|order|pick|choose) )?(?:option|choice|number) \w+$/.test(command)) {
          answer = c.suggestions?.length
            ? 'Which of the listed options would you like?'
            : 'Those choices are no longer active. Which dish should I check?'
          return
        }
        const preference = recovery
          ? /^(?:show |something |anything )?(cheaper|faster|best rated)(?: options?)?$/.exec(command)?.[1] as Preference | undefined
          : undefined
        const sameOnly = /\b(?:from (?:the |this )?(?:same|current|first) (?:restaurant|kitchen)|same restaurant only)\b/i.test(text)
        const different = /\b(?:another|different|other|dusre|alag) (?:restaurant|kitchen)\b/i.test(text)
        const followUp = recovery ? command.replace(/^(?:how about|what about|try|instead try) /, '').replace(/ instead$/, '') : text
        const parsed = recovery && (qty || preference)
          ? { ...recovery.request, quantity: qty ? count(qty[1]) : recovery.request.quantity, mode: 'suggest' as const }
          : revised ?? await plan(followUp, emit)
        const request = recovery ? continueRequest(recovery.request, parsed) : parsed
        if (different && cart.items.length && !request.restaurant && (!request.filters.query || request.filters.query==='else')) {
          request.filters.query = undefined
          request.mode = 'suggest'
        }
        if (recovery && !/^(?:add|order|get me|give me)\b/.test(command)) request.mode = 'suggest'
        clearSuggestions(c)
        const f = request.filters
        if (
          !f.query &&
          !f.cuisine &&
          !f.diet &&
          !f.spice &&
          !f.max_price_inr &&
          !f.max_eta_minutes &&
          !f.min_rating &&
          !f.exclude_allergens?.length &&
          !request.restaurant &&
          !(different && cart.items.length) &&
          !request.meal
        ) {
          answer = 'What would you prefer: a cuisine, a dish, a budget, or delivery time?'
          return
        }

        const q = request.quantity ?? 1
        const cap = Math.round(Math.min(cart.max_total, f.max_price_inr ?? Infinity) * 100)
        // Quantity-aware discovery: reserve the delivery fee once and narrow the per-item search.
        const single = Math.floor((cap - DELIVERY_FEE_PAISE) / q) + DELIVERY_FEE_PAISE
        if (single <= DELIVERY_FEE_PAISE) {
          if (!cart.items.length && (request.mode === 'order' || recovery)) {
            c.recovery = { request, version: cart.cart_version, expiresAt: new Date(Date.now() + SUGGESTION_TTL_MS).toISOString() }
          }
          answer = 'Your limit of ' + fmt(cap) + ' leaves too little after delivery. Would you like to start over with a different budget?'
          return
        }

        const sort_by = preference === 'cheaper' ? 'price' : preference === 'best rated' ? 'rating' : 'eta'
        const search = { ...f, max_price_inr: single / 100, limit: 25, sort_by, query: request.restaurant ?? f.query } as const
        const agent = process.env.GENIE_PROVIDER === 'nvidia' ? constrainedTools(text,emit,nvidiaAction)
          : process.env.GENIE_PROVIDER === 'local-tools' ? localTools(text, emit) : null
        const hit = agent ? await agent.search(call, search, !!preference) : await call('search_restaurants', search)
        if (!hit) {
          answer = 'Which dish or cuisine should I look for?'
          return
        }

        let candidates: Candidate[] = []
        let alternativeFor = ''

        if (request.restaurant && (f.query || f.cuisine)) {
          // When both a restaurant name and a dish/cuisine are requested, inspect that restaurant's menu directly.
          const matchedRestaurants = hit.restaurants.filter(r => matchesBranch(r.name, request.restaurant!))
          for (const r of matchedRestaurants.slice(0, 3)) {
            const menu = await call('get_menu', {
              restaurant_id: r.restaurant_id,
              ...f,
              max_price_inr: single / 100,
              limit: 25,
            })
            for (const d of menu.dishes) {
              if (d.price_paise * q + (d.total_paise - d.price_paise) <= cap) {
                candidates.push({ r, d })
              }
            }
          }
        } else {
          const queryTokens = !request.restaurant ? tokenizeQuery(f.query) : []
          candidates = hit.restaurants
            .flatMap(r => r.dishes.map(d => ({ r, d })))
            .filter(({ r, d }) => {
              if (request.restaurant && !matchesBranch(r.name, request.restaurant)) return false
              if (
                queryTokens.length &&
                tokenMatchKind(
                  { name: d.name, cuisine: d.cuisine, cuisines: r.cuisines, restaurant_name: r.name },
                  queryTokens,
                  false
                ) !== 'dish'
              ) {
                return false
              }
              return d.price_paise * q + (d.total_paise - d.price_paise) <= cap
            })
        }

        // A named kitchen is a preference that requires explicit permission to change.
        // Offer the same dish elsewhere without treating an alternative as consent.
        if (!candidates.length && cart.items.length && request.restaurant && f.query && !sameOnly) {
          const other = await call('search_restaurants',{...search,query:f.query})
          const tokens = tokenizeQuery(f.query)
          candidates = other.restaurants.filter(r=>!matchesBranch(r.name,request.restaurant!))
            .flatMap(r=>r.dishes.filter(d=>tokens.every(t=>d.name.toLowerCase().includes(t))).map(d=>({r,d})))
          if (candidates.length) {
            alternativeFor = 'I couldn’t match “'+f.query+'” at '+request.restaurant+' within your limits. These restaurants have it.'
          }
        }

        const existing = new Set(cart.deliveries?.map(d=>d.restaurant_id) ?? [cart.restaurant_id])
        const extra = (id:string)=>existing.has(id) ? 0 : DELIVERY_FEE_PAISE
        const projected = (id:string, d:Dish)=>cart.total_paise + d.price_paise*q + extra(id)
        let separateIdeas = false
        if (cart.items.length) {
          if (different) candidates = candidates.filter(x=>!existing.has(x.r.restaurant_id))
          if (sameOnly) candidates = candidates.filter(x=>existing.has(x.r.restaurant_id))
          const available = candidates.filter(x=>projected(x.r.restaurant_id,x.d)<=cap)
          if (candidates.length && !available.length) {
            if (different || alternativeFor || request.mode !== 'suggest') {
              answer = explanations.BUDGET_EXCEEDED
              return
            }
            separateIdeas = true
          } else candidates = available
        }
        candidates.sort((a, b) => mealTier(a.d, request) - mealTier(b.d, request))

        // Prefer an eligible match that incurs no extra delivery fee. The
        // model only receives this pool when the customer didn't name a branch.
        if (cart.items.length && !request.restaurant && f.query && !different && !separateIdeas) {
          const here = candidates.filter(x=>existing.has(x.r.restaurant_id))
          if (here.length) candidates = here
        }
        if (
          !candidates.length ||
          (request.meal && ['dinner', 'lunch'].includes(request.meal) && mealTier(candidates[0].d, request) >= 2)
        ) {
          if (!cart.items.length && (request.mode === 'order' || recovery)) {
            c.recovery = { request, version: cart.cart_version, expiresAt: new Date(Date.now() + SUGGESTION_TTL_MS).toISOString() }
          }
          const query = relatedSearch(request)
          candidates = []
          const dessert = f.cuisine === 'Desserts' && !request.restaurant
          const related = c.recovery ? await call('search_restaurants', {
            ...f, query, cuisine: dessert ? undefined : f.cuisine, limit: 25,
            sort_by: preference ? sort_by : 'price',
            diagnose: { query: f.query, cuisine: f.cuisine, restaurant: request.restaurant, quantity: q, max_total_inr: cap / 100 },
          }) : undefined
          const { reason, question } = explainMiss(request, c.profile, cap, related?.diagnosis)
          const otherCourse = dessert && related?.diagnosis?.reason === 'missing_dish'
          if (related && (query || request.restaurant || otherCourse)) {
            const byRestaurant = !!request.restaurant && !f.query
            candidates = related.restaurants.flatMap(r => r.dishes
              .filter(d => {
                if (byRestaurant) return similarBranch(request.restaurant!, r.name)
                if (otherCourse) return d.cuisine !== 'Desserts'
                return tokenizeQuery(query).every(t => tokenizeQuery(d.name).includes(t))
              })
              .filter(d => d.price_paise * q + DELIVERY_FEE_PAISE <= cap)
              .map(d => ({ r, d })))
            candidates = rankAlternatives(candidates, request, cap, preference ?? (q > 1 ? 'cheaper' : undefined))
          }
          if (!candidates.length) {
            if (sameOnly && cart.items.length) {
              answer = 'I couldn’t find that at your current restaurants within your limits. To search elsewhere, ask for the dish from another restaurant.'
              return
            }
            answer = reason + ' ' + question
            return
          }
          alternativeFor = reason + (otherCourse ? ' These are savoury alternatives.'
            : (request.restaurant && !f.query) ? ' These are different restaurants with a similar name or branch number.' : '')
        }

        if (process.env.GENIE_PROVIDER === 'local-ranker' && !preference) {
          const tier = mealTier(candidates[0].d, request)
          const shortlist = candidates.filter(x => mealTier(x.d, request) === tier).slice(0, 5)
          await localRank(text, shortlist, emit)
          candidates = [...shortlist, ...candidates.filter(x => !shortlist.includes(x))]
        }
        if (request.mode === 'suggest' || alternativeFor) {
          if (recovery && !alternativeFor) {
            c.recovery = { request, version: cart.cart_version, expiresAt: new Date(Date.now() + SUGGESTION_TTL_MS).toISOString() }
            if (preference) candidates = rankAlternatives(candidates, request, cap, preference)
          }
          const bestTier = mealTier(candidates[0].d, request)
          const seen = new Set<string>()
          const picked: Suggestion[] = []
          for (const { r, d } of candidates) {
            const tier = mealTier(d, request)
            if (bestTier === 0 && tier > 0) continue
            const key = alternativeFor && (request.restaurant && !f.query) ? r.restaurant_id : alternativeFor
              ? d.name.toLowerCase().replace(/\s*\([^)]*\)$/, '')
              : `${r.restaurant_id}:${d.name.toLowerCase()}`
            if (seen.has(key)) continue
            seen.add(key)
            picked.push({
              dish_id: d.dish_id,
              restaurant_id: r.restaurant_id,
              name: d.name,
              restaurant_name: r.name,
              total_paise: separateIdeas ? d.price_paise*q+DELIVERY_FEE_PAISE : projected(r.restaurant_id,d),
              eta_minutes: d.eta_minutes,
              quantity: q,
              caps: caps(request),
            })
            if (picked.length >= 3) break
          }
          c.suggestions = picked
          c.suggestions_expires_at = new Date(Date.now() + SUGGESTION_TTL_MS).toISOString()
          answer = suggestionReply(picked, cart.items.length > 0)
          if (separateIdeas) answer = 'These fit only as a new order. Adding them to your current cart would exceed the limit. '+answer
          else if (cart.items.length) answer = 'Prices show your full cart after each addition. '+answer
          if (alternativeFor) {
            answer = alternativeFor + ' Which alternative would you like to review?\n' + answer
          }
          if (c.recovery) answer += ' You can also say “cheaper”, “faster”, “best rated” or “no thanks”.'
          return
        }

        const best = candidates[0]
        const newDelivery = cart.items.length && !existing.has(best.r.restaurant_id) && !request.restaurant && !different
        const deliveryNotice = (quote:Cart) => {
          if (!newDelivery) return ''
          const kitchen = quote.deliveries?.find(d=>!existing.has(d.restaurant_id))
          if (!kitchen) return ''
          return mixed ? kitchen.restaurant_name+' se alag delivery aayegi. Extra fee '+fmt(kitchen.fees_paise)+'.\n'
            : 'I found a match at '+kitchen.restaurant_name+' outside your current cart. It adds '+fmt(kitchen.fees_paise)+' for a separate delivery.\n'
        }
        if (agent) {
          const tier = mealTier(best.d, request)
          const eligible = candidates.filter(x => mealTier(x.d, request) === tier)
          const preview = await agent.order(call, eligible, { allow_split:true, quantity:q, ...caps(request), expected_cart_version:cart.cart_version })
          if (!preview) {
            answer = 'Which matching dish should I add?'
            return
          }
          setPendingFromPreview(c, preview)
          answer = deliveryNotice(preview.cart) + previewReply(preview, mixed)
          return
        }
        const menu = await call('get_menu', { restaurant_id: best.r.restaurant_id, ...f, limit: 25 })
        const pick =
          menu.dishes.find(d => d.dish_id === best.d.dish_id) ??
          (request.restaurant
            ? menu.dishes.find(d => d.price_paise * q + (d.total_paise - d.price_paise) <= cap)
            : undefined)
        if (!pick) {
          answer = 'The selected dish is no longer eligible. Please try another request.'
          return
        }
        await call('add_to_cart', {
          allow_split:true,
          dish_id: pick.dish_id,
          quantity: q,
          ...caps(request),
          expected_cart_version: cart.cart_version,
        })
        await review()
        const reviewed = c.state.pending?.cart
        if (reviewed) answer = deliveryNotice(reviewed) + answer
      })
    } catch (error) {
      const code = error instanceof Fault ? error.code : 'TOOL_FAILURE'
      if (approve) clearPending(c)
      answer =
        explanations[code] ??
        `I could not complete that request (${code.toLowerCase().replaceAll('_', ' ')}). Review your cart before retrying.`
    }

    if (mixed) answer = replyInHinglish(answer)
    c.state.messages.push({ id: randomUUID(), role: 'assistant', text: answer, trace })
    await save(userId, session, c)
    streamAnswer(answer, emit)
    emit({ type: 'state', state: c.state })
    return c.state
  })
}
