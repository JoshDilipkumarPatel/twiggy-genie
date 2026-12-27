import type { PoolClient } from 'pg'
import { correctedDish, correctedRestaurant } from '../dish-search.ts'
import { transliterateDevanagari } from '../shared/devanagari.ts'
import { city } from '../shared/city.ts'
import type { Restaurant } from '../data/schema.ts'
import { Fault } from '../errors.ts'
import { DELIVERY_FEE_PAISE, dishImpliesFishAllergen, normalizeAllergens, paise } from '../policy.ts'
import type { Diagnosis, Dish, Filters } from './schemas.ts'

type Diet = 'jain' | 'veg' | 'eggetarian' | 'nonveg'
export type Profile = {
  user_id: string
  city: string
  address: string
  latitude: number
  longitude: number
  diet: Diet
  allergens: string[]
  budget_paise: number
  policy_version: number
}
export type Limits = {
  max_total_paise: number | null
  max_eta_minutes: number | null
  diet: Diet | null
  exclude_allergens: string[]
}
export type State = Limits & { cart_version: number, kitchen_note?: string | null }
type Row = Omit<Dish, 'eta_minutes' | 'price_inr' | 'total_paise' | 'total_inr'> &
  Pick<Restaurant, 'restaurant_id' | 'latitude' | 'longitude' | 'is_open' | 'cuisines'> & {
    city: Restaurant['city'] | 'Delhi'
    restaurant_name: string
    restaurant_rating: number
    available: boolean
  }

export const deliveryFee = DELIVERY_FEE_PAISE // Synthetic flat delivery fee in paise
import { DIET_RANK as rank } from '../policy-constants.ts'

function lower(a?: number | null, b?: number | null) {
  if (a == null || b == null) return a ?? b ?? null
  return Math.min(a, b)
}

export function resolveSpice(input: Filters): 'mild' | 'medium' | 'hot' | undefined {
  const fromSpice = input.spice === 'spicy' ? 'hot' : input.spice
  let fromLevel: 'mild' | 'medium' | 'hot' | undefined
  if (input.spice_level !== undefined) {
    if (typeof input.spice_level === 'number') {
      fromLevel = input.spice_level <= 1 ? 'mild' : input.spice_level <= 3 ? 'medium' : 'hot'
    } else {
      fromLevel = input.spice_level === 'spicy' ? 'hot' : input.spice_level
    }
  }
  if (fromSpice && fromLevel && fromSpice !== fromLevel) throw new Fault('CONFLICTING_CAPS')
  return fromSpice ?? fromLevel
}

export function narrow(limits: Limits, input: Filters, price?: number, alias?: number): Limits {
  if (price !== undefined && alias !== undefined && price !== alias) throw new Fault('CONFLICTING_CAPS')
  if (input.max_eta_minutes !== undefined && input.max_eta !== undefined && input.max_eta_minutes !== input.max_eta) {
    throw new Fault('CONFLICTING_CAPS')
  }
  const cap = price ?? alias
  const etaCap = input.max_eta_minutes ?? input.max_eta
  let diet: Diet | undefined =
    input.diet === 'non-veg' || input.diet === 'non_veg'
      ? 'nonveg'
      : input.diet === 'vegetarian'
        ? 'veg'
        : input.diet === 'egg'
          ? 'eggetarian'
          : input.diet
  if (input.veg === true && (!diet || rank.veg < rank[diet])) diet = 'veg'
  return {
    max_total_paise: lower(limits.max_total_paise, cap === undefined ? null : paise(cap)),
    max_eta_minutes: lower(limits.max_eta_minutes, etaCap),
    exclude_allergens: normalizeAllergens([...limits.exclude_allergens, ...(input.exclude_allergens ?? [])]),
    diet: diet && (!limits.diet || rank[diet] < rank[limits.diet]) ? diet : limits.diet,
  }
}

export function budget(profile: Profile, limits: Limits) {
  return Math.min(profile.budget_paise, limits.max_total_paise ?? Infinity)
}

