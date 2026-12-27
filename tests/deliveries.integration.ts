import assert from 'node:assert/strict'
import {test} from 'node:test'
import {setupChatTest} from './chat-harness.ts'
const {account}=await setupChatTest(4348)

test('Follow-ups prefer the current kitchen and find the same dish elsewhere when needed',async()=>{
  const a=await account({budget:2000})
  try {
    await a.turn({text:'Order Pav Bhaji from Royal Darbar 61'})
    const same=await a.turn({text:'also add pani puri'})
    assert.equal(same.pending.cart.restaurant_id,'R061')
    assert.equal(same.pending.cart.fees_paise,2000)
    assert.equal(same.pending.cart.items.length,2)
    const unavailable=await a.turn({text:'add Mysore Masala Dosa from the same restaurant'})
    assert.equal(unavailable.pending,null)
    assert.equal((await (await a.request('cart')).json()).items.length,2)
    const split=await a.turn({text:'Can you also add Mysore Masala Dosa please?'})
    assert.equal(split.pending.cart.items.length,3)
    assert.equal(split.pending.cart.deliveries.length,2)
    assert.match(split.messages.at(-1).text,/₹20.00 for a separate delivery/)
    assert.ok(split.pending.cart.items.some((d:{name:string})=>d.name.includes('Mysore Masala Dosa')))
    assert.equal((await a.orders()).length,0)
  } finally {await a.close()}
})

test('A named missing dish needs a specific other restaurant choice, then approval',async()=>{
  const a=await account({budget:1200})
  try {
    const old=await a.turn({text:'order pav bhaji from Royal Darbar 61'})
    const ideas=await a.turn({text:'add Mysore Masala Dosa from Royal Darbar 61'})
    assert.equal(ideas.pending,null)
    assert.match(ideas.messages.at(-1).text,/These restaurants have it/)
    await a.turn({text:'yes',pending_id:old.pending.id})
    assert.equal((await (await a.request('cart')).json()).items.length,1)
    const selected=await a.turn({text:'add option 1'})
    assert.equal(selected.pending.cart.fees_paise,4000)
    assert.equal(selected.pending.cart.items.length,2)
    assert.equal((await a.orders()).length,0)
  } finally {await a.close()}
})

test('Two restaurants, one review, independent deliveries and cancellation',async()=>{
  const a=await account({budget:1500})
  try {
    const first=await a.turn({text:'Could I get Pav Bhaji from Royal Darbar 61?'})
    assert.equal(first.pending.cart.restaurant_id,'R061')
    const ideas=await a.turn({text:'What else can I get from another restaurant?'})
    assert.equal(ideas.pending,null)
    assert.doesNotMatch(ideas.messages.at(-1).text,/Royal Darbar 61/)
    assert.match(ideas.messages.at(-1).text,/option number/)
    assert.equal((await (await a.request('cart')).json()).items.length,1)
    const added=await a.turn({text:'Also add Mysore Masala Dosa from Chaat Hub 1 please'})
    assert.equal(added.pending.cart.deliveries.length,2)
    assert.equal(added.pending.cart.fees_paise,4000)
    const edit=await a.turn({text:'make the pav bhaji two'})
    const question=await a.turn({text:'How much is my cart?'})
    assert.equal(question.pending.id,edit.pending.id)
    assert.match(question.messages.at(-1).text,/₹40.00 for delivery/)
    assert.equal(edit.pending.cart.items.find((i:{name:string})=>i.name.includes('Pav Bhaji')).quantity,2)
    assert.equal((await a.orders()).length,0)
    await a.turn({text:'yes',pending_id:first.pending.id})
    assert.equal((await a.orders()).length,0)
    const reviewed=await a.turn({text:'press order'})
    const placed=await a.turn({text:'yes',pending_id:reviewed.pending.id})
    assert.equal(placed.order.additional_orders.length,1)
    const history=await (await a.request('orders')).json()
    for (const order of [placed.order,...placed.order.additional_orders]) {
      const delivery=reviewed.pending.cart.deliveries.find((d:{restaurant_id:string})=>d.restaurant_id===order.restaurant_id)
      const expected=reviewed.pending.cart.items.filter((i:{dish_id:string})=>delivery.dish_ids.includes(i.dish_id))
        .map(({name,quantity,price_paise}:{name:string,quantity:number,price_paise:number})=>({name,quantity,price_paise}))
      assert.deepEqual(order.items,expected)
      assert.equal(order.fees_paise,2000)
      assert.deepEqual(history.find((o:{order_id:string})=>o.order_id===order.order_id).items,expected)
      assert.deepEqual((await (await a.request('orders/'+order.order_id)).json()).items,expected)
    }
    assert.equal(placed.order.total_paise+placed.order.additional_orders[0].total_paise,reviewed.pending.cart.total_paise)
    assert.equal((await a.orders()).length,2)
    const unclear=await a.turn({text:'cancel order'})
    assert.equal(unclear.pending,null)
    const cancel=await a.turn({text:'cancel order '+placed.order.additional_orders[0].order_id})
    const done=await a.turn({text:'yes',pending_id:cancel.pending.id})
    assert.equal(done.order.additional_orders[0].status,'CANCELLED')
    assert.notEqual(done.order.status,'CANCELLED')
  } finally {await a.close()}
})

