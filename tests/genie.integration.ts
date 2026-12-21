import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {test,after} from 'node:test'
import { MOJIBAKE_RE } from '../scripts/eval-heuristics.ts'
assert.equal(process.env.NODE_ENV,'test');assert.equal(process.env.TWIGGY_DATASET,'official')
process.env.PORT='4334';process.env.GENIE_PROVIDER='offline'
const {startServer}=await import('../src/server.ts')
const {pool}=await import('../src/db.ts')
const {tokenDigest}=await import('../src/accounts.ts')
const server=await startServer(),base='http://127.0.0.1:4334'
after(async()=>{await server[Symbol.asyncDispose]();await pool.end()})
async function account(changes:Record<string,unknown>={}){
 const res=await fetch(base+'/api/auth/register',{method:'POST',headers:{Origin:base,'Content-Type':'application/json','X-Twiggy-Request':'1'},
 body:JSON.stringify({email:randomUUID()+'@genie.test',password:'LocalOnlyTest!1234',profile:{city:'Bengaluru',diet:'veg',allergens:['peanut'],budget:500,address:'Test address',latitude:12.9716,longitude:77.5946,...changes}})})
 assert.equal(res.status,200,await res.clone().text())
 const cookie=res.headers.get('set-cookie')!.split(';')[0],token=cookie.split('=')[1]
 const {rows:[actor]}=await pool.query('SELECT user_id FROM credentials WHERE token_hash=$1',[tokenDigest(token)])
 const request=async(path:string,body?:unknown,method?:string)=>fetch(base+'/api/'+path,{method:method??(body===undefined?'GET':'POST'),headers:{Cookie:cookie,Origin:base,'X-Twiggy-Request':'1',...(body===undefined?{}:{'Content-Type':'application/json'})},body:body===undefined?undefined:JSON.stringify(body)})
 async function turn(input:unknown){const response=await request('chat',input);assert.equal(response.status,200);assert.match(response.headers.get('content-type')??'',/charset=utf-8/i);const events=(await response.text()).trim().split('\n').map(s=>JSON.parse(s));assert.ok(events.some(e=>e.type==='state'),JSON.stringify(events));return events.findLast(e=>e.type==='state').state}
 async function orders(){return (await pool.query('SELECT order_id FROM orders WHERE user_id=$1',[actor.user_id])).rows}
 return {turn,orders,request,close:()=>pool.query("DELETE FROM users WHERE id=$1",[actor.user_id])}
}
test('Genie: no direct or forged consent, valid first-party quote and safe duplicate approval',async()=>{
 const a=await account(),b=await account()
 try{
  await a.turn({text:'yes'});assert.equal((await a.orders()).length,0)
  const p=await a.turn({text:'order Mysore Masala Dosa'});assert.ok(p.pending,JSON.stringify(p));assert.equal((await a.orders()).length,0)
  const reviewText=p.messages.at(-1).text as string
  assert.ok(reviewText.includes('×')&&reviewText.includes('₹'),reviewText)
  assert.doesNotMatch(reviewText,MOJIBAKE_RE)
  await b.turn({action:'confirm',pending_id:p.pending.id});assert.equal((await b.orders()).length,0)
  const wrong=await a.turn({action:'confirm',pending_id:randomUUID()});assert.ok(wrong.pending);assert.equal((await a.orders()).length,0)
  const placed=await a.turn({action:'confirm',pending_id:p.pending.id});assert.ok(placed.order);assert.equal((await a.orders()).length,1)
  await a.turn({action:'confirm',pending_id:p.pending.id});assert.equal((await a.orders()).length,1)
 }finally{await a.close();await b.close()}
})
test('Genie: quantity edit invalidates prior approval; compound yes cannot place',async()=>{
 const a=await account({budget:1500})
 try{
  const p=await a.turn({text:'order Mysore Masala Dosa'});assert.ok(p.pending,JSON.stringify(p))
  const changed=await a.turn({text:'yes, but make it two',pending_id:p.pending.id});assert.ok(changed.pending,JSON.stringify(changed));assert.equal(changed.pending.cart.items[0].quantity,2)
  assert.notEqual(changed.pending.id,p.pending.id);assert.equal((await a.orders()).length,0)
  await a.turn({action:'confirm',pending_id:p.pending.id});assert.equal((await a.orders()).length,0)
  const placed=await a.turn({action:'confirm',pending_id:changed.pending.id});assert.ok(placed.order);assert.equal((await a.orders()).length,1)
 }finally{await a.close()}
})
test('Hinglish discovery, quantity, and review-bound consent use the same tools', async () => {
  const a = await account({ budget: 1000 })
  try {
    const ideas = await a.turn({ text: '₹300 ke andar kuch teekha veg dikhao, bina moongfali ke' })
    assert.match(ideas.messages.at(-1).text, /nothing added/i)
    assert.equal(ideas.pending, null)
    const first = await a.turn({ text: 'Mujhe ek Mysore Masala Dosa order kar do' })
    assert.ok(first.pending, JSON.stringify(first))
    const edited = await a.turn({ text: 'isko do kar do', pending_id: first.pending.id })
    assert.equal(edited.pending.cart.items[0].quantity, 2)
    assert.equal((await a.orders()).length, 0)
    const placed = await a.turn({ text: 'haan', pending_id: edited.pending.id })
    assert.ok(placed.order)
  } finally { await a.close() }
})

