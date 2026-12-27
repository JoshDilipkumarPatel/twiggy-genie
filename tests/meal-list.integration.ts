import assert from 'node:assert/strict'
import {test} from 'node:test'
import {setupChatTest} from './chat-harness.ts'
import type {Cart} from '../src/commerce/schemas.ts'

const {account}=await setupChatTest(4349)
const example='order 2 power G3 masala dosa and one vada pav'

test('A spoken list makes one atomic cart revision and one review with real kitchen totals',async()=>{
  const a=await account({budget:3000,allergens:[]})
  try {
    const first=await a.turn({text:example})
    const cart:Cart=first.pending.cart
    assert.equal(cart.cart_version,1)
    assert.equal(cart.items.length,3)
    for (const [name,qty] of [['Pav Bhaji',2],['Masala Dosa',3],['Vada Pav',1]] as const)
      assert.equal(cart.items.find(i=>i.name.startsWith(name))?.quantity,qty)
    assert.equal(cart.deliveries?.length,2)
    assert.equal(cart.fees_paise,4000)
    assert.equal(cart.total_paise,cart.deliveries!.reduce((t,d)=>t+d.total_paise,0))
    const answer=first.messages.at(-1)
    for(const d of cart.deliveries!) {
      assert.ok(answer.text.includes(d.restaurant_name))
      assert.ok(answer.text.includes('~'+d.eta_minutes+' min'))
    }
    assert.ok(answer.text.includes('₹'+(cart.total_paise/100).toFixed(2)))
    assert.equal(answer.trace.filter((t:{name:string})=>t.name==='add_to_cart').length,1)
    assert.equal((await a.orders()).length,0)
    const edit=await a.turn({text:'make the masala dosas two'})
    assert.equal(edit.pending.cart.items.find((i:{name:string})=>i.name.startsWith('Masala Dosa')).quantity,2)
    await a.turn({action:'confirm',pending_id:first.pending.id})
    assert.equal((await a.orders()).length,0)
    await a.turn({action:'confirm',pending_id:edit.pending.id})
    assert.equal((await a.orders()).length,2)
  } finally {await a.close()}
})

test('An excluded line is skipped while safe eligible dishes are added for review',async()=>{
  const a=await account({budget:3000})
  try {
    const partial=await a.turn({text:example})
    assert.ok(partial.pending,'expected review for eligible lines')
    assert.match(partial.messages.at(-1).text,/Added .*Pav Bhaji.*Masala Dosa.*vada pav conflicts.*allergy.*skipped/i)
    assert.equal(partial.pending.cart.items.length,2)
    assert.ok(partial.pending.cart.items.every((i:{name:string})=>!i.name.includes('Vada Pav')))
    assert.equal((await a.orders()).length,0)
  } finally {await a.close()}
})

test('No partial cart for discovery, ETA limits or invalid batch edits; partial budget/missing lists add safe eligible lines for review',async()=>{
  const a=await account({budget:3000,allergens:[]})
  try {
    const start=await a.turn({text:'order pani puri'})
    const before=start.pending.cart
    for(const text of ['show Pav Bhaji and Vada Pav',
      'order pav bhaji and vada pav within 2 minutes']) {
      const state=await a.turn({text})
      assert.equal(state.pending,null,text)
      assert.deepEqual(await (await a.request('cart')).json(),before,text)
    }
    const partialBudget=await a.turn({text:'order 2 pav bhaji and 3 masala dosa under 500'})
    assert.ok(partialBudget.pending,'eligible pav bhaji within ₹500 should be added for review')
    assert.ok(partialBudget.pending.cart.total_paise<=50000,'combined cart must stay within ₹500')
    assert.equal(partialBudget.pending.cart.max_total,500)
    assert.ok(partialBudget.pending.cart.items.every((i:{name:string})=>!i.name.includes('Masala Dosa')))
    assert.match(partialBudget.messages.at(-1).text,/masala dosa exceeds your budget.*skipped/i)
    assert.deepEqual(partialBudget.messages.at(-1).actions.map((a:{send:string})=>a.send),['review cart'])

    const missingOne=await a.turn({text:'order 1 pav bhaji and one unicorn soup'})
    assert.ok(missingOne.pending,'available pav bhaji should be added and reviewed')
    assert.ok(missingOne.pending.cart.items.some((i:{name:string})=>i.name.includes('Pav Bhaji')))
    assert.match(missingOne.messages.at(-1).text,/unicorn soup.*skipped/i)
    const cur=missingOne.pending.cart
    const batch={items:[{dish_id:cur.items[0].dish_id,quantity:1},{dish_id:'missing',quantity:1}],expected_cart_version:cur.cart_version}
    for (const edit of [batch,{...batch,operation:'clear'},{...batch,expected_cart_version:0}]) {
      assert.ok(!(await a.request('cart/edit',edit)).ok)
      assert.deepEqual(await (await a.request('cart')).json(),cur)
    }
    assert.equal((await a.orders()).length,0)
  } finally {await a.close()}
})

test('Repeated lines combine and the full list still requires high value approval',async()=>{
  const a=await account({budget:5000,allergens:[]})
  try {
    const state=await a.turn({text:'Order 3 masala dosas, 5 masala dosas and 2 pav bhaji'})
    const cart:Cart=state.pending.cart
    assert.equal(cart.items.length,2)
    assert.equal(cart.items.find(i=>i.name.startsWith('Masala Dosa'))?.quantity,8)
    const second=await a.turn({action:'confirm',pending_id:state.pending.id})
    assert.equal(second.pending.kind,'second')
    assert.equal((await a.orders()).length,0)
    await a.turn({action:'confirm',pending_id:second.pending.id})
    assert.equal((await a.orders()).length,2)
  } finally {await a.close()}
})

test('Order these keeps exclusions and budget through a list suggestion and stops at review',async()=>{
  const a=await account({budget:1500,allergens:[]})
  try {
    const first=await a.turn({text:'suggest 1 Pav Bhaji and 1 Masala Dosa under 1000, no peanuts'})
    assert.equal(first.pending,null)
    assert.equal((await (await a.request('cart')).json()).items.length,0)
    const message=first.messages.at(-1)
    assert.equal(message.actions[0].send,'order these')
    assert.ok(message.cards.every((card:{suggestion_id:string})=>card.suggestion_id))
    const review=await a.turn({text:message.actions[0].send})
    const cart:Cart=review.pending.cart
    assert.equal(cart.items.length,2)
    assert.equal(cart.max_total,1000)
    assert.deepEqual(cart.active_allergens,['peanut'])
    assert.equal((await a.orders()).length,0)
  } finally {await a.close()}
})
