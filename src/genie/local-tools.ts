import { generateAction } from './local-ranker.ts'
import { Fault } from '../errors.ts'
import type { CallTool } from '../mcp-client.ts'
import type { Emit } from './parser.ts'
import type { Candidate } from './recovery.ts'
import type { Edit, Filters, Preview } from '../commerce/schemas.ts'

export type Action = { name: 'search_restaurants' | 'get_menu' | 'add_to_cart' | 'preview_order' | 'clarify'; args: Record<string, unknown> }
type Generate = typeof generateAction

type SelectAction = (prompt:string, options:Action[], emit:Emit)=>Promise<Action>

export function localTools(text: string, emit: Emit, generate: Generate = generateAction) {
  return constrainedTools(text,emit,async (prompt,actions,emit)=>{
    const choices = actions.map(a => a.name + '(' + JSON.stringify(a.args) + ')')
    const result = await generate(prompt, choices, emit)
    const index = choices.indexOf(result)
    if (index < 0) throw new Fault('PROVIDER_ERROR')
    return actions[index]
  })
}

export function constrainedTools(text:string, emit:Emit, select:SelectAction) {
  const request = JSON.stringify(text.slice(0, 220))
  async function decide(observation: string, actions: Action[]) {
    const prompt = [
      'Choose the next food ordering function. Clarify only if the request is unclear.',
      'Customer ' + request, observation, 'Next function call:',
    ].join('\n')
    const action = await select(prompt,actions,emit)
    emit({ type: 'model_action', name: action.name, args: action.args })
    return action
  }
  const clarify: Action = { name: 'clarify', args: {} }
  return {
    async search(call: CallTool, filters: Filters, fixedSort: boolean) {
      const sorts = fixedSort ? [filters.sort_by] : ['eta', 'price', 'rating']
      const actions: Action[] = sorts.map(sort_by => ({
        name: 'search_restaurants', args: { query: filters.query, cuisine: filters.cuisine, sort_by },
      }))
      const choice = await decide('Find a matching meal using search_restaurants. Sort by eta, price or rating.', [...actions, clarify])
      if (choice.name === 'clarify') return null
      return call('search_restaurants', { ...filters, ...choice.args })
    },
    async order(call: CallTool, options: Candidate[], edit: Edit): Promise<Preview | null> {
      let eligible = options.slice(0, 5)
      let observation = 'search_restaurants returned these eligible matches. Inspect with get_menu or select with add_to_cart.'
      for (let step = 0; step < 2; step++) {
        const rows = eligible.map(({r,d}) => [r.restaurant_id, d.dish_id, JSON.stringify(d.name), d.total_inr, d.eta_minutes, d.rating].join(' '))
        const actions: Action[] = []
        if (!step) for (const id of new Set(eligible.map(x => x.r.restaurant_id))) {
          actions.push({name:'get_menu', args:{restaurant_id:id}})
        }
        for (const {d} of eligible) actions.push({name:'add_to_cart',args:{dish_id:d.dish_id,quantity:edit.quantity}})
        const choice = await decide([observation, ...rows].join('\n'), [...actions, clarify])
        if (choice.name === 'clarify') return null
        if (choice.name === 'get_menu') {
          const menu = await call('get_menu', { ...choice.args, limit:25, diet:edit.diet,
            exclude_allergens:edit.exclude_allergens, max_eta_minutes:edit.max_eta_minutes })
          eligible = eligible.filter(x => x.r.restaurant_id === menu.restaurant_id && menu.dishes.some(d => d.dish_id === x.d.dish_id))
          if (!eligible.length) throw new Fault('DISH_UNAVAILABLE')
          observation = 'get_menu verified these dishes. Call add_to_cart with the best dish.'
          continue
        }
        if (choice.name !== 'add_to_cart') throw new Fault('PROVIDER_ERROR')
        const cart = await call('add_to_cart', { ...choice.args, ...edit })
        const next = await decide('add_to_cart succeeded. Total INR ' + cart.total_inr + '. Call preview_order to request approval.', [
          {name:'preview_order', args:{expected_cart_version:cart.cart_version}}, clarify,
        ]).catch(() => null)
        // A cart edit always requires an exact server review, even if the
        // model declined to request one. Count that fallback separately.
        if (next?.name !== 'preview_order') emit({type:'model_fallback', name:'preview_order'})
        return call('preview_order', {expected_cart_version:cart.cart_version})
      }
      throw new Fault('PROVIDER_ERROR')
    },
  }
}
