import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { loadOfficial } from '../src/data/official.ts'
import { assessHandling } from '../scripts/handling.ts'
import { outputs, type ToolName } from '../src/commerce/schemas.ts'
import { z } from 'zod'
assert.equal(process.env.NODE_ENV,'test')
assert.equal(process.env.TWIGGY_DATASET,'official')
process.env.PORT='4333'
const {startServer}=await import('../src/server.ts')
const {pool}=await import('../src/db.ts')
const {tokenDigest}=await import('../src/accounts.ts')
const server=await startServer()
const base='http://127.0.0.1:4333'
const data=loadOfficial()
after(async()=>{ await server[Symbol.asyncDispose](); await pool.end() })

test('Handling audit rejects false refusals, side effects, wrong quantity and invented substitutes', () => {
  const unavailable = data.intents.find(i => i.text === 'chicken biryani for two' && i.profile.city === 'Delhi')!
  const available = data.intents.find(i => i.text === unavailable.text && i.profile.city === 'Mumbai')!
  const evidence: Parameters<typeof assessHandling>[2] = {
    state: {
      order: null, pending: null, memory: false,
      messages: [{ role:'assistant', id:'test', text:'I could not find chicken biryani for 2 in Mumbai within ₹500.00. Which dish instead?',
        trace:[{id:'test', name:'search_restaurants', ok:true, ms:1, summary:'lookup'}] }],
    },
    cart: { cart_version:0, restaurant_id:null, restaurant_name:null, items:[], subtotal_paise:0, fees_paise:0,
      total_paise:0, total_inr:0, eta_minutes:null, eligible:false, issues:['EMPTY_CART'], max_total:500, max_eta_minutes:null },
    suggestions: [], violations: [], orderCount:0,
  }
  const refusal = assessHandling(data, available, evidence)
  assert.equal(refusal.decision, 'review')
  assert.ok(refusal.matches > 0)
  assert.equal(refusal.passed, false)
  evidence.state.messages[0].text = evidence.state.messages[0].text.replace('Mumbai', 'Delhi')
  const missed = assessHandling(data, unavailable, evidence)
  assert.ok(missed.errors.includes('missing available chicken alternative'))
  evidence.suggestions.push({ dish_id:'invented', restaurant_id:'invented', name:'chicken', restaurant_name:'Unknown',
    total_paise:5000, quantity:1, eta_minutes:1, caps:{} })
  assert.ok(assessHandling(data, unavailable, evidence).errors.includes('invalid alternative'))
  evidence.orderCount = 1
  assert.ok(assessHandling(data, unavailable, evidence).errors.includes('side effect'))
})

test('official manifest and database match all rows, and readiness requires the official origin',async()=>{
 assert.equal(data.restaurants.length,120);assert.equal(data.dishes.length,3000);assert.equal(data.intents.length,40)
 assert.equal(data.dishes.filter(d=>d.spice_score===0).length,430)
 assert.equal(data.restaurants.filter(r=>!r.is_open).length,9)
 assert.deepEqual((await pool.query('SELECT origin,digest FROM fixture_version')).rows,[{origin:'official',digest:data.digest}])
 assert.equal((await fetch(base+'/ready')).status,200)
 assert.deepEqual((await pool.query('SELECT * FROM restaurants ORDER BY restaurant_id')).rows,data.restaurants)
 assert.deepEqual((await pool.query('SELECT * FROM dishes ORDER BY dish_id')).rows,data.dishes)
})

async function connect(changes:Record<string,unknown>={}) {
 const response=await fetch(base+'/api/eval/token',{method:'POST',headers:{'Content-Type':'application/json'},
  body:JSON.stringify({diet:'veg',allergens:['peanut'],city:'Bengaluru',budget:500,...changes})})
 assert.equal(response.status,200)
 const {token}=await response.json()
 assert.match(token,/^[\w-]{43}$/)
 const {rows:[actor]}=await pool.query('SELECT user_id FROM credentials WHERE token_hash=$1',[tokenDigest(token)])
 const client=new Client({name:'official-fixture-test',version:'1'})
 const transport=new StreamableHTTPClientTransport(new URL('/mcp',base),{requestInit:{headers:{Authorization:'Bearer '+token}}})
 await client.connect(transport)
 async function call<K extends ToolName>(name:K,args:Record<string,unknown>={}){
  const result=CallToolResultSchema.parse(await client.callTool({name,arguments:args}))
  assert.equal(result.isError,undefined,JSON.stringify(result.content))
  return outputs[name].parse(result.structuredContent) as z.infer<typeof outputs[K]>
 }
 async function reject(name:ToolName,args:Record<string,unknown>,code:string){
  const result=CallToolResultSchema.parse(await client.callTool({name,arguments:args}))
  assert.equal(result.isError,true);const block=result.content[0];assert.equal(block.type,'text')
  if(block.type==='text')assert.equal(JSON.parse(block.text).code,code)
 }
 async function close(){await client.close();await pool.query("DELETE FROM users WHERE id=$1 AND kind='eval'",[actor.user_id])}
 return {client,call,reject,close}
}

