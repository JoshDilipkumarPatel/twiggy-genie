import { randomUUID } from 'node:crypto'
import { tokenizeQuery, type Preview, type Cart } from '../commerce/index.ts'
import { Fault } from '../errors.ts'
import { withGenieTools } from '../mcp-client.ts'
import { lockUser } from './lock.ts'
import type { Request } from './parser.ts'
import { load, save, type Conversation } from './state.ts'

export function clearPending(c: Conversation) {
  c.state.pending = null
  c.confirmation = undefined
  c.stale = false
}

export function clearSuggestions(c: Conversation) {
  c.remaining = undefined
  c.recovery = undefined
  c.suggestions = undefined
  c.suggestions_expires_at = undefined
}

export function caps(r: Request) {
  return {
    diet: r.filters.diet,
    exclude_allergens: r.filters.exclude_allergens,
    max_total_inr: r.filters.max_price_inr,
    max_eta_minutes: r.filters.max_eta_minutes,
  }
}

export function relatedSearch(r: Request) {
  if (r.restaurant) return r.filters.query
  const words = tokenizeQuery(r.filters.query)
  if (words.length < 2) return
  // Preserve the requested main ingredient, never silently change the protein.
  return words.find(t => /^(chicken|paneer|mutton|fish|tofu|prawn|egg)$/.test(t))
}

export function setPendingFromPreview(c: Conversation, p: Preview) {
  c.state.pending = {
    id: randomUUID(),
    kind: 'place',
    payment_method: p.payment_method,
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
      c.recovery = undefined
      c.remaining = undefined
      await save(userId, session, c)
      return updated
    })
  })
}
