import { opaqueToken } from '../shared/tokens.ts'
import { z } from 'zod'

const text = z.string().trim().min(1).max(100).regex(/^[^\x00-\x1f\x7f]+$/)
const diet = z.enum(['jain', 'veg', 'eggetarian', 'nonveg'])
const spice = z.enum(['mild', 'medium', 'hot'])
const rating = z.number().min(0).max(5)
const minutes = z.int().min(1).max(1440)
const money = z.number().positive().max(100_000)
  .refine(n => n === Math.round(n * 100) / 100, 'Use at most two decimal places')
const version = z.int().min(0).max(2147483647)
const key = z.string().regex(/^[A-Za-z0-9_:.~-]{1,100}$/).optional()
const confirmation = opaqueToken
const constraints = {
  diet: z.enum([...diet.options, 'non-veg', 'non_veg', 'vegetarian', 'egg']).optional(),
  veg: z.boolean().optional().describe('When true, narrows results to vegetarian or stricter; false never loosens profile diet'),
  exclude_allergens: z.array(text).max(32).optional(),
  max_eta_minutes: minutes.optional(),
  max_eta: minutes.optional().describe('Alias for max_eta_minutes'),
}
const spiceInput = z.enum(['mild', 'medium', 'hot', 'spicy'])
const filters = {
  ...constraints,
  query: text.optional(),
  cuisine: text.optional(),
  spice: spiceInput.optional(),
  spice_level: z.union([spiceInput, z.int().min(0).max(5)]).optional().describe('Alias for spice (mild/medium/hot or 0-5)'),
  max_price: money.optional().describe('All-in INR for one dish including the delivery fee'),
  max_price_inr: money.optional(),
  min_rating: rating.optional().describe('Minimum restaurant rating'),
  limit: z.int().min(1).max(100).optional(),
  cursor: z.int().min(0).max(100_000).optional(),
}

const customizationsSchema = z.record(
  z.string().trim().min(1).max(32).regex(/^[a-z0-9_]+$/i),
  z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f\x7f]+$/)
).refine(obj => Object.keys(obj).length <= 8, 'At most 8 customizations per item')

export const inputs = {
  search_restaurants: z.strictObject({
    city: text.max(50).optional(), ...filters,
    dish_name: text.optional().describe('Match this dish name exactly, including menu variants of the same dish.'),
    sort_by: z.enum(['price', 'rating', 'eta']).optional().describe('Dish priority within each restaurant'),
    diagnose: z.strictObject({
      query: text.optional(), cuisine: text.optional(), restaurant: text.optional(),
      quantity: z.int().min(1).max(20), max_total_inr: money,
    }).optional().describe('Original target and group budget to explain while searching for alternatives. Outer filters select results.'),
  }),
  get_menu: z.strictObject({ restaurant_id: text, ...filters }),
  add_to_cart: z.strictObject({
    ...constraints,
    dish_id: text.optional().describe('Required except for clear or a batch addition'),
    items: z.array(z.strictObject({dish_id:text,quantity:z.int().min(1).max(20),customizations:customizationsSchema.optional()})).min(1).max(25).optional()
      .describe('Atomic additions. Use instead of dish_id and quantity, with the current expected_cart_version.'),
    customizations: customizationsSchema.optional().describe('Optional per-item JSONB attributes (e.g. spice, cake_message, note)'),
    operation: z.enum(['add', 'set', 'remove', 'swap', 'switch', 'clear']).optional(),
    allow_split: z.boolean().optional().describe('Keep existing items when adding another restaurant. Each restaurant adds a separate ₹20 delivery.'),
    replace_dish_id: text.optional().describe('For swap only, the existing dish to remove'),
    quantity: z.int().min(1).max(20).optional().describe('Defaults to one, or the old quantity on swap'),
    max_total: money.optional().describe('All-in cart cap in INR, including fees'),
    max_total_inr: money.optional(),
    expected_cart_version: version.optional(),
    idempotency_key: key,
  }),
  view_cart: z.strictObject({}),
  preview_order: z.strictObject({
    expected_cart_version: version.optional(),
    acknowledge_confirmation_id: confirmation.optional(),
    acknowledge_high_value: z.boolean().optional(),
  }),
  place_order: z.strictObject({ confirmation_id: confirmation, high_value_confirmation_id: confirmation.optional() }),
  track_order: z.strictObject({ order_id: z.uuid() }),
  cancel_order: z.strictObject({ order_id: z.uuid(), idempotency_key: key }),
}
export type ToolName = keyof typeof inputs
export type Edit = z.infer<typeof inputs.add_to_cart>
export type Filters = z.infer<typeof inputs.search_restaurants>
export type Channel = 'external' | 'genie' | 'web'

