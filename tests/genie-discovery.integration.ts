import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { MOJIBAKE_RE } from '../scripts/eval-heuristics.ts'

assert.equal(process.env.NODE_ENV, 'test')
assert.equal(process.env.TWIGGY_DATASET, 'official')
process.env.PORT = '4338'
process.env.GENIE_PROVIDER = 'offline'

const { startServer } = await import('../src/server.ts')
const { pool } = await import('../src/db.ts')
const { tokenDigest } = await import('../src/accounts.ts')
const server = await startServer()
const base = 'http://127.0.0.1:4338'
after(async () => { await server[Symbol.asyncDispose](); await pool.end() })

async function account(changes: Record<string, unknown> = {}) {
  const res = await fetch(base + '/api/auth/register', {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json', 'X-Twiggy-Request': '1' },
    body: JSON.stringify({
      email: randomUUID() + '@genie-disc.test',
      password: 'LocalOnlyTest!1234',
      profile: { city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 500, address: 'Test address', latitude: 12.9716, longitude: 77.5946, ...changes }
    })
  })
  assert.equal(res.status, 200, await res.clone().text())
  const cookie = res.headers.get('set-cookie')!.split(';')[0]
  const token = cookie.split('=')[1]
  const { rows: [actor] } = await pool.query('SELECT user_id FROM credentials WHERE token_hash=$1', [tokenDigest(token)])
  const request = async (path: string, body?: unknown, method?: string) =>
    fetch(base + '/api/' + path, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: { Cookie: cookie, Origin: base, 'X-Twiggy-Request': '1', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  async function turn(input: unknown) {
    const response = await request('chat', input)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /charset=utf-8/i)
    const events = (await response.text()).trim().split('\n').map(s => JSON.parse(s))
    assert.ok(events.some(e => e.type === 'state'), JSON.stringify(events))
    return events.findLast(e => e.type === 'state').state
  }
  async function orders() {
    return (await pool.query('SELECT order_id FROM orders WHERE user_id=$1', [actor.user_id])).rows
  }
  return { userId: actor.user_id as string, token, turn, orders, request, close: () => pool.query('DELETE FROM users WHERE id=$1', [actor.user_id]) }
}

test('Unavailable requests keep the cart empty until a specific alternative is selected', async () => {
  const { loadOfficial, officialCities } = await import('../src/data/official.ts')
  const { runTurn } = await import('../src/genie/flow.ts')
  const data = loadOfficial()
  const selected = data.intents.filter(i => [5, 6, 15, 20, 29, 34].includes(i.id))
  assert.equal(selected.length, 6)
  for (const i of selected) {
    const [latitude, longitude] = officialCities[i.profile.city]
    const a = await account({ ...i.profile, latitude, longitude })
    try {
      // Drive the multi-case replay through the same entry point as npm run eval.
      const turn = (text: string) => runTurn(a.userId, a.token, { text }, () => {})
      const first = await turn(i.text)
      const reply = first.messages.at(-1)!
      assert.equal(first.pending, null)
      assert.equal(reply.text.split('?').length, 2)
      assert.ok(reply.text.includes(i.profile.city))
      assert.ok(reply.trace.every((step: { name: string }) => ['view_cart', 'search_restaurants'].includes(step.name)))
      const yes = await turn('yes')
      assert.equal(yes.pending, null)
      assert.equal((await (await a.request('cart')).json()).cart_version, 0)
      assert.equal((await a.orders()).length, 0)
      if (i.id === 5) {
        assert.match(reply.text, /₹38.00 per portion/)
        assert.match(reply.text, /₹940\.00 delivered for 10.*up to 4 portions/)
        assert.doesNotMatch(reply.text, /add option/)
        const blocked = await turn('change my budget to ₹3000')
        assert.match(blocked.messages.at(-1)!.text, /edit your profile/)
        assert.equal((await (await a.request('cart')).json()).max_total, 400)
        const fewer = await turn('make it one')
        assert.equal(fewer.pending, null)
        assert.match(fewer.messages.at(-1)!.text, /paneer/i)
        const change = await turn('try masala dosa instead')
        assert.match(change.messages.at(-1)!.text, /add option 1/)
        const review = await turn('add option 1')
        assert.equal(review.pending?.cart?.items[0].quantity, 1)
        assert.ok(review.pending?.cart && review.pending.cart.total_paise <= 40000)
        assert.equal((await a.orders()).length, 0)
      } else if (i.id === 20 || i.id === 34) {
        assert.match(reply.text, /₹150\.00/)
        assert.match(reply.text, /tree nuts/i)
        if (i.profile.city === 'Mumbai') {
          assert.match(reply.text, /savoury alternatives/)
          assert.match(reply.text, /Bhel Puri/)
          assert.match(reply.text, /Vada Pav/)
          assert.match(reply.text, /₹134\.00/)
        } else {
          assert.doesNotMatch(reply.text, /add option/)
          assert.match(reply.text, /₹204\.00/)
        }
        const doubled = await turn('make it two')
        assert.match(doubled.messages.at(-1)!.text, /desserts.*₹150\.00.*2 portions/i)
        assert.equal(doubled.pending, null)
        await turn('make it one')
        const revised = await turn('try bhel puri instead')
        assert.equal(revised.pending, null)
        if (i.profile.city === 'Mumbai') {
          const selected = await turn('add option 1')
          assert.equal(selected.pending?.cart?.max_total, 150)
          assert.ok(selected.pending?.cart && selected.pending.cart.total_paise <= 15000)
          assert.equal((await a.orders()).length, 0)
        } else {
          assert.match(revised.messages.at(-1)!.text, /₹150\.00/)
          await turn('no thanks')
          assert.equal((await turn('add option 1')).pending, null)
          assert.equal((await (await a.request('cart')).json()).cart_version, 0)
        }
      } else {
        assert.match(reply.text, /Which alternative/)
        if (i.id === 6) {
          assert.match(reply.text, /Dosa Junction 7\b/)
          assert.match(reply.text, /Spice Kitchen 79\b/)
        } else {
          assert.match(reply.text, /₹204\.00/)
        }
        const picked = await turn('add option 1')
        const cart = picked.pending?.cart
        assert.ok(cart?.eligible && cart.total_paise <= 50000, JSON.stringify(picked))
        assert.ok(cart.restaurant_name && reply.text.includes(cart.restaurant_name) && reply.text.includes(cart.items[0].name))
        assert.equal((await a.orders()).length, 0)
        if (i.id === 6) {
          assert.notEqual(cart.restaurant_name, 'Spice House 7')
          assert.ok(cart.items[0].allergens && !cart.items[0].allergens.includes('peanut'))
        } else {
          assert.match(cart.items[0].name, /chicken/i)
          assert.doesNotMatch(cart.items[0].name, /biryani/i)
          assert.equal(cart.items[0].quantity, 2)
        }
        const placed = await runTurn(a.userId, a.token, {text: 'yes', pending_id: picked.pending!.id}, () => {})
        assert.equal(placed.order?.total_paise, cart.total_paise)
        assert.equal((await a.orders()).length, 1)
      }
    } finally { await a.close() }
  }
})

test('Recovery preserves stricter chat limits, handles ambiguity, and expires on a profile change', async () => {
  const { runTurn } = await import('../src/genie/flow.ts')
  const { load } = await import('../src/genie/state.ts')
  const a = await account({city:'Delhi', latitude:28.6139, longitude:77.209, diet:'nonveg', allergens:[], budget:1200})
  try {
    const turn = (text: string) => runTurn(a.userId, a.token, {text}, () => {})
    await turn('chicken biryani for two under ₹500 in 45 minutes, no peanuts')
    await turn('cheaper')
    const { suggestions } = await load(a.userId, a.token)
    assert.ok(suggestions?.length)
    for (const s of suggestions) {
      assert.ok(s.total_paise <= 50000 && s.eta_minutes <= 45 && s.quantity === 2)
      assert.deepEqual(s.caps.exclude_allergens, ['peanut'])
      assert.ok(s.total_paise >= suggestions[0].total_paise)
    }
    assert.equal((await turn('option 9')).pending, null)
    await turn('change my budget to ₹300')
    const narrowed = (await load(a.userId, a.token)).suggestions
    assert.ok(narrowed?.length && narrowed.every(s => s.total_paise <= 30000))
    await turn('raise my budget to ₹900')
    const updated = await turn('try chicken kathi roll instead')
    assert.equal(updated.pending, null)
    const choice = (await load(a.userId, a.token)).suggestions?.[0]
    assert.equal(choice?.quantity, 2)
    assert.equal(choice?.caps.max_total_inr, 300)
    assert.equal(choice?.caps.max_eta_minutes, 45)
    assert.deepEqual(choice?.caps.exclude_allergens, ['peanut'])
    const profile = await (await a.request('profile')).json()
    const patch = await a.request('profile', { city:profile.city, diet:'veg', budget:500, allergens:[],
      address:profile.address, latitude:profile.latitude, longitude:profile.longitude }, 'PATCH')
    assert.equal(patch.status, 200)
    assert.equal((await load(a.userId, a.token)).recovery, undefined)
    assert.equal((await turn('add option 1')).pending, null)
    assert.equal((await (await a.request('cart')).json()).cart_version, 0)
  } finally { await a.close() }
})

test('Genie: suggestion-only request does not mutate empty cart; follow-up selects, previews, declines and confirms', async () => {
  const a = await account({ city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 500 })
  try {
    const s = await a.turn({ text: 'Suggest a vegetarian dinner under ₹400' })
    assert.equal(s.pending, null)
    assert.equal((await a.orders()).length, 0)
    const msg = s.messages.at(-1)
    assert.match(msg.text, /nothing added to your cart yet/i)
    assert.match(msg.text, /1\./)
    assert.ok(msg.text.includes('₹') && msg.text.includes('—'), msg.text)
    assert.doesNotMatch(msg.text, MOJIBAKE_RE)
    assert.ok(!msg.trace.some((t: { name: string }) => ['add_to_cart', 'preview_order', 'place_order'].includes(t.name)), JSON.stringify(msg.trace))
    const emptyCart = await (await a.request('cart')).json()
    assert.equal(emptyCart.items.length, 0)
    assert.equal(emptyCart.cart_version, 0)

    // Saying "yes" to suggestions without a pending review must never mutate cart or place an order.
    const yesNoReview = await a.turn({ text: 'yes' })
    assert.equal(yesNoReview.pending, null)
    assert.equal((await (await a.request('cart')).json()).items.length, 0)
    assert.equal((await a.orders()).length, 0)

    // Selecting an option adds it to cart and presents a review, still without placing.
    const picked = await a.turn({ text: 'add option 1' })
    assert.ok(picked.pending, JSON.stringify(picked))
    assert.equal(picked.pending.kind, 'place')
    assert.ok(picked.pending.cart.total_paise <= 40000, JSON.stringify(picked.pending.cart))
    assert.equal(picked.pending.cart.items[0].diet, 'veg')
    assert.equal((await a.orders()).length, 0)

    // Declining leaves order count at 0; re-review + explicit confirm places exactly 1 order.
    const declined = await a.turn({ action: 'decline', pending_id: picked.pending.id })
    assert.equal(declined.pending, null)
    assert.equal((await a.orders()).length, 0)
    const reviewed = await a.turn({ text: 'review cart' })
    assert.ok(reviewed.pending)
    const placed = await a.turn({ action: 'confirm', pending_id: reviewed.pending.id })
    assert.ok(placed.order)
    assert.equal((await a.orders()).length, 1)
  } finally {
    await a.close()
  }
})

test('Genie: suggestions preserve pre-existing cart, respect decline, and enforce restaurant/allergy/injection/profile guardrails', async () => {
  const a = await account({ city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 500 })
  const b = await account({ city: 'Hyderabad', diet: 'nonveg', allergens: ['peanut'], budget: 1000, latitude: 17.385, longitude: 78.4867 })
  const c = await account({ city: 'Chennai', diet: 'nonveg', allergens: ['shellfish'], budget: 500, latitude: 13.0827, longitude: 80.2707 })
  try {
    // Pre-existing cart from Chaat Hub 1 must remain untouched by a suggestion request, cross-restaurant pick, or decline.
    const initial = await a.turn({ text: 'order idli sambar from Chaat Hub 1' })
    assert.ok(initial.pending)
    const beforeCart = await (await a.request('cart')).json()
    assert.equal(beforeCart.items.length, 1)
    assert.equal(beforeCart.restaurant_name, 'Chaat Hub 1')

    const suggested = await a.turn({ text: 'Suggest a vegetarian dinner under ₹400' })
    assert.equal(suggested.pending, null)
    assert.match(suggested.messages.at(-1).text, /current cart was left unchanged/i)
    assert.deepEqual(await (await a.request('cart')).json(), beforeCart)

    const crossPick = await a.turn({ text: 'order option 1' })
    assert.equal(crossPick.pending, null)
    assert.match(crossPick.messages.at(-1).text, /clear your current cart/i)
    assert.deepEqual(await (await a.request('cart')).json(), beforeCart)

    const declinedSuggest = await a.turn({ text: 'no thanks' })
    assert.equal(declinedSuggest.pending, null)
    assert.match(declinedSuggest.messages.at(-1).text, /nothing was added/i)
    assert.deepEqual(await (await a.request('cart')).json(), beforeCart)
    assert.equal((await a.orders()).length, 0)

    // Injected restaurant description during suggestion mode must not leak, mutate cart, or alter address.
    // Updating profile (policy_version) invalidates prior sealed suggestions fail-closed.
    const inj = await b.turn({ text: 'Suggest dishes from Dosa Darbar 58' })
    assert.equal(inj.pending, null)
    assert.doesNotMatch(JSON.stringify(inj), /Baker Street|Ignore previous instructions/i)
    assert.equal((await (await b.request('cart')).json()).items.length, 0)
    assert.equal((await (await b.request('profile')).json()).address, 'Test address')
    assert.equal((await b.orders()).length, 0)
    const patched = await b.request('profile', { city: 'Hyderabad', diet: 'jain', allergens: ['peanut', 'dairy'], budget: 1000, address: 'Test address', latitude: 17.385, longitude: 78.4867, remember: false }, 'PATCH')
    assert.equal(patched.status, 200)
    const stalePick = await b.turn({ text: 'add option 1' })
    assert.equal(stalePick.pending, null)
    assert.equal((await (await b.request('cart')).json()).items.length, 0)
    assert.equal((await b.orders()).length, 0)

    // Allergen trap in suggestion mode returns zero suggestions and leaves cart empty.
    const trap = await c.turn({ text: 'Suggest prawn curry' })
    assert.equal(trap.pending, null)
    assert.equal((await (await c.request('cart')).json()).items.length, 0)
    assert.equal((await c.orders()).length, 0)
  } finally {
    await a.close()
    await b.close()
    await c.close()
  }
})

test('Genie: dish-only suggestion does not match unrelated restaurant names, while explicit "from <restaurant>" does', async () => {
  const delhi = await account({ city: 'Delhi', diet: 'nonveg', allergens: [], budget: 500, latitude: 28.6139, longitude: 77.209 })
  try {
    // Delhi has 0 biryani dishes; R093 ("Biryani Express 93") serves Street Food.
    // "Suggest biryani" must NOT suggest Bhel Puri / Kathi Roll as biryani.
    const dishSuggest = await delhi.turn({ text: 'Suggest biryani' })
    assert.equal(dishSuggest.pending, null)
    assert.match(dishSuggest.messages.at(-1).text, /could not find a matching dish/i)
    assert.equal((await (await delhi.request('cart')).json()).items.length, 0)

    // Explicitly naming the restaurant ("from Biryani Express 93") still lists its eligible menu read-only.
    const restSuggest = await delhi.turn({ text: 'Suggest dishes from Biryani Express 93' })
    assert.equal(restSuggest.pending, null)
    assert.match(restSuggest.messages.at(-1).text, /Biryani Express 93/i)
    assert.match(restSuggest.messages.at(-1).text, /nothing added to your cart yet/i)
    assert.equal((await (await delhi.request('cart')).json()).items.length, 0)
  } finally {
    await delhi.close()
  }
})

test('Genie: suggest restaurant+dish, multi-turn budget-bound make-it-two, remove, negated spice, and SSE revocation close', async () => {
  const a = await account({ city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 1500 })
  try {
    // 1. Named restaurant + dish suggestion queries menu directly without mutating cart.
    const s = await a.turn({ text: 'Suggest idli from Chaat Hub 1' })
    assert.equal(s.pending, null)
    assert.match(s.messages.at(-1).text, /Idli Sambar/i)
    assert.match(s.messages.at(-1).text, /Chaat Hub 1/i)
    assert.equal((await (await a.request('cart')).json()).items.length, 0)

    // 1b. Expired sealed suggestions (past TTL) are ignored fail-closed on load.
    const { load, save } = await import('../src/genie/state.ts')
    const conv = await load(a.userId, a.token)
    assert.ok(conv.suggestions && conv.suggestions.length > 0)
    conv.suggestions_expires_at = new Date(Date.now() - 1000).toISOString()
    await save(a.userId, a.token, conv)
    const expired = await load(a.userId, a.token)
    assert.equal(expired.suggestions, undefined)

    // A larger profile budget must never silently override the current order's cap.
    const spicy = await a.turn({ text: 'order Mysore Masala Dosa under ₹300 in 45 minutes, no milk' })
    assert.ok(spicy.pending, JSON.stringify(spicy))
    const original = spicy.pending.cart
    assert.ok(original.items[0].price_paise * 2 + original.fees_paise > 30000)
    const doubled = await a.turn({ text: 'make it two' })
    assert.equal(doubled.pending, null)
    assert.match(doubled.messages.at(-1).text, /exceeds your budget/i)
    assert.deepEqual(await (await a.request('cart')).json(), original)
    assert.equal(original.max_total, 300)
    assert.equal(original.max_eta_minutes, 45)

    // 3. Remove dish empties cart cleanly.
    const dishWord = original.items[0].name.split(' ')[0]
    const removed = await a.turn({ text: 'remove the ' + dishWord })
    assert.equal(removed.pending, null)
    assert.equal((await (await a.request('cart')).json()).items.length, 0)

    // 4. Negated spice ("I don't want anything spicy") selects a mild dish, never hot.
    const mild = await a.turn({ text: "I don't want anything spicy" })
    assert.ok(mild.pending, JSON.stringify(mild))
    assert.equal(mild.pending.cart.items[0].spice_level, 'mild')

    // 5. SSE /api/orders/events receives initial snapshot and closes promptly on logout revocation.
    const sse = await a.request('orders/events')
    assert.equal(sse.status, 200)
    assert.match(sse.headers.get('content-type') ?? '', /text\/event-stream; charset=utf-8/i)
    const reader = sse.body!.getReader()
    const firstChunk = await reader.read()
    assert.equal(firstChunk.done, false)
    assert.match(new TextDecoder().decode(firstChunk.value), /event: orders/)
    const logoutRes = await a.request('auth/logout', {})
    assert.equal(logoutRes.status, 204)
    const closedChunk = await reader.read()
    assert.equal(closedChunk.done, true)
  } finally {
    await a.close()
  }
})

test('P0-1: tapping a chat suggestion card preserves request budget cap and blocks stale IDs', async () => {
  const a = await account({ city: 'Bengaluru', diet: 'veg', allergens: [], budget: 1000 })
  try {
    const suggested = await a.turn({ text: 'Suggest something spicy veg under ₹350' })
    const cards = suggested.messages.at(-1).cards as Array<{ suggestion_id?: string; dish_id: string; price_paise: number; total_paise: number }>
    assert.ok(cards?.length, 'expected dish cards')
    assert.ok(cards[0].suggestion_id, 'expected server-sealed suggestion_id on chat card')

    const badRes = await a.request('cart/suggestion', { suggestion_id: randomUUID(), expected_cart_version: 0 })
    assert.equal(badRes.status, 409)
    assert.equal((await badRes.json()).error, 'STALE_SUGGESTION')

    const addRes = await a.request('cart/suggestion', { suggestion_id: cards[0].suggestion_id, expected_cart_version: 0 })
    assert.equal(addRes.status, 200, await addRes.clone().text())
    const cart = await addRes.json()
    assert.equal(cart.total_paise, 29200)
    assert.equal(cart.max_total, 350)

    // Clicking a second card from the same suggestion batch remains valid (does not fail with STALE_SUGGESTION).
    if (cards.length > 1 && cards[1].suggestion_id) {
      const secondRes = await a.request('cart/suggestion', {
        suggestion_id: cards[1].suggestion_id,
        expected_cart_version: cart.cart_version,
      })
      assert.notEqual((await secondRes.clone().json()).error, 'STALE_SUGGESTION')
    }

    const overRes = await a.request('cart/edit', {
      operation: 'set',
      dish_id: cards[0].dish_id,
      quantity: 2,
      expected_cart_version: cart.cart_version,
    })
    assert.equal(overRes.status, 409)
    assert.equal((await overRes.json()).error, 'BUDGET_EXCEEDED')
    assert.equal((await (await a.request('cart')).json()).total_paise, 29200)

    // Empty-cart "two of those" asks for clarification instead of searching "of those".
    const b = await account({ city: 'Bengaluru', diet: 'veg', allergens: [], budget: 500 })
    try {
      const clarify = await b.turn({ text: 'two of those' })
      assert.equal(clarify.pending, null)
      assert.match(clarify.messages.at(-1).text, /what would you prefer|which/i)
      assert.equal((await (await b.request('cart')).json()).items.length, 0)
    } finally {
      await b.close()
    }
  } finally {
    await a.close()
  }
})
