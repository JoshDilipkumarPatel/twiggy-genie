import { KitchenPilot, PassEstimate, TeamPilot } from './pilots.tsx'
import { Evidence } from './evidence.tsx'
import { correctedDish } from '../src/dish-search.ts'
import { relatedDishes, type Signal } from './similarity.ts'
import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronRight, UsersRound, ArrowRight, Heart, Download } from 'lucide-react'
import { api, amount, explain, RequestError, rupees, type BrowseResult, type Cart, type Order, type Profile, type UserPreferences } from './api.ts'
import type { MealSettings } from '../src/meals.ts'
import { batch, baseDish, compareLunch, flattenMenu, type Choice, type Line, type Plan } from './lunch.ts'
import {artwork} from './account.tsx'

type Section='discover'|'club'|'week'|'insights'|'help'
type Props={
  section:Section
  seed:string
  profile:Profile
  prefs:UserPreferences|null
  cart:Cart|null
  orders:Order[]
  busy:boolean
  errorMessage?:string
  clearError?:()=>void
  onUnauthorized?:()=>void
  open:(next:Section|'chat'|'orders',seed?:string)=>void
  inspectKitchen:(id:string,name:string)=>void
  saveNotes:(notes:UserPreferences['taste_notes'])=>Promise<void>
  add:(input:{items:{dish_id:string,quantity:number}[],max_total?:number,max_eta_minutes?:number})=>Promise<void>
  group:()=>void
}
type PlanEntry=MealSettings['plans'][number]
type Review={order_id:string,attached?:boolean,stars?:number|null,portion?:string|null,issue?:string|null,credit_paise:number}
type Entry=Pick<Order,'order_id'|'restaurant_id'|'restaurant_name'|'status'|'placed_at'|'total_paise'|'fees_paise'> & {
  credit:number,stars:number|null,portion?:string|null,issue?:string|null,on_time:boolean|null,units:number
}
type Summary={settings:MealSettings|null,reviews:Review[],ledger:Entry[],week:Entry[]}
const defaults:MealSettings={version:0,cuisines:[],avoid:[],spice:'any',portions:'regular',
  weekly:1500,monthly:6000,plans:[],interests:[]}
const days=['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday']
const today=()=>new Date(Date.now()+19800000).getUTCDay()
const dayStamp=(date:string)=>new Date(Date.parse(date)+19800000).toISOString().slice(0,10)
const number=(n:number)=>Math.max(0,n||0)
const total=(rows:Entry[])=>rows.reduce((sum,e)=>sum+e.total_paise-e.credit,0)
const blank=():Line=>({name:'',qty:1})
const withKitchen=(item:Choice)=>item.name+' · '+item.kitchen

function toggle<T>(values:T[],item:T){
  return values.includes(item)?values.filter(v=>v!==item):[...values,item]
}

function quoteText(plan:Plan,lines:Line[],members:string[]){
  return ['Lunch proposal',...plan.items.map((d,i)=>(members[i]?.trim()?members[i].trim()+' · ':'')+lines[i].qty+' × '+withKitchen(d)+' · '+amount(d.price_paise*lines[i].qty)),
    amount(plan.total)+' incl. delivery · up to '+plan.latest+' min. Please confirm your pick before checkout.'].join('\n')
}

