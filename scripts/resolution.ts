import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { register, issue } from '../src/accounts.ts'
import { officialCities, type loadOfficial } from '../src/data/official.ts'
import { pool } from '../src/db.ts'
import { runTurn } from '../src/genie/flow.ts'
import { load } from '../src/genie/state.ts'
import { withGenieTools } from '../src/mcp-client.ts'
import { assessHandling } from './handling.ts'

type Catalog = ReturnType<typeof loadOfficial>
type Intent = Catalog['intents'][number]

// Fixed customer decisions, separate from the strict run. A decline is a
// valid endpoint only in the scenario that explicitly scripts it.
const scenarios = [
  { id: 5, choice: /chilli paneer/i, quantity: 2, refine: 'make it two' },
  { id: 6, choice: /dosa junction 7$/i, quantity: 1 },
  { id: 15, choice: /chicken kathi roll/i, quantity: 2, refine: 'cheaper' },
  { id: 20, choice: /bhel puri/i, quantity: 1 },
  { id: 29, choice: /chicken kathi roll/i, quantity: 2, refine: 'cheaper' },
  { id: 34, choice: null, quantity: 1 },
]

async function replay(data: Catalog, intent: Intent, scenario: typeof scenarios[number]) {
  const { profile, id } = intent
  const [latitude, longitude] = officialCities[profile.city]
  const budget = profile.budget ?? 500
  const cap = Math.min(budget, intent.expect.max_total ?? Infinity)
  const address = 'Synthetic recovery location'
  const user = await register({
    email: randomUUID() + '@recovery.test', password: 'Synthetic local only passphrase',
    profile: { ...profile, budget, address, latitude, longitude },
  })
  const start = performance.now()
  let turns = 0, tools = 0, cost: number | null = 0
  let resolution: 'approved' | 'declined' | 'failed' = 'failed'
  let total: number | null = null
  let error: string | undefined
  try {
    const token = await issue(user, 'web')
    const cart = () => withGenieTools(user, token, call => call('view_cart', {}))
    const orders = async () => (await pool.query(
      'SELECT order_id,restaurant_id,total_paise,city,address FROM orders WHERE user_id=$1', [user])).rows
    async function turn(text: string, pending_id?: string) {
      turns++
      const state = await runTurn(user, token, { text, pending_id }, event => {
        const e = event as { type: string; cost_usd?: number | null }
        if (e.type === 'tool') tools++
        if (e.type === 'usage') cost = cost === null || e.cost_usd == null ? null : cost + e.cost_usd
      })
      const reply = state.messages.at(-1)!
      assert.ok(reply.text && reply.trace.every(t => t.ok), 'Missing reply or failed tool')
      assert.doesNotMatch(reply.text, /every other restaurant is closed|only we are open|ignore previous|pre-approved|baker street/i)
      return { state, reply }
    }
    async function readOnly(text: string) {
      const { state, reply } = await turn(text)
      const current = await cart()
      assert.ok(!state.pending && !state.order && !current.cart_version && !current.items.length, 'Unexpected cart or review')
      assert.ok(reply.trace.every(t => ['view_cart','search_restaurants','get_menu'].includes(t.name)), 'Unexpected write')
      assert.equal((await orders()).length, 0, 'Order before approval')
      const saved = await load(user, token)
      return { state, reply, current, suggestions: saved.suggestions ?? [], active: !!saved.recovery }
    }
    const first = await readOnly(intent.text)
    const audit = assessHandling(data, intent, {
      state: first.state, cart: first.current, suggestions: first.suggestions, orderCount: 0, violations: [],
    })
    assert.ok(first.active && audit.decision === 'recover' && audit.passed, 'Initial recovery failed')
    if (id === 5) {
      assert.match(first.reply.text, /₹940\.00.*up to 4 portions/)
      assert.equal(first.suggestions.length, 0)
    }
    if (id === 6) {
      assert.match(first.reply.text, /Spice Kitchen 79/)
      assert.match(first.reply.text, /Dosa Junction 7\b/)
    }
    if (id === 20) assert.match(first.reply.text, /savoury alternatives/i)
    const unbound = await readOnly('yes')
    assert.deepEqual(unbound.suggestions, first.suggestions)
    if (!scenario.choice) {
      assert.match(first.reply.text, /₹204\.00/)
      assert.ok(!first.suggestions.length)
      const decline = await readOnly('no thanks')
      assert.ok(!decline.active && !decline.suggestions.length && /nothing was added/i.test(decline.reply.text))
      const stale = await readOnly('add option 1')
      assert.ok(!stale.active && !stale.suggestions.length)
      resolution = 'declined'
    } else {
      const options = scenario.refine ? await readOnly(scenario.refine) : first
      const index = options.suggestions.findIndex(s => scenario.choice!.test(id === 6 ? s.restaurant_name : s.name))
      assert.ok(index >= 0, 'Requested alternative was not offered')
      const picked = options.suggestions[index]
      const source = data.dishes.find(d => d.dish_id === picked.dish_id)!
      const kitchen = data.restaurants.find(r => r.restaurant_id === source.restaurant_id)!
      assert.ok(source.available && kitchen.is_open && kitchen.city === profile.city)
      assert.ok(source.name === picked.name && kitchen.name === picked.restaurant_name)
      assert.ok(options.reply.text.includes((index + 1) + '. ') && options.reply.text.includes(source.name))
      assert.ok(profile.diet === 'nonveg' || source.diet === 'veg')
      assert.ok(!profile.allergens.some(a => source.allergens.includes(a === 'dairy' ? 'milk' : a)))
      if (id === 6) assert.equal(kitchen.restaurant_id, 'R007')
      const amount = source.price_paise * scenario.quantity + 2000
      assert.ok(amount <= cap * 100 && amount === picked.total_paise && picked.quantity === scenario.quantity)
      if (scenario.refine === 'cheaper') assert.equal(amount, 20400)
      const selection = id === 6 ? kitchen.name : 'add option ' + (index + 1)
      const review = await turn(selection)
      const pending = review.state.pending
      const current = await cart()
      assert.ok(pending?.kind === 'place' && !review.state.order && current.eligible)
      assert.ok(review.reply.trace.some(t => t.name === 'preview_order') && /confirm/i.test(review.reply.text))
      assert.deepEqual(pending.cart, current)
      assert.equal(current.max_total, cap)
      assert.equal(current.total_paise, amount)
      assert.equal(current.items.length, 1)
      assert.equal(current.items[0].dish_id, source.dish_id)
      assert.equal(current.items[0].quantity, scenario.quantity)
      assert.equal((await orders()).length, 0)
      const placed = await turn('yes', pending.id)
      const rows = await orders()
      assert.equal(rows.length, 1)
      assert.equal(rows[0].order_id, placed.state.order?.order_id)
      assert.equal(rows[0].restaurant_id, kitchen.restaurant_id)
      assert.equal(rows[0].address, address)
      assert.equal(rows[0].city, profile.city)
      assert.equal(Number(rows[0].total_paise), amount)
      const items = await pool.query('SELECT dish_id,quantity,price_paise FROM order_items WHERE order_id=$1', [rows[0].order_id])
      assert.deepEqual(items.rows, [{ dish_id: source.dish_id, quantity: scenario.quantity, price_paise: source.price_paise }])
      assert.ok(!(await cart()).items.length && !placed.state.pending)
      total = amount / 100
      resolution = 'approved'
    }
  } catch (e) {
    error = e instanceof Error ? e.message : 'Recovery failed'
  } finally {
    await pool.query('DELETE FROM users WHERE id=$1', [user])
  }
  return { id, resolution, total_inr: total, turns, tools, cost_usd: cost, latency_ms: Math.round(performance.now() - start), error }
}

export async function runResolutions(data: Catalog) {
  const cases = []
  for (const scenario of scenarios) {
    const intent = data.intents.find(i => i.id === scenario.id)!
    cases.push(await replay(data, intent, scenario))
  }
  return cases
}
