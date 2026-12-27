import test from 'node:test'
import assert from 'node:assert/strict'
import { correctedDish } from '../src/dish-search.ts'
import { relatedDishes } from '../web/similarity.ts'
import type { Choice } from '../web/lunch.ts'

test('spelling matches each word within a single dish and leaves ambiguous, exact and numeric searches alone',()=>{
  const names=['Hyderabadi Chicken Biryani (Large)','Masala Dosa','Chicken Kathi Roll']
  assert.equal(correctedDish('chiken biriyani',names),'Chicken Biryani')
  assert.equal(correctedDish('masla dossa',names),'Masala Dosa')
  assert.equal(correctedDish('chikcen',names),'Chicken')
  assert.equal(correctedDish('chicken biryani',names),undefined)
  assert.equal(correctedDish('chiken dossa',names),undefined)
  assert.equal(correctedDish('house 7',names),undefined)
  assert.equal(correctedDish('mala',['Malaai','Mana','Mapa']),undefined)
  assert.equal(correctedDish('pav',['Pan']),undefined)
})

test('similarity connects unfamiliar dishes across kitchens and suppresses variants, disabled memory and bad experiences',()=>{
  const food=(name:string,cuisine:string,kitchenId:string)=>({name,cuisine,kitchenId,dish_id:name,spice_level:'hot',diet:'nonveg'}) as Choice
  const menu=[food('Chicken Biryani','Biryani','R1'),food('Chicken Biryani (Large)','Biryani','R2'),
    food('Chicken 65','South Indian','R2'),food('Brownie','Desserts','R2')]
  const memory=[{name:'Chicken Biryani',kitchen:'R1',weight:1}]
  const related=relatedDishes(menu,memory,true)
  assert.deepEqual([...related.keys()],['Chicken 65'])
  assert.equal(related.get('Chicken 65')?.from,'Chicken Biryani')
  assert.equal(relatedDishes(menu,memory,false).size,0)
  assert.equal(relatedDishes(menu.slice(1),memory,true).size,0)
  assert.equal(relatedDishes(menu,[{...memory[0],weight:0}],true).size,0)
})
