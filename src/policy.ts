import { Fault } from './errors.ts'
export {
  ALLERGEN_LABELS,
  CANONICAL_ALLERGENS,
  DELIVERY_FEE_PAISE,
  HIGH_VALUE_THRESHOLD_PAISE,
  type CanonicalAllergen,
} from './policy-constants.ts'

const aliases: Record<string, string[]> = {
  milk: ['dairy', 'dairy products', 'lactose', 'milk products', 'milk product', 'paneer', 'ghee', 'butter', 'whey', 'casein'],
  peanut: ['peanuts', 'groundnut', 'groundnuts', 'ground nut', 'ground nuts', 'moongfali', 'mungfali'],
  tree_nut: ['tree nut', 'tree nuts', 'treenut', 'treenuts', 'cashews', 'cashew', 'kaju', 'almond', 'almonds',
    'walnuts', 'walnut', 'pistachio', 'pistachios', 'hazelnut', 'hazelnuts', 'pecan', 'pecans',
    'macadamia', 'macadamias', 'brazil nut', 'pine nut', 'pine nuts', 'badam'],
  egg: ['eggs'], soy: ['soya', 'soybeans', 'soybean', 'soy bean', 'soy beans', 'soya bean', 'soya beans'], wheat: ['atta', 'maida'],
  gluten: [], sesame: ['til', 'sesame seeds'], mustard: ['rai'], fish: [],
  shellfish: ['shell fish', 'prawn', 'prawns', 'shrimp', 'shrimps', 'crab', 'crabs', 'lobster', 'lobsters', 'crustacean', 'crustaceans']
}

export function normalizeAllergens(values: string[]) {
  const result = new Set<string>()
  for (const raw of values) {
    const value = raw.normalize('NFKC').trim().toLowerCase().replace(/[ _-]+/g, ' ')
    if (['nut', 'nuts'].includes(value)) {
      result.add('peanut')
      result.add('tree_nut')
    } else if (value === 'seafood') {
      result.add('fish')
      result.add('shellfish')
    } else {
      const match = Object.keys(aliases).find(k => k === value || k.replaceAll('_', ' ') === value || aliases[k].includes(value))
      if (!match) throw new Fault('UNKNOWN_ALLERGEN')
      result.add(match)
    }
  }
  return [...result].sort()
}

export function paise(price: number) {
  const rounded = Math.round(price * 100)
  if (!Number.isSafeInteger(rounded) || rounded / 100 !== price || rounded < 1 || rounded > 10_000_000) {
    throw new Fault('INVALID_MONEY')
  }
  return rounded
}
