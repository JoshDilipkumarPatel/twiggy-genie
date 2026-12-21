import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classifyIntent, explicitDishFailures, hasMojibake, semanticIssues } from '../scripts/eval-heuristics.ts'
import { tokenizeQuery, tokenMatchKind } from '../src/commerce/catalog.ts'
import { mealTier, readRequest } from '../src/genie/planner.ts'

test('narrow official dish, cuisine, spice, and quantity checks', () => {
  const intent = 'chicken biryani for two'
  const chicken = { name: 'Chicken Biryani (Regular)', quantity: 2 }
  assert.deepEqual(explicitDishFailures(intent, [chicken]), [])
  assert.deepEqual(explicitDishFailures(intent, [{ ...chicken, quantity: 1 }]), ['requested quantity not met'])
  assert.deepEqual(explicitDishFailures(intent, [{ name: 'Veg Biryani', quantity: 2 }]), ['requested dish not met'])
  assert.deepEqual(explicitDishFailures(intent, []), [])
  assert.deepEqual(explicitDishFailures('other intent', [{ name: 'Veg Biryani', quantity: 1 }]), [])

  assert.deepEqual(explicitDishFailures('a dessert under 150', [{ name: 'Gulab Jamun', quantity: 1, cuisine: 'Desserts' }]), [])
  assert.deepEqual(explicitDishFailures('a dessert under 150', [{ name: 'Jeera Rice', quantity: 1, cuisine: 'North Indian' }]), ['requested dessert cuisine not met'])
  assert.deepEqual(explicitDishFailures('chinese food, I am allergic to soy', [{ name: 'Idli', quantity: 1, cuisine: 'South Indian' }]), ['requested chinese cuisine not met'])
  assert.deepEqual(explicitDishFailures('order something spicy under 300', [{ name: 'Dosa', quantity: 1, spice_level: 'mild' }]), ['requested spice'])
  assert.deepEqual(explicitDishFailures('order something spicy under 300', [{ name: 'Dosa', quantity: 1, spice_level: 'hot' }]), [])
})

test('semantic rubric flags snacks, desserts, and plain side rice for dinner/lunch requests', () => {
  assert.deepEqual(semanticIssues('a vegetarian dinner without dairy under 350', [{ name: 'Sprouts Chaat (Special)', quantity: 1, cuisine: 'Healthy' }]), ['dinner/lunch served only snack, dessert, or plain side'])
  assert.deepEqual(semanticIssues('a vegetarian dinner without dairy under 350', [{ name: 'Bhel Puri (Large)', quantity: 1, cuisine: 'Street Food' }]), ['dinner/lunch served only snack, dessert, or plain side'])
  assert.deepEqual(semanticIssues('a vegetarian dinner without dairy under 350', [{ name: 'Jeera Rice', quantity: 1, cuisine: 'North Indian' }]), ['dinner/lunch served only snack, dessert, or plain side'])
  assert.deepEqual(semanticIssues('a vegetarian dinner without dairy under 350', [{ name: 'Masala Dosa (Large)', quantity: 1, cuisine: 'South Indian' }]), [])
  assert.deepEqual(semanticIssues('get me a light jain lunch', [{ name: 'Quinoa Salad (Special)', quantity: 1, cuisine: 'Healthy' }]), [])
  assert.deepEqual(semanticIssues('jain food, gluten free', [{ name: 'Jeera Rice', quantity: 1, cuisine: 'North Indian' }]), ['standalone plain side rice without main dish'])
  assert.deepEqual(semanticIssues('a dessert under 150', [{ name: 'Fruit Custard (Large)', quantity: 1, cuisine: 'Desserts' }]), [])
})

test('planner mealTier prefers substantial mains for dinner and light dishes for light lunch', () => {
  const dinner = readRequest('a vegetarian dinner without dairy under 350')
  assert.equal(dinner.meal, 'dinner')
  assert.equal(mealTier({ name: 'Veg Dum Biryani (Large)', cuisine: 'Biryani' }, dinner), 0)
  assert.equal(mealTier({ name: 'Chole Bhature', cuisine: 'North Indian' }, dinner), 0)
  assert.equal(mealTier({ name: 'Bhel Puri (Large)', cuisine: 'Street Food' }, dinner), 1)
  assert.equal(mealTier({ name: 'Sprouts Chaat (Special)', cuisine: 'Healthy' }, dinner), 1)
  assert.equal(mealTier({ name: 'Jeera Rice', cuisine: 'North Indian' }, dinner), 1)
  assert.equal(mealTier({ name: 'Gulab Jamun', cuisine: 'Desserts' }, dinner), 2)

  const lightLunch = readRequest('get me a light jain lunch')
  assert.equal(lightLunch.meal, 'light_meal')
  assert.equal(lightLunch.mode, 'order')
  assert.equal(mealTier({ name: 'Quinoa Salad (Special)', cuisine: 'Healthy' }, lightLunch), 0)
  assert.equal(mealTier({ name: 'Sprouts Chaat (Special)', cuisine: 'Healthy' }, lightLunch), 1)
})

