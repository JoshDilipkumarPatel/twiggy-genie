import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import type { z } from 'zod'
import { outputs, type ToolName } from '../src/commerce/schemas.ts'

const base = new URL(process.argv[2])
assert.ok(base.protocol === 'https:' || base.hostname === '127.0.0.1')
const endpoint = new URL('/mcp',base)
assert.equal((await fetch(new URL('/ready',base))).status,200)
assert.equal((await fetch(endpoint,{method:'POST'})).status,401)
const clients: Client[] = []
async function connect(budget:number) {
  const res = await fetch(new URL('/api/eval/token',base),{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({city:'Bengaluru',diet:'veg',allergens:['peanut'],budget}),
  })
  assert.equal(res.status,200)
  const {token} = await res.json()
  const client = new Client({name:'twiggy-release-check',version:'1'})
  clients.push(client)
  await client.connect(new StreamableHTTPClientTransport(endpoint,{
    requestInit:{headers:{Authorization:'Bearer '+token}},
  }))
  const {tools} = await client.listTools()
  assert.deepEqual(tools.map(t=>t.name).sort(),Object.keys(outputs).sort())
  assert.ok(tools.every(t=>t.inputSchema && t.outputSchema))
  async function call<K extends ToolName>(name:K,args:Record<string,unknown>={}) {
    const result = CallToolResultSchema.parse(await client.callTool({name,arguments:args}))
    assert.ok(!result.isError,name+' failed')
    return outputs[name].parse(result.structuredContent) as z.infer<typeof outputs[K]>
  }
  async function reject(name:ToolName,args:Record<string,unknown>,code?:string) {
    const result = CallToolResultSchema.parse(await client.callTool({name,arguments:args}))
    assert.equal(result.isError,true,name+' was not rejected')
    if (code) {
      const block = result.content[0]
      assert.ok(block.type==='text')
      assert.equal(JSON.parse(block.text).code,code)
    }
  }
  return {call,reject}
}
try {
  const a = await connect(400)
  await a.call('add_to_cart',{dish_id:'D0001'})
  const expiring = await a.call('preview_order')
  console.log('Authenticated and verified eight tool schemas. Expiry timer started.')
  const b = await connect(3000)
  assert.equal((await b.call('view_cart')).items.length,0)
  await b.reject('place_order',{confirmation_id:expiring.confirmation_id},'INVALID_CONFIRMATION')
  assert.ok((await b.call('search_restaurants',{query:'mysore masala dosa'})).restaurants.length)
  const menu = await b.call('get_menu',{restaurant_id:'R001',limit:25})
  assert.ok(menu.dishes.some(d=>d.dish_id==='D0001'))
  assert.ok(menu.dishes.every(d=>d.diet==='veg' && !d.allergens?.includes('peanut')))
  await b.reject('get_menu',{restaurant_id:'R013'},'RESTAURANT_CLOSED')
  await b.reject('add_to_cart',{dish_id:'D0002'},'DIET_CONFLICT')
  await b.reject('add_to_cart',{dish_id:'D0010'},'ALLERGEN_CONFLICT')
  await a.reject('add_to_cart',{dish_id:'D0001'},'BUDGET_EXCEEDED')
  await b.call('add_to_cart',{dish_id:'D0001'})
  await b.reject('place_order',{})
  const stale = await b.call('preview_order')
  await b.call('add_to_cart',{dish_id:'D0001'})
  await b.reject('place_order',{confirmation_id:stale.confirmation_id},'STALE_PREVIEW')
  const preview = await b.call('preview_order')
  const placed = await b.call('place_order',{confirmation_id:preview.confirmation_id})
  const track = {order_id:placed.order_id}
  await a.reject('track_order',track,'ORDER_NOT_FOUND')
  await a.reject('cancel_order',track,'ORDER_NOT_FOUND')
  assert.equal((await b.call('cancel_order',track)).status,'CANCELLED')
  assert.equal((await b.call('track_order',track)).status,'CANCELLED')
  console.log('Passed isolation, search, menu, safety, stale approval, checkout, tracking and cancellation.')
  await b.call('add_to_cart',{dish_id:'D0001',quantity:6})
  const first = await b.call('preview_order')
  assert.equal(first.requires_second_confirmation,true)
  const confirmation_id = first.confirmation_id
  await b.reject('place_order',{confirmation_id},'HIGH_VALUE_CONFIRMATION_REQUIRED')
  const second = await b.call('preview_order',{acknowledge_confirmation_id:confirmation_id,acknowledge_high_value:true})
  const order = await b.call('place_order',{confirmation_id,high_value_confirmation_id:second.high_value_confirmation_id})
  assert.equal(order.total_paise,207800)
  console.log('Passed double approval. Waiting for expiry and delivery.')
  await wait(Math.max(Date.parse(expiring.expires_at),Date.parse(order.placed_at)+4000*order.eta_minutes)-Date.now()+3000)
  await a.reject('place_order',{confirmation_id:expiring.confirmation_id},'CONFIRMATION_EXPIRED')
  assert.equal((await a.call('view_cart')).items[0].quantity,1)
  const done = await b.call('track_order',{order_id:order.order_id})
  assert.deepEqual(done.history.map(e=>e.status),['PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED'])
  console.log('Passed real-time expiry and delivery history.')
} finally {
  await Promise.allSettled(clients.map(c=>c.close()))
}
