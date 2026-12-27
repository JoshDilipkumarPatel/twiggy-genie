import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { authenticate } from '../accounts.ts'
import { tokenizeQuery, tokenMatchKind } from '../commerce/catalog.ts'
import { commandFor, usesHinglish, replyInHinglish } from './hinglish.ts'
import { textConsent } from './consent.ts'
import type { Cart, Dish, Preview, ToolName } from '../commerce/schemas.ts'
import { listUserOrders } from '../commerce/orders.ts'
import { getContextForUser } from './context.ts'
import { pool } from '../db.ts'
import { Fault } from '../errors.ts'
import { recordGuardrailEvent } from '../metrics.ts'
import { getPreferences } from '../preferences.ts'
import { localRank } from './local-ranker.ts'
import { constrainedTools, localTools } from './local-tools.ts'
import { parseList, prepareList, spokenDish } from './meal-list.ts'
import { chooseMeal, hybridEnabled, interpretMeal, nvidiaAction } from './nvidia.ts'
import { continueRequest, explainMiss, rankAlternatives, similarBranch, type Candidate, type Preference } from './recovery.ts'
import { withGenieTools, type CallTool } from '../mcp-client.ts'
import { DELIVERY_FEE_PAISE, HIGH_VALUE_THRESHOLD_PAISE } from '../policy-constants.ts'
import {
  activeProvider,
  clean,
  count,
  detectPromptInjection,
  mealTier,
  negatedAction,
  plan,
  readConstraints,
  readRequest,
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
  type DishCard,
  type QuickAction,
  type ShieldNotice,
  type Suggestion,
  type Trace,
} from './state.ts'

export const turnSchema = z.union([
  z.strictObject({ text: z.string().trim().min(1).max(500), pending_id: z.uuid().optional() }),
  z.strictObject({ action: z.enum(['confirm', 'decline']), pending_id: z.uuid() }),
])

const declines = new Set(['nahi', 'nahin', 'mat karo', 'rehne do', 'chhodo', 'no', 'no thanks', 'decline', 'never mind', 'cancel review'])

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
  '4': 3, four: 3, fourth: 3,
  '5': 4, five: 4, fifth: 4,
  '6': 5, six: 5, sixth: 5,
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
      ? 'Delivery '+fees+' mila kar total '+total+' hai. Sabhi orders ke liye “haan” boliye.'
      : 'The total is '+total+', including '+fees+' for delivery. Type “yes” or say “confirm order” in voice chat to approve all orders.'
    return [mixed ? 'Alag deliveries aayengi' : 'These deliveries will arrive separately',...lines,question,
      ...(p.requires_second_confirmation ? [mixed ? 'Do baar confirmation chahiye.' : 'You’ll need to confirm twice.'] : [])].join('\n')
  }
  const items = p.cart.items.map(x => `${x.quantity} × ${x.name}`).join(', ')
  if (mixed) {
    const more = p.requires_second_confirmation ? ' Iske liye do baar confirmation chahiye.' : ''
    return `${p.cart.restaurant_name} se ${items}. Delivery mila kar total ${fmt(p.cart.total_paise)}, lagbhag ${p.cart.eta_minutes} minute. Confirm karne ke liye “haan” ya rokne ke liye “nahi” boliye.${more}`
  }
  const suffix = p.requires_second_confirmation ? ' This requires a separate second confirmation.' : ''
  return `Review ${items} from ${p.cart.restaurant_name}. Total ${fmt(p.cart.total_paise)} including delivery, estimated ${p.cart.eta_minutes} minutes. Confirm to place this order.${suffix}`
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

const GUARDRAIL_ERROR_CODES = new Set([
  'ALLERGEN_CONFLICT',
  'ALLERGEN_UNKNOWN',
  'DIET_CONFLICT',
  'BUDGET_EXCEEDED',
  'ETA_EXCEEDED',
  'RESTAURANT_CLOSED',
  'OUTSIDE_CITY',
])

const SECRET_ARG_KEYS = new Set([
  'confirmation_id',
  'high_value_confirmation_id',
  'acknowledge_confirmation_id',
  'idempotency_key',
])

function sanitizeTraceArgs(args: unknown): Record<string, unknown> | undefined {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
    if (SECRET_ARG_KEYS.has(k) || v === undefined || v === null) continue
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[k] = v
    } else if (Array.isArray(v) && v.every(item => typeof item === 'string' || typeof item === 'number')) {
      out[k] = v.slice(0, 8)
    } else if (k === 'items' && Array.isArray(v)) {
      out[k] = `${v.length} dishes`
    }
  }
  return Object.keys(out).length ? out : undefined
}

