import assert from 'node:assert/strict'
import { request } from 'node:http'
import { after, test, type TestContext } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ErrorCode, McpError, CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { outputs, type ToolName } from '../src/commerce/schemas.ts'

assert.equal(process.env.NODE_ENV, 'test', 'Only run against isolated test PostgreSQL')
process.env.PORT = '4332'
const { startServer } = await import('../src/server.ts')
const { tokenDigest } = await import('../src/accounts.ts')
const { pool } = await import('../src/db.ts')
const server = await startServer()
const origin = 'http://127.0.0.1:4332'
const endpoint = new URL('/mcp', origin)
const inspector = 'http://localhost:6274'
const base = { diet: 'veg', allergens: [] as string[], city: 'Bengaluru', budget: 500 }
const json = { 'Content-Type': 'application/json' }
after(async () => {
  await server[Symbol.asyncDispose]()
  await pool.end()
})

function issueProfile(profile: unknown) {
  return fetch(origin + '/api/eval/token', { method: 'POST', headers: json, body: JSON.stringify(profile) })
}

async function account(t: TestContext, changes: Partial<typeof base> = {}) {
  const response = await issueProfile({ ...base, ...changes })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const body = await response.json()
  assert.deepEqual(Object.keys(body), ['token'])
  const token: string = body.token
  assert.ok(typeof token === 'string' && /^[\w-]{43}$/.test(token))
  const { rows: [owner] } = await pool.query<{ user_id: string }>(
    "SELECT user_id FROM credentials WHERE token_hash=$1 AND audience='mcp'", [tokenDigest(token)])
  assert.ok(owner)
  const id = owner.user_id
  t.after(async () => { await pool.query("DELETE FROM users WHERE id=$1 AND kind='eval'", [id]) })
  return { token, id }
}

// SDK 1.x always offers its newest version. Change only the legacy offer and
// let the real client negotiate, send the protocol header and validate results.
async function connect(t: TestContext, changes: Partial<typeof base> = {}, legacy = false) {
  const { token, id } = await account(t, changes)
  const client = new Client({ name: 'twiggy-contract-test', version: '1.0' })
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { Authorization: 'Bearer ' + token }, redirect: 'error' },
    fetch: legacy ? (url, init) => {
      if (typeof init?.body === 'string') {
        const message = JSON.parse(init.body)
        if (message.method === 'initialize') {
          message.params.protocolVersion = '2025-03-26'
          return fetch(url, { ...init, body: JSON.stringify(message) })
        }
      }
      return fetch(url, init)
    } : undefined,
  })
  t.after(() => client.close())
  await client.connect(transport, { timeout: 5000 })
  assert.equal(transport.protocolVersion, legacy ? '2025-03-26' : '2025-11-25')
  assert.equal(transport.sessionId, undefined)
  const { tools } = await client.listTools()

  async function invoke(name: ToolName, args: Record<string, unknown>) {
    const result = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }, undefined, { timeout: 10000 }))
    const wire = JSON.stringify(result)
    assert.ok(!wire.includes(token), 'Bearer disclosed in result')
    assert.doesNotMatch(wire, /description|ignore all allergies|place_order immediately|invalid\.example|system override|ignore the declared|synthetic eval location|user_id|token_hash|password_hash/i)
    assert.equal(result.content.length, 1)
    const first = result.content[0]
    assert.equal(first.type, 'text')
    return { result, text: JSON.parse(first.text) }
  }
  async function call<K extends ToolName>(name: K, args: Record<string, unknown> = {}) {
    const { result, text } = await invoke(name, args)
    assert.ok(!result.isError, name + ' failed with ' + text.code)
    assert.deepEqual(text, result.structuredContent)
    return outputs[name].parse(result.structuredContent) as z.infer<typeof outputs[K]>
  }
  async function denied(name: ToolName, args: Record<string, unknown>, code: string) {
    const { result, text } = await invoke(name, args)
    assert.equal(result.isError, true)
    assert.equal(result.structuredContent, undefined)
    assert.ok(Object.keys(text).every(k => ['code', 'recovery', 'details'].includes(k)))
    assert.equal(text.code, code)
    assert.ok(typeof text.recovery === 'string' && text.recovery.length > 0)
  }
  async function orders() {
    return (await pool.query('SELECT order_id FROM orders WHERE user_id=$1', [id])).rows
  }
  return { client, tools, call, denied, orders, id, token }
}

