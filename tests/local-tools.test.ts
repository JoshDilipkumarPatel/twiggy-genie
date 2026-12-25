import assert from 'node:assert/strict'
import { test } from 'node:test'
import { localTools } from '../src/genie/local-tools.ts'
import type { Candidate } from '../src/genie/recovery.ts'
import type { CallTool } from '../src/mcp-client.ts'

const candidate = {
  r:{restaurant_id:'R1',name:'Kitchen'},
  d:{dish_id:'D1',name:'Meal',total_inr:100,eta_minutes:15,rating:4},
} as Candidate

test('Constrained calls reject invented checkout and allow clarification without side effects',async()=>{
  const call = (async()=>assert.fail('No commerce call expected')) as CallTool
  const invalid = localTools('order a meal',()=>{},async()=> 'place_order({})')
  await assert.rejects(invalid.search(call,{},false))
  const clarify = localTools('something',()=>{},async()=> 'clarify({})')
  assert.equal(await clarify.search(call,{},false),null)
})

test('Model can inspect a menu, edit with server caps and still get a review after inference fails',async()=>{
  const calls:string[] = []
  const events:object[] = []
  const agent = localTools('meal under 300',event=>events.push(event),async(_,options)=>{
    assert.ok(options.every(option=>!option.includes('place_order')))
    if (options[0].startsWith('preview_order')) throw Error('model offline')
    return options[0]
  })
  const call = (async(name:string,args:Record<string,unknown>)=>{
    calls.push(name)
    switch(name) {
      case 'get_menu': return {restaurant_id:'R1',dishes:[candidate.d]}
      case 'add_to_cart':
        assert.deepEqual(args,{dish_id:'D1',quantity:1,max_total:300,expected_cart_version:0})
        return {cart_version:1,total_inr:100}
      case 'preview_order':
        assert.deepEqual(args,{expected_cart_version:1})
        return {confirmation_id:'server-only'}
      default: assert.fail('Unexpected call')
    }
  }) as CallTool
  const review = await agent.order(call,[candidate],{quantity:1,max_total:300,expected_cart_version:0})
  assert.equal(review?.confirmation_id,'server-only')
  assert.deepEqual(calls,['get_menu','add_to_cart','preview_order'])
  assert.deepEqual(events.at(-1),{type:'model_fallback',name:'preview_order'})
  assert.doesNotMatch(JSON.stringify(events),/server-only/)
})
