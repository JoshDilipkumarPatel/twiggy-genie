import type { Cart, Dish, Filters, Preview } from '../commerce/schemas.ts'
import { tokenMatchKind, tokenizeQuery } from '../commerce/catalog.ts'
import { Fault } from '../errors.ts'
import type { CallTool } from '../mcp-client.ts'
import { DELIVERY_FEE_PAISE } from '../policy-constants.ts'
import { clean, readConstraints, readRequest, type Emit } from './planner.ts'
import { hybridEnabled, nvidiaList } from './nvidia.ts'
import { SUGGESTION_TTL_MS, type Conversation, type DishCard, type QuickAction } from './state.ts'

function matchesBranchName(name: string, requested: string) {
  const normalized = name.toLowerCase()
  return /\d$/.test(requested) ? normalized === requested : normalized.includes(requested)
}

type Line = NonNullable<Conversation['remaining']>['lines'][number]
type List = {lines:Line[], filters:Filters, suggest:boolean, same?:boolean}
type Result =
  | { answer: string; remaining?: Conversation['remaining']; actions?: QuickAction[]; cards?: DishCard[] }
  | { preview: Preview; note?: string; actions?: QuickAction[] }

const numbers = /\b(?:one|two|three|four|five|six|seven|eight|nine|ten|ek|do|teen|chaar|paanch|\d+)x?\b/
const hindi:Record<string,string> = {ek:'one',do:'two',teen:'three',chaar:'four',paanch:'five'}
const label = (line:Line) => line.quantity+' × '+line.dish
const price = (p:number) => '₹'+(p/100).toFixed(2)

export function spokenDish(name:string) {
  return clean(name).replace(/-/g,' ').replace(/\s+/g,' ')
    .replace(/^(?:(?:pav|pao|paw|pow|pau) (?:bhajis?|bajis?|pajis?|bhajee|baji)|power g|pavbhaji)$/,'pav bhaji')
    .replace(/^(?:wada|vada|vadda|bada) (?:pavs?|paos?|paw|pow|pau|pavits)$/,'vada pav')
    .replace(/^vadapav$/,'vada pav').replace(/\bdosas?$/,'dosa').replace(/\bbiryanis$/,'biryani')
    .replace(/\bparathas$/,'paratha').replace(/\bidlis$/,'idli').trim()
}