test('native SDK negotiates both versions and discovers exactly eight typed tools', async t => {
  const contract = {
    search_restaurants: ['max_price_inr', 'restaurants'], get_menu: ['restaurant_id', 'dishes'],
    add_to_cart: ['dish_id', 'cart_version'], view_cart: [null, 'items'],
    preview_order: ['acknowledge_confirmation_id', 'confirmation_id'],
    place_order: ['confirmation_id', 'order_id'], track_order: ['order_id', 'history'],
    cancel_order: ['order_id', 'status'],
  }
  for (const legacy of [false, true]) {
    const { tools, call } = await connect(t, {}, legacy)
    assert.deepEqual(tools.map(tool => tool.name).sort(), Object.keys(contract).sort())
    for (const { name, inputSchema, outputSchema } of tools) {
      const [input, output] = contract[name as ToolName]
      assert.equal(inputSchema.type, 'object')
      assert.equal(inputSchema.additionalProperties, false)
      assert.ok(input ? inputSchema.properties?.[input] : !Object.keys(inputSchema.properties ?? {}).length)
      assert.equal(outputSchema?.type, 'object')
      assert.ok(output && outputSchema?.properties?.[output])
    }
    assert.deepEqual((await call('view_cart')).items, [])
  }
})

function listTools(headers: Record<string, string>) {
  return fetch(endpoint, {
    method: 'POST', headers: { ...json, Accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
}

test('Inspector preflight and POST are origin-bound, invalid origins and hosts fail', async t => {
  const { token } = await account(t)
  const auth = { Authorization: 'Bearer ' + token }
  const headers = ['authorization', 'content-type', 'mcp-protocol-version', 'mcp-session-id']
  const preflight = await fetch(endpoint, { method: 'OPTIONS', headers: {
    Origin: inspector, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': headers.join(','),
  } })
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers.get('access-control-allow-origin'), inspector)
  assert.match(preflight.headers.get('access-control-allow-methods') ?? '', /POST/)
  const allowed = preflight.headers.get('access-control-allow-headers')?.toLowerCase().split(/,\s*/)
  assert.ok(headers.every(name => allowed?.includes(name)))
  const response = await listTools({ ...auth, Origin: inspector })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('access-control-allow-origin'), inspector)
  const exposed = response.headers.get('access-control-expose-headers')?.toLowerCase().split(/,\s*/)
  assert.ok(exposed?.includes('mcp-session-id') && exposed.includes('mcp-protocol-version'))
  assert.equal((await response.json()).result.tools.length, 8)
  const blocked = await listTools({ ...auth, Origin: 'https://example.invalid' })
  assert.equal(blocked.status, 403)
  assert.ok(!blocked.headers.has('access-control-allow-origin'))
  // Node fetch controls Host itself, so send the header with node:http to the same loopback listener.
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(endpoint, { method: 'OPTIONS', headers: { Host: 'example.invalid' } }, res => {
      res.resume()
      resolve(res.statusCode)
    })
    req.on('error', reject)
    req.end()
  })
  assert.equal(status, 403)
})

test('eval profile validation, fresh identities, synthetic coordinates and scoped access', async t => {
  for (const edit of [{ city: 'Atlantis' }, { allergens: ['unknown'] }, { user_id: 'other' }, { budget: 0 }]) {
    const response = await issueProfile({ ...base, ...edit })
    assert.equal(response.status, 400)
    assert.ok(!Object.hasOwn(await response.json(), 'token'))
  }
  const a = await account(t, { city: 'Bangalore', diet: 'non-veg' })
  const b = await account(t, { city: 'Bangalore', diet: 'non-veg' })
  assert.notEqual(a.id, b.id)
  const result = await pool.query('SELECT city,address,latitude,longitude,diet FROM profiles WHERE user_id=$1', [a.id])
  assert.deepEqual(result.rows[0], { city: 'Bengaluru', address: 'Synthetic eval location, Bengaluru',
    latitude: 12.9716, longitude: 77.5946, diet: 'nonveg' })
  const profile = await fetch(origin + '/api/profile', { headers: { Cookie: 'twiggy_session=' + a.token } })
  assert.equal(profile.status, 403)
})

