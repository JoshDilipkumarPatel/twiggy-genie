import assert from 'node:assert/strict'
import { test } from 'node:test'
import { nvidiaAction, NVIDIA_MODEL } from '../src/genie/nvidia.ts'
import type { Action } from '../src/genie/local-tools.ts'
import { resetHostedQuota } from '../src/genie/quota.ts'

test('NVIDIA requests use a fixed endpoint, validated action values and a call cap',async t=>{
  const before={...process.env}
  t.after(()=>{process.env=before})
  process.env.GENIE_MAX_HOSTED_CALLS='3'
  process.env.NVIDIA_API_KEY='mock-only'
  const choice:Action={name:'add_to_cart',args:{dish_id:'D0001',quantity:1}}
  let count=0
  t.mock.method(globalThis,'fetch',async (url:string,init:RequestInit)=>{
    assert.equal(url,'https://integrate.api.nvidia.com/v1/chat/completions')
    assert.equal(init.redirect,'error')
    const body=JSON.parse(String(init.body))
    assert.equal(body.model,NVIDIA_MODEL)
    assert.deepEqual(body.tools.map((t:any)=>t.function.name),[choice.name])
    assert.doesNotMatch(JSON.stringify(body),/mock-only|confirmation_id/)
    count++
    const fn={name:count===2?'place_order':choice.name,arguments:JSON.stringify(count===3?{...choice.args,dish_id:'invented'}:choice.args)}
    return Response.json({choices:[{message:{tool_calls:[{function:fn}]}}],usage:{prompt_tokens:3,completion_tokens:5}})
  })
  const decide=()=>nvidiaAction('test',[choice],()=>{})
  assert.equal(await decide(),choice)
  await assert.rejects(decide)
  await assert.rejects(decide)
  await assert.rejects(decide)
  assert.equal(count,3)
})

test('NVIDIA retries throttled inference within quota and returns only a validated choice',async t=>{
  const before={...process.env}
  resetHostedQuota()
  t.after(()=>{process.env=before;resetHostedQuota()})
  Object.assign(process.env,{GENIE_MAX_HOSTED_CALLS:'2',NVIDIA_API_KEY:'mock-only'})
  let attempts=0
  const events:object[]=[]
  const choice:Action={name:'search_restaurants',args:{sort_by:'price'}}
  t.mock.method(globalThis,'fetch',async ()=>{
    if(++attempts===1)return new Response('',{status:429,headers:{'retry-after':'0'}})
    const fn={name:choice.name,arguments:JSON.stringify(choice.args)}
    return Response.json({choices:[{message:{tool_calls:[{function:fn}]}}]})
  })
  const invoke=()=>nvidiaAction('cheapest',[choice],e=>events.push(e))
  assert.equal(await invoke(),choice)
  assert.deepEqual(events[0],{type:'model_retry',status:429})
  await assert.rejects(invoke)
  assert.equal(attempts,2)
})