const dish = z.strictObject({
  dish_id: text, name: text, cuisine: text, diet: diet.exclude(['jain']), jain_friendly: z.boolean(),
  allergens: z.array(text).nullable(), spice_level: spice, spice_score: z.int().min(0).max(5).nullable().optional(), rating,
  price_paise: z.int().positive(), price_inr: z.number().positive(),
  prep_time_minutes: z.int().positive(), eta_minutes: z.int().positive(),
  total_paise: z.int().positive(), total_inr: z.number().positive(),
})
const restaurant = z.strictObject({
  restaurant_id: text, name: text, city: text, cuisines: z.array(text), rating,
  distance_km: z.number().nonnegative(), eta_minutes: z.int().positive(), dishes: z.array(dish),
})
const delivery = z.strictObject({
  restaurant_id:text, restaurant_name:text, eta_minutes:minutes, dish_ids:z.array(text),
  fees_paise:z.int().nonnegative(), total_paise:z.int().positive(),
})
const cart = z.strictObject({
  kitchen_note: text.optional(),
  deliveries: z.array(delivery).optional(),
  cart_version: version, restaurant_id: text.nullable(), restaurant_name: text.nullable(),
  items: z.array(dish.extend({
    quantity: z.int().positive(),
    line_total_paise: z.int().positive(),
    customizations: customizationsSchema.optional(),
  })),
  subtotal_paise: z.int().nonnegative(), fees_paise: z.int().nonnegative(),
  total_paise: z.int().nonnegative(), total_inr: z.number().nonnegative(),
  eta_minutes: z.int().positive().nullable(), eligible: z.boolean(), issues: z.array(text),
  max_total: z.number().positive(), max_eta_minutes: minutes.nullable(),
  active_diet: diet.optional(), active_allergens: z.array(text).optional(),
})
const status = z.enum(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED'])
const paymentMethod = z.enum(['cod', 'upi_on_delivery', 'simulated_wallet'])
const paymentStatus = z.enum(['PENDING_ON_DELIVERY', 'COLLECTED', 'VOIDED'])
const order = z.strictObject({
  order_id: z.uuid(), kitchen_note: text.optional(), status, total_paise: z.int().positive(), total_inr: z.number().positive(),
  eta_minutes: z.int().positive(), restaurant_id: text, restaurant_name: text,
  placed_at: z.iso.datetime(),
  payment_method: paymentMethod.optional(),
  payment_status: paymentStatus.optional(),
  paid_at: z.iso.datetime().nullable().optional(),
  fees_paise: z.int().nonnegative().optional(),
  items: z.array(z.strictObject({
    name:text,quantity:z.int().positive(),price_paise:z.int().positive(),customizations:customizationsSchema.optional()
  })).optional(),
  history: z.array(z.strictObject({ status, occurred_at: z.iso.datetime() })),
})
const next_cursor = z.int().nonnegative().nullable()
const diagnosis = z.strictObject({
  reason: z.enum(['missing_restaurant', 'missing_dish', 'closed', 'diet_or_allergens', 'eta', 'other_filters', 'budget', 'available']),
  price_scope: z.enum(['target', 'city']),
  minimum_total_paise: z.int().positive().nullable(),
  affordable_quantity: z.int().min(0).max(20),
})
export type Diagnosis = z.infer<typeof diagnosis>
export const outputs = {
  search_restaurants: z.strictObject({ restaurants: z.array(restaurant), next_cursor, diagnosis: diagnosis.optional(),
    correction:text.optional().describe('Eligible spelling correction whose matches are returned here; confirm with the user before adding.'),
    restaurant_correction:text.optional().describe('Suggested open restaurant spelling correction (never auto-switched).') }),
  get_menu: z.strictObject({ restaurant_id: text, name: text, dishes: z.array(dish), next_cursor,
    correction:text.optional().describe('Eligible dish spelling correction within this menu.') }),
  add_to_cart: cart,
  view_cart: cart,
  preview_order: z.strictObject({
    cart, payment_method: paymentMethod.optional(), confirmation_id: confirmation, expires_at: z.iso.datetime(),
    requires_second_confirmation: z.boolean(), high_value_confirmation_id: confirmation.optional(),
  }),
  place_order: order.extend({ additional_orders: z.array(order).optional() }),
  track_order: order,
  cancel_order: order,
}

export type Dish = z.infer<typeof dish>
export type Cart = z.infer<typeof cart>
export type Order = z.infer<typeof outputs.place_order>
export type Preview = z.infer<typeof outputs.preview_order>