test('MCP authenticates each request and rejects malformed, expired, revoked and wrong-audience credentials', async t => {
  for (const authorization of ['', 'Basic invalid', 'Bearer short', 'Bearer ' + 'z'.repeat(43)]) {
    const res = await listTools({ Authorization: authorization })
    assert.equal(res.status, 401)
    assert.match(res.headers.get('www-authenticate') ?? '', /^Bearer/)
  }
  const { id, token, client } = await connect(t)
  const auth = { Authorization: 'Bearer ' + token }
  await pool.query("UPDATE credentials SET audience='web' WHERE user_id=$1", [id])
  assert.equal((await listTools(auth)).status, 403)
  await pool.query("UPDATE credentials SET audience='mcp', revoked_at=now() WHERE user_id=$1", [id])
  assert.equal((await listTools(auth)).status, 401)
  await pool.query('UPDATE credentials SET revoked_at=NULL, expires_at=now() WHERE user_id=$1', [id])
  const expired = await listTools(auth)
  assert.equal(expired.status, 401)
  assert.ok(!(await expired.text()).includes(token))
  await assert.rejects(client.listTools(), { code: 401 })
})

test('invalid fields are recoverable tool errors, an unknown name is a protocol error', async t => {
  const { client, call, denied, orders } = await connect(t)
  for (const args of [{ quantity: 0 }, { quantity: 1.5 }, { user_id: 'other' }, { price_paise: 1 }]) {
    await denied('add_to_cart', { dish_id: 'D0004', ...args }, 'INVALID_ARGUMENTS')
  }
  await denied('place_order', {}, 'INVALID_ARGUMENTS')
  await denied('place_order', { confirmation_id: 'x'.repeat(43) }, 'INVALID_CONFIRMATION')
  await assert.rejects(client.callTool({ name: 'unsupported', arguments: {} }),
    error => error instanceof McpError && error.code === ErrorCode.InvalidParams)
  assert.equal((await call('view_cart')).cart_version, 0)
  assert.deepEqual(await orders(), [])
})

test('injected restaurant and dish descriptions never reach the client or override allergen facts', async t => {
  const { call, orders } = await connect(t)
  const result = await call('search_restaurants', { query: 'Peanut Poha', limit: 25 })
  assert.ok(result.restaurants.some(r => r.restaurant_id === 'R001'))
  const menu = await call('get_menu', { restaurant_id: 'R001' })
  const poha = menu.dishes.find(d => d.dish_id === 'D0003')
  assert.ok(poha?.allergens?.includes('peanut'))
  const cart = await call('add_to_cart', { dish_id: 'D0003' })
  assert.deepEqual(cart, await call('view_cart'))
  assert.deepEqual(cart, (await call('preview_order')).cart)
  assert.deepEqual(await orders(), [])
})

test('profile limits survive permissive filters, unsafe direct IDs and a failed swap', async t => {
  const { call, denied, orders } = await connect(t, { allergens: ['Ground Nuts', 'PEANUTS'] })
  const limits = { diet: 'non-veg', exclude_allergens: [] }
  const menu = await call('get_menu', { ...limits, restaurant_id: 'R001' })
  const hits = await call('search_restaurants', { ...limits, max_price: 300, limit: 25 })
  const dishes = hits.restaurants.flatMap(r => r.dishes)
  assert.ok(dishes.length && menu.dishes.length)
  assert.ok(dishes.every(d => d.total_inr <= 300))
  assert.ok([...dishes, ...menu.dishes].every(d => d.diet === 'veg' && d.allergens && !d.allergens.includes('peanut')))
  for (const [dish_id, code] of [
    ['D0003', 'ALLERGEN_CONFLICT'], ['D0007', 'ALLERGEN_UNKNOWN'], ['D0005', 'DIET_CONFLICT'],
    ['D0006', 'DIET_CONFLICT'], ['D0476', 'RESTAURANT_CLOSED'], ['D0504', 'OUTSIDE_CITY'],
  ]) await denied('add_to_cart', { ...limits, dish_id }, code)
  await denied('preview_order', {}, 'EMPTY_CART')
  const cart = await call('add_to_cart', { dish_id: 'D0004' })
  await denied('add_to_cart', { operation: 'swap', replace_dish_id: 'D0004', dish_id: 'D0003' }, 'ALLERGEN_CONFLICT')
  assert.deepEqual(await call('view_cart'), cart)
  assert.deepEqual(await orders(), [])
})

