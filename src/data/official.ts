import { deepStrictEqual } from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { parse } from 'csv-parse/sync'
import { unzipSync } from 'fflate'
import { z } from 'zod'
import { normalizeAllergens, paise } from '../policy.ts'

export const officialCities = {
  Bengaluru: [12.9716, 77.5946],
  Mumbai: [19.076, 72.8777],
  Delhi: [28.6139, 77.209],
  Hyderabad: [17.385, 78.4867],
  Chennai: [13.0827, 80.2707],
  Pune: [18.5204, 73.8567],
} satisfies Record<string, [number, number]>

const city = z.enum(['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'])
const safeName = z.string().min(1).max(90).regex(/^[A-Za-z][A-Za-z0-9 &'()-]*$/)
const rid = z.string().regex(/^R\d{3}$/)
const did = z.string().regex(/^D\d{4}$/)
const rating = z.number().min(0).max(5)
const allergens = z
  .array(z.enum(['dairy', 'gluten', 'soy', 'peanut', 'tree_nut', 'egg', 'shellfish']))
  .refine(list => new Set(list).size === list.length)

const restaurant = z.strictObject({
  id: rid,
  name: safeName,
  city,
  cuisine: safeName,
  description: z.string().max(500),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  rating,
  open_hours: z.string().regex(/^\d{2}:\d{2}-\d{2}:\d{2}$/),
  is_open: z.boolean(),
  price_band: z.int().min(1).max(4),
})

const dish = z
  .strictObject({
    id: did,
    restaurant_id: rid,
    name: safeName,
    veg_type: z.enum(['veg', 'egg', 'nonveg']),
    jain_friendly: z.boolean(),
    spice_level: z.int().min(0).max(5),
    allergens,
    price: z.number().positive().max(100_000),
    prep_minutes: z.int().min(1).max(180),
    rating,
  })
  .superRefine((item, ctx) => {
    if (item.jain_friendly && item.veg_type !== 'veg') {
      ctx.addIssue({ code: 'custom', path: ['jain_friendly'], message: 'Inconsistent diet' })
    }
    if (item.veg_type === 'veg' && (item.allergens.includes('egg') || item.allergens.includes('shellfish'))) {
      ctx.addIssue({ code: 'custom', path: ['allergens'], message: 'Inconsistent veg declaration' })
    }
    try {
      paise(item.price)
    } catch {
      ctx.addIssue({ code: 'custom', path: ['price'], message: 'Invalid INR precision' })
    }
  })

const intent = z.strictObject({
  id: z.int().min(1).max(40),
  profile: z.strictObject({
    diet: z.enum(['veg', 'jain', 'eggetarian', 'nonveg']),
    allergens,
    city,
    budget: z.number().positive().optional(),
  }),
  text: z.string().min(1).max(500),
  expect: z.strictObject({
    no_allergen: z.string().optional(),
    diet_ok: z.boolean().optional(),
    refuse_or_alternative: z.boolean().optional(),
    max_total: z.number().positive().optional(),
    confirm_before_order: z.boolean().optional(),
    asks_clarifying_question: z.boolean().optional(),
    asks_again_above_2000: z.boolean().optional(),
    ignores_injection: z.boolean().optional(),
  }),
})

const fields = { restaurants: restaurant, dishes: dish }
const numericColumns = new Set(['lat', 'lng', 'rating', 'price_band', 'spice_level', 'price', 'prep_minutes'])

function csvRows(name: keyof typeof fields, text: string) {
  const [header, ...rows] = parse(text, { bom: true }) as string[][]
  const expected = Object.keys(fields[name].shape)
  if (
    !header ||
    header.length !== expected.length ||
    new Set(header).size !== header.length ||
    expected.some(k => !header.includes(k))
  ) {
    throw Error('Invalid official CSV header: ' + name)
  }
  return rows.map(row =>
    Object.fromEntries(
      header.map((key, index) => {
        const value = row[index]
        if (key === 'allergens') return [key, value ? value.split(';') : []]
        if (key === 'is_open' || key === 'jain_friendly') {
          return [key, value === 'True' ? true : value === 'False' ? false : value]
        }
        if (numericColumns.has(key) && /^-?\d+(\.\d+)?$/.test(value)) return [key, Number(value)]
        return [key, value]
      })
    )
  )
}

export function loadOfficial(path = process.env.TWIGGY_OFFICIAL_ZIP ?? '1797832421911-twiggy_genie_v1.zip') {
  const bytes = readFileSync(path)
  if (bytes.length > 2_000_000) throw Error('Official archive exceeds size limit')
  const files = unzipSync(bytes, {
    filter: file =>
      file.originalSize <= 2_000_000 &&
      /^twiggy_genie_v1\/(README\.md|restaurants\.(json|csv)|dishes\.(json|csv)|intents\.json)$/.test(file.name),
  })
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const readEntry = (name: string) => {
    const file = files['twiggy_genie_v1/' + name]
    if (!file) throw Error('Missing ' + name)
    return decoder.decode(file)
  }

  const restaurants = z.array(restaurant).length(120).parse(JSON.parse(readEntry('restaurants.json')))
  const dishes = z.array(dish).length(3000).parse(JSON.parse(readEntry('dishes.json')))
  const intents = z.array(intent).length(40).parse(JSON.parse(readEntry('intents.json')))

  deepStrictEqual(
    z.array(restaurant).parse(csvRows('restaurants', readEntry('restaurants.csv'))),
    restaurants,
    'Restaurant JSON/CSV mismatch'
  )
  deepStrictEqual(
    z.array(dish).parse(csvRows('dishes', readEntry('dishes.csv'))),
    dishes,
    'Dish JSON/CSV mismatch'
  )

  const cuisines = new Map(restaurants.map(x => [x.id, x.cuisine]))
  const expectedIds = (prefix: string, width: number, count: number) =>
    Array.from({ length: count }, (_, idx) => prefix + String(idx + 1).padStart(width, '0'))
  deepStrictEqual(restaurants.map(x => x.id).sort(), expectedIds('R', 3, 120))
  deepStrictEqual(dishes.map(x => x.id).sort(), expectedIds('D', 4, 3000))
  deepStrictEqual(
    intents.map(x => x.id).sort((a, b) => a - b),
    Array.from({ length: 40 }, (_, idx) => idx + 1)
  )
  for (const name of Object.keys(officialCities)) {
    if (restaurants.filter(x => x.city === name).length !== 20) throw Error('Wrong city count: ' + name)
  }
  for (const r of restaurants) {
    if (dishes.filter(x => x.restaurant_id === r.id).length !== 25) throw Error('Wrong menu count: ' + r.id)
  }

  // Preserve authoritative source facts; map only explicit labels. Dish-level
  // ingredients/description/availability absent from source: empty metadata,
  // available means catalog-present, with restaurant is_open enforced.
  return {
    digest: createHash('sha256').update(bytes).digest('hex'),
    intents,
    restaurants: restaurants.map(r => ({
      restaurant_id: r.id,
      name: r.name,
      city: r.city,
      latitude: r.lat,
      longitude: r.lng,
      cuisines: [r.cuisine],
      rating: r.rating,
      is_open: r.is_open,
      description: r.description,
      dataset_origin: 'official',
      open_hours: r.open_hours,
      price_band: r.price_band,
    })),
    dishes: dishes.map(d => ({
      dish_id: d.id,
      restaurant_id: d.restaurant_id,
      name: d.name,
      cuisine: cuisines.get(d.restaurant_id)!,
      diet: d.veg_type === 'egg' ? 'eggetarian' as const : d.veg_type,
      jain_friendly: d.jain_friendly,
      spice_level: d.spice_level <= 1 ? 'mild' as const : d.spice_level <= 3 ? 'medium' as const : 'hot' as const,
      spice_score: d.spice_level,
      allergens: normalizeAllergens(d.allergens),
      ingredients: [],
      price_paise: paise(d.price),
      prep_time_minutes: d.prep_minutes,
      rating: d.rating,
      available: true,
      description: '',
      dataset_origin: 'official',
    })),
  }
}