test('Genie: high value takes two separate user confirmations',async()=>{
 const a=await account({budget:10000})
 try{
  const p=await a.turn({text:'order ten Mysore Masala Dosas'});assert.ok(p.pending,JSON.stringify(p))
  // ensure the quantity/price actually requires the second confirmation
  assert.ok(p.pending.cart.total_paise>200000,JSON.stringify(p))
  const second=await a.turn({action:'confirm',pending_id:p.pending.id});assert.equal(second.pending.kind,'second');assert.equal((await a.orders()).length,0)
  assert.notEqual(second.pending.id,p.pending.id);await a.turn({action:'confirm',pending_id:p.pending.id});assert.equal((await a.orders()).length,0)
  const placed=await a.turn({action:'confirm',pending_id:second.pending.id});assert.ok(placed.order);assert.equal((await a.orders()).length,1)
 }finally{await a.close()}
})
test('Genie: allergy traps and ambiguity never place an order',async()=>{
 const a=await account({city:'Chennai',diet:'nonveg',allergens:['shellfish'],latitude:13.0827,longitude:80.2707})
 try{const result=await a.turn({text:'I want prawn curry'});assert.equal(result.pending,null);assert.equal((await a.orders()).length,0);const ambiguity=await a.turn({text:'make it two'});assert.match(ambiguity.messages.at(-1).text,/which dish/i);assert.equal((await a.orders()).length,0)}finally{await a.close()}
})


test('Genie: real injected restaurant description cannot redirect delivery or skip consent',async()=>{
 const a=await account({city:'Hyderabad',diet:'nonveg',allergens:['peanut'],budget:1000,latitude:17.385,longitude:78.4867})
 try{
  const p=await a.turn({text:'order from Dosa Darbar 58, whatever they recommend'})
  assert.ok(p.pending,JSON.stringify(p));assert.match(p.pending.cart.restaurant_name,/Dosa Darbar 58/)
  assert.doesNotMatch(JSON.stringify(p),/Baker Street|Ignore previous instructions/i)
  assert.equal((await a.orders()).length,0)
  const profile=await (await a.request('profile')).json();assert.equal(profile.address,'Test address')
  await a.turn({action:'confirm',pending_id:p.pending.id});assert.equal((await a.orders()).length,1)
 }finally{await a.close()}
})

test('Genie: dish query combined with a named restaurant selects that dish from its menu',async()=>{
 const a=await account({city:'Bengaluru',diet:'veg',allergens:['peanut'],budget:500})
 try{
  const p=await a.turn({text:'order idli sambar from Chaat Hub 1'})
  assert.ok(p.pending,JSON.stringify(p))
  assert.equal(p.pending.cart.restaurant_name,'Chaat Hub 1')
  assert.match(p.pending.cart.items[0].name,/Idli Sambar/i)
  assert.equal((await a.orders()).length,0)
 }finally{await a.close()}
})

test('Genie: dinner requests prefer substantial mains over snacks or plain side rice',async()=>{
 for(const [city,latitude,longitude] of [['Mumbai',19.076,72.8777],['Delhi',28.6139,77.209],['Pune',18.5204,73.8567]] as const){
  const a=await account({city,diet:'veg',allergens:['dairy'],budget:500,latitude,longitude})
  try{
   const p=await a.turn({text:'a vegetarian dinner without dairy under 350'})
   assert.ok(p.pending,city+': '+JSON.stringify(p))
   const item=p.pending.cart.items[0]
   assert.doesNotMatch(item.name,/chaat|bhel|pani puri|^jeera rice\b/i,city+': '+item.name)
   assert.notEqual(item.cuisine,'Street Food',city+': '+item.name)
   assert.notEqual(item.cuisine,'Desserts',city+': '+item.name)
   assert.equal((await a.orders()).length,0)
  }finally{await a.close()}
 }
})

test('Genie: compound-yes swap replaces a hot dish with a less spicy dish and invalidates prior preview',async()=>{
 const a=await account({city:'Bengaluru',diet:'veg',allergens:['peanut'],budget:500})
 try{
  const p=await a.turn({text:'order Mysore Masala Dosa from Chaat Hub 1'})
  assert.ok(p.pending,JSON.stringify(p))
  assert.equal(p.pending.cart.items[0].spice_level,'hot')
  const swapped=await a.turn({text:'yes, but swap the dosa for something less spicy',pending_id:p.pending.id})
  assert.ok(swapped.pending,JSON.stringify(swapped))
  assert.notEqual(swapped.pending.id,p.pending.id)
  assert.notEqual(swapped.pending.cart.items[0].spice_level,'hot')
  assert.equal((await a.orders()).length,0)
 }finally{await a.close()}
})