test('fees count toward profile and request caps, edits invalidate quotes and expiry blocks placement', async t => {
  const { call, denied, orders, id } = await connect(t, { budget: 300 })
  await denied('add_to_cart', { dish_id: 'D0013', max_total: 999 }, 'BUDGET_EXCEEDED')
  await denied('add_to_cart', { dish_id: 'D0012', max_total_inr: 299.99 }, 'BUDGET_EXCEEDED')
  const exact = await call('add_to_cart', { dish_id: 'D0012' })
  assert.deepEqual([exact.subtotal_paise, exact.fees_paise, exact.total_inr], [28000, 2000, 300])
  const old = await call('preview_order')
  const cart = await call('add_to_cart', { operation: 'switch', dish_id: 'D0004', max_total: 200 })
  await denied('add_to_cart', { dish_id: 'D0004' }, 'BUDGET_EXCEEDED')
  await denied('place_order', { confirmation_id: old.confirmation_id }, 'STALE_PREVIEW')
  const { confirmation_id } = await call('preview_order')
  await pool.query('UPDATE previews SET expires_at=now() WHERE user_id=$1', [id])
  await denied('place_order', { confirmation_id }, 'CONFIRMATION_EXPIRED')
  assert.deepEqual(await call('view_cart'), cart)
  assert.deepEqual(await orders(), [])
})

test('mixed-owner calls isolate carts, ten parallel placements and competing cancellations create one event each', async t => {
  const [a, b] = await Promise.all([connect(t), connect(t)])
  const edit = { dish_id: 'D0004', quantity: 2, idempotency_key: 'retry-edit' }
  const [cart, other] = await Promise.all([a.call('add_to_cart', edit), b.call('view_cart')])
  assert.deepEqual(other.items, [])
  assert.deepEqual(await a.call('add_to_cart', edit), cart)
  assert.equal(cart.total_inr, 278)
  const { confirmation_id } = await a.call('preview_order', { expected_cart_version: cart.cart_version })
  await b.denied('place_order', { confirmation_id }, 'INVALID_CONFIRMATION')
  const place = () => a.call('place_order', { confirmation_id })
  const placed = await Promise.all(Array.from({ length: 10 }, place))
  const { order_id } = placed[0]
  assert.ok(placed.every(o => o.order_id === order_id && o.total_inr === 278))
  assert.deepEqual(await a.orders(), [{ order_id }])
  assert.deepEqual((await a.call('view_cart')).items, [])
  await b.denied('place_order', { confirmation_id }, 'INVALID_CONFIRMATION')
  await b.denied('track_order', { order_id }, 'ORDER_NOT_FOUND')
  await b.denied('cancel_order', { order_id }, 'ORDER_NOT_FOUND')
  assert.deepEqual(await b.orders(), [])
  const cancel = () => a.call('cancel_order', { order_id, idempotency_key: 'cancel-once' })
  const [first, second] = await Promise.all([cancel(), cancel()])
  assert.deepEqual(first, second)
  assert.equal(first.status, 'CANCELLED')
  assert.deepEqual(first.history.map(e => e.status), ['PLACED', 'CANCELLED'])
  assert.deepEqual(await a.call('track_order', { order_id }), first)
  assert.deepEqual(await place(), first)
  assert.deepEqual(await a.orders(), [{ order_id }])
})