function distanceKm(a: Profile, b: Row) {
  const rad = Math.PI / 180
  const h =
    Math.sin(((b.latitude - a.latitude) * rad) / 2) ** 2 +
    Math.cos(a.latitude * rad) *
    Math.cos(b.latitude * rad) *
    Math.sin(((b.longitude - a.longitude) * rad) / 2) ** 2
  return 2 * 6371 * Math.asin(Math.sqrt(Math.min(1, h)))
}

// Never fetch the untrusted descriptions. Lock the catalog only for mutating cart/checkout checks,
// so that a concurrent price, availability or safety edit cannot race checkout.
const catalog = `
  SELECT r.restaurant_id, r.name restaurant_name, r.city, r.is_open, r.cuisines,
         r.rating restaurant_rating, r.latitude, r.longitude,
         d.dish_id, d.name, d.cuisine, d.price_paise, d.diet, d.jain_friendly, d.allergens,
         d.spice_level, d.spice_score, d.prep_time_minutes, d.rating, d.available
    FROM restaurants r JOIN dishes d USING (restaurant_id)`

export async function lockedRows(client: PoolClient, ids: string[]) {
  if (!ids.length) return []
  const { rows } = await client.query<Row>(
    catalog + ' WHERE d.dish_id = ANY($1::text[]) ORDER BY d.dish_id FOR SHARE OF r, d',
    [ids]
  )
  if (rows.length !== ids.length) throw new Fault('DISH_NOT_FOUND', 404)
  return rows
}

export async function readRows(client: Pick<PoolClient, 'query'>, ids: string[]) {
  if (!ids.length) return []
  const { rows } = await client.query<Row>(
    catalog + ' WHERE d.dish_id = ANY($1::text[]) ORDER BY d.dish_id',
    [ids]
  )
  if (rows.length !== ids.length) throw new Fault('DISH_NOT_FOUND', 404)
  return rows
}

// One policy applies to discovery, every mutation, preview and final placement.
export function inspect(profile: Profile, limits: Limits, row: Row) {
  const distance = distanceKm(profile, row)
  const eta = row.prep_time_minutes + Math.ceil((distance * 60) / 24)
  const total = row.price_paise + deliveryFee
  const dish: Dish = {
    dish_id: row.dish_id,
    name: row.name,
    cuisine: row.cuisine,
    rating: row.rating,
    diet: row.diet,
    jain_friendly: row.jain_friendly,
    allergens: row.allergens,
    spice_level: row.spice_level,
    spice_score: row.spice_score,
    price_paise: row.price_paise,
    price_inr: row.price_paise / 100,
    prep_time_minutes: row.prep_time_minutes,
    eta_minutes: eta,
    total_paise: total,
    total_inr: total / 100,
  }
  const issues: string[] = []
  if (row.city !== profile.city) issues.push('OUTSIDE_CITY')
  if (!row.is_open) issues.push('RESTAURANT_CLOSED')
  if (!row.available) issues.push('DISH_UNAVAILABLE')
  const required = Math.min(rank[profile.diet], rank[limits.diet ?? 'nonveg'])
  const actual = row.jain_friendly && row.diet === 'veg' ? rank.jain : rank[row.diet]
  if (!(actual <= required)) issues.push('DIET_CONFLICT')
  const forbidden = new Set([...profile.allergens, ...limits.exclude_allergens])
  // Official catalog tags wheat-based dishes solely as 'gluten' and omits 'fish' tags on Fish Fry rows.
  if (forbidden.has('wheat')) forbidden.add('gluten')
  if (forbidden.has('gluten')) forbidden.add('wheat')
  if (forbidden.size && !row.allergens) issues.push('ALLERGEN_UNKNOWN')
  if (row.allergens?.some(code => forbidden.has(code)) || (forbidden.has('fish') && dishImpliesFishAllergen(row.name))) {
    issues.push('ALLERGEN_CONFLICT')
  }
  if (limits.max_eta_minutes && eta > limits.max_eta_minutes) issues.push('ETA_EXCEEDED')
  if (total > budget(profile, limits)) issues.push('BUDGET_EXCEEDED')
  return { dish, distance, issues }
}