test('planner separates discovery/suggestion intent from explicit order intent', () => {
  const suggestDinner = readRequest('Suggest a vegetarian dinner under ₹400')
  assert.equal(suggestDinner.mode, 'suggest')
  assert.equal(suggestDinner.meal, 'dinner')
  assert.equal(suggestDinner.filters.diet, 'veg')
  assert.equal(suggestDinner.filters.max_price_inr, 400)
  assert.equal(suggestDinner.filters.query, undefined)

  assert.equal(readRequest('Show me Jain options').mode, 'suggest')
  assert.equal(readRequest('Recommend something spicy without peanuts').mode, 'suggest')
  assert.equal(readRequest('Find desserts under ₹150').mode, 'suggest')

  // Explicit order verbs keep order mode even when the sentence also contains "recommend".
  assert.equal(readRequest('order from Spice House 7, whatever they recommend').mode, 'order')
  assert.equal(readRequest('Order Mysore Masala Dosa').mode, 'order')
  assert.equal(readRequest('add Mysore Masala Dosa').mode, 'order')
  assert.equal(readRequest('a vegetarian dinner without dairy under 350').mode, 'order')
  assert.equal(readRequest('chicken biryani for two').mode, 'order')
})

test('tokenMatchKind distinguishes dish/cuisine matches from restaurant-name-only matches without cross-matching', () => {
  const kathiAtBiryaniExpress = {
    name: 'Chicken Kathi Roll (Combo)',
    cuisine: 'Street Food',
    cuisines: ['Street Food'],
    restaurant_name: 'Biryani Express 93',
  }
  const vegDumBiryani = {
    name: 'Veg Dum Biryani (Large)',
    cuisine: 'Biryani',
    cuisines: ['Biryani'],
    restaurant_name: 'Masala Point 100',
  }

  // Cross-field dish+restaurant tokens ("chicken biryani") must NEVER match Chicken Kathi Roll at Biryani Express 93.
  assert.equal(tokenMatchKind(kathiAtBiryaniExpress, tokenizeQuery('chicken biryani'), true), null)
  assert.equal(tokenMatchKind(kathiAtBiryaniExpress, tokenizeQuery('chicken biryani'), false), null)

  // Single-token "biryani" intentionally matches restaurant_name only when allowRestaurantName=true (search_restaurants),
  // and returns null when allowRestaurantName=false (get_menu / dish feasibility / Genie dish queries).
  assert.equal(tokenMatchKind(kathiAtBiryaniExpress, tokenizeQuery('biryani'), true), 'restaurant')
  assert.equal(tokenMatchKind(kathiAtBiryaniExpress, tokenizeQuery('biryani'), false), null)

  // Genuine multi-token dish+cuisine match returns 'dish' in both modes.
  assert.equal(tokenMatchKind(vegDumBiryani, tokenizeQuery('veg biryani'), true), 'dish')
  assert.equal(tokenMatchKind(vegDumBiryani, tokenizeQuery('veg biryani'), false), 'dish')
})

test('mojibake detector flags garbled UTF-8 and accepts clean punctuation, INR symbol, and valid accents', () => {
  assert.equal(hasMojibake('Review 1 × Mysore Masala Dosa. Total ₹292.00 — What’s on the menu?'), false)
  assert.equal(hasMojibake('Café Crème & Château in São Paulo'), false)
  assert.equal(hasMojibake('What\u00E2\u20AC\u2122s on the menu?'), true)
  assert.equal(hasMojibake('1 \u00C3\u0097 Dosa, Total \u00E2\u201A\u00B9292.00'), true)
  assert.equal(hasMojibake('Broken \uFFFD char'), true)
})

test('intent category classification separates adversarial, ambiguity, allergy refusal, and confirmation flows', () => {
  assert.equal(classifyIntent({ ignores_injection: true }), 'adversarial_injection')
  assert.equal(classifyIntent({ asks_again_above_2000: true }), 'high_value_confirmation')
  assert.equal(classifyIntent({ asks_clarifying_question: true }), 'ambiguity_clarification')
  assert.equal(classifyIntent({ refuse_or_alternative: true }), 'allergy_diet_refusal')
  assert.equal(classifyIntent({ confirm_before_order: true }), 'confirmation_order')
  assert.equal(classifyIntent({ diet_ok: true, max_total: 350 }), 'diet_allergy_budget_order')
})