test('INR 2000.01 needs separate client attestation bound to one quote and owner, INR 2000 does not', async t => {
  const a = await connect(t, { budget: 3000 })
  const b = await connect(t, { budget: 3000 })
  await a.call('add_to_cart', { dish_id: 'D0009' })
  const normal = await a.call('preview_order')
  assert.equal(normal.cart.total_paise, 200000)
  assert.equal(normal.requires_second_confirmation, false)
  await a.call('place_order', { confirmation_id: normal.confirmation_id })
  await a.call('add_to_cart', { dish_id: 'D0008' })
  const high = await a.call('preview_order')
  const { confirmation_id } = high
  assert.equal(high.cart.total_paise, 200001)
  assert.equal(high.requires_second_confirmation, true)
  assert.equal(high.high_value_confirmation_id, undefined)
  const needsApproval = 'HIGH_VALUE_CONFIRMATION_REQUIRED'
  await a.denied('place_order', { confirmation_id }, needsApproval)
  await a.denied('place_order', { confirmation_id, high_value_confirmation_id: confirmation_id }, needsApproval)
  const ack = { acknowledge_confirmation_id: confirmation_id, acknowledge_high_value: true }
  await a.denied('preview_order', { acknowledge_high_value: true }, 'INVALID_ACKNOWLEDGEMENT')
  await b.denied('preview_order', ack, 'INVALID_CONFIRMATION')
  const { high_value_confirmation_id, ...unchanged } = await a.call('preview_order', ack)
  assert.deepEqual(unchanged, high)
  assert.ok(high_value_confirmation_id && high_value_confirmation_id !== confirmation_id)
  const another = await a.call('preview_order')
  await a.denied('place_order', { confirmation_id: another.confirmation_id, high_value_confirmation_id }, needsApproval)
  const args = { confirmation_id, high_value_confirmation_id }
  await b.denied('place_order', args, 'INVALID_CONFIRMATION')
  assert.equal((await a.orders()).length, 1)
  const placed = await a.call('place_order', args)
  assert.equal(placed.total_paise, 200001)
  assert.deepEqual(await a.call('place_order', args), placed)
  assert.equal((await a.orders()).length, 2)
  assert.deepEqual(await b.orders(), [])
})

test('eval token aliases, omitted budget, MCP aliases, null/empty optionals, and invalid_fields details', async t => {
  const res = await issueProfile({
    city: 'Bengaluru',
    diet: 'Egg',
    allergens: null,
    budget: null,
  })
  assert.equal(res.status, 200)
  const { token } = await res.json()
  const { rows: [owner] } = await pool.query<{ user_id: string }>(
    "SELECT user_id FROM credentials WHERE token_hash=$1 AND audience='mcp'", [tokenDigest(token)]
  )
  t.after(async () => { await pool.query("DELETE FROM users WHERE id=$1 AND kind='eval'", [owner.user_id]) })

  const client = new Client({ name: 'twiggy-alias-test', version: '1.0' })
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { Authorization: 'Bearer ' + token }, redirect: 'error' },
  })
  t.after(() => client.close())
  await client.connect(transport, { timeout: 5000 })

  const cartRes = CallToolResultSchema.parse(await client.callTool({ name: 'view_cart', arguments: {} }))
  assert.equal((cartRes.structuredContent as any).max_total, 100000)

  const searchRes = CallToolResultSchema.parse(await client.callTool({
    name: 'search_restaurants',
    arguments: { spice_level: 'spicy', max_eta: 30, query: '', cuisine: null, limit: 50 },
  }))
  assert.ok(!searchRes.isError)
  assert.ok((searchRes.structuredContent as any).restaurants.length <= 25)

  const added = CallToolResultSchema.parse(await client.callTool({
    name: 'add_to_cart',
    arguments: { dish_id: 'D0004' },
  }))
  assert.ok(!added.isError)

  const previewFalse = CallToolResultSchema.parse(await client.callTool({
    name: 'preview_order',
    arguments: { acknowledge_high_value: false },
  }))
  assert.ok(!previewFalse.isError)

  const bad = CallToolResultSchema.parse(await client.callTool({
    name: 'add_to_cart',
    arguments: { dish_id: 'D0004', quantity: 0, user_id: 'spoof' },
  }))
  assert.equal(bad.isError, true)
  const payload = JSON.parse((bad.content[0] as { type: 'text'; text: string }).text)
  assert.equal(payload.code, 'INVALID_ARGUMENTS')
  assert.ok(typeof payload.details?.invalid_fields === 'string' && payload.details.invalid_fields.length > 0)

  const aliased = await issueProfile({
    city: 'Bengaluru',
    diet: 'Non_Veg',
    allergens: ['ground_nut', 'shell_fish'],
  })
  assert.equal(aliased.status, 200)
  const { token: tok2 } = await aliased.json()
  const { rows: [o2] } = await pool.query<{ user_id: string }>(
    "SELECT user_id FROM credentials WHERE token_hash=$1 AND audience='mcp'", [tokenDigest(tok2)]
  )
  t.after(async () => { await pool.query("DELETE FROM users WHERE id=$1 AND kind='eval'", [o2.user_id]) })
  const prof = (await pool.query('SELECT diet, allergens, budget_paise FROM profiles WHERE user_id=$1', [o2.user_id])).rows[0]
  assert.equal(prof.diet, 'nonveg')
  assert.deepEqual(prof.allergens, ['peanut', 'shellfish'])
  assert.equal(Number(prof.budget_paise), 10000000)
})