export function Meals(props:Props){
  const {section,cart,profile,orders,open,seed,busy}=props
  const [summary,setSummary]=useState<Summary>()
  const [settings,setSettings]=useState(defaults)
  const [menu,setMenu]=useState<Choice[]>([])
  const [msg,setMsg]=useState('')
  const [saving,setSaving]=useState(false)
  const [retry,setRetry]=useState(0)
  const [lines,setLines]=useState<Line[]>([{name:seed,qty:1}])
  const [cap,setCap]=useState(Math.max(1,Math.floor(Math.min(profile.budget,cart?.max_total??Infinity))))
  const [eta,setEta]=useState(Math.min(40,cart?.max_eta_minutes??180))
  const [variants,setVariants]=useState(false)
  const [chosen,setChosen]=useState(0)
  const [backup,setBackup]=useState<{closed:string,keep:Choice[]}>()
  const [draft,setDraft]=useState('')
  const [name,setName]=useState(section==='club'?'Friday lunch':'My meal')
  const [day,setDay]=useState(section==='club'?5:today())
  const [slot,setSlot]=useState<PlanEntry['slot']>('Lunch')
  const [club,setClub]=useState(section==='club')
  const [saveAsClub,setSaveAsClub]=useState(section==='club')
  const loadedRetry=useRef(-1)
  const prevStatusKey=useRef<string|null>(null)
  const [allowance,setAllowance]=useState(0)
  const [query,setQuery]=useState('')
  const [sort,setSort]=useState('Personalized')
  const [skip,setSkip]=useState<string[]>([])
  const [avoid,setAvoid]=useState('')
  const [filter,setFilter]=useState('')
  const [members,setMembers]=useState<string[]>(['','','',''])
  const [issue,setIssue]=useState('')
  const planning=section==='week'||section==='club'
  const delivered=orders.filter(o=>o.status==='DELIVERED')
  const statusKey=orders.map(o=>o.order_id+o.status).join()
  const reportError=(err:unknown)=>{
    if(err instanceof RequestError && err.code==='UNAUTHORIZED')props.onUnauthorized?.()
    else setMsg(explain(err))
  }
  useEffect(()=>{
    let active=true
    Promise.all([api<Summary>('meals'),planning||section==='discover'?api<BrowseResult>('meals/menu'):null])
      .then(([account,catalog])=>{
        if(!active)return
        setSummary(account)
        if(loadedRetry.current!==retry){
          loadedRetry.current=retry
          setSettings(account.settings??defaults)
        }
        if(catalog)setMenu(flattenMenu(catalog))
      }).catch(err=>{if(active)reportError(err)})
    return ()=>{active=false}
  },[retry,cart?.cart_version])
  useEffect(()=>{
    if(prevStatusKey.current===null){
      prevStatusKey.current=statusKey
      return
    }
    if(prevStatusKey.current===statusKey)return
    prevStatusKey.current=statusKey
    let active=true
    void api<Summary>('meals').then(s=>{
      if(active)setSummary(prev=>prev&&({...prev,ledger:s.ledger,week:s.week,reviews:s.reviews}))
    }).catch(err=>{if(active)reportError(err)})
    return ()=>{active=false}
  },[statusKey])

  async function run(task:()=>Promise<void>,success=''){
    if(saving||busy)return
    setSaving(true)
    setMsg('')
    try{await task();setMsg(success)}
    catch(cause){reportError(cause)}
    finally{setSaving(false)}
  }
  function save(next:MealSettings,notice='Changes saved',syncDraft=true){
    void run(async()=>{
      const saved=await api<MealSettings>('meals',next,'PUT')
      if(syncDraft)setSettings(saved)
      else setSettings(prev=>({...prev,version:saved.version,interests:saved.interests,plans:saved.plans}))
      setSummary(prev=>prev&&({...prev,settings:saved}))
    },notice)
  }
  function feedback(id:string,patch:Partial<Review>){
    void run(async()=>{
      const result=await api<Review>('meals/feedback/'+id,patch)
      setSummary(prev=>prev&&({...prev,reviews:[{...prev.reviews.find(r=>r.order_id===id),...result},...prev.reviews.filter(r=>r.order_id!==id)],
        ledger:prev.ledger.map(r=>r.order_id===id?{...r,credit:result.credit_paise,stars:result.stars??r.stars,portion:result.portion??r.portion,issue:result.issue??r.issue}:r),
        week:prev.week.map(r=>r.order_id===id?{...r,credit:result.credit_paise,portion:result.portion??r.portion,issue:result.issue??r.issue}:r)}))
    },'Saved to your delivery history.')
  }
  const working=busy||saving
  const ledger=summary?.ledger.filter(r=>r.status==='DELIVERED')??[]
  const now=new Date(Date.now()+19800000)
  const week=summary?.week??[]
  const spent=total(week.filter(r=>r.status==='DELIVERED'))
  const names=[...new Set(menu.map(d=>d.name))].sort()
  const allowanceCap=club&&allowance>0?allowance*lines.reduce((n,l)=>n+l.qty,0):Infinity
  const allowed=Math.min(cap,allowanceCap,profile.budget,cart?.max_total??Infinity)
  const time=Math.min(eta,cart?.max_eta_minutes??180)
  const plans=useMemo(()=>planning&&allowed>0&&time>0&&eta<=180&&lines.every(l=>l.name)
    ?compareLunch(menu,lines,Math.round(allowed*100),time,variants,backup?.closed,backup?.keep):[],
    [menu,lines,allowed,time,eta,variants,backup,planning])
  const current=plans[chosen]??plans[0]
  const baseline=plans[0]
  const available=lines.every(l=>names.includes(l.name))
  const scheduled=[...settings.plans].sort((a,b)=>(a.day-today()+7)%7-(b.day-today()+7)%7)
  useEffect(()=>{
    if(!msg||!summary)return
    const timeout=window.setTimeout(()=>setMsg(''),6000)
    return ()=>window.clearTimeout(timeout)
  },[msg,summary])
  function change(){
    setBackup(undefined)
    setChosen(0)
    setDraft('')
    setMsg('')
  }
  function usePlan(p:PlanEntry){
    change()
    setName(p.name)
    setDay(p.day)
    setSlot(p.slot)
    setClub(p.club)
    setSaveAsClub(p.club)
    setAllowance(0)
    setCap(Math.min(p.cap,Math.max(1,Math.floor(profile.budget))))
    setEta(p.eta)
    setMembers(['','','',''])
    setLines(p.lines)
    document.querySelector('.meals')?.scrollTo({top:0})
    setVariants(false)
    setMsg('Repriced using today’s eligible menu. Check each kitchen before review.')
  }
  if(!summary)return <main className="meals"><p role="status">{msg||'Checking your menus and past meals…'}</p>
    {msg&&<button className="secondary" onClick={()=>{setMsg('');setRetry(retry+1)}}>Retry</button>}</main>

  const baseSettings=summary.settings??defaults
  function planningView(){
    const targeted=baseSettings.plans.filter(p=>section==='week'||p.club)
    const forecast=baseSettings.plans.reduce((sum,p)=>sum+p.cap,0)
    const duplicateBase=variants && new Set(lines.filter(l=>l.name).map(l=>baseDish(l.name))).size!==lines.filter(l=>l.name).length
    const currentNames=lines.map(l=>l.name)
    const canReview=!duplicateBase&&time>=1&&allowed>=1&&!!current&&cap>=1&&Number.isInteger(cap)&&cap<=100000&&Number.isInteger(eta)
    const invalidNumbers=(cap>0&&!Number.isInteger(cap))||(eta>0&&!Number.isInteger(eta))
    const presetDishes=['Pav Bhaji (Large)','Masala Dosa','Aloo Paratha (Combo)','Chole Bhature (Special)']
    const presetBases=presetDishes.map(n=>baseDish(n))
    const presetEligible=profile.city==='Bengaluru'&&profile.budget>=850&&
      presetBases.every(b=>menu.some(d=>baseDish(d.name)===b))
    const proposal=(p:Plan)=>quoteText(p,lines,club?members:[])
    const count=lines.reduce((v,i)=>v+i.qty,0)
    return <>
      <div className="meal-banner">
        <div><small>{profile.city} · {club?'Shared lunch':'Weekly routine'}</small>
        <h2>{club?'Eat together.':'Your week, one meal at a time.'}</h2>
        <p>{club?'Compare fees and arrival times for everyone’s picks.':'Save a weekly menu and refresh prices when you’re ready.'}</p></div>
        <img alt="" src={artwork}/>
      </div>
      {club&&<section className="meal-block">
        <h3>Who’s coming?</h3>
        <p>Optional nicknames appear only in this proposal. Invite signed-in contributors from the basket for individual checks and the final split.</p>
        <div className="meal-fields">
          {lines.map((l,i)=><label key={i}>Pick {i+1} · {l.qty} portions
            <input maxLength={25} placeholder={'Guest '+(i+1)} value={members[i]} onChange={e=>{
              setMembers(members.map((v,j)=>j===i?e.target.value:v));setDraft('')
            }}/>
          </label>)}
        </div>
        <small>Quotes use your current profile. A proposal alone cannot check other people’s dietary requirements.</small>
      </section>}
      {targeted.length>0&&<section className="meal-block">
        <h3>Weekly plans · {rupees(forecast)} in caps</h3>
        <p>{forecast>baseSettings.weekly?'Above your weekly target by '+rupees(forecast-baseSettings.weekly):rupees(baseSettings.weekly-forecast)+' left to plan'} · Plans require a new review each time.</p>
        {[...baseSettings.plans].sort((a,b)=>(a.day-today()+7)%7-(b.day-today()+7)%7).filter(p=>section==='week'||p.club).map(p=><div className="meal-row" key={p.name}>
          <button className="meal-link" onClick={()=>usePlan(p)}>{p.name} · {days[p.day]} {p.slot} · {rupees(p.cap)}</button>
          <button disabled={working} className="link" onClick={()=>save({...baseSettings,plans:baseSettings.plans.filter(item=>item.name!==p.name)})}>Delete</button>
        </div>)}
      </section>}
      <section className="meal-block">
        <div className="spread"><h3>Choose dishes</h3><button className="link" onClick={()=>{
          change();setLines([blank()]);setMembers(['','','','']);setVariants(false)
        }}>Reset picks</button></div>
        {lines.map((line,i)=><div className="meal-line" key={i}>
          <select aria-label={'Dish '+(i+1)} value={line.name} onChange={ev=>{
            change();setLines(lines.map((v,j)=>j===i?{...v,name:ev.target.value}:v))
          }}>
            <option value="">Choose a dish</option>
            {line.name&&!names.includes(line.name)&&<option value={line.name}>{line.name} · unavailable</option>}
            {names.map(n=><option key={n} value={n} disabled={currentNames.includes(n)&&n!==line.name}>{n}</option>)}
          </select>
          <select aria-label={'Quantity '+(i+1)} value={line.qty} onChange={ev=>{
            change();setLines(lines.map((v,j)=>j===i?{...v,qty:Number(ev.target.value)}:v))
          }}>
            {Array.from({length:20},(_,k)=><option key={k} value={k+1}>× {k+1}</option>)}
          </select>
          <button aria-label={'Remove pick '+(i+1)} disabled={lines.length===1} onClick={()=>{change();setMembers([...members.filter((_,j)=>j!==i),'']);setLines(lines.filter((_,j)=>i!==j))}}>×</button>
        </div>)}
        <div className="meal-row">
          <button className="link" disabled={lines.length>=4||!lines.at(-1)?.name}
            onClick={()=>{change();setLines([...lines,blank()])}}>+ Add another dish</button>
          <small>{count} portions</small>
        </div>
        <div className="meal-fields">
          <label>Total budget (₹)<input type="number" min="1" max={profile.budget} value={cap||''} onChange={e=>{change();setCap(number(+e.target.value))}}/></label>
          <label>Arrive within (min)<input type="number" min="1" max="180" value={eta||''} onChange={e=>{change();setEta(number(+e.target.value))}}/></label>
        </div>
        {club&&<label>Team allowance per portion (₹, optional)
          <input type="number" min={1} max={100000} placeholder="Use total budget only" value={allowance||''}
            onChange={e=>{change();setAllowance(Math.min(100000,Math.floor(number(+e.target.value))))}}/>
        </label>}
        <label className="meal-check"><input type="checkbox" checked={variants} onChange={()=>{change();setVariants(!variants)}}/>Compare sizes and combos too</label>
        <small>Includes ₹20 per kitchen. Current limits up to {rupees(allowed)} and {time} min. Check portions and ingredients for each variant.</small>
        {invalidNumbers&&<small className="error" role="alert">Use whole rupees and whole minutes to review or save a plan.</small>}
        {section==='club'&&profile.city==='Bengaluru'&&(presetEligible?<button className="secondary" onClick={()=>{
          change();setLines(presetDishes.map(name=>({name,qty:1})))
          setAllowance(0);setMembers(['','','','']);setVariants(true);setCap(Math.min(1000,Math.floor(profile.budget)));setEta(40)
        }}>Try the four-person Bengaluru lunch</button>:<small>Four-person Bengaluru sample needs a ₹850+ profile budget and matching eligible dishes.</small>)}
      </section>
      {duplicateBase&&<p className="meal-alert">Two requests can resolve to the same variant. Pick exact sizes or combine the quantities.</p>}
      {!duplicateBase&&lines.every(l=>l.name)&&(!current?<p className="meal-alert">{!available?'An item is unavailable. Choose a different dish or check size options.':'No complete basket fits. Check quantity, budget, active filters and time.'} {backup&&<button className="link" onClick={change}>Show original kitchens</button>}</p>:
      <section className="meal-block">
        <h3>{backup?'Backup options':'Compare delivered totals'}</h3>
        <div className="meal-options">{plans.map((p,i)=><button key={i} aria-pressed={current===p} onClick={()=>{setChosen(i);setDraft('')}}>
          {i===0?'Lowest price':i===plans.length-1?'Closest arrivals':'Within 7 min'}
          <strong>{amount(p.total)}</strong>
          <span>{p.kitchens===1?'One delivery':p.spread+' min apart'}</span>
        </button>)}</div>
        {current!==baseline&&<p className="meal-tip">{amount(current.total-baseline.total)} extra brings deliveries {baseline.spread-current.spread} minutes closer together.</p>}
        {current.items.map((item,i)=><div className="meal-row" key={i}>
          <div>{club&&members[i]?.trim()&&<small>{members[i]}</small>}<b>{lines[i].qty} × {item.name}</b><small>{item.kitchen} · {Math.max(...current.items.filter(d=>d.kitchenId===item.kitchenId).map(d=>d.eta_minutes))} min delivery</small></div>
          <b>{amount(item.price_paise*lines[i].qty)}</b>
        </div>)}
        <div className="meal-row"><b>{current.kitchens} kitchens · {amount(current.kitchens*2000)} fees</b><b>{amount(Math.round(current.total/count))} avg per portion</b></div>
        <p>Last estimated arrival in {current.latest} min. Each kitchen ships when its slowest dish is ready.</p>
        {backup?<button className="link" onClick={change}>Restore all kitchens</button>:
          <label>Find a replacement if a kitchen closes
            <select value="" onChange={e=>{if(e.target.value){setBackup({closed:e.target.value,keep:current.items});setChosen(0);setDraft('')}}}>
              <option value="">Choose a kitchen</option>
              {[...new Set(current.items.map(i=>i.kitchenId))].map(id=><option key={id} value={id}>{current.items.find(i=>i.kitchenId===id)?.kitchen}</option>)}
            </select>
          </label>}
        <button className="secondary" onClick={()=>setDraft(proposal(current))}>Prepare group message</button>
        {draft&&<><textarea aria-label="Meal proposal" readOnly value={draft}/><button className="link" onClick={async()=>{
          try{await navigator.clipboard.writeText(draft);setMsg('Proposal copied.')}catch{setMsg('Select the proposal and copy it manually.')}
        }}>Copy proposal</button></>}
        {cart?.items.length?<p className="meal-tip">This comparison covers a new cart. Finish or clear your current basket first.</p>:
          <button className="primary" disabled={working||!cart||!canReview||batch(current,lines).some(e=>e.quantity>20)} onClick={()=>void run(()=>props.add({
            items:batch(current,lines),max_total:allowed,max_eta_minutes:time
          }))}>Review {amount(current.total)} in chat <ArrowRight size={16}/></button>}
      </section>)}
      {club&&!!cart?.items.length&&<button className="secondary" disabled={working} onClick={props.group}><UsersRound size={17}/>Invite friends to the current cart</button>}
      <section className="meal-block">
        <h3>Repeat each week</h3>
        <label>Plan name<input maxLength={45} value={name} onChange={e=>setName(e.target.value)}/></label>
        <div className="meal-fields"><label>Day<select value={day} onChange={e=>setDay(+e.target.value)}>{days.map((d,i)=><option key={d} value={i}>{d}</option>)}</select></label>
        <label>Meal<select value={slot} onChange={e=>setSlot(e.target.value as PlanEntry['slot'])}>{['Breakfast','Lunch','Dinner'].map(t=><option key={t}>{t}</option>)}</select></label></div>
        <label className="meal-check"><input type="checkbox" checked={saveAsClub} onChange={()=>setSaveAsClub(!saveAsClub)}/>Save as a recurring group meal</label>
        <button className="secondary" disabled={working||!name.trim()||!canReview} onClick={()=>{
          const others=baseSettings.plans.filter(p=>p.name!==name.trim())
          if(others.length>=21)return setMsg('Remove a saved meal to make room for this plan.')
          save({...baseSettings,plans:[...others,{day,slot,lines:current.items.map((d,i)=>({name:d.name,qty:lines[i].qty})),cap:Math.floor(allowed),eta:time,name:name.trim(),club:saveAsClub}]},'Saved for '+days[day]+'. Open the plan each week for a fresh quote.')
        }}>{baseSettings.plans.some(p=>p.name===name.trim())?'Update weekly plan':'Save weekly plan'}</button>
      </section>
    </>
  }
  function discovery(){
    const likes=profile.remember?props.prefs?.taste_notes??[]:[]
    const liked=likes.filter(n=>n.sentiment==='liked')
    const matches=(d:Choice)=>liked.some(n=>n.dish_id===d.kitchenId+':'+d.name)
    const past=profile.remember?delivered:[]
    const signals:Signal[]=liked.map(n=>({name:n.dish_name,kitchen:n.dish_id.split(':')[0],weight:1.4}))
    const sizeSignals=new Map<string,string>()
    for(const order of past){
      const review=summary?.reviews.find(r=>r.order_id===order.order_id)
      const portion=review?.portion
      const weight=review?.issue==='wrong'||review?.issue==='missing'||(review?.stars??3)<3?0:
        (review?.stars??3)>=4?1.25:1
      for(const item of order.items??[])signals.push({name:item.name,kitchen:order.restaurant_id,weight})
      if(portion&&!sizeSignals.has(order.restaurant_id))sizeSignals.set(order.restaurant_id,portion)
    }
    const visible=menu.filter(d=>!settings.avoid.some(w=>d.name.toLowerCase().includes(w.toLowerCase()))&&!skip.includes(d.dish_id))
    const related=relatedDishes(visible,signals,profile.remember)
    function reason(d:Choice){
      const tags=[]
      const similar=related.get(d.dish_id)
      if(similar)tags.push('Similar to '+similar.from)
      if(profile.remember&&settings.portions!=='regular'&&d.name.toLowerCase().includes(settings.portions))tags.push('Preferred size')
      const hint=sizeSignals.get(d.kitchenId)
      if(hint==='small'&&/large|combo/i.test(d.name))tags.push('You wanted more here')
      if(hint==='leftovers'&&/small|regular/i.test(d.name))tags.push('You had leftovers here')
      if(matches(d))tags.push('You liked it')
      if(settings.cuisines.includes(d.cuisine))tags.push(d.cuisine+' favourite')
      if(settings.spice===d.spice_level)tags.push('Your spice level')
      if(past.some(o=>o.restaurant_id===d.kitchenId))tags.push('Familiar kitchen')
      if(d.total_paise<=Math.max(0,settings.weekly*100-spent)/5)tags.push('Fits ⅕ of weekly balance')
      return tags
    }
    const seen=Array.from(new Set(menu.map(i=>i.cuisine))).sort()
    const available=visible.filter(d=>!filter||filter===d.cuisine)
    const exact=available.filter(d=>(d.name+' '+d.cuisine+' '+d.kitchen).toLowerCase().includes(query.trim().toLowerCase()))
    const correction=exact.length?undefined:correctedDish(query,available.map(d=>d.name))
    const list=correction?available.filter(d=>d.name.toLowerCase().includes(correction.toLowerCase())):exact
    function rank(d:Choice){
      const spicy=likes.some(n=>n.dish_id===d.kitchenId+':'+d.name&&
        ((n.sentiment==='too_spicy'&&d.spice_level==='hot')||(n.sentiment==='too_mild'&&d.spice_level==='mild')))
      return reason(d).length+(matches(d)?2:0)+(d.rating-4)-Number(spicy)*3+3*(related.get(d.dish_id)?.score??0)
    }
    const weights=new Map(list.map(d=>[d.dish_id,rank(d)]))
    list.sort((a,b)=>sort==='Cost'?a.total_paise-b.total_paise:sort==='Fastest'?a.eta_minutes-b.eta_minutes:
      sort==='Try something new'?(related.get(b.dish_id)?.score??0)-(related.get(a.dish_id)?.score??0) ||
        Number(past.some(o=>o.restaurant_id===a.kitchenId))-Number(past.some(o=>o.restaurant_id===b.kitchenId)):
      weights.get(b.dish_id)!-weights.get(a.dish_id)! || a.eta_minutes-b.eta_minutes)
    const selected:Choice[]=[]
    for(const dish of list){
      if(!query && (selected.some(d=>baseDish(d.name)===baseDish(dish.name))||selected.filter(d=>d.kitchen===dish.kitchen).length>=2))continue
      selected.push(dish)
      if(selected.length===6)break
    }
    const surprise=profile.remember&&ledger.length>=5&&list.length?list[Math.floor(Date.now()/86400000)%list.length]:undefined
    return <>
      {surprise&&<button className="meal-tip" onClick={()=>{setQuery(surprise.name);setFilter('')}}>Unlocked pick · {surprise.name} from {surprise.kitchen} · {amount(surprise.total_paise)}</button>}
      <div className="meal-banner"><div><small>{profile.city} · {profile.diet} · {rupees(profile.budget)} limit</small>
        <h2>Find your next favourite</h2>
        <p>{profile.remember?'Explore dishes related to your favourites and recent deliveries.':'Choose a flavour to explore today.'}</p>
      </div><img src={artwork} alt=""/></div>
      {scheduled[0]&&<button className="meal-tip spread" onClick={()=>open('week')}>
        {days[scheduled[0].day]} · {scheduled[0].name} · {rupees(scheduled[0].cap)} <ChevronRight size={16}/></button>}
      <details className="meal-block">
        <summary>My taste profile · {settings.spice==='any'?'Any spice':settings.spice} · {settings.portions} portions</summary>
        <p>Use these preferences for this feed. Edit allergies and diet in My profile.</p>
        <div className="meal-pills">{seen.map(c=><button aria-pressed={settings.cuisines.includes(c)}
          key={c} onClick={()=>setSettings({...settings,cuisines:toggle(settings.cuisines,c)})}>{c}</button>)}</div>
        <div className="meal-fields">
          <label>Preferred spice<select value={settings.spice} onChange={e=>setSettings({...settings,spice:e.target.value as MealSettings['spice']})}>
            {['any','mild','medium','hot'].map(s=><option key={s}>{s}</option>)}</select></label>
          <label>Portion preference<select value={settings.portions} onChange={e=>setSettings({...settings,portions:e.target.value as MealSettings['portions']})}>
            {['regular','small','large'].map(s=><option key={s}>{s}</option>)}</select></label>
        </div>
        <label>Hide by dish name<input placeholder="e.g. mushroom" maxLength={40} value={avoid} onChange={e=>setAvoid(e.target.value)}/></label>
        <div className="meal-pills"><button disabled={!avoid.trim()||settings.avoid.length===12} onClick={()=>{
          setSettings({...settings,avoid:[...new Set([...settings.avoid,avoid.trim()])]});setAvoid('')
        }}>Hide word</button>{settings.avoid.map(a=><button key={a} onClick={()=>setSettings({...settings,avoid:settings.avoid.filter(x=>x!==a)})}>{a} ×</button>)}</div>
        <button className="primary" disabled={working} onClick={()=>save(settings)}>Save taste profile</button>
        {!!likes.length&&<button className="link" disabled={working} onClick={()=>void run(()=>props.saveNotes([]),'Dish feedback cleared')}>Clear all dish feedback</button>}
      </details>
      <div className="meal-fields">
        <input type="search" aria-label="Search picks" value={query} placeholder="Search dishes or kitchens" onChange={e=>setQuery(e.target.value)}/>
        <select aria-label="Order picks by" value={sort} onChange={e=>setSort(e.target.value)}>{['Personalized','Cost','Fastest','Try something new'].map(s=><option key={s}>{s}</option>)}</select>
      </div>
      <div className="meal-pills">{['',...seen].map(c=><button key={c} aria-pressed={filter===c} onClick={()=>setFilter(c)}>{c||'All cuisines'}</button>)}</div>
      {skip.length>0&&<button className="link" onClick={()=>setSkip([])}>Restore dismissed dishes</button>}
      {correction&&<p className="meal-tip" role="status">Showing matches for {correction}.</p>}
      {!selected.length&&<p>Nothing matches these filters. Try another dish or clear your search.</p>}
      <div className="meal-deck">{selected.map(d=>{
        const icon=matches(d)
        const reasons=reason(d)
        const restaurant=ledger.filter(e=>e.restaurant_id===d.kitchenId)
        return <section className="meal-block dish-tile" key={d.dish_id}>
          <div className="spread"><small>{d.cuisine} · ★ {d.rating}</small>
            <button title="Dismiss" aria-label={'Dismiss '+d.name} onClick={()=>setSkip([...skip,d.dish_id])}>×</button></div>
          <h3>{d.name}</h3><button className="meal-link" onClick={()=>props.inspectKitchen(d.kitchenId,d.kitchen)}>{d.kitchen} →</button>
          <p>{d.spice_level} · {d.diet} · {d.eta_minutes} min</p>
          <small>{d.allergens===null?'Unknown allergens':d.allergens.length?'Contains '+d.allergens.join(', '):'No listed allergens'}</small>
          <small>{reasons.slice(0,2).join(' · ')||'Eligible near your address'}</small>
          {profile.remember&&restaurant.length>0&&<small>{restaurant.length} past deliveries this month</small>}
          <div className="meal-row"><b>{amount(d.total_paise)} delivered alone</b>
          {profile.remember&&props.prefs&&<button aria-label={'Favourite '+d.name} aria-pressed={icon} disabled={working} onClick={()=>{
            const id=d.kitchenId+':'+d.name
            const next=likes.filter(n=>n.dish_id!==id)
            if(!icon)next.push({dish_id:id,dish_name:d.name,sentiment:'liked'})
            void run(()=>props.saveNotes(next.slice(-20)),icon?'Removed from favourites':'Favourite saved')
          }}><Heart size={19} fill={icon?'currentColor':'none'}/></button>}</div>
          <div className="meal-row">
            <button className="secondary" onClick={()=>open('week',d.name)}>Plan</button>
            <button className="primary" disabled={!cart||working} onClick={()=>void run(()=>props.add({items:[{dish_id:d.dish_id,quantity:1}]}))}>Add &amp; review</button>
          </div>
        </section>
      })}</div>
      <p>Menu labels cannot rule out cross contact. Your cart shows the combined cost.</p>
    </>
  }

  function help(){
    return <>
      <h2>Delivery support</h2>
      <p>Each kitchen has a separate receipt. Report an issue once per delivery. Resolutions appear in My food.</p>
      <button className="secondary" onClick={()=>open('orders')}>Track, cancel or order again</button>
      {!orders.length&&<p className="meal-tip">Your deliveries will appear here after checkout.</p>}
      {orders.map(o=>{
        const r=summary?.reviews.find(v=>v.order_id===o.order_id)
        const eta=new Date(Date.parse(o.placed_at)+o.eta_minutes*4000)
        const missing=o.status==='CANCELLED'||r?.issue==='missing'||r?.issue==='wrong'
        return <section className="meal-block" key={o.order_id}>
          <div className="spread"><h3>{o.restaurant_name}</h3><b>{amount(o.total_paise)}</b></div>
          <small>#{o.order_id.slice(0,8)} · {new Date(o.placed_at).toLocaleString('en-IN')} · {o.status.replaceAll('_',' ')}</small>
          {o.items?.map((i,n)=><div className="meal-row" key={n}><span>{i.quantity} × {i.name}</span>
            {missing&&<button className="link" onClick={()=>open('week',i.name)}>Find replacement</button>}</div>)}
          {o.status==='DELIVERED'?<>
            <div className="meal-pills">{[1,2,3,4,5].map(s=><button disabled={working} key={s}
              aria-pressed={s===r?.stars} onClick={()=>feedback(o.order_id,{stars:s})}>{s} ★</button>)}</div>
            <div className="meal-pills">{(['small','enough','leftovers'] as const).map((v,i)=>
              <button disabled={working} key={v} aria-pressed={r?.portion===v} onClick={()=>feedback(o.order_id,{portion:v})}>{['Too little','Just right','Leftovers'][i]}</button>)}</div>
            <Evidence key={o.order_id} orderId={o.order_id} attached={!!r?.attached}/>
            {r?.issue?<p className="meal-tip">Recorded · {r.issue}. {r.credit_paise?amount(r.credit_paise)+' fee credit applied.':
              r.issue==='late'?'The delivery timeline does not show a delay. No fee credit applied.':'A replacement requires a separate review and payment.'}</p>:
              <div className="meal-row"><select aria-label={'Issue at '+o.restaurant_name} value={issue.startsWith(o.order_id)?issue.slice(37):''}
                onChange={e=>setIssue(o.order_id+':'+e.target.value)}>
                <option value="">Choose an issue</option><option value="late">Late delivery</option>
                <option value="missing">Missing item</option><option value="wrong">Wrong dish</option>
              </select>
              <button className="secondary" disabled={working||!issue.startsWith(o.order_id+':')||!issue.slice(37)}
                onClick={()=>feedback(o.order_id,{issue:issue.slice(37)})}>Report issue</button></div>}
          </>:o.status==='CANCELLED'?<p>Cancelled · excluded from spending. Other deliveries keep their own status.</p>:
            <p>Estimated arrival around {eta.toLocaleTimeString('en-IN')}. Follow live updates in Order history.</p>}
        </section>
      })}
    </>
  }
  function insights(){
    const costs=total(ledger)
    const credits=ledger.reduce((sum,o)=>sum+o.credit,0)
    const fees=ledger.reduce((sum,o)=>sum+(o.fees_paise??0),0)
    const points=ledger.length*10
    const popularDays=days.map((day,i)=>({
      day, units:ledger.filter(r=>new Date(Date.parse(r.placed_at)+19800000).getUTCDay()===i).reduce((sum,e)=>sum+e.units,0)
    })).sort((a,b)=>b.units-a.units)
    const kitchens=[...new Set(ledger.map(x=>x.restaurant_id))]
    const programmes=[
      ['plus','Twiggy Plus','Try a ₹99 monthly pass with up to ten ₹20 delivery waivers.'],
      ['teams','Twiggy for Teams','Try a shared allowance with itemized receipts for your team.'],
      ['restaurant','Restaurant insights','Explore demand by weekday, portion feedback and menu performance.']
    ] as const
    function download(){
      const csv=['Date IST,Delivery ID,Restaurant,Portions,Delivery INR,Total INR,Fee credit INR,Net INR',
        ...ledger.map(x=>[dayStamp(x.placed_at),x.order_id,'"'+x.restaurant_name.replaceAll('"','""')+'"',
          x.units,(x.fees_paise??0)/100,x.total_paise/100,x.credit/100,(x.total_paise-x.credit)/100].join(','))]
      const url=URL.createObjectURL(new Blob([csv.join('\r\n')],{type:'text/csv;charset=utf-8'}))
      const link=document.createElement('a')
      link.href=url
      link.download='Twiggy-'+now.toISOString().slice(0,7)+'.csv'
      link.click()
      setTimeout(()=>URL.revokeObjectURL(url),30000)
    }
    return <>
      <div className="meal-banner"><div><small>{now.toLocaleDateString('en-IN',{month:'long',year:'numeric',timeZone:'UTC'})} · Delivered only</small>
        <h2>{amount(costs)} spent</h2><p>{ledger.length} deliveries · {amount(fees)} in fees · {amount(credits)} simulated credits</p></div>
        <strong>{points}<small>points</small></strong></div>
      <section className="meal-block">
        <h3>Spending targets</h3>
        {(['weekly','monthly'] as const).map((period,i)=>{
          const value=i===0?spent:costs
          const diff=settings[period]*100-value
          return <div key={period}>
            <label className="meal-row">{i===0?'This week from Monday':'This month'} · {amount(value)}
              <input type="number" min="1" max={i?3100000:700000} aria-label={period+' target in rupees'}
                value={settings[period]||''} onChange={e=>setSettings({...settings,[period]:number(+e.target.value)})}/></label>
            <progress value={value} max={Math.max(1,settings[period]*100)}/>
            <small>{amount(Math.abs(diff))}{diff>=0?' left':' above target'}</small>
          </div>
        })}
        <p>Targets help plan meals. Checkout keeps your separate {rupees(profile.budget)} profile cap.</p>
        <button className="secondary" disabled={working||![settings.weekly,settings.monthly].every(v=>v>0&&Number.isInteger(v))} onClick={()=>save(settings)}>Save budgets</button>
      </section>
      <section className="meal-block">
        <h3>Kitchen report</h3>
        {ledger.length>0&&<small>Your busiest weekday · {popularDays[0].day} with {popularDays[0].units} portions</small>}<p>Your deliveries this month · India time</p>
        {!ledger.length&&<small>Complete a delivery to see reliability, restaurant ratings and your statement.</small>}
        {kitchens.map(k=>{
          const rows=ledger.filter(r=>r.restaurant_id===k)
          const rated=rows.filter(r=>r.stars)
          const timed=rows.filter(r=>r.on_time!=null)
          return <div className="meal-row" key={k}>
            <div><b>{rows[0].restaurant_name}</b><small>{rows.reduce((n,x)=>n+x.units,0)} portions · {timed.filter(t=>t.on_time).length}/{timed.length} on time
              {rated.length?' · '+(rated.reduce((n,x)=>n+x.stars!,0)/rated.length).toFixed(1)+' ★ from you':''}</small></div>
            <b>{amount(total(rows))}</b>
          </div>
        })}
        <button disabled={!ledger.length} className="secondary" onClick={download}><Download size={16}/>Download monthly statement</button>
      </section>
      <section className="meal-block">
        <h3>Lunch rewards</h3>
        <p>Earn 10 reward points per delivered kitchen this month. At 50 points unlock a surprise pick from your eligible menu.</p>
        <progress value={points} max={50}/>
        {points>=50&&<button className="primary" onClick={()=>open('discover')}>Explore my reward</button>}
        <p>Each extra kitchen adds ₹20. Compare combined baskets before checkout.</p>
      </section>
      <section className="meal-block">
        <h3>Try a pilot</h3><p>Save your interests on this account to preview upcoming programmes.</p>
        {programmes.map(([id,title,description])=><div className="meal-row" key={id}>
          <div><b>{title}</b><small>{description}</small></div>
          <button className="secondary" disabled={working} aria-pressed={baseSettings.interests.includes(id)}
            onClick={()=>save({...baseSettings,interests:toggle(baseSettings.interests,id)},'Changes saved',false)}>{baseSettings.interests.includes(id)?'Remove':'Interested'}</button>
        </div>)}
        {baseSettings.interests.includes('plus')&&<PassEstimate fees={fees-credits}/>}
        {baseSettings.interests.includes('teams')&&<TeamPilot entries={ledger}/>}
        {baseSettings.interests.includes('restaurant')&&<KitchenPilot entries={ledger} orders={orders}/>}
        {baseSettings.interests.includes('teams')&&<button className="link" onClick={()=>open('club')}>Start a team proposal →</button>}
      </section>
    </>
  }
  return <main className="meals" aria-label="Meal workspace">
    {props.errorMessage&&<div className="error spread" role="alert"><p>{props.errorMessage}</p><button className="link" onClick={props.clearError}>Dismiss</button></div>}
    {msg&&<div role="status" className="meal-tip meal-row"><span>{msg}</span><button aria-label="Dismiss notice" onClick={()=>setMsg('')}>×</button></div>}
    {planning?planningView():section==='discover'?discovery():section==='help'?help():insights()}
  </main>
}
