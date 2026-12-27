import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { clearPending, clearSuggestions, caps, relatedSearch, setPendingFromPreview } from './suggestions.ts'
import { resolveApproval } from './approval.ts'
import { handleWeatherSuggestions, tryFreeformBrowse } from './browse.ts'
import { handleCartAction, handleSuggestionPick, matchSimpleQty } from './cart-actions.ts'
import { tokenizeQuery, tokenMatchKind } from '../commerce/index.ts'
import { commandFor, usesHinglish, replyInHinglish } from '../shared/hinglish.ts'
import { textConsent } from './consent.ts'
import type { Cart, Dish } from '../commerce/schemas.ts'
import { lockUser } from './lock.ts'
export { lockUser }
import { fmt, explanations, toolSummary, previewReply, suggestionReply, GUARDRAIL_ERROR_CODES,
  sanitizeTraceArgs, streamAnswer, cardsFromSuggestions } from './replies.ts'
import { Fault } from '../errors.ts'
import { recordGuardrailEvent } from '../metrics.ts'
import { localRank } from './local-ranker.ts'
import { constrainedTools, localTools } from './local-tools.ts'
import { parseList, prepareList } from './meal-list.ts'
import { chooseMeal, hybridEnabled, interpretMeal, nvidiaAction } from './nvidia.ts'
import { continueRequest, explainMiss, matchesBranch, rankAlternatives, similarBranch, type Candidate, type Preference } from './recovery.ts'
import { withGenieTools, type CallTool } from '../mcp-client.ts'
import { DELIVERY_FEE_PAISE } from '../policy-constants.ts'
import {
  clean,
  count,
  detectPromptInjection,
  mealTier,
  negatedAction,
  plan,
  readRequest,
  type Emit,
  type Request,
} from './planner.ts'
import {
  load,
  save,
  SUGGESTION_TTL_MS,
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

const declines = new Set(['nahi', 'nahin', 'mat karo', 'rehne do', 'chhodo', 'ruko', 'band karo', 'mat bhejo', 'no', 'no thanks', 'decline', 'never mind', 'cancel review'])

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

        async function review(expectedCartVersion?: number) {
          const p = await call('preview_order', expectedCartVersion !== undefined ? { expected_cart_version: expectedCartVersion } : {})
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
          answer = await resolveApproval(c, session, turn.pending_id, reject, mixed, call)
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
        const freeform = await tryFreeformBrowse({
          userId, text, command, hybrid, c, priorHistory, call, emit,
        })
        if (freeform.handled) {
          answer = freeform.answer ?? ''
          turnCards = freeform.cards ?? []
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

        const cartAction = await handleCartAction({ userId, command, cart, c, call, emit, review })
        if (cartAction.kind === 'handled') {
          if (cartAction.answer !== undefined) answer = cartAction.answer
          return
        }
        const revised = cartAction.kind === 'revised' ? cartAction.revised : undefined

        // Weather + time-of-day contextual suggestions (Bonus +30).
        if (
          /\b(?:weather|mausam|barish|rainy|garmi|thandi|right now|for this time|eat now|abhi kya)\b/.test(command) &&
          !/\b(?:order|buy|add)\b/.test(command)
        ) {
          const weatherResult = await handleWeatherSuggestions({ userId, text, cart, c, call, emit })
          answer = weatherResult.answer
          turnCards = weatherResult.cards
          return
        }

        const pickedOption = await handleSuggestionPick({ command, cart, c, call, review })
        if (pickedOption.handled) {
          if (pickedOption.answer !== undefined) answer = pickedOption.answer
          return
        }
        const qty = matchSimpleQty(command)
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
        // A recovery turn refines an existing request. A model receiving only
        // "make it one" cannot reconstruct the original dish or budget.
        const agent = recovery ? null : process.env.GENIE_PROVIDER === 'nvidia' ? constrainedTools(text,emit,nvidiaAction)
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
        const updated = await call('add_to_cart', {
          allow_split:true,
          dish_id: pick.dish_id,
          quantity: q,
          ...caps(request),
          expected_cart_version: cart.cart_version,
        })
        await review(updated.cart_version)
        const reviewed = c.state.pending?.cart
        if (reviewed) answer = deliveryNotice(reviewed) + answer
      })
    } catch (error) {
      if (!(error instanceof Fault)) {
        const err = error as { name?: string; code?: string }
        console.error(JSON.stringify({
          event: 'genie_turn_error',
          error_name: err?.name ?? 'UnknownError',
          pg_code: typeof err?.code === 'string' ? err.code : undefined,
        }))
      }
      const code = error instanceof Fault ? error.code : 'TOOL_FAILURE'
      if (approve) clearPending(c)
      answer =
        explanations[code] ??
        `I could not complete that request (${code.toLowerCase().replaceAll('_', ' ')}). Review your cart before retrying.`
    }

    if (mixed) answer = replyInHinglish(answer)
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
    await streamAnswer(answer, emit, options?.streamDelayMs ?? 0)
    emit({ type: 'state', state: c.state })
    return c.state
  })
}