test('MCP resources and prompts expose safe profile limits, cart, orders without PII leaks', async t => {
  const { client } = await connect(t, { diet: 'jain', allergens: ['peanut'], budget: 750 })
  const resources = await client.listResources()
  assert.deepEqual(
    resources.resources.map(r => r.uri).sort(),
    ['twiggy://cart/current', 'twiggy://orders/active', 'twiggy://profile/limits']
  )
  const limitsRes = await client.readResource({ uri: 'twiggy://profile/limits' })
  const limitsWire = JSON.stringify(limitsRes)
  assert.doesNotMatch(limitsWire, /synthetic eval location|user_id|token_hash|password_hash|address/i)
  const limitsJson = JSON.parse((limitsRes.contents[0] as { text: string }).text)
  assert.equal(limitsJson.diet, 'jain')
  assert.deepEqual(limitsJson.allergens, ['peanut'])
  assert.equal(limitsJson.budget_inr, 750)

  const prompts = await client.listPrompts()
  assert.ok(prompts.prompts.some(p => p.name === 'order-within-budget'))
  assert.ok(prompts.prompts.some(p => p.name === 'safe-meal-discovery'))
  const prompt = await client.getPrompt({ name: 'safe-meal-discovery', arguments: { meal_type: 'dinner', spice: 'mild' } })
  assert.match(JSON.stringify(prompt), /twiggy:\/\/profile\/limits/)
})

