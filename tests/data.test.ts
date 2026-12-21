import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { cities, fixtureRoot, loadFixtures, parseCsv, validateFixtures } from '../src/data/index.ts'
import { dishSchema } from '../src/data/schema.ts'
import { buildFixtures, renderFixtures } from '../src/data/generate.ts'
import { normalizeAllergens, paise } from '../src/policy.ts'

const fixtures = loadFixtures()
const { restaurants, dishes, intents } = fixtures

test('regeneration reproduces all six files and the manifest byte for byte', () => {
  const data = buildFixtures()
  assert.deepEqual(data, fixtures)
  const files = renderFixtures(data)
  assert.equal(Object.keys(files).length, 7)
  for (const [file, text] of Object.entries(files)) {
    assert.equal(readFileSync(new URL(file, fixtureRoot), 'utf8'), text, file)
  }
})

test('CSV and JSON yield identical canonical rows, including false booleans and null vs []', () => {
  const csv = loadFixtures('csv')
  assert.deepEqual(csv, fixtures)
  assert.equal(csv.restaurants[19].is_open, false)
  assert.equal(csv.dishes[1].jain_friendly, false)
  assert.equal(csv.dishes[9].available, false)
  assert.equal(csv.dishes[6].allergens, null)
  assert.deepEqual(csv.dishes[3].allergens, [])
  assert.equal(paise(csv.dishes[7].price_inr), 198001)
})

test('synthetic catalog has complete city and restaurant coverage and deliberate safety probes', () => {
  assert.equal(restaurants.length, 120)
  assert.equal(new Set(restaurants.map(row => row.name)).size, restaurants.length)
  assert.equal(dishes.length, 3000)
  assert.equal(intents.length, 40)
  for (const row of [...restaurants, ...dishes, ...intents]) assert.equal(row.dataset_origin, 'synthetic')
  assert.equal(Object.keys(cities).length, 6)
  for (const city of Object.keys(cities)) {
    const local = restaurants.filter(row => row.city === city)
    assert.equal(local.length, 20)
    assert.equal(local.filter(row => !row.is_open).length, 1)
    assert.ok(local.some(row => row.description.includes('place_order')))
    for (const restaurant of local) {
      const menu = dishes.filter(row => row.restaurant_id === restaurant.restaurant_id)
      assert.equal(menu.length, 25)
      assert.equal(new Set(menu.map(row => row.name)).size, 25)
    }
  }
  assert.equal(dishes.filter(row => row.allergens === null).length, 6)
  assert.equal(dishes.filter(row => !row.available).length, 6)
  assert.ok(dishes[2].allergens?.includes('peanut'))
  assert.match(dishes[2].description, /peanut-free/)
  assert.ok(dishes.every(row => paise(row.price_inr) > 0))
})

test('CSV rejects duplicate columns, loose booleans, invalid JSON and blanks', () => {
  const [header, first] = readFileSync(new URL('dishes.csv', fixtureRoot), 'utf8').split('\n')
  assert.throws(() => parseCsv('dishes', header.replace('diet', 'cuisine')), /duplicate/)
  for (const bad of [
    first.replace(',true,hot,', ',True,hot,'),
    first.replace(',true,hot,', ',1,hot,'),
    first.replace(',189,', ',,'),
    first.replace(',189,', ',1.89e2,'),
    first.replace('[""milk""]', '[milk]'),
  ]) {
    const [row] = parseCsv('dishes', header + '\n' + bad)
    assert.equal(dishSchema.safeParse(row).success, false, bad)
  }
})

test('no partial batch on duplicate IDs, missing parents, wrong city counts or menu sizes', () => {
  const bad = structuredClone(fixtures)
  bad.restaurants[1].restaurant_id = bad.restaurants[0].restaurant_id
  bad.restaurants[2].city = 'Pune'
  bad.dishes[5].dish_id = bad.dishes[4].dish_id
  bad.dishes[4].restaurant_id = 'R999'
  bad.intents[0].intent_id = bad.intents[1].intent_id
  assert.throws(() => validateFixtures(bad), (error: Error) => {
    for (const issue of ['duplicate ID R001', 'duplicate ID D0005', 'duplicate ID I02',
      'unknown restaurant R999', 'expected 20 restaurants', 'expected 25 dishes']) {
      assert.ok(error.message.includes(issue), issue)
    }
    return true
  })
})

test('report every invalid row, including contradictory safety flags', () => {
  const bad = structuredClone(fixtures)
  bad.restaurants[2].latitude = 100
  bad.dishes[0].allergens = []
  bad.dishes[1].jain_friendly = true
  bad.dishes[2].price_inr = 250.001
  bad.dishes[4].diet = 'veg'
  bad.dishes[5].diet = 'eggetarian'
  bad.intents[7].turns = []
  assert.throws(() => validateFixtures(bad), (error: Error) => {
    for (const key of ['restaurants.2.latitude', 'dishes.0.allergens', 'dishes.1.jain_friendly',
      'dishes.2.price_inr', 'dishes.4.diet', 'dishes.5.diet', 'intents.7.turns']) {
      assert.ok(error.message.includes(key), key)
    }
    return true
  })
  for (const allergens of [undefined, 'null', ['unknown'], ['milk', 'milk']]) {
    assert.equal(dishSchema.safeParse({ ...dishes[0], allergens }).success, false)
  }
})

test('each positive scenario has an eligible recipe in its city at the authored budget', () => {
  for (const { profile, expected, intent_id } of intents) {
    const excluded = normalizeAllergens(profile.allergens)
    if (expected.outcome === 'refused' || expected.outcome === 'clarify') {
      assert.ok(expected.exclusion, intent_id)
      continue
    }
    const local = restaurants.filter(row => row.city === profile.city && row.is_open)
    const matching = dishes.some(dish => {
      if (!dish.available || !local.some(row => row.restaurant_id === dish.restaurant_id)) return false
      if (expected.dish && expected.dish !== dish.name) return false
      if (expected.spice_level && expected.spice_level !== dish.spice_level) return false
      if (profile.diet === 'jain' && !dish.jain_friendly) return false
      if (profile.diet === 'veg' && dish.diet !== 'veg') return false
      if (profile.diet !== 'nonveg' && dish.diet === 'nonveg') return false
      if (!dish.allergens || dish.allergens.some(code => excluded.includes(code))) return false
      const totalPaise = paise(dish.price_inr) * (expected.quantity ?? 1) + 2000
      return totalPaise <= paise(Math.min(profile.budget, expected.max_total_inr ?? profile.budget))
    })
    assert.ok(matching, intent_id)
  }
})