test('Guest adds from a different kitchen with fee and combined budget enforced',async()=>{
  const host=await account({budget:1200}), guest=await account({budget:526}), low=await account({budget:525})
  try {
    const cart=await (await host.request('cart/edit',{dish_id:'D1504'})).json()
    const link=await (await host.request('group/create',{cart_version:cart.cart_version})).json()
    const input={...link,cart_version:cart.cart_version,dish_id:'D0001',allow_split:false}
    const unapproved = await guest.request('group/add',input)
    assert.equal((await unapproved.json()).error,'GROUP_LIMITS')
    input.allow_split = true
    assert.equal((await low.request('group/add',input)).status,409)
    const added=await guest.request('group/add',input)
    assert.equal(added.status,200)
    assert.equal((await added.json()).total,52600)
    assert.equal((await guest.request('group/view',link)).status,200)
    const p=await host.turn({text:'review cart'})
    assert.equal(p.pending.cart.deliveries.length,2)
    assert.equal(p.pending.cart.max_total,526)
    await host.turn({action:'confirm',pending_id:p.pending.id})
    assert.equal((await host.orders()).length,2)
    assert.equal((await guest.orders()).length,0)
    assert.equal((await guest.request('group/view',link)).status,410)
  } finally {await host.close();await guest.close();await low.close()}
})
test('Hinglish discovery, quantity, and review-bound consent use the same tools', async () => {
  const a = await account({ budget: 1000 })
  try {
    const ideas = await a.turn({ text: '₹300 ke andar kuch teekha veg dikhao, bina moongfali ke' })
    assert.match(ideas.messages.at(-1).text, /kuch add nahi hua/i)
    assert.equal(ideas.pending, null)
    const first = await a.turn({ text: 'Mujhe ek Mysore Masala Dosa from Chaat Hub 1 order kar do' })
    assert.ok(first.pending, JSON.stringify(first))
    assert.equal(first.pending.cart.restaurant_id,'R001')
    assert.match(first.messages.at(-1).text,/delivery mila kar/i)
    const edited = await a.turn({ text: 'haan lekin isko do kar do', pending_id: first.pending.id })
    assert.equal(edited.pending.cart.items[0].quantity, 2)
    assert.equal((await a.orders()).length, 0)
    const placed = await a.turn({ text: 'haan', pending_id: edited.pending.id })
    assert.ok(placed.order)
    assert.match(placed.messages.at(-1).text,/place ho gaya/i)
    assert.match((await a.turn({text:'mera order kahan hai'})).messages.at(-1).text,/aapka order/i)
  } finally { await a.close() }
})

test('Hinglish clarification, explicit suggestion choice and decline never auto-order', async () => {
  const a = await account()
  try {
    const unclear = await a.turn({text:'isko teen kar do'})
    assert.match(unclear.messages.at(-1).text,/kis dish/i)
    await a.turn({text:'kuch veg dikhao'})
    const pick = await a.turn({text:'option 1 add karo'})
    assert.ok(pick.pending)
    const declined = await a.turn({text:'nahi',pending_id:pick.pending.id})
    assert.match(declined.messages.at(-1).text,/place nahi hua/i)
    assert.equal(declined.pending,null)
    assert.equal((await a.orders()).length,0)
  } finally { await a.close() }
})