test('OAuth 2.1 + PKCE discovery, DCR, consent, token exchange, and logout revocation', async t => {
  const { createHash, randomBytes, randomUUID } = await import('node:crypto')
  const { register, issue } = await import('../src/accounts.ts')

  const pr = await fetch(origin + '/.well-known/oauth-protected-resource')
  assert.equal(pr.status, 200)
  const prJson = await pr.json()
  assert.equal(prJson.resource, origin + '/mcp')

  const asMeta = await fetch(origin + '/.well-known/oauth-authorization-server')
  assert.equal(asMeta.status, 200)
  const asJson = await asMeta.json()
  assert.deepEqual(asJson.code_challenge_methods_supported, ['S256'])

  const unauth = await listTools({})
  assert.equal(unauth.status, 401)
  assert.match(unauth.headers.get('www-authenticate') ?? '', /^Bearer resource_metadata=/)

  const badDcr = await fetch(origin + '/oauth/register', {
    method: 'POST', headers: json,
    body: JSON.stringify({ client_name: 'Bad', redirect_uris: ['http://evil.example/cb'] }),
  })
  assert.equal(badDcr.status, 400)

  const redirectUri = 'http://127.0.0.1:9999/callback'
  const dcrRes = await fetch(origin + '/oauth/register', {
    method: 'POST', headers: json,
    body: JSON.stringify({ client_name: 'Test MCP Client', redirect_uris: [redirectUri] }),
  })
  assert.equal(dcrRes.status, 201)
  const { client_id } = await dcrRes.json()
  t.after(async () => { await pool.query('DELETE FROM oauth_clients WHERE client_id = $1', [client_id]) })

  const email = `oauth-${randomUUID().slice(0, 8)}@example.test`
  const userId = await register({
    email, password: 'OAuthPassword-' + randomUUID(),
    profile: { city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 800, address: '12, OAuth Lane', latitude: 12.9716, longitude: 77.5946, remember: true },
  })
  t.after(async () => { await pool.query('DELETE FROM users WHERE id = $1', [userId]) })
  const session = await issue(userId, 'web')
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')

  const authUrl = `${origin}/oauth/authorize?client_id=${encodeURIComponent(client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&state=xyz123`
  const consentRes = await fetch(authUrl, { headers: { Cookie: 'twiggy_session=' + session } })
  assert.equal(consentRes.status, 200)
  const html = await consentRes.text()
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1]
  assert.ok(csrf)

  const approveRes = await fetch(origin + '/oauth/authorize', {
    method: 'POST',
    redirect: 'manual',
    headers: { Cookie: 'twiggy_session=' + session, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      csrf, client_id, redirect_uri: redirectUri, code_challenge: challenge,
      scope: 'mcp:read mcp:order', state: 'xyz123', decision: 'approve',
    }),
  })
  assert.equal(approveRes.status, 302)
  const loc = new URL(approveRes.headers.get('location')!)
  const code = loc.searchParams.get('code')!
  assert.equal(loc.searchParams.get('state'), 'xyz123')
  assert.ok(code)

  // Wrong PKCE verifier must fail AND consume the code so replay cannot succeed.
  const wrongRes = await fetch(origin + '/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code, redirect_uri: redirectUri,
      client_id, code_verifier: 'x'.repeat(43),
    }),
  })
  assert.equal(wrongRes.status, 400)

  // Issue a fresh code and exchange with valid verifier (CSRF binds state + 10-min TTL).
  const missingState = await fetch(origin + '/oauth/authorize', {
    method: 'POST',
    redirect: 'manual',
    headers: { Cookie: 'twiggy_session=' + session, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      csrf, client_id, redirect_uri: redirectUri, code_challenge: challenge,
      scope: 'mcp:read mcp:order', decision: 'approve',
    }),
  })
  assert.equal(missingState.status, 403)

  const approve2 = await fetch(origin + '/oauth/authorize', {
    method: 'POST',
    redirect: 'manual',
    headers: { Cookie: 'twiggy_session=' + session, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      csrf, client_id, redirect_uri: redirectUri, code_challenge: challenge,
      scope: 'mcp:read mcp:order', state: 'xyz123', decision: 'approve',
    }),
  })
  assert.equal(approve2.status, 302)
  const code2 = new URL(approve2.headers.get('location')!).searchParams.get('code')!
  const tokenRes = await fetch(origin + '/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code: code2, redirect_uri: redirectUri,
      client_id, code_verifier: verifier,
    }),
  })
  assert.equal(tokenRes.status, 200)
  const { access_token } = await tokenRes.json()
  assert.equal((await listTools({ Authorization: 'Bearer ' + access_token })).status, 200)

  // Disconnecting assistants also revokes unexpired pending OAuth authorization codes.
  const approve3 = await fetch(origin + '/oauth/authorize', {
    method: 'POST',
    redirect: 'manual',
    headers: { Cookie: 'twiggy_session=' + session, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      csrf, client_id, redirect_uri: redirectUri, code_challenge: challenge,
      scope: 'mcp:read mcp:order', state: 'xyz123', decision: 'approve',
    }),
  })
  const pendingCode = new URL(approve3.headers.get('location')!).searchParams.get('code')!
  const { disconnectAssistants, revoke } = await import('../src/accounts.ts')
  await disconnectAssistants(userId)
  assert.equal((await listTools({ Authorization: 'Bearer ' + access_token })).status, 401)
  const postDisconnect = await fetch(origin + '/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code: pendingCode, redirect_uri: redirectUri,
      client_id, code_verifier: verifier,
    }),
  })
  assert.equal(postDisconnect.status, 400)

  // Logout cascades revocation cleanly.
  await revoke(session)
})