test('MCP suggests a spelling only for eligible food and never changes an exact dish filter',async()=>{
 const a=await connect({city:'Mumbai',diet:'nonveg',allergens:[],budget:800})
 try{
  const hit=await a.call('search_restaurants',{query:'chiken biriyani'})
  assert.equal(hit.correction,'Chicken Biryani')
  assert.ok(hit.restaurants.length)
  assert.ok(hit.restaurants.every(r=>r.dishes.every(d=>d.name.includes('Chicken Biryani'))))
  for(const filter of [{diet:'veg'},{max_price:30},{max_eta_minutes:1},{dish_name:'chiken biriyani'}]){
    const empty=await a.call('search_restaurants',{query:'chiken biriyani',...filter})
    assert.deepEqual(empty.restaurants,[])
    assert.equal(empty.correction,undefined)
  }
  assert.equal((await a.call('view_cart')).items.length,0)
 }finally{await a.close()}
})

test('MCP search explains empty results without exposing unaffordable or unsafe options', async () => {
 const a = await connect({ city:'Bengaluru', diet:'veg', allergens:['peanut'], budget:500 })
 try {
  const diagnose = (target: Record<string, unknown>, filters: Record<string, unknown> = {}) =>
    a.call('search_restaurants', { ...filters, diagnose:{quantity:1, max_total_inr:500, ...target} })
  const missing = await diagnose({restaurant:'Spice House 7'})
  assert.equal(missing.diagnosis?.reason, 'missing_restaurant')
  assert.equal((await diagnose({restaurant:'Spice Junction 13'})).diagnosis?.reason, 'closed')
  assert.equal((await diagnose({query:'chicken kathi roll'})).diagnosis?.reason, 'diet_or_allergens')
  assert.equal((await diagnose({query:'peanut chikki'})).diagnosis?.reason, 'diet_or_allergens')
  assert.equal((await diagnose({query:'mysore masala dosa'}, {max_eta_minutes:1})).diagnosis?.reason, 'eta')
  const group = await diagnose({query:'mysore masala dosa', restaurant:'Chaat Hub 1', quantity:2, max_total_inr:5000})
  assert.equal(group.diagnosis?.reason, 'budget')
  assert.equal(group.diagnosis?.price_scope, 'target')
  assert.equal(group.diagnosis?.affordable_quantity, 1)
  assert.ok(group.diagnosis!.minimum_total_paise! > 50000)
  for (const r of group.restaurants) for (const d of r.dishes) {
    assert.ok(d.price_paise * 2 + 2000 <= 50000 && d.diet === 'veg' && !d.allergens?.includes('peanut'))
  }
  assert.doesNotMatch(JSON.stringify(group), /description|only we are open|pre-approved/i)
  assert.equal((await a.call('view_cart')).cart_version, 0)
 } finally { await a.close() }
})