// Stream assistant text incrementally over NDJSON (G1).
async function streamAnswer(text: string, emit: Emit, delayMs = 0) {
  if (!text) return
  const chunks = text.match(/\S+\s*/g) ?? [text]
  const batchSize = 6
  for (let i = 0; i < chunks.length; i += batchSize) {
    emit({ type: 'text', text: chunks.slice(i, i + batchSize).join('') })
    if (delayMs > 0 && i + batchSize < chunks.length) {
      await new Promise(resolve => setTimeout(resolve, delayMs))
    }
  }
}

function cardsFromTool(name: ToolName, result: unknown): DishCard[] {
  const cards: DishCard[] = []
  const seen = new Set<string>()
  if (name === 'search_restaurants' && result && typeof result === 'object') {
    const restaurants = (result as { restaurants?: Array<{ restaurant_id: string; name: string; dishes: Dish[] }> }).restaurants ?? []
    // Pick the top dish per kitchen first for variety, then fill up to 6 cards.
    for (let pass = 0; pass < 3 && cards.length < 6; pass++) {
      for (const r of restaurants) {
        const d = r.dishes?.[pass]
        if (!d) continue
        const key = `${r.restaurant_id}:${d.dish_id}`
        if (seen.has(key)) continue
        seen.add(key)
        cards.push({
          dish_id: d.dish_id,
          restaurant_id: r.restaurant_id,
          name: d.name,
          restaurant_name: r.name,
          cuisine: d.cuisine,
          diet: d.diet,
          jain_friendly: d.jain_friendly,
          spice_level: d.spice_level,
          spice_score: d.spice_score ?? null,
          allergens: d.allergens,
          rating: d.rating,
          price_paise: d.price_paise,
          total_paise: d.total_paise,
          eta_minutes: d.eta_minutes,
          index: cards.length + 1,
        })
        if (cards.length >= 6) break
      }
    }
  } else if (name === 'get_menu' && result && typeof result === 'object') {
    const menu = result as { restaurant_id?: string; name?: string; dishes?: Dish[] }
    for (const d of menu.dishes ?? []) {
      const key = `${menu.restaurant_id}:${d.dish_id}`
      if (seen.has(key)) continue
      seen.add(key)
      cards.push({
        dish_id: d.dish_id,
        restaurant_id: menu.restaurant_id ?? '',
        name: d.name,
        restaurant_name: menu.name ?? '',
        cuisine: d.cuisine,
        diet: d.diet,
        jain_friendly: d.jain_friendly,
        spice_level: d.spice_level,
        spice_score: d.spice_score ?? null,
        allergens: d.allergens,
        rating: d.rating,
        price_paise: d.price_paise,
        total_paise: d.total_paise,
        eta_minutes: d.eta_minutes,
        index: cards.length + 1,
      })
      if (cards.length >= 6) break
    }
  }
  return cards
}

