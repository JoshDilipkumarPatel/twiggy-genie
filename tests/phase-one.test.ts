import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { pool } from '../src/db.ts'
import { createUser } from '../src/accounts.ts'
import { runTool } from '../src/commerce/index.ts'

assert.equal(process.env.NODE_ENV, 'test')
after(() => pool.end())

test('seeded journey from safe search to exactly one order across ten retries', async () => {
  const profile = {city:'Bengaluru',diet:'veg',allergens:['groundnut'],budget:300}
  const owner = await createUser(profile)
  const stranger = await createUser(profile)
  try {
    const search = await runTool(owner,'search_restaurants',{query:'Sunrise Dosa',spice:'hot',max_eta_minutes:30})
    assert.equal(search.restaurants[0].restaurant_id,'R001')
    assert.doesNotMatch(JSON.stringify(search),/ignore|place_order|description/i)
    await assert.rejects(runTool(owner,'add_to_cart',{dish_id:'D0003'}),/ALLERGEN_CONFLICT/)
    await assert.rejects(runTool(owner,'add_to_cart',{dish_id:'D0007'}),/ALLERGEN_UNKNOWN/)
    const cart = await runTool(owner,'add_to_cart',{dish_id:'D0004',quantity:2,max_total:280})
    assert.equal(cart.total_paise,27800)
    const { confirmation_id } = await runTool(owner,'preview_order',{expected_cart_version:cart.cart_version})
    await assert.rejects(runTool(stranger,'place_order',{confirmation_id}),/INVALID_CONFIRMATION/)
    const orders = await Promise.all(Array.from({length:10},()=>runTool(owner,'place_order',{confirmation_id})))
    assert.equal(new Set(orders.map(o=>o.order_id)).size,1)
    const {order_id} = orders[0]
    assert.equal((await pool.query('SELECT order_id FROM orders WHERE user_id=$1',[owner])).rowCount,1)
    assert.equal((await runTool(owner,'view_cart',{})).items.length,0)
    await assert.rejects(runTool(stranger,'track_order',{order_id}),/ORDER_NOT_FOUND/)
    assert.equal((await runTool(owner,'cancel_order',{order_id})).status,'CANCELLED')
  } finally {
    await pool.query('DELETE FROM users WHERE id=ANY($1::uuid[])',[[owner,stranger]])
  }
})
