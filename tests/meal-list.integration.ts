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

test('An excluded line never silently becomes a partial order, and the rest requires review',async()=>{
  const a=await account({budget:3000})
  try {
    const blocked=await a.turn({text:example})
    assert.equal(blocked.pending,null)
    assert.match(blocked.messages.at(-1).text,/vada pav conflicts.*allergy.*add the rest/i)
    await a.turn({text:'yes'})
    assert.equal((await (await a.request('cart')).json()).items.length,0)
    const review=await a.turn({text:'add the rest'})
    assert.equal(review.pending.cart.items.length,2)
    assert.ok(review.pending.cart.items.every((i:{name:string})=>!i.name.includes('Vada Pav')))
    assert.equal((await a.orders()).length,0)
  } finally {await a.close()}
})

test('No partial cart for discovery, missing dishes, limits or invalid batch edits',async()=>{
  const a=await account({budget:3000,allergens:[]})
  try {
    const start=await a.turn({text:'order pani puri'})
    const before=start.pending.cart
    for(const text of ['show Pav Bhaji and Vada Pav','order 2 pav bhaji and one unicorn soup',
      'order 2 pav bhaji and 3 masala dosa under 500','order pav bhaji and vada pav, no peanuts',
      'order pav bhaji and vada pav within 2 minutes','order pav bhaji and chicken biryani']) {
      const state=await a.turn({text})
      assert.equal(state.pending,null,text)
      assert.deepEqual(await (await a.request('cart')).json(),before,text)
    }
    const batch={items:[{dish_id:before.items[0].dish_id,quantity:1},{dish_id:'missing',quantity:1}],expected_cart_version:before.cart_version}
    for (const edit of [batch,{...batch,operation:'clear'},{...batch,expected_cart_version:0}]) {
      assert.ok(!(await a.request('cart/edit',edit)).ok)
      assert.deepEqual(await (await a.request('cart')).json(),before)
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
