import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {after} from 'node:test'
assert.equal(process.env.NODE_ENV,'test');assert.equal(process.env.TWIGGY_DATASET,'official')
export async function setupChatTest(port:number) {
process.env.PORT=String(port);process.env.GENIE_PROVIDER='offline'
const {startServer}=await import('../src/server.ts')
const {pool}=await import('../src/db.ts')
const {tokenDigest}=await import('../src/accounts.ts')
const server=await startServer(),base='http://127.0.0.1:'+port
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
 return {userId:actor.user_id as string,turn,orders,request,close:()=>pool.query("DELETE FROM users WHERE id=$1",[actor.user_id])}
}
return {account,pool}
}
