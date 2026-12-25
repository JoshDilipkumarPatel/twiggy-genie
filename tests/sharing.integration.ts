import assert from 'node:assert/strict'
import {test} from 'node:test'
import {setupChatTest} from './chat-harness.ts'
const {account,pool}=await setupChatTest(4347)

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
    const input={...link,cart_version:cart.cart_version,dish_id:'D0001'}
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

test('Shared cart checks both profiles, versions and owner-only checkout', async () => {
  const host = await account({budget:2000,allergens:[]})
  const guest = await account({budget:950,diet:'nonveg'})
  const small = await account({budget:200})
  try {
    const p = await host.turn({text:'order Mysore Masala Dosa from Chaat Hub 1'})
    const created = await host.request('group/create',{cart_version:p.pending.cart.cart_version})
    assert.equal(created.status,200)
    const {token} = await created.json()
    assert.equal((await small.request('group/view',{token})).status,409)
    const view = await (await guest.request('group/view',{token})).json()
    assert.deepEqual(Object.keys(view).sort(),['choices','lines','restaurant','total','version'])
    assert.doesNotMatch(JSON.stringify(view),/Test address|D0002|D0010/)
    const add = (dish_id:string)=>guest.request('group/add',{token,cart_version:view.version,dish_id})
    for (const id of ['D0002','D0010']) assert.equal((await add(id)).status,409)
    assert.ok(view.choices.some((d:{id:string})=>d.id==='D0001'))
    const results = await Promise.all([add('D0001'),add('D0001')])
    assert.deepEqual(results.map(r=>r.status).sort(),[200,409])
    assert.equal((await (await guest.request('cart')).json()).items.length,0)
    await guest.turn({action:'confirm',pending_id:p.pending.id})
    await host.turn({action:'confirm',pending_id:p.pending.id})
    assert.equal((await host.orders()).length+(await guest.orders()).length,0)
    const cart = await (await host.request('cart')).json()
    assert.equal(cart.max_total,950)
    assert.equal(cart.items[0].quantity,2)
    for (const dish_id of ['D0010','D0001']) {
      const denied=await host.request('cart/edit',{dish_id,expected_cart_version:cart.cart_version})
      assert.equal((await denied.json()).error,dish_id==='D0010'?'ALLERGEN_CONFLICT':'BUDGET_EXCEEDED')
    }
    const fresh = await host.turn({text:'review cart'})
    assert.ok((await host.turn({action:'confirm',pending_id:fresh.pending.id})).order)
    assert.equal((await guest.request('group/view',{token})).status,410)
  } finally {await guest.close();await host.close();await small.close()}
})

test('Shared cart invites rotate, expire and can be revoked by the owner',async()=>{
  const host=await account(), guest=await account()
  try {
    const p=await host.turn({text:'order Mysore Masala Dosa'})
    const create=async()=> (await host.request('group/create',{cart_version:p.pending.cart.cart_version})).json()
    const view=async (link:unknown)=>(await guest.request('group/view',link)).status
    const old=await create(), active=await create()
    assert.equal(await view(old),410)
    assert.equal(await view(active),200)
    await host.request('group/close',{})
    assert.equal(await view(active),410)
    const expiring=await create()
    const {digest}=await import('../src/commerce/cart.ts')
    await pool.query("UPDATE group_links SET expires_at=clock_timestamp()-interval '1 minute' WHERE token_hash=$1",[digest(expiring.token)])
    assert.equal(await view(expiring),410)
  } finally {await host.close();await guest.close()}
})
