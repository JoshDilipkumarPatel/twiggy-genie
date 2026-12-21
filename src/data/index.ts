import { readFileSync } from 'node:fs'
import { parse } from 'csv-parse/sync'
import { z } from 'zod'
import { cities, restaurantSchema, dishSchema, intentSchema, type Fixtures } from './schema.ts'

export { cities, type Restaurant, type Dish, type Intent, type Fixtures } from './schema.ts'

export const fixtureRoot = new URL('../../fixtures/synthetic/', import.meta.url)
export const collections = ['restaurants', 'dishes', 'intents'] as const
type Collection = typeof collections[number]
type Format = 'json' | 'csv'
const schemas = { restaurants: restaurantSchema, dishes: dishSchema, intents: intentSchema }
const jsonColumns = new Set(['cuisines', 'allergens', 'ingredients', 'profile', 'turns', 'expected'])
const numbers = new Set(['latitude', 'longitude', 'rating', 'price_inr', 'prep_time_minutes'])

// Preserve strings exactly. Blank fields, "False", quoted numeric JSON values
// and malformed arrays must fail their field schema rather than silently coerce.
function decode(column: string, value: string): unknown {
  if (column === 'is_open' || column === 'available' || column === 'jain_friendly') {
    if (value === 'true') return true
    if (value === 'false') return false
  }
  if (numbers.has(column) && /^-?(0|[1-9]\d*)(\.\d+)?$/.test(value)) return Number(value)
  if (jsonColumns.has(column)) {
    try {
      return JSON.parse(value)
    } catch {
      return value
    }
  }
  return value
}

export function parseCsv(name: Collection, text: string) {
  const fields = Object.keys(schemas[name].shape)
  const rows: string[][] = parse(text, { bom: true })
  const header = rows.shift()
  if (!header || header.length !== fields.length || fields.some(field => !header.includes(field))) {
    throw new Error(name + ': missing, duplicate or unexpected CSV columns')
  }
  return rows.map(row => Object.fromEntries(header.map((key, index) => [key, decode(key, row[index])])))
}

const batch = z.strictObject({
  restaurants: z.array(restaurantSchema).length(120),
  dishes: z.array(dishSchema).length(3000),
  intents: z.array(intentSchema).length(40),
})

function checkIds(ids: string[], name: Collection, issues: string[]) {
  const seen = new Set<string>()
  ids.forEach((id, index) => {
    if (seen.has(id)) issues.push(name + '[' + index + ']: duplicate ID ' + id)
    seen.add(id)
  })
}

export function validateFixtures(input: unknown): Fixtures {
  const result = batch.safeParse(input)
  if (!result.success) {
    throw new Error(result.error.issues.map(issue => issue.path.join('.') + ': ' + issue.message).join('\n'))
  }
  const { restaurants, dishes, intents } = result.data
  const issues: string[] = []
  checkIds(restaurants.map(row => row.restaurant_id), 'restaurants', issues)
  checkIds(dishes.map(row => row.dish_id), 'dishes', issues)
  checkIds(intents.map(row => row.intent_id), 'intents', issues)

  for (const city of Object.keys(cities)) {
    const count = restaurants.filter(row => row.city === city).length
    if (count !== 20) issues.push(city + ': expected 20 restaurants, got ' + count)
  }
  const menus = new Map(restaurants.map(row => [row.restaurant_id, { row, count: 0 }]))
  for (const item of dishes) {
    const menu = menus.get(item.restaurant_id)
    if (!menu) {
      issues.push(item.dish_id + ': unknown restaurant ' + item.restaurant_id)
      continue
    }
    menu.count++
    if (!menu.row.cuisines.includes(item.cuisine)) issues.push(item.dish_id + ': cuisine missing from restaurant')
  }
  for (const [id, menu] of menus) {
    if (menu.count !== 25) issues.push(id + ': expected 25 dishes, got ' + menu.count)
  }
  if (issues.length) throw new Error(issues.join('\n'))
  return result.data
}

export function loadFixtures(format: Format = 'json'): Fixtures {
  const raw: Partial<Record<Collection, unknown>> = {}
  const errors: string[] = []
  for (const name of collections) {
    const file = name + '.' + format
    try {
      const text = readFileSync(new URL(file, fixtureRoot), 'utf8')
      raw[name] = format === 'csv' ? parseCsv(name, text) : JSON.parse(text)
    } catch (err) {
      errors.push(file + ': ' + (err instanceof Error ? err.message : 'failed to read'))
    }
  }
  if (errors.length) throw new Error(errors.join('\n'))
  return validateFixtures(raw)
}
