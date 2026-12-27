import { baseDish, type Choice } from './lunch.ts'

// Sparse content embeddings. Include only menu data, never a customer ID,
// kitchen description, raw prompt or delivery address.
type Food = Pick<Choice,'name'|'cuisine'|'spice_level'|'diet'>
const families = [
  /\b(?:biryani|rice|khichdi)\b/, /\b(?:dosa|idli|upma|sambar|vada)\b/,
  /\b(?:paneer|chole|dal|kadai|makhani|masala|curry)\b/,
  /\b(?:chaat|puri|pav|dabeli)\b/, /\b(?:salad|bowl|sprouts|millet|quinoa)\b/,
  /\b(?:custard|jamun|rasmalai|chikki|brownie)\b/,
  /\b(?:fish|crab|prawn)\b/, /\b(?:schezwan|hakka|manchurian|kung pao|fried rice)\b/
]

function vector(d:Food){
  const name=baseDish(d.name).toLowerCase()
  const features=new Map<string,number>()
  for(const word of name.split(/\s+/))features.set('word:'+word,2)
  families.forEach((group,i)=>{if(group.test(name))features.set('family:'+i,1.6)})
  features.set('cuisine:'+d.cuisine,1.2)
  features.set('spice:'+d.spice_level,0.8)
  features.set('diet:'+d.diet,0.4)
  const norm=Math.hypot(...features.values())
  for(const [key,value] of features)features.set(key,value/norm)
  return features
}

export type Signal={name:string,kitchen:string,weight:number}

// Cosine similarity to recent positive examples. Only eligible menu rows
// can be returned. Size variants of past meals aren't new suggestions.
export function relatedDishes(menu:Choice[],signals:Signal[],remember:boolean) {
  const result=new Map<string,{from:string,score:number}>()
  if(!remember || !signals.length)return result
  const sources=new Map<string,{features:Map<string,number>,weight:number}>()
  const known=new Set(signals.map(s=>baseDish(s.name)))
  for(const signal of signals){
    const name=baseDish(signal.name)
    const prior=sources.get(name)
    if(signal.weight<=0 || (prior && prior.weight>=signal.weight))continue
    const match=menu.find(d=>d.kitchenId===signal.kitchen && d.name===signal.name)
    if(match)sources.set(name,{features:vector(match),weight:signal.weight})
  }
  if(!sources.size)return result
  for(const dish of menu){
    if(known.has(baseDish(dish.name)))continue
    const features=vector(dish)
    for(const [from,source] of sources){
      let similarity=0
      for(const [key,value] of source.features)similarity+=value*(features.get(key)??0)
      const score=similarity*source.weight
      if(similarity>=0.28 && score>(result.get(dish.dish_id)?.score??0)){
        result.set(dish.dish_id,{from,score})
      }
    }
  }
  return result
}