export function tokenizeQuery(query?: string): string[] {
  if (!query) return []
  return query
    .toLowerCase()
    .split(/\s+/)
    .map(t => t.trim())
    .filter(Boolean)
}

// Tokenized query matching without false cross-matching between dish names and unrelated restaurant names.
// Returns 'dish' when all tokens match dish+cuisine metadata, 'restaurant' when all tokens match
// restaurant_name (for search_restaurants only, never for get_menu where restaurant_id is already fixed),
// or null when unmatched.
export function tokenMatchKind(
  row: { name: string; cuisine: string; cuisines: string[]; restaurant_name: string },
  tokens: string[],
  allowRestaurantName: boolean
): 'dish' | 'restaurant' | null {
  if (!tokens.length) return 'dish'
  const dishAndCuisine = [row.name, row.cuisine, ...row.cuisines].join(' ').toLowerCase()
  if (tokens.every(token => dishAndCuisine.includes(token))) return 'dish'
  if (allowRestaurantName) {
    const restaurant = row.restaurant_name.toLowerCase()
    if (tokens.every(token => restaurant.includes(token))) return 'restaurant'
  }
  return null
}

// Only the aggregate price floor can exceed the cap. All returned dishes
// still pass inspect(), the normal search filters and the group budget.
function matchesExactDishName(rowName: string, targetName: string): boolean {
  const lowered = targetName.toLowerCase()
  return [rowName, rowName.replace(/(\s*\([^()]*\))+$/, '')].some(name => name.toLowerCase() === lowered)
}

function diagnose(rows: Row[], profile: Profile, limits: Limits, input: Filters,
  target: NonNullable<Filters['diagnose']>, cap: number): Diagnosis {
  const branch = target.restaurant?.toLowerCase()
  const tokens = tokenizeQuery(target.query)
  const wantedSpice = resolveSpice(input)
  const targetCuisine = target.cuisine?.toLowerCase().replace(/[_-]+/g, ' ')
  const exactDishTarget = input.dish_name && target.query?.toLowerCase() === input.dish_name.toLowerCase()
    ? input.dish_name
    : undefined
  let foundRestaurant = false, foundDish = false, open = false, compatible = false, etaBlocked = false
  let cityPrice = Infinity, targetPrice = Infinity
  for (const row of rows) {
    const name = row.restaurant_name.toLowerCase()
    const atBranch = !branch || (/\d$/.test(branch) ? name === branch : name.includes(branch))
    if (atBranch) foundRestaurant = true
    const dishMatches = exactDishTarget
      ? matchesExactDishName(row.name, exactDishTarget)
      : tokenMatchKind(row, tokens, false) === 'dish'
    const cuisineMatches = !targetCuisine ||
      [row.cuisine, ...row.cuisines].some(c => c.toLowerCase().replace(/[_-]+/g, ' ').includes(targetCuisine))
    const matches = atBranch && cuisineMatches && dishMatches
    if (matches) foundDish = true
    if (!row.is_open || !row.available) continue
    if (matches) open = true
    const { issues } = inspect(profile, limits, row)
    if (issues.some(issue => issue.startsWith('ALLERGEN_') || issue === 'DIET_CONFLICT')) continue
    if (matches) compatible = true
    if (issues.some(issue => issue === 'ETA_EXCEEDED')) {
      if (matches) etaBlocked = true
      continue
    }
    if (issues.some(issue => issue !== 'BUDGET_EXCEEDED') ||
        (wantedSpice && wantedSpice !== row.spice_level) || row.restaurant_rating < (input.min_rating ?? 0)) continue
    cityPrice = Math.min(cityPrice, row.price_paise)
    if (matches) targetPrice = Math.min(targetPrice, row.price_paise)
  }
  const price = Number.isFinite(targetPrice) ? targetPrice : cityPrice
  const total = price * target.quantity + deliveryFee
  const unitTooExpensive = price + deliveryFee > cap
  return {
    reason: !foundRestaurant && branch ? 'missing_restaurant' : !foundDish ? 'missing_dish'
      : !open ? 'closed' : !compatible ? 'diet_or_allergens'
      : !Number.isFinite(targetPrice) ? (etaBlocked ? 'eta' : 'other_filters')
      : unitTooExpensive || total > cap ? 'budget' : 'available',
    price_scope: Number.isFinite(targetPrice) ? 'target' : 'city',
    minimum_total_paise: Number.isFinite(total) ? total : null,
    affordable_quantity: unitTooExpensive ? 0 : Math.max(0, Math.min(20, Math.floor((cap - deliveryFee) / price))),
  }
}