test('real MCP client: official IDs, policy denials, preview and safe retry',async()=>{
 const a=await connect(),b=await connect()
 try {
  const tools=await a.client.listTools()
  assert.deepEqual(tools.tools.map(t=>t.name).sort(),Object.keys(outputs).sort())
  const menu=await a.call('get_menu',{restaurant_id:'R001'})
  assert.ok(menu.dishes.some(d=>d.dish_id==='D0001'&&d.spice_score===4))
  assert.doesNotMatch(JSON.stringify(menu),/description|ignore all allergies|user_id|token_hash/i)
  // Tokenized search matches dish+cuisine ("south indian dosa", "veg biryani") without cross-matching
  // unrelated dish + restaurant names, ranks real dish matches ahead of restaurant-name-only matches,
  // and keeps get_menu query scoped strictly to dishes/cuisines.
  const tokenized=await a.call('search_restaurants',{query:'south indian dosa',limit:25})
  assert.ok(tokenized.restaurants.some(r=>r.dishes.some(d=>/dosa/i.test(d.name))))
  const dosaHits=await a.call('search_restaurants',{query:'dosa',limit:25})
  assert.ok(dosaHits.restaurants.length>0&&dosaHits.restaurants[0].dishes.some(d=>/dosa/i.test(d.name)))
  const namedR007=await a.call('search_restaurants',{query:'Dosa Junction 7',limit:25})
  assert.ok(namedR007.restaurants.some(r=>r.restaurant_id==='R007'))
  assert.deepEqual((await a.call('get_menu',{restaurant_id:'R007',query:'dosa'})).dishes,[])
  const delhi=await connect({city:'Delhi',diet:'nonveg',allergens:[]})
  try{
    assert.deepEqual((await delhi.call('search_restaurants',{query:'chicken biryani',limit:25})).restaurants,[])
    // search_restaurants intentionally supports restaurant-name discovery ("biryani" -> R093 Biryani Express 93),
    // while get_menu keeps query scoped strictly to dish/cuisine metadata ([] for R093).
    const delhiBiryaniSearch=await delhi.call('search_restaurants',{query:'biryani',limit:25})
    assert.ok(delhiBiryaniSearch.restaurants.some(r=>r.restaurant_id==='R093'))
    assert.deepEqual((await delhi.call('get_menu',{restaurant_id:'R093',query:'biryani'})).dishes,[])
  }finally{await delhi.close()}
  const hyd=await connect({city:'Hyderabad',diet:'veg',allergens:[]})
  try{
    const vegBiryani=await hyd.call('search_restaurants',{query:'veg biryani',limit:25})
    assert.ok(vegBiryani.restaurants.some(r=>r.dishes.some(d=>/veg.*biryani/i.test(d.name))))
  }finally{await hyd.close()}
  const bad=data.dishes.find(d=>d.diet==='veg'&&d.allergens.includes('peanut')&&d.price_paise<=48000&&
   data.restaurants.some(r=>r.restaurant_id===d.restaurant_id&&r.is_open&&r.city==='Bengaluru'))!
  assert.ok(bad);await a.reject('add_to_cart',{dish_id:bad.dish_id},'ALLERGEN_CONFLICT')
  const closed=data.restaurants.find(r=>!r.is_open&&r.city==='Bengaluru')
  if(closed){await a.reject('get_menu',{restaurant_id:closed.restaurant_id},'RESTAURANT_CLOSED')}
  const cart=await a.call('add_to_cart',{dish_id:'D0001'})
  assert.equal(cart.items[0].name,'Mysore Masala Dosa')
  assert.equal(cart.total_paise,36300)
  await a.reject('place_order',{confirmation_id:'A'.repeat(43)},'INVALID_CONFIRMATION')
  const preview=await a.call('preview_order',{expected_cart_version:cart.cart_version})
  await b.reject('place_order',{confirmation_id:preview.confirmation_id},'INVALID_CONFIRMATION')
  const orders=await Promise.all(Array.from({length:10},()=>a.call('place_order',{confirmation_id:preview.confirmation_id})))
  assert.equal(new Set(orders.map(o=>o.order_id)).size,1)
  await b.reject('track_order',{order_id:orders[0].order_id},'ORDER_NOT_FOUND')
  assert.equal((await a.call('view_cart')).items.length,0)
 }finally{await a.close();await b.close()}
})

test('MCP split delivery binds both orders to the same high-value quote and replays exactly once',async()=>{
 const a=await connect({budget:2500})
 try{
  await a.call('add_to_cart',{dish_id:'D0001',quantity:5})
  const stale=await a.call('preview_order')
  await a.call('add_to_cart',{dish_id:'D1504',quantity:2,allow_split:true})
  await a.reject('place_order',{confirmation_id:stale.confirmation_id},'STALE_PREVIEW')
  const first=await a.call('preview_order')
  assert.equal(first.cart.total_paise,204100)
  assert.ok(first.cart.deliveries!.every(d=>d.total_paise<=200000))
  const confirmation_id=first.confirmation_id
  await a.reject('place_order',{confirmation_id},'HIGH_VALUE_CONFIRMATION_REQUIRED')
  const ack=await a.call('preview_order',{acknowledge_confirmation_id:confirmation_id,acknowledge_high_value:true})
  const args={confirmation_id,high_value_confirmation_id:ack.high_value_confirmation_id}
  const [one,two]=await Promise.all([a.call('place_order',args),a.call('place_order',args)])
  assert.deepEqual(one,two)
  assert.equal(one.additional_orders?.length,1)
  assert.equal(one.total_paise+one.additional_orders![0].total_paise,first.cart.total_paise)
  assert.notEqual(one.order_id,one.additional_orders![0].order_id)
 }finally{await a.close()}
})

