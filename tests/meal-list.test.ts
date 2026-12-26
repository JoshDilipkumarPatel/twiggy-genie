import assert from 'node:assert/strict'
import {test} from 'node:test'
import {parseList} from '../src/genie/meal-list.ts'

test('Segmentation keeps each quantity with its dish across pauses, speech aliases and Hinglish',()=>{
  for(const transcript of ['order 2 power G3 masala dosa and one vada pav','order me two pav bhajis, three masala dosas, and a wada pao',
    'two pao paji three masala dosa one vada pavits','mujhe do pav bhaji aur teen masala dosa aur ek vada pav order kar do']){
    assert.deepEqual(parseList(transcript)?.lines.map(i=>[i.dish,i.quantity]),
      [['pav bhaji',2],['masala dosa',3],['vada pav',1]],transcript)
  }
  assert.equal(parseList('order me two pav bhaji and one vada pav')?.lines.length,2)
  assert.throws(()=>parseList('order two pav bhaji and 25 masala dosas'))
  assert.throws(()=>parseList('order two pav bhaji and three'))
})

test('Filter numbers, allergens and numbered branches stay out of food lines',()=>{
  const list=parseList('order two pav bhaji from Royal Darbar 61 and one masala dosa from Chaat Hub 1 under ₹1,500 in 45 minutes, no peanuts and milk')
  assert.deepEqual(list?.lines.map(i=>i.restaurant),['royal darbar 61','chaat hub 1'])
  assert.equal(list?.filters.max_eta_minutes,45)
  assert.equal(list?.filters.max_price_inr,1500)
  assert.deepEqual(list?.filters.exclude_allergens?.sort(),['milk','peanut'])
  assert.equal(parseList('order from Spice House 7, whatever they recommend'),undefined)
  assert.equal(parseList('order masala dosa under 300 in 45 minutes, no peanuts and milk'),undefined)
  assert.equal(parseList('order a meal under 250 with 4+ rating'),undefined)
  assert.equal(parseList('make the first one two'),undefined)
  assert.equal(parseList('drop paneer and add dosa'),undefined)
  assert.equal(parseList('bhaiya 2 dosa la do jaldi'),undefined)
})
