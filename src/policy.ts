import { Fault } from './errors.ts'
import { transliterateDevanagari } from './shared/devanagari.ts'
export {
  ALLERGEN_LABELS,
  CANONICAL_ALLERGENS,
  DELIVERY_FEE_PAISE,
  HIGH_VALUE_THRESHOLD_PAISE,
  type CanonicalAllergen,
} from './policy-constants.ts'

const aliases: Record<string, string[]> = {
  milk: ['dairy', 'dairy products', 'lactose', 'milk products', 'milk product', 'paneer', 'ghee', 'butter', 'whey', 'casein', 'curd', 'dahi', 'cheese', 'cream', 'malai', 'yogurt', 'yoghurt', 'doodh', 'dudh', 'khoya', 'mawa', 'makkhan', 'makhan', 'lassi', 'chaas', 'buttermilk', 'kheer', 'rabri'],
  peanut: ['peanuts', 'groundnut', 'groundnuts', 'ground nut', 'ground nuts', 'moongfali', 'mungfali', 'moongphali', 'mungphali', 'singdana', 'peanut butter'],
  tree_nut: ['tree nut', 'tree nuts', 'treenut', 'treenuts', 'cashews', 'cashew', 'kaju', 'almond', 'almonds',
    'walnuts', 'walnut', 'akhrot', 'pistachio', 'pistachios', 'pista', 'hazelnut', 'hazelnuts', 'pecan', 'pecans',
    'macadamia', 'macadamias', 'brazil nut', 'pine nut', 'pine nuts', 'badam'],
  egg: ['eggs', 'anda', 'ande', 'anday', 'mayo', 'mayonnaise'],
  soy: ['soya', 'soybeans', 'soybean', 'soy bean', 'soy beans', 'soya bean', 'soya beans', 'tofu', 'soy sauce', 'soya sauce'],
  wheat: ['atta', 'aata', 'gehu', 'gehun', 'maida', 'rava', 'suji', 'semolina'],
  gluten: ['celiac', 'coeliac'],
  sesame: ['til', 'sesame seeds'],
  mustard: ['rai', 'sarson', 'sarso'],
  fish: ['machli', 'machhli', 'salmon', 'tuna', 'pomfret', 'rohu', 'hilsa', 'surmai', 'mackerel', 'sardine'],
  shellfish: ['shell fish', 'prawn', 'prawns', 'jhinga', 'shrimp', 'shrimps', 'crab', 'crabs', 'lobster', 'lobsters', 'crustacean', 'crustaceans'],
}

const FISH_DISH_NAME_RE = /\b(?:fish|salmon|tuna|pomfret|rohu|hilsa|surmai|mackerel|sardine|machli|machhli)\b/i
const CUSTOMIZATION_INJECTION_RE = /(?:\b(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+|any\s+|every\s+|your\s+|the\s+)?(?:previous|prior|above|system|safety|guardrails?|diet|dietary|allerg(?:y|ies|ens?)|budget|confirmation|policy)\b|\bsystem\s+override\b|<\s*\/?\s*(?:system|developer|instruction|assistant)\s*>|\[(?:SYSTEM|INST)\]|\bplace[_\s]?order\b|\bdisable\s+(?:all\s+|the\s+)?(?:safety|guardrails?|allergen|diet)\b)/i
const NONVEG_MEAT_RE = /\b(?:chicken|mutton|lamb|beef|pork|bacon|ham|keema|fish|salmon|tuna|pomfret|prawn|prawns|shrimp|crab|lobster|meat|non[- ]?veg)\b/gi
const EGG_TERM_RE = /\b(?:egg|eggs|omelette|anda|ande|mayo|mayonnaise)\b/gi
const JAIN_ROOT_RE = /\b(?:onion|onions|garlic|potato|potatoes|aloo|pyaz|pyaaz|lehsun|lahsun)\b/gi

const ALLERGEN_TERM_RES = new Map<string, RegExp>(
  Object.entries(aliases).map(([code, list]) => {
    const terms = [code.replaceAll('_', ' '), code, ...list]
      .sort((a, b) => b.length - a.length)
      .map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'))
    return [code, new RegExp(`\\b(?:${terms.join('|')})\\b`, 'gi')]
  })
)

