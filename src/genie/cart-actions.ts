import type { Cart, Dish } from '../commerce/schemas.ts'
import { Fault } from '../errors.ts'
import type { CallTool } from '../mcp-client.ts'
import { DELIVERY_FEE_PAISE } from '../policy-constants.ts'
import { spokenDish } from './meal-list.ts'
import { count, mealTier, plan, type Emit, type Request } from './planner.ts'
import { fmt } from './replies.ts'
import { usual, type Conversation, type Suggestion } from './state.ts'
import { caps, clearSuggestions } from './suggestions.ts'

const QTY_WORD = 'one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|\\d+'
const QTY_RE = new RegExp(`^(?:yes\\s*,?\\s*but\\s+)?(?:actually\\s+)?(?:make it|change (?:it |quantity )?to|set(?: it)? to)\\s+(${QTY_WORD})$`)
const NAMED_QTY_RE = new RegExp(`^(?:yes\\s*,?\\s*but\\s+)?(?:actually\\s+)?(?:please\\s+)?(?:make (?:the )?|change (?:the )?)(.+?) (?:to )?(${QTY_WORD})$`)

const ordinalIndex: Record<string, number> = {
  '1': 0, one: 0, first: 0,
  '2': 1, two: 1, second: 1,
  '3': 2, three: 2, third: 2,
  '4': 3, four: 3, fourth: 3,
  '5': 4, five: 4, fifth: 4,
  '6': 5, six: 5, sixth: 5,
}

export function matchSimpleQty(command: string) {
  return QTY_RE.exec(command)
}

export type CartActionOutcome =
  | { kind: 'handled'; answer?: string; reviewed?: boolean }
  | { kind: 'revised'; revised: Request }
  | { kind: 'unhandled' }

