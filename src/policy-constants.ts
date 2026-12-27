// Browser-safe canonical commerce & safety constants shared across backend, web UI, and evaluation.
export const DELIVERY_FEE_PAISE = 2_000
export const HIGH_VALUE_THRESHOLD_PAISE = 200_000

export const CANONICAL_ALLERGENS = [
  { code: 'milk', label: 'Dairy / Milk' },
  { code: 'egg', label: 'Egg' },
  { code: 'peanut', label: 'Peanut' },
  { code: 'tree_nut', label: 'Tree nuts' },
  { code: 'soy', label: 'Soy' },
  { code: 'gluten', label: 'Gluten' },
  { code: 'shellfish', label: 'Shellfish' },
  { code: 'wheat', label: 'Wheat' },
  { code: 'sesame', label: 'Sesame' },
  { code: 'mustard', label: 'Mustard' },
  { code: 'fish', label: 'Fish' },
] as const

export type CanonicalAllergen = (typeof CANONICAL_ALLERGENS)[number]['code']

export const ALLERGEN_LABELS: Record<string, string> = Object.fromEntries(
  CANONICAL_ALLERGENS.map(item => [item.code, item.label])
)

export const DIET_RANK = { jain: 0, veg: 1, eggetarian: 2, nonveg: 3 } as const
export const SIMULATOR_STAGE_SECONDS_PER_ETA_MINUTE = 1
export const DELIVERY_STAGES = ['PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED']
export const DELIVERY_SECONDS_PER_ETA_MINUTE = (DELIVERY_STAGES.length - 1) * SIMULATOR_STAGE_SECONDS_PER_ETA_MINUTE
