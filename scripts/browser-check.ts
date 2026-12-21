import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { chromium } from 'playwright'
import { MOJIBAKE_RE } from './eval-heuristics.ts'

assert.equal(process.env.NODE_ENV, 'test')
assert.equal(process.env.TWIGGY_DATASET, 'official')
process.env.PORT = '4335'
process.env.GENIE_PROVIDER ??= 'offline'

const { startServer } = await import('../src/server.ts')
const { pool } = await import('../src/db.ts')
const server = await startServer()
const browser = await chromium.launch({ channel: 'chrome', headless: true })
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
const errors: string[] = []
page.on('pageerror', e => errors.push(e.message))

const email = randomUUID() + '@twiggy.test'
const shotDir = process.env.TWIGGY_SCREENSHOT_DIR ?? 'screenshots'
mkdirSync(shotDir, { recursive: true })

try {
  // Exercise browser speech controls without recording audio or contacting a speech service.
  await page.addInitScript(() => {
    Object.defineProperty(window, 'SpeechRecognition', {value: class {
      onresult?: (e: unknown) => void
      onend?: () => void
      start() {
        setTimeout(() => {
          this.onresult?.({ results: [[{ transcript: 'yes' }]] })
          this.onend?.()
        }, 20)
      }
      abort() {}
    }})
    window.speechSynthesis.speak = line => {
      document.body.dataset.readBack = line.text
      line.dispatchEvent(new Event('end'))
    }
  })
  // Reproduce a proxy that opens a stream but never forwards its events.
  await page.addInitScript(() => {
    Object.defineProperty(window, 'EventSource', { value: class extends EventTarget { close() {} } })
  })
  await page.goto('http://127.0.0.1:4335')
  await page.getByRole('heading', { name: 'Welcome back.' }).waitFor()
  await page.screenshot({ path: shotDir + '/01-access.png' })

  await page.getByRole('button', { name: 'Create account' }).click()
  await page.locator('input[name=email]').fill(email)
  await page.locator('input[name=password]').fill('LocalDemoOnly123!')
  await page.locator('input[name=budget]').fill('2000')
  await page.locator('input[name=allergens][value=milk]').check()
  await page.locator('input[name=allergens][value=peanut]').check()
  await page.getByRole('button', { name: 'Create account' }).last().click()
  await page.getByRole('heading', { name: 'What are you craving?' }).waitFor({ timeout: 20000 })

  const headerText = await page.locator('.workspace-header').innerText()
  assert.ok(headerText.includes('What’s on the menu?'), headerText)
  assert.doesNotMatch(headerText, MOJIBAKE_RE)

  // Verify Edit Profile round-trip preserves canonical 'milk' (Dairy / Milk) allergen!
  await page.getByRole('button', { name: /My profile/ }).click()
  const dialog = page.getByRole('dialog', { name: 'Your profile' })
  await dialog.waitFor({ timeout: 10000 })
  assert.equal(await dialog.locator('input[name=allergens][value=milk]').isChecked(), true, 'Dairy / Milk must remain checked in Edit Profile')
  assert.equal(await dialog.locator('input[name=allergens][value=peanut]').isChecked(), true, 'Peanut must remain checked in Edit Profile')
  await dialog.locator('input[name=budget]').fill('1800')
  await dialog.getByRole('button', { name: 'Save profile' }).click()
  await dialog.waitFor({ state: 'hidden', timeout: 10000 })

  const savedProfile = await pool.query<{ allergens: string[]; budget_paise: number }>(
    'SELECT p.allergens, p.budget_paise FROM profiles p JOIN users u ON p.user_id = u.id WHERE u.email = $1',
    [email]
  )
  assert.deepEqual(savedProfile.rows[0].allergens, ['milk', 'peanut'])
  assert.equal(Number(savedProfile.rows[0].budget_paise), 180000)

  await page.screenshot({ path: shotDir + '/02-workspace.png' })

  await page.getByRole('button', { name: 'Connect an assistant' }).click()
  const connect = page.getByRole('dialog', { name: 'Connect an assistant' })
  await connect.getByRole('button', { name: 'Create token' }).click()
  const assistantToken = await connect.getByLabel('Bearer token').inputValue()
  const headers = { Authorization: 'Bearer ' + assistantToken, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' }
  const view = () => fetch('http://127.0.0.1:4335/mcp', {
    method: 'POST', headers,
    body: JSON.stringify({jsonrpc:'2.0', id:1, method:'tools/call', params:{name:'view_cart', arguments:{}}}),
  })
  assert.equal((await (await view()).json()).result.structuredContent.max_total, 1800)
  await connect.getByRole('button', { name: 'Disconnect all assistants' }).click()
  await connect.getByText('All external assistants disconnected.').waitFor()
  assert.equal((await view()).status, 401)
  await connect.getByRole('button', { name: 'Close' }).click()

  const input = page.getByRole('textbox', { name: 'Message Genie' })
  // Dairy dish must still be blocked after Edit Profile save.
  await input.fill('order Paneer Butter Masala')
  await page.getByRole('button', { name: 'Send message' }).click()
  await page.getByText(/could not find a matching dish/i).waitFor({ timeout: 15000 })
  assert.equal(await page.locator('.basket .count').innerText(), '0')

  // Suggestion-only prompt must list options without mutating the empty cart or showing a review.
  await input.fill('Suggest a vegetarian dinner under ₹400')
  await page.getByRole('button', { name: 'Send message' }).click()
  await page.getByText(/nothing added to your cart yet/i).waitFor({ timeout: 15000 })
  assert.equal(await page.getByRole('button', { name: 'Confirm order', exact: true }).count(), 0)
  assert.equal(await page.locator('.basket .count').innerText(), '0')
  assert.doesNotMatch(await page.locator('body').innerText(), MOJIBAKE_RE, 'Detected mojibake after suggestion')

  // Explicit order prompt adds to cart and requires confirmation before placing.
  await input.fill('order Mysore Masala Dosa')
  await page.getByRole('button', { name: 'Send message' }).click()
  await page.getByRole('button', { name: 'Confirm order', exact: true }).waitFor({ timeout: 15000 })
  await page.getByRole('button', { name: 'Dictate message' }).click()
  await page.waitForFunction(() => document.querySelector('textarea')?.value === 'yes')
  await input.fill('')
  await page.getByRole('button', { name: 'Read last reply' }).click()
  assert.match(await page.locator('body').getAttribute('data-read-back') ?? '', /Mysore Masala Dosa/)
  const bodyText = await page.locator('body').innerText()
  assert.ok(bodyText.includes('×') && bodyText.includes('₹'), 'Expected clean UTF-8 × and ₹ in rendered DOM')
  assert.doesNotMatch(bodyText, MOJIBAKE_RE, 'Detected mojibake in rendered DOM')
  await page.screenshot({ path: shotDir + '/03-preview.png' })

  assert.equal(
    (await pool.query('SELECT count(*)::int n FROM orders o JOIN users u ON o.user_id=u.id WHERE u.email=$1', [email])).rows[0].n,
    0
  )
  await page.getByRole('button', { name: 'Confirm order', exact: true }).click()
  await page.getByText(/Simulated order placed successfully/).waitFor({ timeout: 15000 })
  await page.getByRole('region', { name: 'Order status' }).waitFor()
  assert.doesNotMatch(await page.locator('body').innerText(), MOJIBAKE_RE, 'Detected mojibake after order placement')
  await page.screenshot({ path: shotDir + '/04-order.png' })

  assert.equal(
    (await pool.query('SELECT count(*)::int n FROM orders o JOIN users u ON o.user_id=u.id WHERE u.email=$1', [email])).rows[0].n,
    1
  )
  await page.locator('.timeline [role=status]').filter({hasText:/Accepted|Preparing|On the way|Delivered/})
    .waitFor({timeout: 35000})
  assert.equal(errors.length, 0, errors.join('\n'))
  console.log('Browser: signup, Edit Profile dairy preservation, suggestion-only, order preview, explicit confirmation, order timeline, UTF-8 DOM and DB state verified; no page errors.')
} finally {
  await browser.close()
  await pool.query('DELETE FROM users WHERE email=$1', [email])
  await server[Symbol.asyncDispose]()
  await pool.end()
}
