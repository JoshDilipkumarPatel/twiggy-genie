import { after, before, test } from 'node:test'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { pool } from '../src/db.ts'

assert.equal(process.env.NODE_ENV,'test')
process.env.PORT = '4329'
const { baseApp, defaultJson, errors, origin, port } = await import('../src/app.ts')
const { webRoutes } = await import('../src/web-auth.ts')
const app = baseApp().use(defaultJson)
app.use('/api',webRoutes())
app.use(errors)
const server = app.listen(port,'127.0.0.1')
before(async () => { if (!server.listening) await once(server,'listening') })
const account = {email:randomUUID()+'@example.test', password:randomUUID()}
const profile = {diet:'veg', allergens:['dairy','groundnut','wheat'],budget:500,city:'Pune',
  address:'Fictional road',latitude:18.51,longitude:73.85}
after(async () => {
  server.close()
  await pool.query('DELETE FROM users WHERE email=$1',[account.email])
  await pool.end()
})
function request(path:string, body?:unknown, cookie='', headers:Record<string,string>={}) {
  return fetch(origin+'/api/'+path,{
    method: body === undefined ? 'GET' : path === 'profile' ? 'PATCH' : 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type':'application/json', Origin:origin, 'X-Twiggy-Request':'1', Cookie:cookie, ...headers }
  })
}

test('HTTP signup, CSRF, session rotation, profile update, logout and login',async () => {
  const input = {...account,profile}
  assert.equal((await request('profile')).status,401)
  assert.equal((await request('auth/register',input,'',{Origin:'https://example.invalid'})).status,403)
  assert.equal((await request('auth/register',input,'',{'X-Twiggy-Request':''})).status,403)
  const registered = await request('auth/register',input)
  assert.equal(registered.status,200)
  const header = registered.headers.get('set-cookie')!
  assert.match(header,/HttpOnly/)
  assert.match(header,/SameSite=Lax/)
  const cookie = header.split(';')[0]
  const regProfile = await registered.json()
  assert.deepEqual(regProfile.allergens,['milk','peanut','wheat'])
  assert.equal((await request('profile',{...profile,user_id:randomUUID()},cookie)).status,400)
  // Round-trip save using canonical allergen codes returned by GET /api/profile preserves milk/dairy and wheat.
  const updated = await request('profile',{...profile,allergens:regProfile.allergens,budget:300},cookie)
  assert.equal(updated.status,200)
  assert.deepEqual((await updated.json()).allergens,['milk','peanut','wheat'])
  const second = await request('auth/login',account,cookie)
  assert.equal((await second.json()).budget,300)
  const rotated = second.headers.get('set-cookie')!.split(';')[0]
  assert.notEqual(rotated,cookie)
  assert.equal((await request('profile',undefined,cookie)).status,401)
  assert.equal((await request('auth/logout',{},rotated)).status,204)
  assert.equal((await request('profile',undefined,rotated)).status,401)

  // Quick-start demo signup sets an expiring member account and enforces CSRF.
  assert.equal((await request('auth/demo',{profile},'',{'X-Twiggy-Request':''})).status,403)
  const demoRes = await request('auth/demo',{profile})
  assert.equal(demoRes.status,200)
  const demoCookie = demoRes.headers.get('set-cookie')!.split(';')[0]
  assert.equal((await request('profile',undefined,demoCookie)).status,200)
  const { rows: demoUsers } = await pool.query<{ id: string; expires_at: Date | null }>(
    "SELECT id, expires_at FROM users WHERE email LIKE 'demo-%@example.test' ORDER BY created_at DESC LIMIT 1"
  )
  assert.ok(demoUsers[0]?.expires_at instanceof Date)
  await pool.query('DELETE FROM users WHERE id = $1', [demoUsers[0].id])
})
