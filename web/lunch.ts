import { DELIVERY_FEE_PAISE } from '../src/policy-constants.ts'
import type { BrowseResult, Dish } from './api.ts'
import type { MealSettings } from '../src/meals.ts'

export type Line = MealSettings['plans'][number]['lines'][number]
export type Choice = Dish & { kitchen:string, kitchenId:string }
export type Plan = {
  items: Choice[], total:number, latest:number, spread:number, kitchens:number
}

export const baseDish=(name:string)=>name.replace(/(\s*\([^()]*\))+\s*$/,'').trim()
export function flattenMenu(menu:BrowseResult) {
  return menu.restaurants.flatMap(k=>k.dishes.map(d=>({...d,kitchen:k.name,kitchenId:k.restaurant_id})))
}

// Compare up to four distinct meal requests and keep just the cheapest basket per ETA gap.
export function compareLunch(menu:Choice[], lines:Line[], budget:number, minutes:number,
  variants:boolean, excluded='', fixed:Choice[]=[]){
  if (!lines.length || lines.length>4 || !Number.isFinite(budget) || !Number.isFinite(minutes)) return []
  const choices=lines.map(({name,qty},index)=>{
    if(!Number.isInteger(qty)||qty<1||qty>20||!name) return []
    const keep=fixed[index]
    const match=menu.filter(d=>d.kitchenId!==excluded && d.eta_minutes<=minutes &&
      (keep && keep.kitchenId!==excluded ? d.dish_id===keep.dish_id :
        variants ? baseDish(d.name)===baseDish(name) : d.name===name))
    const unique=new Map<string,Choice>()
    for(const d of match){
      const key=d.kitchenId+'-'+d.eta_minutes
      const prev=unique.get(key)
      if(!prev || d.price_paise<prev.price_paise) unique.set(key,d)
    }
    return [...unique.values()].sort((a,b)=>a.price_paise-b.price_paise)
  })
  const frontier=new Map<number,Plan>()
  const stops=new Map<string,number>()
  const picks:Choice[]=[]
  function visit(index:number,total:number){
    if(index===lines.length){
      const latest=Math.max(...stops.values())
      const spread=latest-Math.min(...stops.values())
      const old=frontier.get(spread)
      if(!old || total<old.total || (total===old.total && latest<old.latest)){
        frontier.set(spread,{items:[...picks],total,latest,spread,kitchens:stops.size})
      }
      return
    }
    for(const d of choices[index]){
      const food=total+d.price_paise*lines[index].qty
      if(food>budget) break
      const previous=stops.get(d.kitchenId)
      const cost=food+(previous===undefined?DELIVERY_FEE_PAISE:0)
      if(cost>budget)continue
      stops.set(d.kitchenId,Math.max(previous??0,d.eta_minutes))
      picks.push(d)
      visit(index+1,cost)
      picks.pop()
      if(previous===undefined) stops.delete(d.kitchenId)
      else stops.set(d.kitchenId,previous)
    }
  }
  visit(0,0)
  const sorted=[...frontier.values()].sort((a,b)=>a.total-b.total||a.spread-b.spread)
  if(!sorted.length)return []
  const closest=sorted.reduce((a,b)=>a.spread<b.spread?a:b)
  return [...new Set([sorted[0],sorted.find(p=>p.spread<=7)??closest,closest])]
}

export function batch(plan:Plan, lines:Line[]){
  const quantities=new Map<string,number>()
  plan.items.forEach((dish,i)=>quantities.set(dish.dish_id,(quantities.get(dish.dish_id)??0)+lines[i].qty))
  return Array.from(quantities,([dish_id,quantity])=>({dish_id,quantity}))
}
