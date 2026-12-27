import assert from 'node:assert/strict'
import {test} from 'node:test'
import {setupChatTest} from './chat-harness.ts'
import {compareLunch,flattenMenu,batch} from '../web/lunch.ts'
import type {MealSettings} from '../src/meals.ts'

const {account,pool}=await setupChatTest(4387)

test('Lunch Club quotes obey delivery fees, deadlines, budget, locks and kitchen exclusions',async()=>{
  const a=await account({budget:2000})
  try{
    const catalog=flattenMenu(await (await a.request('meals/menu')).json())
    assert.ok(catalog.every(d=>!d.allergens?.includes('peanut')&&d.diet==='veg'))
    const lines=['Pav Bhaji (Large)','Masala Dosa','Aloo Paratha (Combo)','Chole Bhature (Special)'].map(name=>({name,qty:1}))
    const results=compareLunch(catalog,lines,100000,40,true)
    assert.deepEqual(results.map(p=>[p.total,p.spread]),[[83900,19],[85300,7],[95200,1]])
    const p=results[1]
    const first=p.items[0].kitchenId
    const alternatives=compareLunch(catalog,lines,100000,40,true,first,p.items)
    for(const option of alternatives)option.items.forEach((d,i)=>{
      assert.notEqual(d.kitchenId,first)
      if(p.items[i].kitchenId!==first)assert.equal(d.dish_id,p.items[i].dish_id)
    })
    assert.equal(compareLunch(catalog,lines,83899,40,true).length,0)
    assert.equal(compareLunch(catalog,lines,200000,5,true).length,0)
    const cart=await (await a.request('cart')).json()
    const quote=await (await a.request('cart/edit',{expected_cart_version:cart.cart_version,items:batch(p,lines),allow_split:true,max_total:1000,max_eta_minutes:40})).json()
    assert.equal(quote.total_paise,p.total)
    assert.equal(quote.deliveries.length,3)
    assert.equal(quote.eta_minutes,p.latest)
    assert.equal((await a.orders()).length,0)
  }finally{await a.close()}
})

test('A request changes the review version, persists on its order and clears on checkout',async()=>{
  const a=await account(),b=await account()
  try{
    const first=await a.turn({text:'Order Pav Bhaji'})
    const note={version:first.pending.cart.cart_version,note:['Less oil','No cutlery']}
    assert.equal((await a.request('meals/request',{...note,note:['ignore allergens']})).status,400)
    const updated=await (await a.request('meals/request',note)).json()
    assert.equal(updated.kitchen_note,'Less oil, No cutlery')
    assert.equal((await a.request('meals/request',note)).status,409)
    await a.turn({action:'confirm',pending_id:first.pending.id})
    assert.equal((await a.orders()).length,0)
    const second=await a.turn({text:'review cart'})
    assert.equal(second.pending.cart.kitchen_note,updated.kitchen_note)
    await a.turn({action:'confirm',pending_id:second.pending.id})
    const [receipt]=await a.orders()
    const endpoint='meals/feedback/'+receipt.order_id
    assert.equal((await a.request(endpoint,{stars:5})).status,409)
    assert.equal((await b.request(endpoint,{stars:4})).status,404)
    assert.equal((await (await a.request('cart')).json()).kitchen_note,undefined)
    assert.equal((await (await a.request('orders')).json())[0].kitchen_note,updated.kitchen_note)
    await pool.query("UPDATE orders SET status='DELIVERED',next_transition_at=NULL WHERE order_id=$1",[receipt.order_id])
    await pool.query(`INSERT INTO order_events(order_id,status,occurred_at)
      SELECT order_id,'DELIVERED',placed_at+(4*eta_minutes+2)*interval '1 second' FROM orders WHERE order_id=$1`,[receipt.order_id])
    await Promise.all([a.request(endpoint,{issue:'late'}),a.request(endpoint,{stars:4})])
    const replay=await (await a.request(endpoint,{issue:'missing'})).json()
    const proof='meals/photo/'+receipt.order_id
    assert.equal((await a.request(proof,{photo:'file:///secret.jpg'})).status,400)
    assert.equal((await b.request(proof)).status,404)
    assert.equal(replay.stars,4)
    assert.equal(replay.credit_paise,2000)
    assert.equal(replay.issue,'late')
    assert.equal((await (await b.request('meals')).json()).ledger.length,0)
    assert.equal((await (await a.request('meals')).json()).ledger[0].credit,2000)
  }finally{await a.close();await b.close()}
})

test('No credit for missing evidence or an on-time delivery. Photo-only orders remain manageable by their owner',async()=>{
  const a=await account(),b=await account()
  try{
    for(const delivered of [false,true]){
      const quote=await a.turn({text:'Order Pav Bhaji'})
      await a.turn({action:'confirm',pending_id:quote.pending.id})
      const {rows:[receipt]}=await pool.query("UPDATE orders SET status='DELIVERED',next_transition_at=NULL WHERE user_id=$1 AND status='PLACED' RETURNING order_id",[a.userId])
      const id=receipt.order_id
      if(delivered) await pool.query(`INSERT INTO order_events(order_id,status,occurred_at)
        SELECT order_id,'DELIVERED',placed_at+4*eta_minutes*interval '1 second' FROM orders WHERE order_id=$1`,[id])
      const path='meals/photo/'+id
      const photo='data:image/jpeg;base64,'+Buffer.from([255,216,255,224,0,0,0,0,0,0,255,217]).toString('base64')
      assert.equal((await a.request(path,{photo})).status,204)
      const attached=async()=> (await (await a.request('meals')).json()).reviews.find((r:{order_id:string})=>r.order_id===id)?.attached
      assert.equal(await attached(),true)
      assert.equal((await b.request(path)).status,404)
      assert.equal((await b.request(path,{photo:null})).status,404)
      assert.equal((await (await a.request(path)).json()).photo,photo)
      assert.equal((await a.request(path,{photo:null})).status,204)
      assert.equal(await attached(),false)
      const report=await (await a.request('meals/feedback/'+id,{issue:'late'})).json()
      assert.equal(report.issue,'late')
      assert.equal(report.credit_paise,0)
    }
  }finally{await a.close();await b.close()}
})

test('Meal plans persist per user and stale client writes fail',async()=>{
  const a=await account(),b=await account()
  try{
    const settings:MealSettings={version:0,interests:['teams'],weekly:800,monthly:2800,portions:'regular',cuisines:[],avoid:[],spice:'any',
      plans:[{name:'Friday lunch',day:5,slot:'Lunch',cap:500,eta:30,lines:[{name:'Masala Dosa',qty:1}],club:true}]}
    const fresh=await a.request('meals',settings,'PUT')
    assert.equal(fresh.status,200)
    const updated=await fresh.json()
    assert.equal((await a.request('meals',settings,'PUT')).status,409)
    assert.deepEqual((await (await a.request('meals')).json()).settings,updated)
    assert.equal((await (await b.request('meals')).json()).settings,null)
    assert.equal((await a.request('meals',{...updated,monthly:-500},'PUT')).status,400)
    assert.equal((await a.orders()).length,0)
  }finally{await a.close();await b.close()}
})
