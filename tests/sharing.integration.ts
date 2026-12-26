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
    const summaryRes = await host.request('group/summary')
    assert.equal(summaryRes.status, 200)
    const summary = await summaryRes.json()
    assert.equal(summary.active, true)
    assert.equal(summary.total_paise, cart.total_paise)
    assert.equal(summary.splits.length, 2)
    assert.equal(
      summary.splits.reduce((acc: number, s: { total_paise: number }) => acc + s.total_paise, 0),
      cart.total_paise
    )
    assert.ok(summary.items[0].contributors.some((c: { is_host: boolean }) => !c.is_host))
    assert.doesNotMatch(JSON.stringify(summary), /@twiggy\.test|Test address/)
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
    assert.equal((await (await host.request('group/status')).json()).active,false)
    assert.equal(await view(active),410)
    const expiring=await create()
    const status=await (await host.request('group/status')).json()
    assert.equal(status.active,true)
    assert.ok(typeof status.expires_at==='string')
    const {digest}=await import('../src/commerce/cart.ts')
    await pool.query("UPDATE group_links SET expires_at=clock_timestamp()-interval '1 minute' WHERE token_hash=$1",[digest(expiring.token)])
    assert.equal(await view(expiring),410)
    // Cross-restaurant single-item swap revokes stale group links.
    const fresh=await create()
    assert.equal((await (await host.request('group/status')).json()).active,true)
    const cart=await (await host.request('cart')).json()
    const oldDish=cart.items[0].dish_id
    const altDish=(await pool.query<{dish_id:string}>(
      `SELECT d.dish_id FROM dishes d JOIN restaurants r USING(restaurant_id)
        WHERE r.city='Bengaluru' AND r.is_open=true AND r.restaurant_id<>$1
          AND d.available=true AND d.diet='veg' AND d.allergens='{}'::text[] AND d.price_paise<=40000
        LIMIT 1`,
      [cart.restaurant_id]
    )).rows[0]
    assert.ok(altDish)
    const swapRes=await host.request('cart/edit',{operation:'swap',replace_dish_id:oldDish,dish_id:altDish.dish_id,expected_cart_version:cart.cart_version})
    assert.equal(swapRes.status,200)
    assert.equal((await (await host.request('group/status')).json()).active,false)
    assert.equal(await view(fresh),410)
  } finally {await host.close();await guest.close()}
})

test('A friend can order an excluded dish only in their own eligible cart',async()=>{
  const host=await account({budget:1500,allergens:['peanut']})
  const guest=await account({budget:1500,allergens:[]})
  try {
    const cart=await (await host.request('cart/edit',{dish_id:'D1504'})).json()
    const invite=await (await host.request('group/create',{cart_version:cart.cart_version})).json()
    const ask=await host.turn({text:'Order Vada Pav for my friend'})
    assert.equal(ask.messages.at(-1).friendSearch,'vada pav')
    assert.equal(ask.pending,null)
    const shared=await (await guest.request('group/view',invite)).json()
    assert.ok(shared.choices.every((d:{id:string})=>d.id!=='D1513'))
    const denied=await guest.request('group/add',{...invite,cart_version:cart.cart_version,dish_id:'D1513'})
    assert.equal((await denied.json()).error,'ALLERGEN_CONFLICT')
    const personal=await (await guest.request('cart/edit',{dish_id:'D1513'})).json()
    assert.equal(personal.items[0].dish_id,'D1513')
    const review=await guest.turn({text:'review cart'})
    await guest.turn({action:'confirm',pending_id:review.pending.id})
    assert.equal((await guest.orders()).length,1)
    assert.equal((await host.orders()).length,0)
    assert.deepEqual(await (await host.request('cart')).json(),cart)
  } finally {await host.close();await guest.close()}
})

test('P0-3: group checkout blocks stale quote when a contributor adds a conflicting allergy', async () => {
  const host = await account({ budget: 1500, allergens: [] })
  const guest = await account({ budget: 1500, allergens: [] })
  try {
    const start = await host.request('cart/edit', { dish_id: 'D1504' })
    assert.equal(start.status, 200)
    const baseCart = await start.json()
    const { token } = await (await host.request('group/create', { cart_version: baseCart.cart_version })).json()
    const view = await (await guest.request('group/view', { token })).json()
    // Guest adds Vada Pav (contains peanut) while eligible.
    const added = await guest.request('group/add', { token, cart_version: view.version, dish_id: 'D1513' })
    assert.equal(added.status, 200)
    const preview = await host.turn({ text: 'review cart' })
    assert.ok(preview.pending)

    // Guest privately adds peanut allergy after host preview.
    const guestProf = await (await guest.request('profile')).json()
    const patch = await guest.request('profile', {
      city: guestProf.city,
      address: guestProf.address,
      latitude: guestProf.latitude,
      longitude: guestProf.longitude,
      diet: guestProf.diet,
      allergens: ['peanut'],
      budget: guestProf.budget,
      remember: true,
    }, 'PATCH')
    assert.equal(patch.status, 200)

    // Host cannot confirm stale quote, cart flags ALLERGEN_CONFLICT, and private guest allergy stays hidden.
    const confirmAttempt = await host.turn({ action: 'confirm', pending_id: preview.pending.id })
    assert.equal(confirmAttempt.order, null)
    assert.equal((await host.orders()).length, 0)
    const refreshed = await (await host.request('cart')).json()
    assert.equal(refreshed.eligible, false)
    assert.ok(refreshed.issues.includes('ALLERGEN_CONFLICT'))
    assert.ok(!refreshed.active_allergens.includes('peanut'), 'guest private allergy must not leak to host active_allergens')
    assert.doesNotMatch(JSON.stringify(confirmAttempt), /@twiggy\.test/)
  } finally {
    await host.close()
    await guest.close()
  }
})
