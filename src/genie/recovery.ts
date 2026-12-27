import type { Diagnosis, Dish } from '../commerce/schemas.ts'
import { ALLERGEN_LABELS, DELIVERY_FEE_PAISE } from '../policy-constants.ts'
import type { Request } from './parser.ts'
import type { ProfileSummary } from './state.ts'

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

// Numbered branches must match the whole number. A different branch is an
// alternative, even if it begins with the requested restaurant's name.
export function matchesBranch(name: string, requested: string) {
  const normalized = name.toLowerCase()
  return /\d$/.test(requested) ? normalized === requested : normalized.includes(requested)
}

// Number and first meaningful word are independent clues, never aliases.
export function similarBranch(requested: string, name: string) {
  const words = requested.toLowerCase().split(/\s+/)
  const branch = words.find(w => /^\d+$/.test(w))
  const keyword = words.find(w => /^[a-z]{3,}$/.test(w))
  const actual = name.toLowerCase().split(/\s+/)
  return !!((branch && actual.at(-1) === branch) || (keyword && actual.includes(keyword)))
}

const money = (paise: number) => '₹' + (paise / 100).toFixed(2)

export function explainMiss(request: Request, profile: ProfileSummary, cap: number, info?: Diagnosis) {
  const { filters, restaurant } = request
  const quantity = request.quantity ?? 1
  const target = filters.query ?? filters.cuisine ?? request.meal ?? 'your request'
  const where = restaurant ? ' at “' + restaurant + '”' : ''
  const city = profile.city
  const excluded = [...new Set([...profile.allergens, ...filters.exclude_allergens ?? []])]
  const subject = '“' + target + '”' + where
  const reasons = {
    missing_restaurant: 'I could not find “' + restaurant + '” in the ' + city + ' restaurant list.',
    missing_dish: 'I could not find ' + subject + ' on the menus in ' + city + '.',
    closed: subject + ' is currently unavailable in ' + city + ' because the kitchen is closed or the dish is off the menu.',
    diet_or_allergens: 'I could not find a ' + city + ' option for ' + subject + ' that meets your diet and allergen limits.',
    eta: 'I could not find ' + subject + ' in ' + city + ' within your delivery time limit.',
    other_filters: 'I could not find ' + subject + ' in ' + city + ' within your rating or spice limits.',
    budget: 'I could not find ' + subject + ' in ' + city + ' within your budget.',
    available: 'I could not find a matching dish for ' + subject + ' in ' + city + '.',
  }
  const parts = [reasons[info?.reason ?? 'available'], 'Your limit is ' + money(cap) + ' including delivery.']
  if (excluded.length) parts.push('I kept your exclusions for ' + excluded.map(a => ALLERGEN_LABELS[a] ?? a).join(', ').toLowerCase() + '.')
  const overBudget = info?.minimum_total_paise != null && info.minimum_total_paise > cap
  if (quantity > 1 && overBudget) {
    parts.push('For ' + quantity + ' portions, that leaves ' +
      money(Math.max(0, Math.floor((cap - DELIVERY_FEE_PAISE) / quantity))) + ' per portion after delivery.')
  }
  if (overBudget && info?.minimum_total_paise) {
    const scope = info.price_scope === 'target' ? 'Matching dishes' : 'Other dishes meeting your filters'
    const group = quantity === 1 ? '' : ' for ' + quantity + ' portions'
    parts.push(scope + ' start at ' + money(info.minimum_total_paise) + ' delivered' + group + '.')
    if (info.affordable_quantity) parts.push('At that price your budget covers up to ' + info.affordable_quantity +
      (info.affordable_quantity === 1 ? ' portion.' : ' portions.'))
  }
  const question = overBudget
    ? quantity > 1 && info?.affordable_quantity
      ? 'Would you like fewer portions or to revise your budget?'
      : 'Would you like to start over with a different budget or stop here?'
    : restaurant ? 'Which other restaurant should I check?'
    : quantity > 1 ? 'Which dish or quantity should I check instead?'
    : 'Which other dish should I look for within that limit?'
  return { reason: parts.join(' '), question }
}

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
    const primary = preference === 'cheaper' ? total(a.d) - total(b.d) || a.d.eta_minutes - b.d.eta_minutes
      : preference === 'faster' ? a.d.eta_minutes - b.d.eta_minutes
      : preference === 'best rated' ? b.d.rating - a.d.rating : 0
    return primary || score(b) - score(a) || a.d.dish_id.localeCompare(b.d.dish_id)
  })
}
