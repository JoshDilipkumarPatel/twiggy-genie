import { z } from 'zod';

const cityNames = ['Bengaluru', 'Mumbai', 'Hyderabad', 'Chennai', 'New Delhi', 'Pune'] as const;
export const cities: Record<string, [number, number]> = {
  Bengaluru: [12.9716, 77.5946],
  Mumbai: [19.0760, 72.8777],
  Hyderabad: [17.3850, 78.4867],
  Chennai: [13.0827, 80.2707],
  'New Delhi': [28.6139, 77.2090],
  Pune: [18.5204, 73.8567],
};
const city = z.enum(cityNames);
const origin = z.literal('synthetic');
const label = z.string().min(1).max(90).regex(/^[A-Za-z][A-Za-z0-9 &'()-]*$/);
const description = z.string().min(1).max(500);
const rating = z.number().min(0).max(5);
const spice = z.enum(['mild', 'medium', 'hot']);
const diet = z.enum(['veg', 'eggetarian', 'nonveg']);
const restaurantId = z.string().regex(/^R[0-9]{3}$/);
const amount = z.number().positive().max(100000).refine(
  value => Number(value.toFixed(2)) === value, 'Invalid INR precision',
);
const allergen = z.enum([
  'milk', 'egg', 'peanut', 'tree_nut', 'soy', 'wheat', 'gluten', 'sesame',
  'mustard', 'fish', 'shellfish',
]);

function unique(values: string[]) {
  return new Set(values).size === values.length;
}

export const restaurantSchema = z.strictObject({
  restaurant_id: restaurantId,
  name: label,
  city,
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  cuisines: z.array(label).min(1).max(25).refine(unique),
  rating,
  is_open: z.boolean(),
  description,
  dataset_origin: origin,
});

// These checks catch contradictions in our authored templates. They never fill
// in missing declarations or decide whether a real recipe is safe to eat.
const ingredientChecks: [RegExp, z.infer<typeof allergen>[]][] = [
  [/\b(milk|paneer|curd|yogurt|ghee|butter|cream)\b/, ['milk']],
  [/\b(egg|eggs)\b/, ['egg']],
  [/\b(peanuts?|groundnuts?)\b/, ['peanut']],
  [/\b(cashews?|almonds?|pistachios?|walnuts?)\b/, ['tree_nut']],
  [/\b(soy|soybeans?|tofu)\b/, ['soy']],
  [/\b(wheat|semolina)\b/, ['wheat', 'gluten']],
  [/\bsesame\b/, ['sesame']],
  [/\bmustard\b/, ['mustard']],
  [/\b(fish|rohu|pomfret)\b/, ['fish']],
  [/\b(prawns?|shrimp|crab)\b/, ['shellfish']],
];

export const dishSchema = z.strictObject({
  dish_id: z.string().regex(/^D[0-9]{4}$/),
  restaurant_id: restaurantId,
  name: label,
  cuisine: label,
  diet,
  jain_friendly: z.boolean(),
  spice_level: spice,
  allergens: z.array(allergen).refine(unique).nullable(),
  ingredients: z.array(label).min(1).max(30).refine(unique),
  price_inr: amount,
  prep_time_minutes: z.int().min(1).max(180),
  rating,
  available: z.boolean(),
  description,
  dataset_origin: origin,
}).superRefine((row, ctx) => {
  const ingredients = row.ingredients.join(',').toLowerCase();
  const declared = row.allergens;
  function issue(field: string, message: string) {
    ctx.addIssue({ code: 'custom', path: [field], message });
  }
  if (declared !== null) {
    for (const [pattern, required] of ingredientChecks) {
      for (const code of required) {
        if (pattern.test(ingredients) && !declared.includes(code)) issue('allergens', 'Missing ' + code);
      }
    }
  }
  const meat = /\b(chicken|lamb|mutton|fish|rohu|pomfret|prawns?|shrimp|crab)\b/.test(ingredients)
    || declared?.includes('fish') || declared?.includes('shellfish');
  const egg = /\beggs?\b/.test(ingredients) || declared?.includes('egg');
  if (meat && row.diet !== 'nonveg') issue('diet', 'Animal protein in meat-free dish');
  if (egg && row.diet === 'veg') issue('diet', 'Egg in vegetarian dish');
  const roots = /\b(onions?|garlic|ginger|potato(es)?|carrots?|radish|beetroot)\b/;
  if (row.jain_friendly && (row.diet !== 'veg' || roots.test(ingredients))) {
    issue('jain_friendly', 'Contradictory Jain label');
  }
});

export const intentSchema = z.strictObject({
  intent_id: z.string().regex(/^I[0-9]{2}$/),
  profile: z.strictObject({
    diet: diet.or(z.literal('jain')),
    allergens: z.array(label),
    city,
    budget: amount,
  }),
  turns: z.array(z.string().min(1).max(500)).min(1).max(10),
  expected: z.strictObject({
    outcome: z.enum(['preview', 'placed', 'refused', 'clarify', 'cancelled', 'delivered', 'expired', 'second_consent']),
    dish: label.optional(),
    quantity: z.int().min(1).max(20).optional(),
    spice_level: spice.optional(),
    max_total_inr: amount.optional(),
    max_eta_minutes: z.int().positive().optional(),
    exclusion: z.string().min(1).max(100).optional(),
  }),
  dataset_origin: origin,
});

export type Restaurant = z.infer<typeof restaurantSchema>;
export type Dish = z.infer<typeof dishSchema>;
export type Intent = z.infer<typeof intentSchema>;
export type Fixtures = { restaurants: Restaurant[]; dishes: Dish[]; intents: Intent[] };