export async function discover(
  client: Pick<PoolClient, 'query'>,
  profile: Profile,
  state: Limits,
  input: Filters,
  restaurantId?: string,
  fullMenus = false
) {
  if (input.city && city.parse(input.city) !== profile.city) throw new Fault('OUTSIDE_CITY')
  const limits = narrow(state, input, input.max_price, input.max_price_inr)
  const target = input.diagnose
  const unitLimit = budget(profile, limits) - deliveryFee
  const cap = target ? Math.min(budget(profile, state), paise(target.max_total_inr)) : budget(profile, limits)
  const maxDishPaise = Math.min(unitLimit, Math.floor((cap - deliveryFee) / (target?.quantity ?? 1)))

  // Push city, open, restaurant, and coarse price predicates into SQL (for get_menu keep restaurant lookup intact for 404/CLOSED errors).
  const sql = restaurantId
    ? catalog + ' WHERE r.city = $1 AND r.restaurant_id = $2 ORDER BY d.dish_id'
    : target ? catalog + ' WHERE r.city = $1 ORDER BY d.dish_id'
    : catalog +
    ` WHERE r.city = $1 AND r.is_open = true AND d.available = true AND d.price_paise <= $2
        ORDER BY d.dish_id`
  const params = restaurantId ? [profile.city, restaurantId] : target ? [profile.city] : [profile.city, Math.max(0, maxDishPaise)]
  const { rows } = await client.query<Row>(sql, params)

  if (restaurantId && !rows.length) {
    const exists = await client.query('SELECT 1 FROM restaurants WHERE restaurant_id = $1', [restaurantId])
    throw new Fault(exists.rowCount ? 'OUTSIDE_CITY' : 'RESTAURANT_NOT_FOUND', exists.rowCount ? 400 : 404)
  }
  if (restaurantId && !rows[0].is_open) throw new Fault('RESTAURANT_CLOSED')

  const groups = new Map<
    string,
    {
      restaurant_id: string
      name: string
      city: string
      rating: number
      cuisines: string[]
      distance_km: number
      eta_minutes: number
      dishes: Dish[]
      dishMatch: boolean
    }
  >()
  const rawQuery = input.query ? transliterateDevanagari(input.query) : input.query
  let tokens = tokenizeQuery(rawQuery)
  const cuisine = input.cuisine?.toLowerCase().replace(/[_-]+/g, ' ')
  const wantedSpice = resolveSpice(input)

  const filtered=rows.filter(row=>
    (!target || row.price_paise<=maxDishPaise) &&
    (!input.min_rating || row.restaurant_rating>=input.min_rating) &&
    (!wantedSpice || row.spice_level===wantedSpice) &&
    (!cuisine || [row.cuisine,...row.cuisines].some(c=>c.toLowerCase().replace(/[_-]+/g,' ').includes(cuisine))) &&
    (!input.dish_name || matchesExactDishName(row.name,input.dish_name)))

  // Compute eligibility once per filtered row so fuzzy fallback never re-inspects or leaks unsafe options.
  const inspected = new Map<string, ReturnType<typeof inspect>>()
  for (const row of filtered) inspected.set(row.dish_id, inspect(profile, limits, row))
  const eligible = filtered.filter(row => !inspected.get(row.dish_id)!.issues.length)

  // Fuzzy search is discovery only. Keep exact dish IDs and diagnostics deterministic.
  let correction: string | undefined
  let restaurant_correction: string | undefined
  if (rawQuery && !target && !input.dish_name &&
      !eligible.some(row => tokenMatchKind(row, tokens, !restaurantId))) {
    correction = correctedDish(rawQuery, eligible.map(row => row.name))
    if (correction) {
      tokens = tokenizeQuery(correction)
    } else if (!restaurantId) {
      restaurant_correction = correctedRestaurant(rawQuery, eligible.map(row => row.restaurant_name))
    }
  }
  const correctionLower = correction?.toLowerCase()
  for (const row of eligible) {
    if (correctionLower && !row.name.replace(/(\s*\([^()]*\))+$/, '').toLowerCase().includes(correctionLower) &&
        !row.name.toLowerCase().includes(correctionLower)) continue
    const matchKind = tokenMatchKind(row, tokens, !restaurantId)
    if (!matchKind) continue
    const { dish, distance } = inspected.get(row.dish_id)!
    const group = groups.get(row.restaurant_id) ?? {
      restaurant_id: row.restaurant_id,
      name: row.restaurant_name,
      city: row.city,
      rating: row.restaurant_rating,
      cuisines: row.cuisines,
      distance_km: Math.round(distance * 100) / 100,
      eta_minutes: dish.eta_minutes,
      dishes: [] as Dish[],
      dishMatch: false,
    }
    if (matchKind === 'dish') group.dishMatch = true
    group.dishes.push(dish)
    group.eta_minutes = Math.min(group.eta_minutes, dish.eta_minutes)
    groups.set(row.restaurant_id, group)
  }

  const cursor = input.cursor ?? 0
  const end = cursor + Math.min(input.limit ?? (restaurantId ? 25 : 5), 25)
  const hits = [...groups.values()]
  for (const hit of hits) {
    hit.dishes.sort(
      (a, b) =>
        (input.sort_by === 'price' ? a.price_paise - b.price_paise : input.sort_by === 'rating' ? b.rating - a.rating : 0) ||
        a.eta_minutes - b.eta_minutes ||
        b.rating - a.rating ||
        a.total_paise - b.total_paise ||
        a.dish_id.localeCompare(b.dish_id)
    )
    if (!restaurantId && !fullMenus) hit.dishes = hit.dishes.slice(0, 3)
  }
  if (restaurantId) {
    const dishes = hits[0]?.dishes ?? []
    return {
      restaurant_id: restaurantId,
      name: rows[0].restaurant_name,
      ...(correction && { correction }),
      dishes: dishes.slice(cursor, end),
      next_cursor: end < dishes.length ? end : null,
    }
  }
  hits.sort(
    (a, b) =>
      Number(b.dishMatch) - Number(a.dishMatch) ||
      (input.sort_by === 'price'
        ? a.dishes[0].total_paise - b.dishes[0].total_paise
        : input.sort_by === 'rating'
          ? b.rating - a.rating || b.dishes[0].rating - a.dishes[0].rating
          : a.eta_minutes - b.eta_minutes) ||
      a.eta_minutes - b.eta_minutes ||
      b.rating - a.rating ||
      a.dishes[0].total_paise - b.dishes[0].total_paise ||
      a.restaurant_id.localeCompare(b.restaurant_id)
  )
  return {
    ...(correction && { correction }),
    ...(restaurant_correction && { restaurant_correction }),
    ...(target && { diagnosis: diagnose(rows, profile, limits, input, target, cap) }),
    restaurants: hits.slice(cursor, end).map(({ dishMatch: _m, ...rest }) => rest),
    next_cursor: end < hits.length ? end : null,
  }
}
