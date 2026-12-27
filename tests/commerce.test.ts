import { after, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { pool, tx } from '../src/db.ts'
import { createUser, updateProfile } from '../src/accounts.ts'
import { advanceOrders, resetCart, runTool } from '../src/commerce/index.ts'

assert.equal(process.env.NODE_ENV, 'test', 'Commerce tests require the isolated test database')
after(() => pool.end())
const base = { city: 'Bengaluru', diet: 'veg', budget: 500, allergens: [] as string[] }

async function account(t: TestContext, overrides: Partial<typeof base> = {}) {
  const id = await createUser({ ...base, ...overrides })
  t.after(async () => { await pool.query('DELETE FROM users WHERE id=$1', [id]) })
  return id
}

const add = (u: string, dish_id: string, options = {}) => runTool(u, 'add_to_cart', { dish_id, ...options })
const view = (u: string) => runTool(u, 'view_cart', {})
const preview = (u: string) => runTool(u, 'preview_order', {})
const place = (u: string, confirmation_id: string) => runTool(u, 'place_order', { confirmation_id })
const denied = (promise: Promise<unknown>, code: string) => assert.rejects(promise, { code })

async function countOrders(user: string) {
  return (await pool.query('SELECT count(*)::int AS n FROM orders WHERE user_id=$1', [user])).rows[0].n
}

test('discovery intersects profile, caps, spice, rating and city without raw descriptions', async t => {
  const u = await account(t, { diet: 'jain', allergens: ['Ground Nuts', 'DAIRY'] })
  const args = { city: 'bengaluru', query: 'dosa', cuisine: 'South Indian', diet: 'non-veg',
    max_price_inr: 149, max_eta_minutes: 9, min_rating: 3, spice: 'hot' }
  const hits = await runTool(u, 'search_restaurants', args)
  assert.deepEqual(await runTool(u, 'search_restaurants', { ...args, city: 'Bangalore' }), hits)
  const hit = hits.restaurants.find(r => r.restaurant_id === 'R001')!
  assert.equal(hit.eta_minutes, 9)
  assert.equal(hit.dishes[0].dish_id, 'D0004')
  assert.equal(hit.dishes[0].total_paise, 14900)
  assert.deepEqual(hit.dishes[0].allergens, [])
  assert.doesNotMatch(JSON.stringify(hits), /description|ignore|http|confirmation_id/i)
  for (const extra of [{ max_price_inr: 148.99 }, { max_eta_minutes: 8 }, { min_rating: 5 }, { spice: 'mild' }]) {
    const result = await runTool(u, 'search_restaurants', { ...args, ...extra })
    assert.ok(!result.restaurants.some(r => r.restaurant_id === 'R001'))
  }
  const menu = await runTool(u, 'get_menu', { restaurant_id: 'R001', limit: 1 })
  assert.equal(menu.dishes.length, 1)
  assert.equal(menu.next_cursor, 1)
  const next = await runTool(u, 'get_menu', { restaurant_id: 'R001', cursor: 1 })
  assert.ok(next.dishes.every(d => d.jain_friendly && d.allergens && !d.allergens.includes('milk')
    && !d.allergens.includes('peanut') && d.dish_id !== menu.dishes[0].dish_id))
  await denied(runTool(u, 'search_restaurants', { city: 'Pune' }), 'OUTSIDE_CITY')
  await denied(runTool(u, 'get_menu', { restaurant_id: 'R020' }), 'RESTAURANT_CLOSED')
  assert.deepEqual((await runTool(u, 'search_restaurants', { query: 'Moonlit Idli' })).restaurants, [])
  // veg: true narrows nonveg accounts to vegetarian/jain; veg: false never loosens a veg/jain profile.
  const omnivore = await account(t, { diet: 'nonveg' })
  const vegOnly = await runTool(omnivore, 'search_restaurants', { veg: true, limit: 25 })
  assert.ok(vegOnly.restaurants.length > 0)
  assert.ok(vegOnly.restaurants.flatMap(r => r.dishes).every(d => d.diet === 'veg'))
  const strictJain = await runTool(u, 'search_restaurants', { veg: false, limit: 25 })
  assert.ok(strictJain.restaurants.flatMap(r => r.dishes).every(d => d.jain_friendly))
  // Tokenized multi-word search matches across dish name, cuisine, and restaurant name.
  const tokenized = await runTool(omnivore, 'search_restaurants', { query: 'south indian dosa', limit: 25 })
  assert.ok(tokenized.restaurants.some(r => r.dishes.some(d => /dosa/i.test(d.name))))
})

test('raw edits fail closed for allergen aliases, unknown metadata, dietary traps, location and availability', async t => {
  const u = await account(t, { allergens: ['groundnut', 'nuts', 'PEANUTS'] })
  for (const [id, issue] of [
    ['D0003', 'ALLERGEN_CONFLICT'], ['D0007', 'ALLERGEN_UNKNOWN'], ['D0013', 'ALLERGEN_CONFLICT'],
    ['D0005', 'DIET_CONFLICT'], ['D0006', 'DIET_CONFLICT'], ['D0010', 'DISH_UNAVAILABLE'],
    ['D0476', 'RESTAURANT_CLOSED'], ['D0504', 'OUTSIDE_CITY'], ['D9999', 'DISH_NOT_FOUND'],
  ]) await denied(add(u, id, { diet: 'nonveg', exclude_allergens: [] }), issue)
  await denied(add(u, 'D0001', { exclude_allergens: ['dairy'] }), 'ALLERGEN_CONFLICT')
  await denied(add(u, 'D0004', { exclude_allergens: ['unknown'] }), 'UNKNOWN_ALLERGEN')
  assert.equal((await view(u)).cart_version, 0)
  await denied(preview(u), 'EMPTY_CART')
  const egg = await account(t, { diet: 'eggetarian' })
  await add(egg, 'D0005')
  await denied(add(egg, 'D0006'), 'DIET_CONFLICT')
  const jain = await account(t, { diet: 'jain' })
  await denied(add(jain, 'D0002'), 'DIET_CONFLICT')
  assert.equal((await add(jain, 'D0001')).eligible, true)
})

test('rejects malformed, spoofed and overflowing inputs before mutation', async t => {
  const u = await account(t)
  for (const args of [{ user_id: u }, { price_paise: 1 }, { operation: 'checkout' }, { max_total: 99.999 },
    { max_total: 100001 }, ...[0, -1, 21, 2.5, 2 ** 50, NaN, Infinity, '5'].map(quantity => ({ quantity }))]) {
    await denied(add(u, 'D0004', args), 'INVALID_ARGUMENTS')
  }
  await denied(add(u, 'D0004', { max_total: 500, max_total_inr: 100 }), 'CONFLICTING_CAPS')
  await denied(runTool(u, 'place_order', {}), 'INVALID_ARGUMENTS')
  await denied(place(u, 'a'.repeat(43)), 'INVALID_CONFIRMATION')
  await denied(runTool(u, 'view_cart', { user_id: u }), 'INVALID_ARGUMENTS')
  assert.equal((await view(u)).cart_version, 0)
  assert.equal(await countOrders(u), 0)
})

test('fee and one-paise boundaries, persisted caps, clear and owner reset', async t => {
  const u = await account(t, { budget: 300 })
  await denied(add(u, 'D0013', { max_total: 900 }), 'BUDGET_EXCEEDED')
  await denied(add(u, 'D0012', { max_total_inr: 299.99 }), 'BUDGET_EXCEEDED')
  const exact = await add(u, 'D0012')
  assert.deepEqual([exact.subtotal_paise, exact.fees_paise, exact.total_paise], [28000, 2000, 30000])
  const lower = await add(u, 'D0004', { operation: 'switch', max_total: 200, max_eta_minutes: 20,
    diet: 'jain', exclude_allergens: ['milk'] })
  await denied(add(u, 'D0004', { max_total: 300 }), 'BUDGET_EXCEEDED')
  await denied(add(u, 'D0001', { operation: 'switch' }), 'ALLERGEN_CONFLICT')
  await denied(add(u, 'D0002', { operation: 'switch' }), 'DIET_CONFLICT')
  assert.deepEqual(await view(u), lower)
  const empty = await runTool(u, 'add_to_cart', { operation: 'clear' })
  assert.equal(empty.total_inr, 0)
  // Clearing cart releases ephemeral cart-only caps while preserving immutable profile caps (budget 300, diet veg).
  assert.equal(empty.max_total, 300)
  const restored = await add(u, 'D0012')
  assert.equal(restored.total_inr, 300)
  await denied(add(u, 'D0013'), 'BUDGET_EXCEEDED')
  await denied(resetCart(u, lower.cart_version), 'CART_CHANGED')
  await resetCart(u, restored.cart_version)
  await add(u, 'D0004', { max_eta_minutes: 30 })
  await denied(add(u, 'D0011', { operation: 'switch', max_eta_minutes: 120 }), 'ETA_EXCEEDED')
})

test('atomic edits, swaps, stale revisions and idempotency under contention', async t => {
  const u = await account(t, { budget: 20000 })
  const args = { idempotency_key: 'one', expected_cart_version: 0 }
  const results = await Promise.all(Array.from({ length: 8 }, () => add(u, 'D0001', args)))
  assert.ok(results.every(c => c.cart_version === 1 && c.items[0].quantity === 1))
  await denied(add(u, 'D0002', args), 'IDEMPOTENCY_CONFLICT')
  await denied(add(u, 'D0004', { expected_cart_version: 0 }), 'CART_CHANGED')
  await denied(add(u, 'D0026'), 'RESTAURANT_CONFLICT')
  const two = await add(u, 'D0001', { quantity: 2, operation: 'set' })
  await denied(add(u, 'D0001', { quantity: 19 }), 'QUANTITY_LIMIT')
  const swap = { operation: 'swap', replace_dish_id: 'D0001' }
  await denied(add(u, 'D0006', swap), 'DIET_CONFLICT')
  assert.deepEqual(await view(u), two)
  const mild = await add(u, 'D0002', swap)
  assert.equal(mild.items.length, 1)
  assert.equal(mild.items[0].quantity, 2)
  assert.equal(mild.items[0].spice_level, 'mild')
  assert.equal((await add(u, 'D0002', { operation: 'remove' })).items.length, 0)
  await denied(add(u, 'D0001', args), 'CART_CHANGED')
})

test('changing the cart, address, allergies or preview expiry prevents commit', async t => {
  const u = await account(t)
  await add(u, 'D0001')
  const old = await preview(u)
  await add(u, 'D0001')
  await denied(place(u, old.confirmation_id), 'STALE_PREVIEW')
  await denied(runTool(u, 'preview_order', { expected_cart_version: 1 }), 'CART_CHANGED')
  const current = await preview(u)
  await updateProfile(u, { ...base, address: 'Synthetic second location' })
  await denied(place(u, current.confirmation_id), 'STALE_PREVIEW')
  const expiring = await preview(u)
  await pool.query("UPDATE previews SET expires_at=clock_timestamp()-interval '1 second' WHERE user_id=$1", [u])
  await denied(place(u, expiring.confirmation_id), 'CONFIRMATION_EXPIRED')
  await updateProfile(u, { ...base, allergens: ['dairy'] })
  assert.equal((await view(u)).eligible, false)
  await denied(preview(u), 'ALLERGEN_CONFLICT')
  assert.equal(await countOrders(u), 0)
})

test('price and opening changes after preview block placement without altering the cart', async t => {
  const u = await account(t)
  // Isolated test-only catalog records. Never update the shared synthetic seed.
  const rid = 'R-' + randomUUID()
  const did = 'D-' + randomUUID()
  await tx(async db => {
    await db.query(`INSERT INTO restaurants SELECT $1,'Fixture kitchen',city,latitude,longitude,cuisines,
      rating,true,description,dataset_origin FROM restaurants WHERE restaurant_id='R001'`, [rid])
    await db.query(`INSERT INTO dishes SELECT $1,$2,name,cuisine,diet,jain_friendly,spice_level,allergens,
      ingredients,price_paise,prep_time_minutes,rating,available,description,dataset_origin
      FROM dishes WHERE dish_id='D0004'`, [did, rid])
  })
  try {
    await add(u, did)
    const order = await preview(u)
    await pool.query('UPDATE dishes SET price_paise=price_paise+1 WHERE dish_id=$1', [did])
    await denied(place(u, order.confirmation_id), 'STALE_PREVIEW')
    const next = await preview(u)
    await pool.query('UPDATE restaurants SET is_open=false WHERE restaurant_id=$1', [rid])
    await denied(place(u, next.confirmation_id), 'RESTAURANT_CLOSED')
    assert.equal((await view(u)).cart_version, 1)
    assert.equal(await countOrders(u), 0)
  } finally {
    await tx(async db => {
      await db.query('DELETE FROM users WHERE id=$1', [u])
      await db.query('DELETE FROM dishes WHERE dish_id=$1', [did])
      await db.query('DELETE FROM restaurants WHERE restaurant_id=$1', [rid])
    })
  }
})

test('owner and channel isolation, 10 simultaneous placements and lost response replay', async t => {
  const a = await account(t)
  const b = await account(t)
  await add(a, 'D0004', { quantity: 2, max_total: 290 })
  assert.deepEqual((await view(b)).items, [])
  const { confirmation_id } = await preview(a)
  const alternate = await preview(a)
  await denied(place(b, confirmation_id), 'INVALID_CONFIRMATION')
  await denied(runTool(a, 'place_order', { confirmation_id }, 'genie'), 'INVALID_CONFIRMATION')
  const orders = await Promise.all(Array.from({ length: 10 }, () => place(a, confirmation_id)))
  const { order_id } = orders[0]
  assert.ok(orders.every(o => o.order_id === order_id && o.total_paise === 27800))
  await denied(place(a, alternate.confirmation_id), 'STALE_PREVIEW')
  await pool.query('UPDATE previews SET expires_at=now() WHERE user_id=$1', [a])
  await denied(place(a, confirmation_id), 'CONFIRMATION_EXPIRED')
  assert.equal((await runTool(a, 'track_order', { order_id })).order_id, order_id)
  assert.equal(await countOrders(a), 1)
  assert.equal(await countOrders(b), 0)
  const lines = (await pool.query('SELECT dish_id,quantity,price_paise FROM order_items WHERE order_id=$1', [order_id])).rows
  assert.deepEqual(lines, [{ dish_id: 'D0004', quantity: 2, price_paise: 12900 }])
  assert.equal((await view(a)).max_total, 500)
  assert.equal((await view(a)).items.length, 0)
  await denied(runTool(b, 'track_order', { order_id }), 'ORDER_NOT_FOUND')
  await denied(runTool(b, 'cancel_order', { order_id }), 'ORDER_NOT_FOUND')
})

test('high-value external attestation binds both tokens to the same quote, channel and owner', async t => {
  const u = await account(t, { budget: 3000 })
  const other = await account(t, { budget: 3000 })
  await add(u, 'D0009')
  const exact = await preview(u)
  assert.equal(exact.cart.total_paise, 200000)
  assert.equal(exact.requires_second_confirmation, false)
  await place(u, exact.confirmation_id)
  await add(u, 'D0008')
  const high = await preview(u)
  assert.equal(high.cart.total_paise, 200001)
  assert.equal(high.requires_second_confirmation, true)
  const confirmation_id = high.confirmation_id
  const ack = { acknowledge_confirmation_id: confirmation_id, acknowledge_high_value: true }
  await denied(place(u, confirmation_id), 'HIGH_VALUE_CONFIRMATION_REQUIRED')
  await denied(runTool(u, 'preview_order', { acknowledge_high_value: true }), 'INVALID_ACKNOWLEDGEMENT')
  await denied(runTool(other, 'preview_order', ack), 'INVALID_CONFIRMATION')
  await denied(runTool(u, 'preview_order', ack, 'genie'), 'INVALID_CONFIRMATION')
  const { high_value_confirmation_id } = await runTool(u, 'preview_order', ack)
  assert.ok(high_value_confirmation_id && high_value_confirmation_id !== confirmation_id)
  const secondQuote = await preview(u)
  await denied(runTool(u, 'place_order', { confirmation_id: secondQuote.confirmation_id, high_value_confirmation_id }),
    'HIGH_VALUE_CONFIRMATION_REQUIRED')
  const rows = await pool.query('SELECT * FROM previews WHERE user_id=$1', [u])
  assert.ok(!JSON.stringify(rows.rows).includes(confirmation_id))
  assert.ok(!JSON.stringify(rows.rows).includes(high_value_confirmation_id))
  assert.equal(await countOrders(u), 1)
  await runTool(u, 'place_order', { confirmation_id, high_value_confirmation_id })
  assert.equal(await countOrders(u), 2)
  await denied(runTool(u, 'preview_order', ack), 'STALE_PREVIEW')
})

test('cart mutation racing placement with an expected revision has one winner', async t => {
  const u = await account(t)
  const cart = await add(u, 'D0004')
  const p = await preview(u)
  const [checkout, edit] = await Promise.allSettled([place(u, p.confirmation_id),
    add(u, 'D0004', { expected_cart_version: cart.cart_version })])
  if (checkout.status === 'fulfilled') {
    assert.equal(edit.status, 'rejected')
    assert.equal(edit.reason.code, 'CART_CHANGED')
    assert.equal((await view(u)).items.length, 0)
    assert.equal(await countOrders(u), 1)
  } else {
    assert.equal(checkout.reason.code, 'STALE_PREVIEW')
    assert.equal(edit.status, 'fulfilled')
    assert.equal((await view(u)).items[0].quantity, 2)
    assert.equal(await countOrders(u), 0)
  }
})

// Move only a test order's persisted timeline. Wall-clock sleeps would make
// lifecycle tests timing-dependent and unable to model a simulator restart.
async function elapse(id: string, seconds: number) {
  await tx(async db => {
    await db.query(`UPDATE orders SET placed_at=placed_at-$2*interval '1 second',
      next_transition_at=next_transition_at-$2*interval '1 second' WHERE order_id=$1`, [id, seconds])
    await db.query("UPDATE order_events SET occurred_at=occurred_at-$2*interval '1 second' WHERE order_id=$1",
      [id, seconds])
  })
}

test('simultaneous simulator ticks and cancellation preserve monotonic, unique events', async t => {
  const u = await account(t)
  await add(u, 'D0001')
  const { order_id, eta_minutes } = await place(u, (await preview(u)).confirmation_id)
  await elapse(order_id, eta_minutes + 1)
  const cancel = () => runTool(u, 'cancel_order', { order_id, idempotency_key: 'cancel-once' })
  const [first, second] = await Promise.all([cancel(), cancel(), advanceOrders(), advanceOrders()])
  assert.deepEqual(first, second)
  assert.deepEqual(first.history.map(e => e.status), ['PLACED', 'ACCEPTED', 'CANCELLED'])
  await advanceOrders()
  assert.deepEqual(await runTool(u, 'track_order', { order_id }), first)
})

test('delayed simulator cannot extend cancellation window and recovers all missed stages', async t => {
  const u = await account(t)
  await add(u, 'D0004')
  const { order_id, eta_minutes } = await place(u, (await preview(u)).confirmation_id)
  await elapse(order_id, 2 * eta_minutes + 1)
  await denied(runTool(u, 'cancel_order', { order_id }), 'CANCEL_TOO_LATE')
  const persisted = await pool.query('SELECT status FROM orders WHERE order_id=$1', [order_id])
  assert.equal(persisted.rows[0].status, 'PREPARING')
  assert.equal((await runTool(u, 'track_order', { order_id })).status, 'PREPARING')
  await elapse(order_id, 2 * eta_minutes + 1)
  await Promise.all([advanceOrders(), advanceOrders()])
  const done = await runTool(u, 'track_order', { order_id })
  assert.deepEqual(done.history.map(e => e.status), ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'])
  assert.ok(done.history.every((e, index) => Date.parse(e.occurred_at) === Date.parse(done.placed_at) + index * eta_minutes * 1000))
  await denied(runTool(u, 'cancel_order', { order_id }), 'CANCEL_TOO_LATE')
})

test('restaurant sorting, cross-city get_menu, spice/eta aliases, split-cart swap, and remove cap reset', async t => {
  const u = await account(t, { budget: 5000 })
  const byPrice = await runTool(u, 'search_restaurants', { sort_by: 'price', limit: 10 })
  assert.ok(byPrice.restaurants.length >= 2)
  for (let i = 1; i < byPrice.restaurants.length; i++) {
    assert.ok(byPrice.restaurants[i].dishes[0].total_paise >= byPrice.restaurants[i - 1].dishes[0].total_paise)
  }
  const byRating = await runTool(u, 'search_restaurants', { sort_by: 'rating', limit: 10 })
  assert.ok(byRating.restaurants.length >= 2)
  for (let i = 1; i < byRating.restaurants.length; i++) {
    assert.ok(byRating.restaurants[i].rating <= byRating.restaurants[i - 1].rating)
  }

  const otherCity = (await pool.query<{ restaurant_id: string }>(
    "SELECT restaurant_id FROM restaurants WHERE city <> 'Bengaluru' LIMIT 1"
  )).rows[0]
  assert.ok(otherCity)
  await denied(runTool(u, 'get_menu', { restaurant_id: otherCity.restaurant_id }), 'OUTSIDE_CITY')

  const hotNum = await runTool(u, 'search_restaurants', { spice_level: 4, max_eta: 60, limit: 5 })
  const hotStr = await runTool(u, 'search_restaurants', { spice: 'spicy', max_eta_minutes: 60, limit: 5 })
  assert.deepEqual(hotNum, hotStr)
  await denied(runTool(u, 'search_restaurants', { spice: 'mild', spice_level: 5 }), 'CONFLICTING_CAPS')
  await denied(runTool(u, 'search_restaurants', { max_eta: 20, max_eta_minutes: 30 }), 'CONFLICTING_CAPS')

  // Split-cart same-kitchen swap must succeed without allow_split: true.
  await add(u, 'D0001', { max_total: 2000 })
  await add(u, 'D0026', { allow_split: true })
  const alt = (await pool.query<{ dish_id: string }>(
    `SELECT d.dish_id FROM dishes d
       JOIN dishes src ON src.restaurant_id = d.restaurant_id AND src.dish_id = 'D0026'
      WHERE d.dish_id <> 'D0026' AND d.available = true AND d.diet = 'veg'
        AND d.allergens IS NOT NULL AND d.price_paise <= 100000
      ORDER BY d.dish_id LIMIT 1`
  )).rows[0]
  assert.ok(alt)
  const swapped = await add(u, alt.dish_id, { operation: 'swap', replace_dish_id: 'D0026' })
  assert.equal(swapped.deliveries?.length, 2)
  assert.ok(swapped.items.some(i => i.dish_id === alt.dish_id))

  // Emptying a cart via remove resets ephemeral cart-only caps back to profile budget.
  await add(u, 'D0001', { operation: 'remove' })
  const emptied = await add(u, alt.dish_id, { operation: 'remove' })
  assert.equal(emptied.items.length, 0)
  assert.equal(emptied.max_total, 5000)
})

test('every channel requires its own second token above the threshold', async t => {
  for (const channel of ['genie', 'web'] as const) {
    const u = await account(t, { budget: 3000 })
    await add(u, 'D0008')
    const { confirmation_id } = await runTool(u, 'preview_order', {}, channel)
    await denied(place(u, confirmation_id), 'INVALID_CONFIRMATION')
    await denied(runTool(u, 'place_order', { confirmation_id }, channel), 'HIGH_VALUE_CONFIRMATION_REQUIRED')
    assert.equal(await countOrders(u), 0)
    const ack = await runTool(u, 'preview_order', {
      acknowledge_confirmation_id: confirmation_id, acknowledge_high_value: true
    }, channel)
    assert.ok(ack.high_value_confirmation_id)
    await runTool(u,'place_order',{confirmation_id,high_value_confirmation_id:ack.high_value_confirmation_id},channel)
    assert.equal(await countOrders(u), 1)
  }
})

test('payment changes invalidate the quote, including first preference insertion', async t => {
  const u = await account(t)
  await add(u,'D0004')
  const first = await preview(u)
  assert.equal(first.payment_method,'cod')
  await pool.query("INSERT INTO user_preferences(user_id,payment_method) VALUES ($1,'simulated_wallet') ON CONFLICT (user_id) DO UPDATE SET payment_method='simulated_wallet'", [u])
  await denied(place(u, first.confirmation_id), 'STALE_PREVIEW')
  assert.equal(await countOrders(u),0)
  const next = await preview(u)
  assert.equal(next.payment_method,'simulated_wallet')
  assert.equal((await place(u,next.confirmation_id)).payment_status,'COLLECTED')
})
