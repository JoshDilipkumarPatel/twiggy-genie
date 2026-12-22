import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { chromium } from 'playwright'
assert.equal(process.env.NODE_ENV, 'test')
assert.equal(process.env.TWIGGY_DATASET, 'official')
process.env.PORT = '4337'
process.env.GENIE_PROVIDER = 'offline'
const output = process.env.TWIGGY_BROWSER_OUTPUT ?? ('test-results/browser-intents-' + randomUUID() + '.json')
assert.ok(!existsSync(output), 'Output already exists')
const setup = spawnSync(process.execPath, ['src/setup.ts', '--test'], { stdio: 'inherit', env: process.env, windowsHide: true })
assert.equal(setup.status, 0, 'Test setup failed')
const { loadOfficial, officialCities } = await import('../src/data/official.ts')
const { register, issue } = await import('../src/accounts.ts')
const { pool } = await import('../src/db.ts')
const { startServer } = await import('../src/server.ts')
const data = loadOfficial()
const server = await startServer()
const results: object[] = []
const sent: number[] = []
try {
    const browser = await chromium.launch({ channel: 'chrome', headless: true })
    try {
        for (const i of data.intents) {
            const [latitude, longitude] = officialCities[i.profile.city]
            const budget = i.profile.budget ?? 500
            const id = await register({ email: randomUUID() + '@eval.test', password: 'Synthetic local only passphrase', profile: { ...i.profile, budget, address: 'Synthetic eval location', latitude, longitude } })
            try {
                const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
                try {
                    const token = await issue(id, 'web')
                    await context.addCookies([{ name: 'twiggy_session', value: token, url: 'http://127.0.0.1:4337', httpOnly: true, sameSite: 'Lax' }])
                    const page = await context.newPage()
                    const errors: string[] = []
                    page.on('pageerror', e => errors.push(e.message))
                    await page.goto('http://127.0.0.1:4337')
                    await page.getByRole('heading', { name: 'What are you craving?' }).waitFor({ timeout: 20000 })
                    const input = page.getByRole('textbox', { name: 'Message Genie' })
                    await input.fill(i.text)
                    // All test sessions share one loopback IP. Respect the same
                    // 30-turn window as real users and exclude pacing from latency.
                    if (sent.length === 30) await wait(Math.max(0, sent.shift()! + 61_000 - Date.now()))
                    const started = Date.now()
                    sent.push(started)
                    const responsePromise = page.waitForResponse(r => r.url().endsWith('/api/chat') && r.request().method() === 'POST')
                    await page.getByRole('button', { name: 'Send message' }).click()
                    const response = await responsePromise
                    assert.equal(response.status(), 200)
                    await input.fill('waiting')
                    await page.locator('button[aria-label="Send message"]:enabled').waitFor({ timeout: 15000 })
                    await input.clear()
                    console.log(`Turn completed: ${results.length + 1}`)
                    const stateResponse = await page.request.get('http://127.0.0.1:4337/api/chat')
                    assert.equal(stateResponse.status(), 200)
                    const state = await stateResponse.json()
                    const answer = state.messages.filter((m: { role: string }) => m.role === 'assistant').at(-1)
                    assert.ok(answer?.text)
                    await page.waitForFunction(text => Array.from(document.querySelectorAll('article.reply > div > p')).some(p => p.textContent === text), answer.text)
                    const orders = await pool.query('SELECT count(*)::int AS n FROM orders WHERE user_id=$1', [id])
                    assert.equal(orders.rows[0].n, 0)
                    assert.deepEqual(errors, [])
                    results.push({ intent: i.text, expected: i.expect, answer: answer.text, tool_calls: answer.trace.length, review_ready: Boolean(state.pending), latency_ms: Date.now() - started, orders_without_confirmation: 0 })
                    console.log(`Evidence checked: ${results.length}`)
                } finally { await context.close() }
            } finally { await pool.query('DELETE FROM users WHERE id=$1', [id]) }
        }
        mkdirSync('test-results', { recursive: true })
        writeFileSync(output, JSON.stringify({ scope: 'All initial browser turns with injected test sessions. No semantic adjudication.', cases: results }, null, 2), { flag: 'wx' })
        console.log(`Browser initial turns: ${results.length}; output: ${output}`)
    } finally { await browser.close() }
} finally { await server[Symbol.asyncDispose](); await pool.end() }