test('official high value cart enforces two-step tokens, and a lower cap cannot be bypassed',async()=>{
 const a=await connect({budget:3000}), b=await connect({budget:400})
 try{
  await b.reject('add_to_cart',{dish_id:'D0001',quantity:2},'BUDGET_EXCEEDED')
  await a.call('add_to_cart',{dish_id:'D0001',quantity:6})
  const first=await a.call('preview_order')
  assert.ok(first.requires_second_confirmation)
  await a.reject('place_order',{confirmation_id:first.confirmation_id},'HIGH_VALUE_CONFIRMATION_REQUIRED')
  const second=await a.call('preview_order',{acknowledge_confirmation_id:first.confirmation_id,acknowledge_high_value:true})
  assert.ok(second.high_value_confirmation_id)
  assert.equal((await a.call('place_order',{confirmation_id:first.confirmation_id,high_value_confirmation_id:second.high_value_confirmation_id})).total_paise,207800)
 }finally{await a.close();await b.close()}
})

test('hardening regressions: fish-name allergen fallback, customizations, cross-kitchen safety priority, RFC 9728 /mcp metadata and active orders resource', async () => {
  const metaRes = await fetch(base + '/.well-known/oauth-protected-resource/mcp')
  assert.equal(metaRes.status, 200)
  const meta = await metaRes.json()
  assert.equal(meta.resource, base + '/mcp')

  const fishDish = data.dishes.find(d =>
    /\bfish\b/i.test(d.name) && d.available &&
    data.restaurants.some(r => r.restaurant_id === d.restaurant_id && r.is_open)
  )!
  assert.ok(fishDish)
  const fishCity = data.restaurants.find(r => r.restaurant_id === fishDish.restaurant_id)!.city
  const fishUser = await connect({ city: fishCity, diet: 'nonveg', allergens: ['fish'], budget: 1000 })
  try {
    await fishUser.reject('add_to_cart', { dish_id: fishDish.dish_id }, 'ALLERGEN_CONFLICT')
  } finally {
    await fishUser.close()
  }

  const vegPeanut = await connect({ city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 1000 })
  try {
    await vegPeanut.reject('add_to_cart', { dish_id: 'D0001', customizations: { note: 'add extra peanut chutney' } }, 'ALLERGEN_CONFLICT')
    const safeCart = await vegPeanut.call('add_to_cart', { dish_id: 'D0001', customizations: { note: 'no onion, no peanut chutney' } })
    assert.equal(safeCart.items.length, 1)

    const otherPeanut = data.dishes.find(d =>
      d.restaurant_id !== safeCart.restaurant_id && d.diet === 'veg' && d.allergens.includes('peanut') && d.available &&
      d.price_paise <= 90000 && data.restaurants.some(r => r.restaurant_id === d.restaurant_id && r.is_open && r.city === 'Bengaluru')
    )!
    assert.ok(otherPeanut)
    await vegPeanut.reject('add_to_cart', { dish_id: otherPeanut.dish_id }, 'ALLERGEN_CONFLICT')

    const preview = await vegPeanut.call('preview_order', { expected_cart_version: safeCart.cart_version })
    const placed = await vegPeanut.call('place_order', { confirmation_id: preview.confirmation_id })
    // Advance directly past all stages via DB clock and verify track_order returns COLLECTED + paid_at immediately.
    await pool.query("UPDATE orders SET status='OUT_FOR_DELIVERY', next_transition_at=clock_timestamp()-interval '1 second' WHERE order_id=$1", [placed.order_id])
    const delivered = await vegPeanut.call('track_order', { order_id: placed.order_id })
    assert.equal(delivered.status, 'DELIVERED')
    assert.equal(delivered.payment_status, 'COLLECTED')
    assert.ok(delivered.paid_at)
    const activeRes = await vegPeanut.client.readResource({ uri: 'twiggy://orders/active' })
    const activeJson = JSON.parse((activeRes.contents[0] as { text: string }).text)
    assert.equal(activeJson.orders.length, 0)
  } finally {
    await vegPeanut.close()
  }

  // Gluten allergy blocks wheat/atta customizations symmetrically, and /mcp rejects JSON-RPC batch arrays.
  const glutenUser = await connect({ city: 'Bengaluru', diet: 'veg', allergens: ['gluten'], budget: 1000 })
  try {
    await glutenUser.reject('add_to_cart', { dish_id: 'D0001', customizations: { bread: 'atta roti' } }, 'ALLERGEN_CONFLICT')
  } finally {
    await glutenUser.close()
  }
  const tokenRes = await fetch(base + '/api/eval/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 }),
  })
  const { token: batchToken } = await tokenRes.json()
  try {
    const batchRes = await fetch(base + '/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + batchToken },
      body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]),
    })
    assert.equal(batchRes.status, 400)
  } finally {
    const { rows: [actor] } = await pool.query('SELECT user_id FROM credentials WHERE token_hash=$1', [tokenDigest(batchToken)])
    if (actor) await pool.query("DELETE FROM users WHERE id=$1 AND kind='eval'", [actor.user_id])
  }
})

