import { baseDish, type Choice } from './lunch.ts'

// Sparse content feature vectors. Include only menu data, never a customer ID,
// kitchen description, raw prompt or delivery address.
type Food = Pick<Choice, 'name' | 'cuisine' | 'spice_level' | 'diet'>
const families = [
  /\b(?:biryani|rice|khichdi|pulao)\b/,
  /\b(?:dosa|idli|upma|sambar|vada|uttapam)\b/,
  /\b(?:paneer|chole|dal|kadai|makhani|masala|curry|korma|rogan josh|chettinad)\b/,
  /\b(?:chaat|puri|pav|dabeli|bhel|samosa)\b/,
  /\b(?:salad|bowl|sprouts|millet|quinoa)\b/,
  /\b(?:custard|jamun|rasmalai|chikki|brownie|kulfi|halwa)\b/,
  /\b(?:fish|crab|prawn|shrimp)\b/,
  /\b(?:schezwan|hakka|manchurian|kung pao|fried rice|noodles|momos)\b/,
  /\b(?:chicken|mutton|lamb|egg|anda|keema)\b/,
  /\b(?:tandoori|tikka|kebab|kabab)\b/,
  /\b(?:paratha|naan|roti|kulcha|bhature)\b/,
  /\b(?:thali|combo)\b/,
  /\b(?:lassi|buttermilk|chaas)\b/,
  /\b(?:raita)\b/,
]

const STOPWORDS = new Set(['veg', 'non', 'with', 'and', 'special', 'regular', 'large', 'small', 'mini'])

function contentFeatures(d: Food) {
  const name = baseDish(d.name).toLowerCase()
  const words = new Set(name.split(/[^a-z0-9]+/).filter(w => w.length >= 2 && !STOPWORDS.has(w)))
  const familyIds = new Set<number>()
  families.forEach((group, i) => { if (group.test(name)) familyIds.add(i) })
  const features = new Map<string, number>()
  for (const word of words) features.set('word:' + word, 2)
  for (const i of familyIds) features.set('family:' + i, 1.6)
  features.set('cuisine:' + d.cuisine, 1.2)
  features.set('spice:' + d.spice_level, 0.8)
  features.set('diet:' + d.diet, 0.4)
  const norm = Math.hypot(...features.values())
  for (const [key, value] of features) features.set(key, value / norm)
  return { features, words, familyIds }
}

export type Signal = { name: string; kitchen: string; weight: number }

// Cosine similarity to positive examples, with later negative/zero signals suppressing
// that base dish. Lookup runs against `sourceMenu` (full eligible catalog) so dismissing
// one favourite does not break recommendations of related dishes.
export function relatedDishes(
  menu: Choice[],
  signals: Signal[],
  remember: boolean,
  sourceMenu: Choice[] = menu
) {
  const result = new Map<string, { from: string; score: number }>()
  if (!remember || !signals.length) return result

  const index = new Map<string, Choice>()
  for (const d of sourceMenu) index.set(d.kitchenId + ':' + d.name.toLowerCase(), d)

  const suppressed = new Set<string>()
  const sources = new Map<string, { from: string; vec: ReturnType<typeof contentFeatures>; weight: number }>()
  const known = new Set<string>()

  // Negative/zero weight overrides earlier positive signals for the same base dish.
  for (const signal of signals) {
    const base = baseDish(signal.name)
    const key = base.toLowerCase()
    known.add(key)
    if (signal.weight <= 0) {
      suppressed.add(key)
      sources.delete(key)
      continue
    }
    if (suppressed.has(key)) continue
    const prior = sources.get(key)
    if (prior && prior.weight >= signal.weight) continue
    const match = index.get(signal.kitchen + ':' + signal.name.toLowerCase())
    if (match) sources.set(key, { from: base, vec: contentFeatures(match), weight: signal.weight })
  }
  if (!sources.size) return result

  for (const dish of menu) {
    if (known.has(baseDish(dish.name).toLowerCase())) continue
    const candidate = contentFeatures(dish)
    for (const [, source] of sources) {
      // Require at least one shared content word or dish family so metadata-only pairs
      // (e.g. Lassi vs Raita sharing North Indian/mild/veg) never register as similar.
      let sharesContent = false
      for (const w of source.vec.words) {
        if (candidate.words.has(w)) { sharesContent = true; break }
      }
      if (!sharesContent) {
        for (const f of source.vec.familyIds) {
          if (candidate.familyIds.has(f)) { sharesContent = true; break }
        }
      }
      if (!sharesContent) continue
      let similarity = 0
      for (const [k, v] of source.vec.features) similarity += v * (candidate.features.get(k) ?? 0)
      const score = similarity * source.weight
      if (similarity >= 0.28 && score > (result.get(dish.dish_id)?.score ?? 0)) {
        result.set(dish.dish_id, { from: source.from, score })
      }
    }
  }
  return result
}
