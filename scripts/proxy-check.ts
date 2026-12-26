import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer, request } from 'node:http'
import { once } from 'node:events'

assert.equal(process.env.NODE_ENV, 'test')
assert.equal(process.env.TWIGGY_DATASET, 'official')
process.env.PUBLIC_ORIGIN = 'https://twiggy.example.test'
process.env.TRUST_PROXY = '1'
process.env.PORT = '4337'
process.env.GENIE_PROVIDER = 'offline'

const { startServer } = await import('../src/server.ts')
const { register, issue } = await import('../src/accounts.ts')
const { pool } = await import('../src/db.ts')
const { runTurn } = await import('../src/genie/flow.ts')

const reserved = createServer().listen(Number(process.env.PORT), '127.0.0.1')
await once(reserved, 'listening')
const server = await startServer(reserved)
let id: string | undefined

function rawRequest(path: string, method: string, headers: Record<string, string>, body?: string) {
  return new Promise<{ status: number | undefined; headers: Record<string, string | string[] | undefined> }>((resolve, reject) => {
    const req = request('http://127.0.0.1:4337' + path, { method, headers }, res => {
      res.resume()
      resolve({ status: res.statusCode, headers: res.headers })
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

try {
  // 1. Health/ready probes allow loopback checks for PaaS/container orchestrators,
  // while API routes and app pages strictly enforce PUBLIC_ORIGIN Host.
  assert.equal((await fetch('http://127.0.0.1:4337/health')).status, 200)
  assert.equal((await fetch('http://127.0.0.1:4337/api/cities')).status, 403)
  const publicHealth = await rawRequest('/health', 'GET', { Host: 'twiggy.example.test' })
  assert.equal(publicHealth.status, 200)
  const wrongHostApi = await rawRequest('/api/cities', 'GET', { Host: 'evil.example.invalid' })
  assert.equal(wrongHostApi.status, 403)

  // 2. TRUST_PROXY=1 buckets rate limits per X-Forwarded-For client IP, not collapsing all clients onto 127.0.0.1.
  const badLogin = JSON.stringify({ email: 'rate@example.test', password: 'short' })
  const baseHeaders = {
    Host: 'twiggy.example.test',
    Origin: 'https://twiggy.example.test',
    'Content-Type': 'application/json',
    'X-Twiggy-Request': '1',
  }
  for (let i = 0; i < 20; i++) {
    const r = await rawRequest('/api/auth/login', 'POST', { ...baseHeaders, 'X-Forwarded-For': '203.0.113.10' }, badLogin)
    assert.equal(r.status, 400)
  }
  const throttled = await rawRequest('/api/auth/login', 'POST', { ...baseHeaders, 'X-Forwarded-For': '203.0.113.10' }, badLogin)
  assert.equal(throttled.status, 429)
  // A distinct client IP behind the proxy must NOT be blocked by the first IP's rate limit.
  const otherClient = await rawRequest('/api/auth/login', 'POST', { ...baseHeaders, 'X-Forwarded-For': '203.0.113.20' }, badLogin)
  assert.equal(otherClient.status, 400)

  // 3. Internal Genie MCP round-trip still succeeds under PUBLIC_ORIGIN.
  id = await register({
    email: randomUUID() + '@proxy.test',
    password: 'LocalOnlyTest!1234',
    profile: { city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 500, address: 'Test address', latitude: 12.9716, longitude: 77.5946 },
  })
  const token = await issue(id, 'web')
  const state = await runTurn(id, token, { text: 'order Mysore Masala Dosa' }, () => {})
  assert.ok(state.pending, JSON.stringify(state))
  console.log('Proxy check: Host enforcement, TRUST_PROXY per-IP rate limiting, and internal MCP round trip passed; real TLS not tested.')
} finally {
  if (id) await pool.query('DELETE FROM users WHERE id = $1', [id])
  await server[Symbol.asyncDispose]()
  await pool.end()
}