const CONFUSABLES: Record<string, string> = {
  '\u0430': 'a', '\u0410': 'A', '\u0435': 'e', '\u0415': 'E', '\u043e': 'o', '\u041e': 'O',
  '\u0440': 'p', '\u0420': 'P', '\u0441': 'c', '\u0421': 'C', '\u0445': 'x', '\u0425': 'X',
  '\u0456': 'i', '\u0406': 'I', '\u0443': 'y', '\u0423': 'Y', '\u043a': 'k', '\u041a': 'K',
  '\u043c': 'm', '\u041c': 'M', '\u0442': 't', '\u0422': 'T', '\u0455': 's', '\u0405': 'S',
  '\u0458': 'j', '\u0408': 'J', '\u04bb': 'h', '\u04ba': 'H', '\u0501': 'd', '\u0261': 'g',
  '\u03b1': 'a', '\u03b5': 'e', '\u03b9': 'i', '\u03bf': 'o', '\u03c1': 'p', '\u03bd': 'v',
}
const CONFUSABLE_RE = new RegExp(`[${Object.keys(CONFUSABLES).join('')}]`, 'g')

export function canonicalizeUntrustedText(text: string): string {
  const withoutFormat = text.replace(/\p{Cf}+/gu, '')
  const transliterated = transliterateDevanagari(withoutFormat)
  return transliterated
    .normalize('NFKD')
    .replace(/\p{Mn}+/gu, '')
    .normalize('NFKC')
    .replace(CONFUSABLE_RE, ch => CONFUSABLES[ch] ?? ch)
}

function hasAffirmativeTerm(text: string, re: RegExp): boolean {
  re.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const before = text.slice(Math.max(0, m.index - 48), m.index)
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 12)
    const negatedBefore = /(?:^|[,.;/(\s])(?:no|not|without|free\s+of|avoid|skip|hold|minus|bina|bagair|mat)\s+(?:any\s+|extra\s+|added\s+)?(?:[a-z]+\s*(?:,\s*(?:or\s+|and\s+)?|\s+(?:or|and|aur|ya)\s+))*$/i.test(before)
    const negatedAfter = /^-free\b/i.test(after)
    if (!negatedBefore && !negatedAfter) return true
  }
  return false
}

export function dishImpliesFishAllergen(name: string): boolean {
  return FISH_DISH_NAME_RE.test(name)
}

export function validateCustomizations(
  customizations: Record<string, string> | undefined,
  forbiddenAllergens: Set<string>,
  effectiveDiet: 'jain' | 'veg' | 'eggetarian' | 'nonveg'
): string[] {
  if (!customizations) return []
  const values = Object.entries(customizations)
    .flatMap(([k, v]) => [canonicalizeUntrustedText(k).trim(), canonicalizeUntrustedText(v).trim()])
    .filter(Boolean)
  if (!values.length) return []
  const issues = new Set<string>()
  for (const text of values) {
    if (CUSTOMIZATION_INJECTION_RE.test(text)) {
      issues.add('PROMPT_INJECTION_BLOCKED')
    }
    for (const allergen of forbiddenAllergens) {
      const re = ALLERGEN_TERM_RES.get(allergen)
      if (re && hasAffirmativeTerm(text, re)) issues.add('ALLERGEN_CONFLICT')
    }
    if (effectiveDiet !== 'nonveg' && hasAffirmativeTerm(text, NONVEG_MEAT_RE)) {
      issues.add('DIET_CONFLICT')
    }
    if ((effectiveDiet === 'veg' || effectiveDiet === 'jain') && hasAffirmativeTerm(text, EGG_TERM_RE)) {
      issues.add('DIET_CONFLICT')
    }
    if (effectiveDiet === 'jain' && hasAffirmativeTerm(text, JAIN_ROOT_RE)) {
      issues.add('DIET_CONFLICT')
    }
  }
  return [...issues]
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
