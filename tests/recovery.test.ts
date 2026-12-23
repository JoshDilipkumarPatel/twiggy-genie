import assert from 'node:assert/strict'
import { test } from 'node:test'
import { continueRequest, rankAlternatives, similarBranch, type Candidate } from '../src/genie/recovery.ts'

function choice(name: string, cuisine: string, price: number, eta: number, rating: number): Candidate {
  return {
    r: { name: 'Kitchen', restaurant_id: 'k' },
    d: {
      dish_id: name, name, cuisine, price_paise: price * 100, price_inr: price,
      eta_minutes: eta, rating, prep_time_minutes: 10, total_paise: (price + 20) * 100,
      total_inr: price + 20, diet: 'veg', jain_friendly: false, spice_level: 'mild', allergens: [],
    },
  }
}

test('Alternatives respect the group total and explicit ranking preferences', () => {
  const request = { filters: { query: 'paneer biryani' }, quantity: 2, mode: 'suggest' as const }
  const options = [
    choice('Paneer Roll', 'Street Food', 90, 28, 4.1),
    choice('Paneer Curry', 'North Indian', 140, 21, 4.5),
    choice('Paneer Gravy', 'Chinese', 135, 16, 4.9),
    choice('Paneer Tikka', 'North Indian', 141, 12, 5),
  ]
  const ranked = rankAlternatives(options, request, 30000)
  assert.equal(ranked.length, 3)
  assert.equal(ranked[0].d.name, 'Paneer Curry')
  assert.equal(rankAlternatives(options, request, 30000, 'cheaper')[0].d.name, 'Paneer Roll')
  assert.equal(rankAlternatives(options, request, 30000, 'faster')[0].d.name, 'Paneer Gravy')
  assert.equal(rankAlternatives(options, request, 30000, 'best rated')[0].d.name, 'Paneer Gravy')
})

test('Changing the dish retains stricter filters and combines exclusions', () => {
  const next = continueRequest({
    filters: { diet: 'jain', query: 'rice', max_price_inr: 300, max_eta_minutes: 30, exclude_allergens: ['soy'] },
    quantity: 2, mode: 'order',
  }, {
    filters: { diet: 'veg', query: 'dosa', max_price_inr: 500, max_eta_minutes: 20, exclude_allergens: ['milk'] },
    mode: 'suggest',
  })
  assert.equal(next.quantity, 2)
  assert.deepEqual(next.filters, {
    diet: 'jain', query: 'dosa', max_price_inr: 300, max_eta_minutes: 20, exclude_allergens: ['soy', 'milk'],
  })
})

test('Price ties favor the quicker delivery, and a matching number must be the entire branch number', () => {
  const options = [choice('Chicken Roll', 'Street Food', 92, 42, 4.9), choice('Chicken Roll (Regular)', 'Street Food', 92, 37, 3.5)]
  const sorted = rankAlternatives(options, { filters: {query:'chicken biryani'}, mode:'suggest', quantity:2 }, 50000, 'cheaper')
  assert.equal(sorted[0].d.eta_minutes, 37)
  assert.equal(similarBranch('spice house 7', 'Dosa Junction 7'), true)
  assert.equal(similarBranch('spice house 7', 'Dosa Junction 70'), false)
  assert.equal(similarBranch('spice house 7', 'Spice Kitchen 79'), true)
})
