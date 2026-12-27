import assert from 'node:assert/strict'
import { test } from 'node:test'
import { textConsent } from '../src/genie/consent.ts'
import { readRequest } from '../src/genie/planner.ts'
import { parseList } from '../src/genie/meal-list.ts'
import { inputs } from '../src/commerce/schemas.ts'

test('typed consent names the correct review, and questions never approve', () => {
  for (const kind of ['place', 'cancel', 'second'] as const) {
    assert.equal(textConsent('Yes!', kind), 'approve')
    assert.equal(textConsent('yes?', kind), 'mismatch')
    assert.equal(textConsent('yes, but make it two', kind), 'none')
    for (const [phrase, expected] of [
      ['yes cancel order','cancel'], ['yes, cancel order','cancel'], ['haan order cancel karo','cancel'],
      ['yes place order','place'], ['haan order place karo','place'],
      ['confirm again','second'], ['haan dobara confirm','second'],
    ]) {
      assert.equal(textConsent(phrase, kind), expected === kind ? 'approve' : 'mismatch', phrase)
    }
  }
})

test('party sizes and monetary limits are independent, even with digits and currency', () => {
  const expected = readRequest('chicken biryani for two under ₹500')
  assert.equal(expected.quantity, 2)
  assert.equal(expected.filters.max_price_inr, 500)
  assert.deepEqual(readRequest('chicken biryani for 2 people under Rs. 500'), expected)
  assert.deepEqual(readRequest('chicken biryani for 2 under 500'), expected)
  assert.equal(readRequest('dosa for 2 rupees').filters.max_price_inr, 2)
  assert.equal(readRequest('dosa for ₹20').filters.max_price_inr, 20)
  assert.equal(readRequest('dosa for 200').filters.max_price_inr, 200)
  assert.throws(() => readRequest('dosa for 2 for 4'), /UNCLEAR_REQUEST/)
  assert.throws(() => readRequest("don't order paneer"), /UNCLEAR_REQUEST/)
})

test('compound exclusions, negation and Jain constraints survive natural phrasing', () => {
  const prompt = "order something spicy under ₹300 that arrives in 30 minutes, no peanuts, I'm vegetarian"
  const request = readRequest(prompt)
  assert.deepEqual(request.filters, {
    spice:'hot', diet:'veg', max_price_inr:300, max_eta_minutes:30, exclude_allergens:['peanut']
  })
  assert.equal(parseList(prompt), undefined)
  assert.deepEqual(readRequest('dinner, no peanuts, dairy and soy').filters.exclude_allergens, ['milk','peanut','soy'])
  assert.deepEqual(readRequest('dinner without peanut and no milk').filters.exclude_allergens, ['milk','peanut'])
  assert.equal(readRequest('eggetarian dinner without onion').filters.diet, 'jain')
  assert.throws(() => readRequest('order dinner, allergic to unknown'), /UNKNOWN_ALLERGEN/)
})

test('reordering can preserve all 25 cart lines in one versioned edit', () => {
  const items = Array.from({length:25}, (_,i) => ({dish_id: 'D' + (i+1), quantity: 1}))
  assert.equal(inputs.add_to_cart.parse({items, expected_cart_version:0}).items?.length, 25)
  assert.equal(inputs.add_to_cart.safeParse({items:[...items,items[0]],expected_cart_version:0}).success, false)
})

test('an expired placement retry cannot return a receipt or write a second order', async () => {
  const { place } = await import('../src/commerce/checkout.ts')
  const queries: string[] = []
  const ctx = {
    profile:{user_id:'test'},
    db:{async query(sql:string) {
      queries.push(sql)
      if (sql.includes('FOR UPDATE OF p')) {
        return {rows:[{ids:['existing'], total_paise:900, confirmation_hash:'hash'}]}
      }
      assert.match(sql,/SELECT 1 FROM previews[\s\S]*expires_at>clock_timestamp\(\)/)
      return {rowCount:0}
    }},
  } as unknown as Parameters<typeof place>[0]
  await assert.rejects(place(ctx,'external',{confirmation_id:'x'.repeat(43)}),/CONFIRMATION_EXPIRED/)
  assert.equal(queries.length,2)
})