// Remove shared safety constraints before looking for commas or quantities.
// An ETA, price, branch number or "no milk and peanuts" is never a food line.
export function parseList(input:string): List | undefined {
  const text=clean(input)
    .replace(/\baur\b/g,'and')
    .replace(/(?<=\b(?:and|plus|,)\s+)to(?=\s+(?:(?:mysore|plain|butter|cheese|masala|veg|chicken|paneer)\s+)?(?:dosa|idli|pav|bhaji|vada|biryani|paratha|naan|roti|paneer|chicken|samosa|chaat|bhel|roll|rice|curry|dal|thali)s?\b)/g,'two')
    .replace(/([a-z])(\d+)(?=\s+[a-z])/g,'$1 $2')
  if (!/[,;&]|(?<!\d)\+|\b(?:and|plus)\b/.test(text) && !numbers.test(text)) return
  if (/\b(?:swap|replace|remove|delete|change|make it|make the|drop|double|usual|weather|mausam|clear|cancel|track|option|instead)\b/.test(text)) return
  const base=readConstraints(text)
  if (/\b(?:and|plus)\s*$/.test(text)) throw new Fault('UNCLEAR_LIST')
  const parts=base.text.replace(/\s+/g,' ').replace(/\b(?:plates?|portions?|servings?) of\b/g,' ')
    .replace(/(?<!\b(?:la|kar|de|bhej|mangwa|daal|hata|nikal|badal)\s+)\b(ek|do|teen|chaar|paanch)\b(?=\s+[a-z])/g,(n)=>hindi[n])
    .split(/\s*(?:[,;&]|(?<!\d)\+|\b(?:and|plus)\b)\s*/)
    .flatMap(part=>{
      // Numbered branches belong to the preceding dish, regardless of their name.
      const branch=part.search(/\bfrom\b/)
      const food=branch<0 ? part : part.slice(0,branch)
      const separated=food.replace(/(?<!\bfor)\s+(?=(?:one|two|three|four|five|six|seven|eight|nine|ten|\d+)x?\s+[a-z])/g,',')
      return (separated+(branch<0?'':part.slice(branch))).split(',')
    })
    .map(s=>s.trim()).filter(Boolean)
  if(parts.length<2) return
  const lines:Line[]=[]
  for (const part of parts) {
    const parsed=readRequest(part)
    const dish=parsed.filters.query ?? parsed.filters.cuisine
    if(!dish) {
      if(parsed.restaurant) return
      if(parsed.quantity) throw new Fault('UNCLEAR_LIST')
      continue
    }
    const namedVeg=/\bveg (?:manchurian|hakka noodles|dum biryani|thali)\b/.test(part)
    lines.push({dish:spokenDish(namedVeg ? 'veg '+dish : dish),quantity:parsed.quantity ?? 1,restaurant:parsed.restaurant})
  }
  if(lines.length<2) return
  if(lines.length>8) throw new Fault('LIST_LIMIT')
  if(/\b(?:dont|do not|not|or|except|skip|minus|but|without the|hold|only one of)\b/.test(base.text) ||
      lines.some(l=>/\d/.test(l.dish))) throw new Fault('UNCLEAR_LIST')
  // A single trailing "from <branch>" qualifies the whole request.
  const last=lines.at(-1)!
  if(last.restaurant && lines.filter(l=>l.restaurant).length===1) {
    for(const line of lines) line.restaurant=last.restaurant
  }
  const suggest=base.mode==='suggest' || /\b(?:show|suggest|recommend|find|list|browse|compare|price|cost|available|how much|dikhao)\b/.test(text)
  return {lines,filters:base.filters,suggest}
}

type Pick = {id:string, quantity:number, dish:Dish}
type Plan = {cost:number, eta:number, picks:Pick[], kitchens:number}

// Process each kitchen once. Keep the cheapest way to cover each subset of
// food lines at each delivery count. Eight lines bound the subset search.
function combine(options:Pick[][], cart:Cart, cap:number, same=false) {
  const existing=new Set(cart.deliveries?.map(d=>d.restaurant_id) ?? (cart.restaurant_id ? [cart.restaurant_id] : []))
  const kitchens=new Set(options.flatMap(row=>row.map(p=>p.id)))
  const full=(1<<options.length)-1
  const plans=new Map<number,Plan>([[0,{cost:cart.total_paise,eta:0,picks:[],kitchens:0}]])
  for(const id of kitchens) {
    if (same && existing.size === 1 && !existing.has(id)) continue
    const rows=options.map(row=>row.find(p=>p.id===id))
    const available=rows.reduce((mask,p,i)=>p ? mask | (1<<i) : mask,0)
    const extra=existing.has(id) ? 0 : 1
    for(const [key,prev] of [...plans]) {
      const mask=key & full
      const choices=available & ~mask
      for(let group=choices; group; group=(group-1)&choices) {
        let cost=prev.cost+extra*DELIVERY_FEE_PAISE, eta=prev.eta
        const picks:Pick[]=[]
        for(let bits=group;bits;bits &= bits-1) {
          const pick=rows[31-Math.clz32(bits & -bits)]!
          cost+=pick.quantity*pick.dish.price_paise
          eta=Math.max(eta,pick.dish.eta_minutes)
          picks.push(pick)
        }
        const count=prev.kitchens+extra
        if (same && existing.size === 0 && count > 1) continue
        if (same && existing.size > 1 && new Set(prev.picks.concat(picks).map(p=>p.id)).size > 1) continue
        const next=(mask|group) + count*(full+1)
        const best=plans.get(next)
        if(!best || cost<best.cost || (cost===best.cost && eta<best.eta)) {
          plans.set(next,{cost,eta,kitchens:count,picks:prev.picks.concat(picks)})
        }
      }
    }
  }
  const complete=[...plans].filter(([key])=>(key & full)===full).map(([,plan])=>plan)
  return complete.sort((a,b)=> Number(a.cost>cap)-Number(b.cost>cap) ||
    (a.cost<=cap ? a.kitchens-b.kitchens : 0) || a.cost-b.cost || a.eta-b.eta)[0]
}

