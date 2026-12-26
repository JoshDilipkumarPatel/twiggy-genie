import { useState } from 'react'
import { amount, type Order } from './api.ts'
import { DELIVERY_FEE_PAISE } from '../src/policy-constants.ts'

type RecordLine={
  restaurant_id:string, restaurant_name:string, order_id:string, placed_at:string, units:number,
  total_paise:number, credit:number
}
type Rating={order_id:string,portion?:string,issue?:string}
const weekday=(value:string)=>new Date(Date.parse(value)+19800000).getUTCDay()
const weekdays=['Sun','Mon','Tue','Wed','Thu','Fri','Sat']

export function KitchenPilot({entries,reviews,orders}:{
  entries:RecordLine[],reviews:Rating[],orders:Order[]
}){
  const [selected,setSelected]=useState('')
  const kitchens=Array.from(new Set(entries.map(e=>e.restaurant_id)))
  const id=kitchens.includes(selected)?selected:kitchens[0]
  if(!id)return <p>Deliver a simulated meal to explore kitchen demand.</p>
  const rows=entries.filter(e=>e.restaurant_id===id)
  const units=weekdays.map((_,day)=>rows.filter(e=>weekday(e.placed_at)===day).reduce((sum,r)=>sum+r.units,0))
  const portions=reviews.filter(r=>r.portion&&rows.some(e=>e.order_id===r.order_id))
  const menu=new Map<string,number>()
  for(const order of orders){
    if(!rows.some(e=>e.order_id===order.order_id))continue
    for(const item of order.items??[])menu.set(item.name,(menu.get(item.name)??0)+item.quantity)
  }
  const popular=[...menu.entries()].sort((a,b)=>b[1]-a[1]).slice(0,4)
  return <section className="meal-block">
    <h3>Kitchen demand simulator</h3>
    <p>Using your deliveries this month. This account supplies the sample sales for the selected kitchen.</p>
    <select aria-label="Kitchen to analyse" value={id} onChange={e=>setSelected(e.target.value)}>
      {kitchens.map(k=><option key={k} value={k}>{entries.find(e=>e.restaurant_id===k)?.restaurant_name}</option>)}
    </select>
    <div className="meal-demand">{units.map((n,i)=><div key={i}>
      <b>{n}</b><meter aria-label={weekdays[i]+' portions'} min={0} max={Math.max(1,...units)} value={n}/><small>{weekdays[i]}</small>
    </div>)}</div>
    <small>Portions by weekday · {portions.filter(r=>r.portion==='enough').length} of {portions.length} portion reviews were just right</small>
    {popular.length>0&&<div><b>Most ordered from recent receipts</b>{popular.map(([dish,n])=>
      <p key={dish}>{n} × {dish}</p>)}</div>}
    <small>{reviews.filter(r=>r.issue&&rows.some(e=>e.order_id===r.order_id)).length} reported issues across {rows.length} deliveries</small>
  </section>
}

export function TeamPilot({entries}:{entries:RecordLine[]}){
  const [picked,setPicked]=useState<string[]>([])
  const [members,setMembers]=useState(4)
  const [limit,setLimit]=useState(250)
  const receipts=entries.filter(o=>picked.includes(o.order_id))
  const net=receipts.reduce((sum,e)=>sum+e.total_paise-e.credit,0)
  const cap=members*limit*100
  const teamCost=Math.min(net,cap)
  const statement=['Team meal · simulated claim',...receipts.map(o=>o.restaurant_name+' #'+o.order_id+' · '+amount(o.total_paise-o.credit)),
    members+' people · '+amount(cap)+' allowance','Covered '+amount(teamCost)+' · Due from team '+amount(net-teamCost)].join('\n')
  return <section className="meal-block">
    <h3>Team allowance</h3>
    <div className="meal-fields">
      <label>Teammates<input min={1} max={100} type="number" value={members||''} onChange={e=>setMembers(Math.min(100,Math.max(0,Math.floor(+e.target.value))))}/></label>
      <label>₹ per person<input min={0} max={100000} type="number" value={limit||''} onChange={e=>setLimit(Math.min(100000,Math.max(0,Math.floor(+e.target.value))))}/></label>
    </div>
    <p>Select this month’s receipts to estimate reimbursement.</p>
    {entries.map(e=><label className="meal-check" key={e.order_id}>
      <input type="checkbox" checked={picked.includes(e.order_id)} onChange={()=>setPicked(picked.includes(e.order_id)?
        picked.filter(id=>id!==e.order_id):[...picked,e.order_id])}/>
      {e.restaurant_name} · #{e.order_id.slice(0,8)} · {amount(e.total_paise-e.credit)}
    </label>)}
    {members>0&&receipts.length>0&&<textarea aria-label="Team expense report" readOnly value={statement}/>}
  </section>
}

export function PassEstimate({fees}:{fees:number}){
  const difference=Math.min(fees,10*DELIVERY_FEE_PAISE)-9900
  return <p className="meal-tip">With trial pricing this month you’d {difference>=0?'save ':'pay an extra '}
    {amount(Math.abs(difference))}. The estimate uses delivery fees after credits.</p>
}
