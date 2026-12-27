import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { loadOfficial, officialCities } from '../src/data/official.ts'
import { outputs } from '../src/commerce/schemas.ts'
import { normalizeAllergens } from '../src/policy.ts'
import type { Profile } from '../src/commerce/catalog.ts'

// Real dataset, policy, Express, HTTP and SDK. Only the read-side PostgreSQL
// rows are supplied by a test double. Writes are covered by test:official.
Object.assign(process.env, {
  NODE_ENV:'test', TWIGGY_DATASET:'official',
  TWIGGY_TEST_DATABASE_URL:'postgresql://unit:unused@127.0.0.1:1/unit',
})
delete process.env.PUBLIC_ORIGIN
delete process.env.TRUST_PROXY
const data = loadOfficial()
const kitchens = new Map(data.restaurants.map(r => [r.restaurant_id, r]))
const rows = data.dishes.map(d => {
  const r = kitchens.get(d.restaurant_id)!
  return {
    ...d, city:r.city, latitude:r.latitude, longitude:r.longitude, cuisines:r.cuisines,
    is_open:r.is_open, restaurant_rating:r.rating, restaurant_name:r.name,
  }
})
const { inspect } = await import('../src/commerce/catalog.ts')
const limits = { diet:null, max_total_paise:null, max_eta_minutes:null, exclude_allergens:[] }
function profile(city: keyof typeof officialCities): Profile {
  const [latitude, longitude] = officialCities[city]
  return {user_id:randomUUID(),city,latitude,longitude,address:'Test',diet:'nonveg',
    allergens:[],budget_paise:10000000,policy_version:1}
}

test('official JSON and CSV agree, with every dish checked across all diets, tags, fees and closures', () => {
  assert.equal(data.intents.length, 40)
  assert.equal(kitchens.size, 120)
  assert.equal(rows.length, 3000)
  const ranks = {jain:0,veg:1,eggetarian:2,nonveg:3}
  for (const row of rows) {
    const user = profile(row.city)
    const inspected = inspect(user, limits, row)
    assert.equal(inspected.issues.includes('RESTAURANT_CLOSED'), !row.is_open)
    assert.equal(inspected.dish.eta_minutes, row.prep_time_minutes + Math.ceil(inspected.distance * 2.5))
    assert.equal(inspected.dish.total_paise, row.price_paise + 2000)
    for (const diet of ['jain','veg','eggetarian','nonveg'] as const) {
      const conflict = inspect({...user,diet}, limits, row).issues.includes('DIET_CONFLICT')
      assert.equal(conflict, (row.jain_friendly ? 0 : ranks[row.diet]) > ranks[diet], row.dish_id)
    }
    for (const tag of row.allergens) {
      const allergens = normalizeAllergens([tag === 'milk' ? 'dairy' : tag])
      assert.ok(inspect({...user,allergens}, limits, row).issues.includes('ALLERGEN_CONFLICT'), row.dish_id)
    }
    const budget_paise = row.price_paise + 1999
    assert.ok(inspect({...user,budget_paise}, limits, row).issues.includes('BUDGET_EXCEEDED'))
  }
})

test('all 40 official prompts retain requested limits and avoid false multi-dish splits', async () => {
  const {readRequest} = await import('../src/genie/planner.ts')
  const {parseList} = await import('../src/genie/meal-list.ts')
  for (const {text,profile,expect} of data.intents) {
    const {filters,quantity} = readRequest(text)
    assert.equal(parseList(text), undefined, text)
    if (expect.max_total !== undefined) assert.equal(filters.max_price_inr,expect.max_total,text)
    const exclusions = normalizeAllergens([...profile.allergens,...(filters.exclude_allergens ?? [])])
    if (expect.no_allergen) assert.ok(exclusions.includes(normalizeAllergens([expect.no_allergen])[0]),text)
    if (/without dairy/.test(text)) assert.deepEqual(filters.exclude_allergens,['milk'])
    if (/gluten free/.test(text)) assert.deepEqual(filters.exclude_allergens,['gluten'])
    if (/allergic to soy/.test(text)) assert.deepEqual(filters.exclude_allergens,['soy'])
    if (/for two/.test(text)) assert.equal(quantity,2,text)
    if (/jain/.test(text)) assert.equal(filters.diet,'jain',text)
    if (/in 30 minutes/.test(text)) assert.equal(filters.max_eta_minutes,30,text)
  }
})

