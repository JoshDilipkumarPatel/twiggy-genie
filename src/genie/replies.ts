import type { ToolName, Preview, Dish } from '../commerce/schemas.ts'
import type { DishCard, Suggestion } from './state.ts'
import type { Candidate } from './recovery.ts'
import type { Emit } from './parser.ts'

export const fmt = (paiseAmount: number) => '₹' + (paiseAmount / 100).toFixed(2)

export const explanations: Record<string, string> = {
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

export function toolSummary(name: ToolName, result: any): string {
  if (name === 'search_restaurants') return `${result.restaurants.length} eligible restaurants`
  if (name === 'get_menu') return `${result.dishes.length} eligible dishes`
  if (name === 'view_cart' || name === 'add_to_cart') return `${result.items.length} items • ${fmt(result.total_paise)}`
  if (name === 'preview_order') return `Quote ready • ${fmt(result.cart.total_paise)}`
  return `Order status: ${result.status}`
}

export function previewReply(p: Preview, mixed: boolean): string {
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

export function suggestionReply(items: Suggestion[], hasCart: boolean): string {
  const heading = hasCart
    ? 'Here are eligible options (your current cart was left unchanged):\n'
    : 'Here are eligible options (nothing added to your cart yet):\n'
  const lines = items.map((x, idx) => {
    const qty = x.quantity > 1 ? `${x.quantity} × ` : ''
    return `${idx + 1}. ${qty}${x.name} from ${x.restaurant_name} — ${fmt(x.total_paise)} incl. delivery, ~${x.eta_minutes} min`
  })
  return `${heading}${lines.join('\n')}\nReply with an option number (for example, "add option 1" or "order 2") to add it to your cart and review before confirming.`
}

export const GUARDRAIL_ERROR_CODES = new Set([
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

export function sanitizeTraceArgs(args: unknown): Record<string, unknown> | undefined {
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
export async function streamAnswer(text: string, emit: Emit, delayMs = 0) {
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

export function cardsFromTool(name: ToolName, result: unknown): DishCard[] {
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

export function cardsFromSuggestions(items: Suggestion[], lookup: Map<string, { r: Candidate['r']; d: Dish }>): DishCard[] {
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