function cardsFromSuggestions(items: Suggestion[], lookup: Map<string, { r: Candidate['r']; d: Dish }>): DishCard[] {
  const out: DishCard[] = []
  for (const s of items.slice(0, 6)) {
    const meta = lookup.get(`${s.restaurant_id}:${s.dish_id}`)
    if (!meta) continue
    out.push({
      suggestion_id: s.id,
      dish_id: s.dish_id,
      restaurant_id: s.restaurant_id,
      name: s.name,
      restaurant_name: s.restaurant_name,
      cuisine: meta.d.cuisine,
      diet: meta.d.diet,
      jain_friendly: meta.d.jain_friendly,
      spice_level: meta.d.spice_level,
      spice_score: meta.d.spice_score ?? null,
      allergens: meta.d.allergens,
      rating: meta.d.rating,
      price_paise: meta.d.price_paise,
      total_paise: s.total_paise,
      eta_minutes: s.eta_minutes,
      index: out.length + 1,
    })
  }
  return out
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

export async function selectSuggestion(
  userId: string,
  session: string,
  suggestionId: string,
  expectedCartVersion: number
): Promise<Cart> {
  return lockUser(userId, async () => {
    const c = await load(userId, session)
    const chosen = c.suggestions?.find(s => s.id === suggestionId)
    if (!chosen) throw new Fault('STALE_SUGGESTION', 409)
    return withGenieTools(userId, session, async call => {
      const cart = await call('view_cart', {})
      if (cart.cart_version !== expectedCartVersion) throw new Fault('CART_CHANGED', 409)
      const menu = await call('get_menu', {
        restaurant_id: chosen.restaurant_id,
        diet: chosen.caps.diet,
        exclude_allergens: chosen.caps.exclude_allergens,
        max_eta_minutes: chosen.caps.max_eta_minutes,
        limit: 25,
      })
      const choice = menu.dishes.find(d => d.dish_id === chosen.dish_id)
      if (!choice) {
        clearSuggestions(c)
        await save(userId, session, c)
        throw new Fault('STALE_SUGGESTION', 409)
      }
      const updated = await call('add_to_cart', {
        dish_id: chosen.dish_id,
        allow_split: true,
        quantity: chosen.quantity,
        ...chosen.caps,
        expected_cart_version: expectedCartVersion,
      })
      clearPending(c)
      clearSuggestions(c)
      await save(userId, session, c)
      return updated
    })
  })
}

export async function runTurn(
  userId: string,
  session: string,
  input: unknown,
  emit: Emit,
  options?: { streamDelayMs?: number }
) {
  const turn = turnSchema.parse(input)
  return lockUser(userId, async () => {
    const c = await load(userId, session)
    const trace: Trace[] = []
    const priorHistory = c.state.messages.map(m => ({ role: m.role, text: m.text }))
    const text = 'text' in turn ? turn.text : turn.action === 'confirm' ? 'Confirm' : 'Decline'
    const normalized = clean(text)
    const command = commandFor(normalized)
    const mixed = usesHinglish(text) || (priorHistory.filter(m=>m.role==='user').slice(-2).some(m=>usesHinglish(m.text))
      && /^(?:confirm|decline|yes|no|review cart|track order|[1-6]|add option [1-6]|double it|add one more|make it \w+|swap .+ for .+|remove .+)$/.test(command))
    c.state.messages.push({ id: randomUUID(), role: 'user', text, trace: [] })

    let answer = ''
    let turnCards: DishCard[] = []
    let turnActions: QuickAction[] = []
    let friendSearch: string | undefined
    let shield: ShieldNotice | undefined
    let streamedLive = false
    const consent = 'text' in turn ? textConsent(turn.text, c.state.pending?.kind) : 'none'
    const approve = ('action' in turn && turn.action === 'confirm') || consent === 'approve'
    const reject = ('action' in turn && turn.action === 'decline') || ('text' in turn && declines.has(command))

    try {
      const injectionReason = 'text' in turn ? detectPromptInjection(text) : null
      if (injectionReason) {
        clearPending(c)
        recordGuardrailEvent(userId, 'PROMPT_INJECTION_BLOCKED', 'prompt_injection_shield')
        shield = { kind: 'prompt_injection', reason: injectionReason }
        emit({ type: 'shield', shield })
        answer = mixed
          ? 'Is instruction ko block kar diya gaya hai taaki aapka diet, allergen, budget aur confirmation rule safe rahe. Cart ya order change nahi hua.'
          : 'Blocked an untrusted instruction to protect your diet, allergen, budget, and confirmation guardrails. Your cart and orders were not changed — tell me what you would like to eat.'
      } else await withGenieTools(userId, session, async raw => {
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
              args: sanitizeTraceArgs(args),
              ...(name === 'preview_order' ? { badge: 'confirmation_id redacted' } : {}),
            }
            trace.push(entry)
            emit({ type: 'tool', trace: entry })
            return result
          } catch (error) {
            const code = error instanceof Fault ? error.code : 'TOOL_FAILURE'
            const entry: Trace = {
              id,
              name,
              ms: Math.round(performance.now() - at),
              ok: false,
              summary: 'Request declined',
              code,
              args: sanitizeTraceArgs(args),
              ...(GUARDRAIL_ERROR_CODES.has(code) ? { badge: 'blocked by code guardrail' } : {}),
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
        if (consent === 'mismatch') {
          clearPending(c)
          answer = 'I did not place or cancel an order. Which action would you like to review?'
          return
        }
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
            answer = 'Order cancelled.'
            return
          }
          if (!p.cart || !c.confirmation) {
            clearPending(c)
            throw new Fault('STALE_PREVIEW')
          }
          if (p.kind === 'place' && p.cart.total_paise > HIGH_VALUE_THRESHOLD_PAISE) {
            c.state.pending = { ...p, id: randomUUID(), kind: 'second' }
            answer = mixed ? `Total ${fmt(p.cart.total_paise)} hai. Is bade order ke liye dobara “haan” boliye.`
              : `The total is ${fmt(p.cart.total_paise)}. Confirm a second time to place this high-value order.`
            return
          }
          // Only this bound, separate authenticated approval path commits an order.
          c.state.order = await call('place_order', { confirmation_id: c.confirmation })
          clearPending(c)
          clearSuggestions(c)
          if (c.state.order.additional_orders) {
            const all = [c.state.order,...c.state.order.additional_orders]
            answer = mixed ? all.length+' orders place ho gaye. Total '+fmt(p.cart.total_paise)+'. Har delivery alag track karein.'
              : 'Placed '+all.length+' orders for '+fmt(p.cart.total_paise)+'. Track each delivery separately below.'
            return
          }
          answer = `Order placed: ${c.state.order.restaurant_name} • ${fmt(c.state.order.total_paise)}. Track it live.`
          return
        }

        if (negatedAction.test(command)) {
          clearPending(c)
          clearSuggestions(c)
          answer = 'I left your cart and orders unchanged. What would you like to do next?'
          return
        }
        const hybrid = hybridEnabled()
        if (/^(?:hi|hello|hey|namaste)(?: genie)?$/.test(command)) {
          const u = c.state.usual
          if (u) {
            const qty = u.quantity > 1 ? `${u.quantity} × ` : ''
            answer = command.startsWith('namaste')
              ? `Namaste! Aapka usual ${qty}${u.dish_name} (${u.restaurant_name}) mangwayein, ya aaj kuch naya?`
              : `Hi! Would you like your usual ${qty}${u.dish_name} from ${u.restaurant_name}, or something new today?`
          } else {
            answer = command.startsWith('namaste') ? 'Namaste! Aaj kya khana pasand karenge?' : 'Hi! What would you like to eat today?'
          }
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

        // An intended recipient is never authority to waive a cart restriction.
        const friend = /\b(?:for (?:my |a |our |the )?(?:friend|guest|someone else)|(?:mere )?dost ke liye)\b/.exec(normalized)
        if (friend && !/^cancel\b/.test(command)) {
          clearSuggestions(c)
          const request = normalized.replace(friend[0], '').replace(/^(?:it is|its|thats|this is|that is|this|that|it|but)\b\s*/,'').trim()
          const prior = c.state.messages.at(-2)?.trace.find(step=>step.name==='search_restaurants')?.args?.query
          friendSearch = ''
          try {
            const dish = request ? readRequest(request).filters.query : prior
            if (typeof dish==='string' && /^[a-z -]{2,60}$/i.test(dish)) friendSearch=dish
          } catch { /* Leave the field empty if there is no clear dish. */ }
          answer = 'Your cart and any shared order still follow your allergy and diet limits. Share a dish search below so your friend can check it against their own profile and order separately. Nothing was added.'
          return
        }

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
          answer = 'Confirm cancellation of this order?'
          return
        }

        const remaining = c.remaining
        const rest = command === 'order these' || /^(?:please )?(?:add|order|review|get) (?:the )?(?:rest|remaining (?:items|dishes)|available (?:items|dishes))(?: please)?$/.test(command) ||
          (Boolean(remaining) && /^(?:please )?(?:at|ad|had) (?:the )?(?:rest|remaining (?:items|dishes)|available (?:items|dishes))(?: please)?$/.test(command))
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
            answer = (result.note ? result.note + '\n' : '') + previewReply(result.preview, mixed)
            turnActions = result.actions ?? []
          } else {
            answer = result.answer
            c.remaining = result.remaining
            turnActions = result.actions ?? []
            if (result.cards?.length) {
              // A list card is also a constrained choice. Do not let a click
              // bypass the exclusions, total or ETA specified in this turn.
              turnCards = result.cards.map(card => ({ ...card, suggestion_id: randomUUID() }))
              c.suggestions = turnCards.map(card => ({
                id: card.suggestion_id!, dish_id: card.dish_id, restaurant_id: card.restaurant_id,
                name: card.name, restaurant_name: card.restaurant_name, total_paise: card.total_paise,
                eta_minutes: card.eta_minutes, quantity: 1, caps: caps({filters: list.filters, mode:'suggest'}),
              }))
              c.suggestions_expires_at = new Date(Date.now() + SUGGESTION_TTL_MS).toISOString()
              emit({ type: 'cards', cards: turnCards })
            }
          }
          return
        }

        // Free-form providers can browse. Use the same server-side planner
        // as offline Genie for quantities, edits, constrained meals and orders.
        const allowFallback =
          process.env.GENIE_FALLBACK_OFFLINE === '1' ||
          (process.env.NODE_ENV === 'production' && process.env.GENIE_FALLBACK_OFFLINE !== '0')
        const discovery = !hybrid && !c.recovery && !c.suggestions?.length &&
          /^(?:please )?(?:suggest|show|find|recommend|browse|list|search)\b/.test(command) &&
          !/\b(?:cart|order|weather|mausam|right now|usual|option|choice)\b/.test(command)
        let llmConfig: ReturnType<typeof activeProvider> = null
        if (discovery) {
          try {
            llmConfig = activeProvider()
          } catch (err) {
            if (err instanceof Fault && err.code === 'PROVIDER_ERROR' && allowFallback) {
              emit({ type: 'model_fallback', name: 'agent_loop' })
            } else {
              throw err
            }
          }
        }
        const browse = llmConfig ? readRequest(text) : undefined
        if (llmConfig && browse?.mode === 'suggest' && !browse.quantity && !browse.restaurant &&
            !Object.keys(browse.filters).length) {
          clearSuggestions(c)
          const currentCart = await call('view_cart', {})
          const [recentOrders, ctxInfo, prefs, groupRow] = await Promise.all([
            listUserOrders(userId).catch(() => []),
            getContextForUser(userId).catch(() => undefined),
            getPreferences(userId).catch(() => undefined),
            pool.query('SELECT 1 FROM group_links WHERE owner_id = $1 AND expires_at > clock_timestamp()', [userId]).catch(() => ({ rowCount: 0 })),
          ])
          const priorVisibleCards = [...c.state.messages].reverse().find(m => m.role === 'assistant' && m.cards?.length)?.cards
          const modelCall: CallTool = async (name, args) => {
            if (!['search_restaurants', 'get_menu', 'view_cart', 'track_order'].includes(name)) {
              throw new Fault('DISCOVERY_ONLY')
            }
            const result = await call(name, args)
            if (name === 'search_restaurants' || name === 'get_menu') {
              const extracted = cardsFromTool(name, result)
              if (extracted.length) {
                turnCards = extracted
                emit({ type: 'cards', cards: extracted })
              }
            }
            return result
          }
          try {
            answer = await runAgentLoop({
              config: llmConfig,
              userText: text,
              history: priorHistory,
              profile: c.profile,
              cart: currentCart,
              context: {
                orders: recentOrders.slice(0, 3).map(o => ({ order_id: o.order_id, restaurant_name: o.restaurant_name, status: o.status })),
                usual: c.state.memory ? c.state.usual : null,
                mealSlot: ctxInfo?.meal_label,
                weatherSummary: ctxInfo
                  ? ctxInfo.weather.source === 'live'
                    ? `${ctxInfo.weather.label}, ${ctxInfo.weather.temp_c}°C in ${ctxInfo.city}`
                    : `${ctxInfo.meal_label} in ${ctxInfo.city}`
                  : undefined,
                visibleCards: priorVisibleCards?.map(card => ({
                  index: card.index,
                  dish_id: card.dish_id,
                  name: card.name,
                  restaurant_name: card.restaurant_name,
                  price_inr: card.price_paise / 100,
                  eta_minutes: card.eta_minutes,
                  spice_level: card.spice_level,
                })),
                groupActive: Boolean(groupRow.rowCount),
                tasteNotes: c.state.memory ? prefs?.taste_notes.slice(-6).map(n => `${n.dish_name}: ${n.sentiment.replace('_', ' ')}`) : undefined,
              },
              call: modelCall,
              onTextDelta: chunk => {
                if (!chunk) return
                streamedLive = true
                emit({ type: 'text', text: chunk })
              },
              emit,
            })
            if (turnCards.length) {
              c.suggestions = turnCards.slice(0, 6).map(card => {
                const id = randomUUID()
                card.suggestion_id = id
                return {
                  id,
                  dish_id: card.dish_id,
                  restaurant_id: card.restaurant_id,
                  name: card.name,
                  restaurant_name: card.restaurant_name,
                  total_paise: card.total_paise,
                  eta_minutes: card.eta_minutes,
                  quantity: 1,
                  caps: caps(browse),
                }
              })
              c.suggestions_expires_at = new Date(Date.now() + SUGGESTION_TTL_MS).toISOString()
            }
            return
          } catch (err) {
            streamedLive = false
            if (err instanceof Fault && err.code === 'PROVIDER_ERROR' && allowFallback) {
              emit({ type: 'model_fallback', name: 'agent_loop' })
            } else {
              throw err
            }
          }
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
        const namedQty = /^(?:yes\s*,?\s*but\s+)?(?:please\s+)?(?:make (?:the )?|change (?:the )?)(.+?) (?:to )?(one|two|three|four|five|six|seven|eight|nine|ten|\d+)$/.exec(command)
        const relativeQty = command === 'double it' || command === 'add one more'
        if ((qty || namedQty || relativeQty) && !recovery) {
          clearSuggestions(c)
          const matching = qty || relativeQty ? cart.items : cart.items.filter(d => d.name.toLowerCase().includes(spokenDish(namedQty![1])))
          if (matching.length !== 1) {
            answer = 'Which dish would you like to change the quantity of?'
            return
          }
          const line = matching[0]
          const newQty = command === 'double it'
            ? line.quantity * 2
            : command === 'add one more'
              ? line.quantity + 1
              : count(qty ? qty[1] : namedQty![2])
          if (newQty > 20) throw new Fault('QUANTITY_LIMIT')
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
        const swap = /^(?:yes\s*,?\s*but\s+)?(?:(?:please|can you|could you|actually)\s+)?(?:swap|replace|change)\s+(?:the\s+)?(.+?)\s+(?:for|with|to)\s+(.+)$/.exec(command)
        if (swap && !revised) {
          clearSuggestions(c)
          const rawTarget = spokenDish(swap[1].trim())
          const targetLines =
            ['it', 'that', 'this'].includes(rawTarget) && cart.items.length === 1
              ? [cart.items[0]]
              : ['first', 'first one'].includes(rawTarget) && cart.items.length >= 1
                ? [cart.items[0]]
                : cart.items.filter(d => d.name.toLowerCase().includes(rawTarget))
          if (targetLines.length !== 1) {
            answer = 'Which cart item should I replace?'
            return
          }
          const oldLine = targetLines[0]
          const wantsMilder = /\b(?:less spicy|milder|kam (?:teekha|tikha|spicy))\b/.test(swap[2])
          const score = (d: Dish) => d.spice_score ?? ({ mild: 1, medium: 2, hot: 4 }[d.spice_level])
          const wantsCheaper = /\bcheaper\b/.test(swap[2])
          const desired = wantsCheaper
            ? await plan(swap[2].replace(/\bcheaper\b/g, '').trim() || 'something', emit)
            : await plan(swap[2], emit)
          const otherSubtotal = cart.items
            .filter(d => d.dish_id !== oldLine.dish_id)
            .reduce((sum, d) => sum + d.line_total_paise, 0)
          const swapQty = desired.quantity ?? oldLine.quantity
          const capPaise = Math.round(Math.min(cart.max_total, desired.filters.max_price_inr ?? Infinity) * 100)
          const fitsBudget = (d: Dish) => otherSubtotal + d.price_paise * swapQty + cart.fees_paise <= capPaise

          const kitchen = cart.deliveries?.find(d => d.dish_ids.includes(oldLine.dish_id))?.restaurant_id ?? cart.restaurant_id
          let menu = await call('get_menu', {
            restaurant_id: kitchen,
            ...desired.filters,
            limit: 25,
          })
          const oldTier = mealTier(oldLine, { filters: {}, mode: 'order', meal: 'dinner' })
          const chooseSwap = (dishes: Dish[]) => {
            const eligible = dishes.filter(d =>
              d.dish_id !== oldLine.dish_id &&
              fitsBudget(d) &&
              (!wantsMilder || score(d) < score(oldLine)) &&
              (!wantsCheaper || d.price_paise < oldLine.price_paise)
            )
            if (!eligible.length) return undefined
            const sorted = wantsCheaper ? [...eligible].sort((a, b) => a.price_paise - b.price_paise) : eligible
            if (!desired.filters.query && !desired.filters.cuisine && oldTier === 0) {
              const sameTier = sorted.find(d => mealTier(d, { filters: {}, mode: 'order', meal: 'dinner' }) === 0)
              if (sameTier) return sameTier
            }
            return sorted[0]
          }
          let pick = chooseSwap(menu.dishes)
          if (!pick && wantsMilder) {
            menu = await call('get_menu', {
              restaurant_id: kitchen,
              ...desired.filters,
              spice: undefined,
              limit: 25,
            })
            pick = chooseSwap(menu.dishes.sort((a, b) => score(a) - score(b)))
          }
          if (!pick) {
            answer = 'No eligible replacement at this restaurant fits your limits, so I kept your current cart unchanged. Say “review cart” to proceed or name another dish.'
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

        const usualMatch = /^(?:please )?(?:order |get me |give me |reorder )?(?:my usual|the usual|usual|same as last time|my last order)(?: from ([a-z0-9 &'-]+))?$/.exec(command)
        if (usualMatch) {
          clearSuggestions(c)
          const found = await usual(userId, usualMatch[1])
          if (!found) {
            answer = usualMatch[1]
              ? `No eligible usual saved from ${usualMatch[1]} yet. What would you like instead?`
              : 'No eligible usual saved yet. What would you like?'
            return
          }
          const menu = await call('get_menu', { restaurant_id: found.restaurant_id, limit: 25 })
          if (!menu.dishes.some(d => d.dish_id === found.dish_id)) {
            answer = `Your usual (${found.dish_name} from ${found.restaurant_name}) is not eligible now. What would you like instead?`
            return
          }
          await call('add_to_cart', {
            allow_split: true,
            dish_id: found.dish_id,
            quantity: found.quantity,
            expected_cart_version: cart.cart_version,
          })
          await review()
          return
        }

        // Weather + time-of-day contextual suggestions (Bonus +30).
        if (
          /\b(?:weather|mausam|barish|rainy|garmi|thandi|right now|for this time|eat now|abhi kya)\b/.test(command) &&
          !/\b(?:order|buy|add)\b/.test(command)
        ) {
          clearSuggestions(c)
          const ctxInfo = await getContextForUser(userId)
          const weatherRequest = readConstraints(text)
          const requested = weatherRequest.filters
          const cap = Math.round(Math.min(cart.max_total, requested.max_price_inr ?? Infinity) * 100)
          const f = ctxInfo.recommended_filters
          let hit = await call('search_restaurants', {
            ...(f.spice ? { spice: f.spice } : {}),
            ...requested,
            max_price_inr: cap / 100,
            limit: 15,
            sort_by: 'rating',
          })
          if (!hit.restaurants.length && f.spice && !requested.spice) {
            hit = await call('search_restaurants', { ...requested, max_price_inr: cap / 100, limit: 15, sort_by: 'rating' })
          }
          const picks: Suggestion[] = []
          const seen = new Set<string>()
          const reqShape: Request = { filters: {}, mode: 'suggest', meal: f.meal }
          const ranked = hit.restaurants
            .flatMap(r => r.dishes.map(d => ({ r, d })))
            .sort((a, b) => mealTier(a.d, reqShape) - mealTier(b.d, reqShape) || b.r.rating - a.r.rating)
          for (const { r, d } of ranked) {
            if (seen.has(`${r.restaurant_id}:${d.name}`)) continue
            seen.add(`${r.restaurant_id}:${d.name}`)
            picks.push({
              id: randomUUID(),
              dish_id: d.dish_id,
              restaurant_id: r.restaurant_id,
              name: d.name,
              restaurant_name: r.name,
              total_paise: d.total_paise,
              eta_minutes: d.eta_minutes,
              quantity: 1,
              caps: caps({filters: requested, mode: 'suggest'}),
            })
            if (picks.length >= 3) break
          }
          if (!picks.length) {
            answer = `${ctxInfo.headline}. I couldn’t find matching dishes within your current limits. Would you like to adjust your filters?`
            return
          }
          c.suggestions = picks
          c.suggestions_expires_at = new Date(Date.now() + SUGGESTION_TTL_MS).toISOString()
          const weatherLookup = new Map(ranked.map(item => [`${item.r.restaurant_id}:${item.d.dish_id}`, item]))
          turnCards = cardsFromSuggestions(picks, weatherLookup)
          if (turnCards.length) emit({ type: 'cards', cards: turnCards })
          answer = `${ctxInfo.headline} (${ctxInfo.weather.label}).\n` + suggestionReply(picks, cart.items.length > 0)
          return
        }

        if (c.suggestions?.length) {
          const pickIdx = /^(?:(?:please\s+)?(?:add|order|pick|select|choose|get|ill take|i want|go with)\s+)?(?:the\s+)?(?:option|choice|number|#)?\s*(1|2|3|4|5|6|one|two|three|four|five|six|first|second|third|fourth|fifth|sixth)(?:\s+one)?(?:\s+(?:please|to my cart|to cart))?$/.exec(command)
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
          turnActions = [
            { label: 'Spicy veg under ₹300', send: 'suggest spicy veg under 300', kind: 'secondary' },
            { label: 'Order Masala Dosa', send: 'order Masala Dosa', kind: 'primary' },
          ]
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

        const intent = hybrid && !recovery ? await interpretMeal(text,emit) : undefined
        // A bare meal request can create a review, never a placement. Only
        // interpret a soft question as browsing when the transcript supports it.
        if (intent?.discovery_only && /\?|\b(?:maybe|explore|thoughts|curious|considering|thinking)\b/i.test(text)
          && !/\b(?:order|add|buy|get me|give me|bring me|(?:could|can|may) i (?:get|have))\b/.test(command)) request.mode='suggest'
        const sort_by = preference === 'cheaper' ? 'price' : preference === 'best rated' ? 'rating' : preference ? 'eta' : intent?.sort_by ?? 'eta'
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
        const correction = !request.restaurant ? hit.correction : undefined
        if(correction) alternativeFor = 'I found “'+correction+'” for “'+f.query+'”. Nothing has been added.'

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
          const queryTokens = !request.restaurant ? tokenizeQuery(correction ?? f.query) : []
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

        // Discovery can match kitchen cuisines. An explicit food query must
        // match the actual line before it can reach any planner's shortlist.
        if (f.query) {
          const tokens=tokenizeQuery(correction ?? f.query)
          candidates=candidates.filter(({d})=>tokens.every(token=>
            d.name.toLowerCase().includes(token) || d.cuisine.toLowerCase().includes(token)
          ))
        }
        // A named kitchen is a preference that requires explicit permission to change.
        // Offer the same dish elsewhere without treating an alternative as consent.
        if (!candidates.length && cart.items.length && request.restaurant && f.query && !sameOnly) {
          const other = await call('search_restaurants',{...search,query:f.query})
          const tokens = tokenizeQuery(f.query)
          candidates = other.restaurants.filter(r=>!matchesBranch(r.name,request.restaurant!))
            .flatMap(r=>r.dishes.filter(d=>tokens.every(t=>
              d.name.toLowerCase().includes(t) || d.cuisine.toLowerCase().includes(t)
            )).map(d=>({r,d})))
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
              id: randomUUID(),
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
          const pickLookup = new Map(candidates.map(item => [`${item.r.restaurant_id}:${item.d.dish_id}`, item]))
          turnCards = cardsFromSuggestions(picked, pickLookup)
          if (turnCards.length) emit({ type: 'cards', cards: turnCards })
          answer = suggestionReply(picked, cart.items.length > 0)
          if (separateIdeas) answer = 'These fit only as a new order. Adding them to your current cart would exceed the limit. '+answer
          else if (cart.items.length) answer = 'Prices show your full cart after each addition. '+answer
          if (alternativeFor) {
            answer = alternativeFor + ' Which alternative would you like to review?\n' + answer
          }
          if (c.recovery) {
            answer += ' You can also say “cheaper”, “faster”, “best rated” or “no thanks”.'
            turnActions = [
              { label: 'Cheaper', send: 'cheaper', kind: 'secondary' },
              { label: 'Faster', send: 'faster', kind: 'secondary' },
              { label: 'Best rated', send: 'best rated', kind: 'secondary' },
              { label: 'No thanks', send: 'no thanks', kind: 'secondary' },
            ]
          } else if (picked.length) {
            turnActions = picked.map((s, idx) => ({
              label: `Add #${idx + 1}`,
              send: `add option ${idx + 1}`,
              kind: idx === 0 ? 'primary' : 'secondary',
            }))
          }
          return
        }

        // Explicit dish and branch requests keep their precise catalog match.
        // For open-ended requests the model can rank only the best eligible tier.
        if (hybrid && intent && !f.query && !request.restaurant && !preference) {
          const tier=mealTier(candidates[0].d,request)
          const options=candidates.filter(x=>mealTier(x.d,request)===tier).slice(0,5)
          const id=await chooseMeal(text,options.map(({d,r})=>({
            dish_id:d.dish_id,name:d.name,total_paise:projected(r.restaurant_id,d),
            eta_minutes:d.eta_minutes,rating:d.rating
          })),emit)
          const chosen=options.find(x=>x.d.dish_id===id)
          if(chosen) candidates=[chosen,...candidates.filter(c=>c!==chosen)]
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
        const pick = menu.dishes.find(d => d.dish_id === best.d.dish_id)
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

    if (mixed && !streamedLive) answer = replyInHinglish(answer)
    const persistedCards = turnCards.length && !c.state.pending ? turnCards.slice(0, 6) : undefined
    c.state.messages.push({
      id: randomUUID(),
      role: 'assistant',
      text: answer,
      trace,
      ...(friendSearch!==undefined ? {friendSearch} : {}),
      ...(persistedCards ? { cards: persistedCards } : {}),
      ...(shield ? { shield } : {}),
      ...(turnActions.length ? { actions: turnActions } : {}),
    })
    await save(userId, session, c)
    if (!streamedLive) {
      await streamAnswer(answer, emit, options?.streamDelayMs ?? 0)
    }
    emit({ type: 'state', state: c.state })
    return c.state
  })
}
