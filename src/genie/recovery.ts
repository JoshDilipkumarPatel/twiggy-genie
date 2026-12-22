import type { Dish } from '../commerce/schemas.ts'
import { DELIVERY_FEE_PAISE } from '../policy-constants.ts'
import type { Request } from './planner.ts'

export type Candidate = { r: { restaurant_id: string; name: string }; d: Dish }
const diets = ['jain', 'veg', 'eggetarian', 'nonveg'] as const

// Changing the dish is independent of changing the order's constraints.
export function continueRequest(previous: Request, next: Request): Request {
  const a = previous.filters
  const b = next.filters
  const hasTarget = !!(b.query || b.cuisine || next.restaurant || next.meal)
  const filters = { ...b }
  const diet = diets.find(d => d === a.diet || d === b.diet)
  if (diet) filters.diet = diet
  if (a.exclude_allergens) filters.exclude_allergens = [...new Set([...a.exclude_allergens, ...b.exclude_allergens ?? []])]
  if (a.max_price_inr) filters.max_price_inr = Math.min(a.max_price_inr, b.max_price_inr ?? Infinity)
  if (a.max_eta_minutes) filters.max_eta_minutes = Math.min(a.max_eta_minutes, b.max_eta_minutes ?? Infinity)
  if (a.min_rating) filters.min_rating = Math.max(a.min_rating, b.min_rating ?? 0)
  if (a.spice && !b.spice) filters.spice = a.spice
  if (!hasTarget) {
    filters.query = a.query
    filters.cuisine = a.cuisine
  }
  return {
    filters, quantity: next.quantity ?? previous.quantity,
    mode: next.mode,
    restaurant: hasTarget ? next.restaurant : previous.restaurant,
    meal: hasTarget ? next.meal : previous.meal,
  }
}

export type Preference = 'cheaper' | 'faster' | 'best rated'

// Only rank candidates already filtered by commerce. Names are relevance hints,
// never evidence that a recipe is free of a forbidden ingredient.
export function rankAlternatives(options: Candidate[], request: Request, cap: number, preference?: Preference) {
  const terms = (request.filters.query ?? request.restaurant ?? '').toLowerCase().split(/\s+/).filter(Boolean)
  const total = (d: Dish) => d.price_paise * (request.quantity ?? 1) + DELIVERY_FEE_PAISE
  function score({ d, r }: Candidate) {
    const words = (request.restaurant && !request.filters.query ? r.name : d.name).toLowerCase().split(/\s+/)
    const overlap = terms.filter(t => words.includes(t)).length / Math.max(1, terms.length)
    const cuisine = d.cuisine.toLowerCase()
    const affinity = cuisine === request.filters.cuisine?.toLowerCase() || terms.includes(cuisine) ||
      (terms.includes('biryani') && ['north indian','south indian'].includes(cuisine))
    return 4 * overlap + Number(affinity) + d.rating / 5 + (1 - total(d) / cap) + 30 / (30 + d.eta_minutes)
  }
  return options.filter(({ d }) => total(d) <= cap).sort((a,b) => {
    const primary = preference === 'cheaper' ? total(a.d) - total(b.d)
      : preference === 'faster' ? a.d.eta_minutes - b.d.eta_minutes
      : preference === 'best rated' ? b.d.rating - a.d.rating : 0
    return primary || score(b) - score(a) || a.d.dish_id.localeCompare(b.d.dish_id)
  })
}