export async function handleCartAction(opts: {
  userId: string
  command: string
  cart: Cart
  c: Conversation
  call: CallTool
  emit: Emit
  review: (expectedCartVersion?: number) => Promise<void>
}): Promise<CartActionOutcome> {
  const { userId, command, cart, c, call, emit, review } = opts
  const recovery = c.recovery

  if (/^(?:clear|empty)\s+(?:my\s+|the\s+)?cart$/.test(command)) {
    clearSuggestions(c)
    await call('add_to_cart', { operation: 'clear', expected_cart_version: cart.cart_version })
    return { kind: 'handled', answer: 'Your cart is now empty. What would you like to order?' }
  }

  const removeMatch = /^(?:yes\s*,?\s*but\s+)?(?:remove|delete|drop)\s+(?:the\s+)?(.+)$/.exec(command)
  if (removeMatch) {
    clearSuggestions(c)
    const target = spokenDish(removeMatch[1].replace(/\s+from\s+(?:my\s+|the\s+)?cart$/, '').trim())
    const matches = cart.items.filter(d => d.name.toLowerCase().includes(target))
    if (matches.length !== 1) {
      return {
        kind: 'handled',
        answer: cart.items.length ? 'Which cart item should I remove?' : 'Your cart is already empty.',
      }
    }
    const updated = await call('add_to_cart', {
      operation: 'remove',
      dish_id: matches[0].dish_id,
      expected_cart_version: cart.cart_version,
    })
    if (updated.items.length) {
      await review(updated.cart_version)
      return { kind: 'handled', reviewed: true }
    }
    return { kind: 'handled', answer: `Removed ${matches[0].name}. Your cart is now empty.` }
  }

  const qty = QTY_RE.exec(command)
  const namedQty = NAMED_QTY_RE.exec(command)
  const relativeQty = command === 'double it' || command === 'add one more'
  if ((qty || namedQty || relativeQty) && !recovery) {
    clearSuggestions(c)
    const matching = qty || relativeQty
      ? cart.items
      : cart.items.filter(d => d.name.toLowerCase().includes(spokenDish(namedQty![1])))
    if (matching.length !== 1) {
      return { kind: 'handled', answer: 'Which dish would you like to change the quantity of?' }
    }
    const line = matching[0]
    const newQty = command === 'double it'
      ? line.quantity * 2
      : command === 'add one more'
        ? line.quantity + 1
        : count(qty ? qty[1] : namedQty![2])
    if (newQty > 20) throw new Fault('QUANTITY_LIMIT')
    const updated = await call('add_to_cart', {
      dish_id: line.dish_id,
      quantity: newQty,
      operation: 'set',
      expected_cart_version: cart.cart_version,
    })
    await review(updated.cart_version)
    return { kind: 'handled', reviewed: true }
  }

  const budgetEdit = recovery && /^(?:change|raise|increase|lower|reduce|revise|update|set) (?:my |the )?budget\b(?: to)?\s*(.*)$/.exec(command)
  if (budgetEdit) {
    const previous = Math.min(cart.max_total, recovery.request.filters.max_price_inr ?? Infinity)
    const amount = /^₹?\s*(\d+(?:\.\d{1,2})?)$/.exec(budgetEdit[1])
    if (!amount || !Number(amount[1]) || Number(amount[1]) > previous) {
      return {
        kind: 'handled',
        answer: 'I kept your current limit of ' + fmt(Math.round(previous * 100)) + '. To raise your profile budget, edit your profile. To change a request limit, say “start over” and give me a new request.',
      }
    }
    return { kind: 'revised', revised: { filters: { max_price_inr: Number(amount[1]) }, mode: 'suggest' } }
  }

  const swap = /^(?:yes\s*,?\s*but\s+)?(?:(?:please|can you|could you|actually)\s+)?(?:swap|replace|change)\s+(?:the\s+)?(.+?)\s+(?:for|with|to)\s+(.+)$/.exec(command)
  if (swap) {
    clearSuggestions(c)
    const rawTarget = spokenDish(swap[1].trim())
    const targetLines =
      ['it', 'that', 'this'].includes(rawTarget) && cart.items.length === 1
        ? [cart.items[0]]
        : ['first', 'first one'].includes(rawTarget) && cart.items.length >= 1
          ? [cart.items[0]]
          : cart.items.filter(d => d.name.toLowerCase().includes(rawTarget))
    if (targetLines.length !== 1) {
      return { kind: 'handled', answer: 'Which cart item should I replace?' }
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
      return {
        kind: 'handled',
        answer: 'No eligible replacement at this restaurant fits your limits, so I kept your current cart unchanged. Say “review cart” to proceed or name another dish.',
      }
    }
    const updated = await call('add_to_cart', {
      operation: 'swap',
      allow_split: Boolean(cart.deliveries),
      dish_id: pick.dish_id,
      replace_dish_id: oldLine.dish_id,
      quantity: swapQty,
      ...caps(desired),
      expected_cart_version: cart.cart_version,
    })
    await review(updated.cart_version)
    return { kind: 'handled', reviewed: true }
  }

  const usualMatch = /^(?:please )?(?:order |get me |give me |reorder )?(?:my usual|the usual|usual|same as last time|my last order)(?: from ([a-z0-9 &'-]+))?$/.exec(command)
  if (usualMatch) {
    clearSuggestions(c)
    const found = await usual(userId, usualMatch[1])
    if (!found) {
      return {
        kind: 'handled',
        answer: usualMatch[1]
          ? `No eligible usual saved from ${usualMatch[1]} yet. What would you like instead?`
          : 'No eligible usual saved yet. What would you like?',
      }
    }
    const menu = await call('get_menu', { restaurant_id: found.restaurant_id, limit: 25 })
    if (!menu.dishes.some(d => d.dish_id === found.dish_id)) {
      return {
        kind: 'handled',
        answer: `Your usual (${found.dish_name} from ${found.restaurant_name}) is not eligible now. What would you like instead?`,
      }
    }
    const updated = await call('add_to_cart', {
      allow_split: true,
      dish_id: found.dish_id,
      quantity: found.quantity,
      expected_cart_version: cart.cart_version,
    })
    await review(updated.cart_version)
    return { kind: 'handled', reviewed: true }
  }

  return { kind: 'unhandled' }
}

export async function handleSuggestionPick(opts: {
  command: string
  cart: Cart
  c: Conversation
  call: CallTool
  review: (expectedCartVersion?: number) => Promise<void>
}): Promise<{ handled: boolean; answer?: string }> {
  const { command, cart, c, call, review } = opts
  const recovery = c.recovery
  if (c.suggestions?.length) {
    const pickIdx = /^(?:(?:please\s+)?(?:add|order|pick|select|choose|get|ill take|i want|go with)\s+)?(?:the\s+)?(?:option|choice|number|#)?\s*(1|2|3|4|5|6|one|two|three|four|five|six|first|second|third|fourth|fifth|sixth)(?:\s+one)?(?:\s+(?:please|to my cart|to cart))?$/.exec(command)
    const namedPick = !pickIdx
      ? /^(?:please\s+)?(?:add|order|pick|select|choose|get|ill take|i want|go with)\s+(?:the\s+)?(.+?)(?:\s+(?:please|to my cart|to cart))?$/.exec(command)
      : null
    let chosen: Suggestion | undefined
    if (pickIdx) {
      const idx = ordinalIndex[pickIdx[1]]
      if (idx >= c.suggestions.length) {
        return { handled: true, answer: `Please pick one of the listed options (1–${c.suggestions.length}).` }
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
      const covered = cart.deliveries?.some(d => d.restaurant_id === chosen.restaurant_id) ?? (cart.restaurant_id === chosen.restaurant_id)
      const limit = 100 * Math.min(cart.max_total, chosen.caps.max_total_inr ?? Infinity)
      if (choice && cart.items.length && cart.total_paise + choice.price_paise * chosen.quantity + (covered ? 0 : DELIVERY_FEE_PAISE) > Math.round(limit)) {
        return {
          handled: true,
          answer: 'That would exceed your limit including delivery. Nothing changed. Would you like to clear your current cart and start over?',
        }
      }
      if (!choice) {
        clearSuggestions(c)
        return {
          handled: true,
          answer: 'That option is no longer eligible under your current limits. Ask me for fresh suggestions.',
        }
      }
      const updated = await call('add_to_cart', {
        dish_id: chosen.dish_id,
        allow_split: true,
        quantity: chosen.quantity,
        ...chosen.caps,
        expected_cart_version: cart.cart_version,
      })
      clearSuggestions(c)
      await review(updated.cart_version)
      return { handled: true }
    }
  }

  if (/^(?:(?:add|order|pick|choose) )?(?:option|choice|number) \w+$/.test(command)) {
    return {
      handled: true,
      answer: c.suggestions?.length
        ? 'Which of the listed options would you like?'
        : 'Those choices are no longer active. Which dish should I check?',
    }
  }
  return { handled: false }
}
