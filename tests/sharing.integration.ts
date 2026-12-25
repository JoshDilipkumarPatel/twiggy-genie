import assert from 'node:assert/strict'
import {test} from 'node:test'
import {setupChatTest} from './chat-harness.ts'
const {account,pool}=await setupChatTest(4347)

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
