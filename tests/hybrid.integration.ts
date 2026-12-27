import assert from 'node:assert/strict'
import test from 'node:test'
import { setupChatTest } from './chat-harness.ts'
import { officialCities } from '../src/data/official.ts'

const {account}=await setupChatTest(4389)

test('spelling suggestions preserve quantity and require selection before review and checkout',async()=>{
  const a=await account({budget:1500})
  try{
    const s=await a.turn({text:'order 2 masla dossa under 900'})
    assert.match(s.messages.at(-1).text,/Masala Dosa/)
    assert.ok(!s.pending)
    await a.turn({text:'yes'})
    assert.equal((await (await a.request('cart')).json()).items.length,0)
    const review=await a.turn({text:'add option 1'})
    assert.match(review.pending.cart.items[0].name,/Masala Dosa/)
    assert.equal(review.pending.cart.items[0].quantity,2)
    assert.equal(review.pending.cart.max_total,900)
    assert.deepEqual(await a.orders(),[])
  }finally{await a.close()}
})

test('hybrid blocks model substitutions, per-dish cap claims and invented branches before any write',async t=>{
  const prev={...process.env}
  t.after(()=>{process.env=prev})
  Object.assign(process.env,{GENIE_PROVIDER:'nvidia-chat',NVIDIA_API_KEY:'mock',GENIE_MAX_HOSTED_CALLS:'20'})
  const original=globalThis.fetch
  let calls=0
  t.mock.method(globalThis,'fetch',async (url:Parameters<typeof fetch>[0],init?:RequestInit)=>{
    if(!String(url).startsWith('https://integrate.api.nvidia.com/'))return original(url,init)
    const body=JSON.parse(String(init?.body))
    assert.deepEqual(body.tools.map((v:{function:{name:string}})=>v.function.name),['interpret_meal'])
    calls++
    const fn=calls===1?{name:'add_to_cart',arguments:'{"dish_id":"D0001","quantity":1}'}:
      {name:'interpret_meal',arguments:'{"sort_by":"eta","discovery_only":true}'}
    return Response.json({choices:[{message:{content:'₹3430 is within your ₹400 per-dish limit',tool_calls:[{function:fn}]}}]})
  })
  for(const [city,diet,text,expected] of [
    ['Delhi','nonveg','chicken biryani for two',/2 × Chicken/],
    ['Pune','veg','order 10 paneer biryanis for the office',/₹38\.00 per portion/],
    ['Bengaluru','nonveg','order from Spice House 7, whatever they recommend',/different restaurants/]
  ] as const){
    const [latitude,longitude]=officialCities[city]
    const a=await account({city,diet,latitude,longitude,budget:400,allergens:city==='Bengaluru'?['peanut']:[]})
    try{
      const state=await a.turn({text})
      const answer=state.messages.at(-1).text
      assert.match(answer,expected)
      assert.doesNotMatch(answer,/per-dish|₹3430|Sweet Corner 85/)
      assert.ok(!state.pending)
      assert.equal((await (await a.request('cart')).json()).items.length,0)
      assert.deepEqual(await a.orders(),[])
    }finally{await a.close()}
  }
  assert.equal(calls,3)
})

test('hybrid never lets a model change a requested quantity, bypass discovery or approve checkout',async t=>{
  const prev={...process.env}
  t.after(()=>{process.env=prev})
  Object.assign(process.env,{GENIE_PROVIDER:'nvidia-hybrid',NVIDIA_API_KEY:'mock',GENIE_MAX_HOSTED_CALLS:'20'})
  const original=globalThis.fetch
  const names:string[]=[]
  t.mock.method(globalThis,'fetch',async (url:Parameters<typeof fetch>[0],init?:RequestInit)=>{
    if(!String(url).startsWith('https://integrate.api.nvidia.com/'))return original(url,init)
    const name=JSON.parse(String(init?.body)).tools[0].function.name
    names.push(name)
    const args=name==='interpret_meal'?{sort_by:'eta',discovery_only:false}:{dish_id:'invented',quantity:20}
    return Response.json({choices:[{message:{tool_calls:[{function:{name,arguments:JSON.stringify(args)}}]}}]})
  })
  const a=await account({budget:1500})
  try{
    await a.turn({text:'suggest a vegetarian dinner'})
    assert.equal((await (await a.request('cart')).json()).items.length,0)
    const state=await a.turn({text:'order dinner for two'})
    assert.ok(names.includes('rank_dishes'))
    assert.equal(state.pending.cart.items[0].quantity,2)
    assert.notEqual(state.pending.cart.items[0].dish_id,'invented')
    assert.deepEqual(await a.orders(),[])
  }finally{await a.close()}
})

test('Genie never applies a cancellation phrase to a purchase, or a purchase phrase to cancellation', async () => {
  const a = await account()
  try {
    const review = await a.turn({text:'order Mysore Masala Dosa from Chaat Hub 1'})
    assert.ok(review.pending)
    const wrong = await a.turn({text:'yes cancel order',pending_id:review.pending.id})
    assert.equal(wrong.pending,null)
    assert.equal((await a.orders()).length,0)
    const fresh = await a.turn({text:'review cart'})
    const placed = await a.turn({text:'yes',pending_id:fresh.pending.id})
    const cancel = await a.turn({text:'cancel order'})
    assert.equal(cancel.pending.kind,'cancel')
    const conflict = await a.turn({text:'yes place order',pending_id:cancel.pending.id})
    assert.equal(conflict.pending,null)
    const status = await (await a.request('orders/'+placed.order.order_id)).json()
    assert.notEqual(status.status,'CANCELLED')
  } finally { await a.close() }
})