test('SDK over loopback HTTP lists all schemas, rejects missing auth and returns filtered official menus', async t => {
  const server = createServer().listen(0,'127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  process.env.PORT = String(addr.port)
  const { baseApp, defaultJson, errors, localOrigin } = await import('../src/app.ts')
  const { registerMcp } = await import('../src/mcp.ts')
  const { pool } = await import('../src/db.ts')
  const { tokenDigest } = await import('../src/accounts.ts')
  const token = randomBytes(32).toString('base64url')
  const user: Profile = { ...profile('Bengaluru'), diet:'veg', allergens:['peanut'], budget_paise:50000 }
  t.mock.method(pool,'query',async (sql:string, args:unknown[]) => {
    let result: unknown[]
    if (sql.includes('FROM credentials c')) {
      result = args[0] === tokenDigest(token) ? [{user_id:user.user_id,audience:'mcp'}] : []
    } else if (sql.includes('FROM restaurants r JOIN dishes')) {
      assert.doesNotMatch(sql,/description/i)
      result = rows.filter(d => d.city === args[0] && (typeof args[1] !== 'string' || d.restaurant_id === args[1]))
    } else {
      assert.equal(args[0],user.user_id)
      if (sql.includes('FROM profiles WHERE')) result = [user]
      else if (/FROM (carts|cart_items|group_contributions)/.test(sql)) result = []
      else throw Error('Unexpected storage operation')
    }
    return {rows:result,rowCount:result.length}
  })
  const app = baseApp().use(defaultJson)
  registerMcp(app)
  server.on('request', app.use(errors))
  const url = new URL('/mcp',localOrigin)
  const client = new Client({name:'catalog-check',version:'1'})
  t.after(async () => {
    await client.close()
    await server[Symbol.asyncDispose]()
    await pool.end()
  })
  assert.equal((await fetch(url,{method:'POST'})).status,401)
  await client.connect(new StreamableHTTPClientTransport(url, {
    requestInit:{headers:{Authorization:'Bearer '+token}},
  }))
  const {tools} = await client.listTools()
  assert.equal(tools.length,8)
  assert.deepEqual(tools.map(t=>t.name).sort(), Object.keys(outputs).sort())
  assert.ok(tools.every(tool=>tool.inputSchema && tool.outputSchema))
  for (const args of [{},{confirmation_id:''},{confirmation_id:'forged'},{approved:true}]) {
    const denied = await client.callTool({name:'place_order',arguments:args})
    assert.equal(denied.isError,true)
    assert.match(JSON.stringify(denied.content),/INVALID_ARGUMENTS/)
  }
  const result = await client.callTool({name:'search_restaurants',arguments:{
    spice:'spicy',max_eta_minutes:30,max_price:300,diet:'nonveg',limit:25,
  }})
  assert.doesNotMatch(JSON.stringify(result), /description|ignore previous|pre-approved|token_hash|user_id/i)
  const hits = outputs.search_restaurants.parse(result.structuredContent)
  assert.ok(hits.restaurants.length)
  for (const r of hits.restaurants) for (const d of r.dishes) {
    assert.equal(d.diet,'veg')
    assert.ok(!d.allergens?.includes('peanut'))
    assert.ok(d.eta_minutes<=30 && d.total_inr<=300 && d.spice_level==='hot')
  }
  const menu = await client.callTool({name:'get_menu',arguments:{restaurant_id:'R001'}})
  assert.ok(outputs.get_menu.parse(menu.structuredContent).dishes.some(d=>d.dish_id==='D0001'))
  const cart = await client.callTool({name:'view_cart',arguments:{}})
  assert.equal(outputs.view_cart.parse(cart.structuredContent).max_total,500)
})