export async function prepareList(list:List, transcript:string, cart:Cart, call:CallTool, emit:Emit):Promise<Result> {
  const {filters,suggest}=list
  let lines=list.lines
  // Inference is advisory. Validate every quantity and dish against independent
  // transcript boundaries. New spellings require clarification, never substitution.
  const nvidia = process.env.GENIE_PROVIDER==='nvidia' || hybridEnabled()
  const proposed = transcript.length>0 && nvidia && lines.length>1 && transcript.length<=220
    ? await nvidiaList(transcript,emit).catch(()=>undefined) : undefined
  const aligned=proposed?.length===lines.length && lines.every((l,i)=>l.quantity===proposed[i].quantity)
  if (aligned && proposed.every((item,i)=>spokenDish(item.dish)===lines[i].dish)) {
    lines=proposed.map((item,i)=>({...item,dish:spokenDish(item.dish),restaurant:lines[i].restaurant}))
    emit({type:'model_action',name:'extract_dishes',args:{items:lines}})
  } else if (transcript && nvidia && lines.length > 1 && transcript.length <= 220) {
    emit({type:'model_fallback',name:'extract_dishes'})
  }
  const options:Pick[][]=[]
  const missing:string[]=[]
  const missingMeta:Array<{line:Line, reason?:string, affordableQty:number}>=[]
  const eligible:Line[]=[]
  const eligibleOptions:Pick[][]=[]
  const cap=Math.round(Math.min(cart.max_total,filters.max_price_inr ?? Infinity)*100)
  const same=list.same ?? /\b(?:from (?:the |this )?(?:same|current|first) (?:restaurant|kitchen)|same restaurant only)\b/i.test(transcript)
  const existing=new Set(cart.deliveries?.map(d=>d.restaurant_id) ?? (cart.restaurant_id ? [cart.restaurant_id] : []))
  const restaurantNames=new Map<string,string>()
  const restaurantRatings=new Map<string,number>()
  for (const [index,line] of lines.entries()) {
    const interpretation=aligned ? spokenDish(proposed[index].dish) : undefined
    const query=line.dish
    let hit=await call('search_restaurants',{...filters,query,dish_name:query,limit:25,sort_by:'price',
      diagnose:{query,quantity:line.quantity,restaurant:line.restaurant,max_total_inr:cap/100}})
    const collectPicks=(result:typeof hit, exactOnly:boolean)=>{
      const found:Pick[]=[]
      const tokens=tokenizeQuery(query)
      for(const r of result.restaurants) {
        if(line.restaurant && !matchesBranchName(r.name,line.restaurant)) continue
        if(same && cart.items.length && !existing.has(r.restaurant_id)) continue
        const dish=exactOnly
          ? r.dishes[0]
          : r.dishes.find(d=>tokenMatchKind({name:d.name,cuisine:d.cuisine,cuisines:r.cuisines,restaurant_name:r.name},tokens,false)==='dish')
        if(dish) {
          restaurantNames.set(r.restaurant_id,r.name)
          restaurantRatings.set(r.restaurant_id,r.rating)
          found.push({id:r.restaurant_id,quantity:line.quantity,dish})
        }
      }
      return found
    }
    let picks=collectPicks(hit,true)
    if(!picks.length && !query.includes(' ') && hit.diagnosis?.reason==='missing_dish') {
      hit=await call('search_restaurants',{...filters,query,limit:25,sort_by:'price',
        diagnose:{query,quantity:line.quantity,restaurant:line.restaurant,max_total_inr:cap/100}})
      picks=collectPicks(hit,false)
    }
    if(picks.length) {
      eligible.push(line)
      eligibleOptions.push(picks)
      options.push(picks)
    } else {
      const reason=hit.diagnosis?.reason
      const affordableQty=reason==='budget' ? (hit.diagnosis?.affordable_quantity ?? 0) : 0
      const why=reason==='diet_or_allergens' ? 'conflicts with your diet or allergy limits'
        : reason==='budget' ? 'exceeds your budget' : reason==='closed' ? 'has no open restaurant'
        : 'is unavailable within your limits'
      missing.push(label(line)+(line.restaurant?' from '+line.restaurant:'')+' '+why)
      missingMeta.push({line,reason,affordableQty})
      if(interpretation && interpretation!==query && reason==='missing_dish') {
        const check=await call('search_restaurants',{...filters,dish_name:interpretation,limit:1})
        if(check.restaurants.length) return {answer:'Did you mean '+interpretation+' for “'+line.dish+'”? Please repeat the list with the corrected dish. Your cart is unchanged.'}
      }
    }
  }
  const toCards=(rows:Pick[]):DishCard[]=>rows.slice(0,6).map((p,idx)=>({
    dish_id:p.dish.dish_id,
    restaurant_id:p.id,
    name:p.dish.name,
    restaurant_name:restaurantNames.get(p.id) ?? p.id,
    cuisine:p.dish.cuisine,
    diet:p.dish.diet,
    jain_friendly:p.dish.jain_friendly,
    spice_level:p.dish.spice_level,
    spice_score:p.dish.spice_score ?? null,
    allergens:p.dish.allergens,
    rating:p.dish.rating || restaurantRatings.get(p.id) || 0,
    price_paise:p.dish.price_paise,
    total_paise:p.dish.total_paise,
    eta_minutes:p.dish.eta_minutes,
    index:idx+1,
  }))
  // A shortcut that reconstructs only the dish names drops exclusions,
  // restaurant names and budget. Only use simple retries for unfiltered lists.
  const canRephrase = !same && !Object.keys(filters).length && !lines.some(l=>l.restaurant)
  const buildMissingActions=(canAddRest:boolean):QuickAction[]=>{
    const actions:QuickAction[]=[]
    if(canAddRest && eligible.length) {
      actions.push({label:'Add '+eligible.map(label).join(', '),send:'add the rest',kind:'primary'})
    }
    if (!canRephrase) return actions
    const budgetRetry=missingMeta.find(m=>m.affordableQty>=1 && m.affordableQty<m.line.quantity)
    if(budgetRetry) {
      actions.push({
        label:`Try ${budgetRetry.affordableQty} × ${budgetRetry.line.dish}`,
        send:`suggest ${budgetRetry.affordableQty} ${budgetRetry.line.dish}`,
      })
    }
    const searchable=missingMeta.find(m=>m.reason!=='diet_or_allergens')
    if(searchable && actions.length<3) {
      actions.push({label:`Browse ${searchable.line.dish}`,send:`suggest ${searchable.line.dish}`})
    }
    return actions
  }
  if(missing.length) {
    // In order mode, safely add the eligible lines immediately so the user can keep moving,
    // while strictly skipping every blocked/unavailable item and still requiring checkout approval.
    if(!suggest && eligibleOptions.length) {
      const partial=combine(eligibleOptions,cart,cap,same)
      if(partial && partial.cost<=cap) {
        const grouped=new Map<string,number>()
        for(const {dish,quantity} of partial.picks) grouped.set(dish.dish_id,(grouped.get(dish.dish_id) ?? 0)+quantity)
        if([...grouped.values()].every(qty=>qty<=20)) {
          const changed=await call('add_to_cart',{
            items:[...grouped].map(([dish_id,quantity])=>({dish_id,quantity})),
            allow_split:!same, expected_cart_version:cart.cart_version, diet:filters.diet,
            exclude_allergens:filters.exclude_allergens,max_total_inr:filters.max_price_inr,max_eta_minutes:filters.max_eta_minutes,
          })
          const preview=await call('preview_order',{expected_cart_version:changed.cart_version})
          const addedText=partial.picks.map(p=>p.quantity+' × '+p.dish.name).join(', ')
          const skippedNote=missing.map(m=>m+', so I skipped it').join('. ')
          return {
            preview,
            note:`Added ${addedText} to your cart. ${skippedNote}.`,
            actions:canRephrase ? buildMissingActions(false)
              : [{label:'Review cart',send:'review cart',kind:'secondary'}],
          }
        }
      }
    }
    const answer=missing.join('. ')+'. Nothing was added. '
    if(!eligible.length || suggest) {
      return {
        answer:answer+'Which dishes should I check instead?',
        actions:buildMissingActions(false),
        cards:eligibleOptions.length ? toCards(eligibleOptions.flatMap(r=>r.slice(0,1))) : undefined,
      }
    }
    return {
      answer:answer+'I found '+eligible.map(label).join(' and ')+'. Tap below or say “add the rest” to review just those, or tell me a new list.',
      actions:buildMissingActions(true),
      cards:toCards(eligibleOptions.flatMap(r=>r.slice(0,1))),
      remaining:{lines:eligible,filters,same,version:cart.cart_version,expiresAt:new Date(Date.now()+SUGGESTION_TTL_MS).toISOString()},
    }
  }
  const plan=combine(options,cart,cap,same)
  if(!plan) return {answer:'I couldn’t find every dish at one restaurant. Would you like to try a different list?'}
  if(plan.cost>cap) {
    const actions:QuickAction[]=[]
    if(canRephrase && lines.some(l=>l.quantity>1)) {
      const reduced=lines.map(l=>`1 ${l.dish}`).join(' and ')
      actions.push({label:'Try 1 of each',send:`order ${reduced}`,kind:'primary'})
    }
    if (canRephrase) actions.push({label:`Just 1 × ${lines[0].dish}`,send:`order 1 ${lines[0].dish}`})
    return {
      answer:'With delivery, the lowest total I found is '+price(plan.cost)+'. Your limit is '+price(cap)+'. Nothing was added. Could you try smaller quantities?',
      actions,
      cards:toCards(plan.picks),
    }
  }
  const grouped=new Map<string,number>()
  for(const {dish,quantity} of plan.picks) grouped.set(dish.dish_id,(grouped.get(dish.dish_id) ?? 0)+quantity)
  for(const [,qty] of grouped) if(qty>20) throw new Fault('QUANTITY_LIMIT')
  if(suggest) {
    const summary=plan.picks.map(p=>p.quantity+' × '+p.dish.name+' ('+(restaurantNames.get(p.id) ?? p.id)+')').join(', ')
    return {
      answer:'I found '+summary+'. Your cart would total '+price(plan.cost)+' including delivery, ~'+plan.eta+' min. Nothing was added. Tap below or say “order these” to review them.',
      actions:[{label:'Order these',send:'order these',kind:'primary'}],
      remaining:{lines,filters,same,version:cart.cart_version,expiresAt:new Date(Date.now()+SUGGESTION_TTL_MS).toISOString()},
      cards:toCards(plan.picks),
    }
  }
  const changed=await call('add_to_cart',{
    items:[...grouped].map(([dish_id,quantity])=>({dish_id,quantity})),
    allow_split:!same, expected_cart_version:cart.cart_version, diet:filters.diet,
    exclude_allergens:filters.exclude_allergens,max_total_inr:filters.max_price_inr,max_eta_minutes:filters.max_eta_minutes,
  })
  return {preview:await call('preview_order',{expected_cart_version:changed.cart_version})}
}
