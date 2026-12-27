import type { Filters } from '../commerce/schemas.ts'
import { Fault } from '../errors.ts'
import { normalizeAllergens, paise } from '../policy.ts'
import { transliterateDevanagari } from '../shared/devanagari.ts'

export type Emit = (event: object) => void
export type MealKind = 'breakfast' | 'lunch' | 'dinner' | 'light_meal' | 'snack'
export type IntentMode = 'order' | 'suggest'
export type Request = {
  filters: Filters
  quantity?: number
  restaurant?: string
  namedDiet?: boolean
  meal?: MealKind
  mode: IntentMode
}

const dessertDish = /\b(?:custard|jamun|rasmalai|brownie|chikki|kheer|halwa|ice cream|cake|pastry|kulfi|dessert|sweet)\b/i
const snackDish = /\b(?:chaat|bhel|pani puri|vada pav|dabeli|medu vada|samosa|pakora)\b/i
const plainSideDish = /^(?:jeera rice|plain rice|steamed rice|naan|roti|papad|raita)(?:\s*\([^)]*\))?$/i
const lightDish = /\b(?:salad|khichdi|idli|upma|soup)\b/i
const breakfastDish = /\b(?:idli|dosa|upma|vada|paratha|poha|omelette)\b/i

// General meal-course preference tier (0 = best fit, 1 = fallback, 2 = mismatch).
// Never overrides explicit dish/cuisine queries or safety constraints.
export function mealTier(dish: { name: string; cuisine: string }, request: Request): number {
  if (request.filters.query || request.filters.cuisine || (request.restaurant && !request.meal)) return 0
  const isDessert = dish.cuisine === 'Desserts' || dessertDish.test(dish.name)
  const isSnack = dish.cuisine === 'Street Food' || snackDish.test(dish.name)
  const isPlainSide = plainSideDish.test(dish.name.trim())
  if (request.meal === 'dinner' || request.meal === 'lunch') {
    if (isDessert) return 2
    if (isSnack || isPlainSide) return 1
    return 0
  }
  if (request.meal === 'light_meal') {
    if (isDessert) return 2
    return (dish.cuisine === 'Healthy' || lightDish.test(dish.name)) && !isSnack ? 0 : 1
  }
  if (request.meal === 'breakfast') {
    if (isDessert) return 2
    return breakfastDish.test(dish.name) ? 0 : 1
  }
  if (request.meal === 'snack') {
    return isSnack ? 0 : isDessert ? 2 : 1
  }
  if (isDessert) return 2
  if (isPlainSide) return 1
  return 0
}

export function clean(text: string) {
  return transliterateDevanagari(text).normalize('NFKC').toLowerCase().replace(/['’]/g, '').replace(/[.!?]+$/, '').trim()
}

export function count(value: string) {
  const words = [
    'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
    'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty',
  ]
  const n = /^\d+$/.test(value) ? Number(value) : words.indexOf(value)
  if (n < 1 || n > 20) throw new Fault('QUANTITY_LIMIT')
  return n
}

const hindiHundreds: Record<string, number> = {
  ek: 1, do: 2, teen: 3, chaar: 4, char: 4, paanch: 5, panch: 5, chheh: 6, che: 6, saat: 7, aath: 8, nau: 9,
}
const hindiMinutes: Record<string, number> = {
  pandra: 15, pandrah: 15, bees: 20, pachees: 25, pachis: 25, tees: 30, chalis: 40, paintalis: 45, pachas: 50, saath: 60,
}

// Normalize common Romanized Hindi phrases before applying the same policy parser.
// Consent is handled separately and always matches the entire original utterance.
export function hinglish(input: string) {
  return input
    .replace(/\b(?:from (?:the |this )?(?:same|current|first) (?:restaurant|kitchen)|same restaurant only)\b/g,' ')
    .replace(/\b(?:from (?:a |an |the )?(?:different|another|other) (?:restaurant|kitchen)|(?:dusre|alag) restaurant se)\b/g, ' ')
    .replace(/\b(?:actually|also|as well|too|a little|id like|can i have|could i get|else|would|what about|how about|go ahead and|bhi|zara|thoda|mujhko|bhaiya|bhai)\b/g, ' ')
    .replace(/\b(?:a second|another) (?=[a-z])/g, ' ')
    .replace(/\bdedh sau\b/g, '150')
    .replace(/\bdhai sau\b/g, '250')
    .replace(/\b(ek|do|teen|chaar|char|paanch|panch|chheh|che|saat|aath|nau)\s+sau\b/g, (_, n: string) => String(hindiHundreds[n] * 100))
    .replace(/\bsau(?=\s*(?:rupaye|rupees?|rs\.?|inr|ke andar|tak|se kam)\b)/g, '100')
    .replace(/\b(ek|do|teen|chaar|char|paanch|panch)\s+haza?ar\b|\b(ek|do|teen|chaar|char|paanch|panch)\s+hajar\b/g, (_, a?: string, b?: string) => String(hindiHundreds[(a ?? b)!] * 1000))
    .replace(/\bhaza?ar\b|\bhajar\b/g, '1000')
    .replace(/\baadh[ae]\s+ghant[ae]\b/g, '30 minutes')
    .replace(/\b(?:ek|1)\s+ghant[ae]\b/g, '60 minutes')
    .replace(/\b(pandra|pandrah|bees|pachees|pachis|tees|chalis|paintalis|pachas|saath)\s+min(?:ute)?s?\b/g, (_, m: string) => hindiMinutes[m] + ' minutes')
    .replace(/\b(?:add kar do|daal do|add karo)\b/g, 'add')
    .replace(/(?:₹\s*)?(\d+)\s*(?:rupaye|rupees|rs)?\s*(?:ke andar|tak|se kam)\b/g,
      (phrase, n) => (phrase.endsWith('se kam') ? 'less than ' : 'under ') + n)
    .replace(/\b(\d+)\s*(?:min(?:ute)?s?)\s*(?:me|mein)\b/g, 'in $1 minutes')
    .replace(/\b(?:kam (?:teekha|tikha|spicy)|(?:teekha|tikha|spicy) nahi)\b/g, 'mild')
    .replace(/\b(?:teekha|tikha|chatpata)\b/g, 'spicy')
    .replace(/\b(?:moongfali|mungfali|moongphali)\b/g, 'peanut')
    .replace(/\b(?:doodh|dudh|dahi)\b/g, 'milk')
    .replace(/\b(?:gehun|gehu|aata)\b/g, 'wheat')
    .replace(/\bkaju\b/g, 'cashew')
    .replace(/\bbadam\b/g, 'almond')
    .replace(/\bpista\b/g, 'pistachio')
    .replace(/\bakhrot\b/g, 'walnut')
    .replace(/\btil\b/g, 'sesame')
    .replace(/\bmachh?li\b/g, 'fish')
    .replace(/\bsoya\b/g, 'soy')
    .replace(/\banda\b/g, 'egg')
    .replace(/\bjhinga\b/g, 'shellfish')
    .replace(/\bpyaaz\b/g, 'pyaz')
    .replace(/\blasun\b/g, 'lehsun')
    .replace(/\bbina pyaz(?: aur| or)? lehsun(?: ke)?\b/g, 'jain')
    .replace(/\bbina pyaz(?: ke)?\b/g, 'jain')
    .replace(/\b([a-z_]+)(?:\s+(?:aur|or|and)\s+([a-z_]+))?\s+(?:mat daalna|nahi chahiye|nahi|ke bina)\b/g,
      (_, a: string, b?: string) => b ? `, no ${a} and ${b},` : `, no ${a},`)
    .replace(/\b(?:bina|bagair)\s+([a-z_]+)(?:\s+(?:aur|or|and)\s+([a-z_]+))?(?:\s+ke)?\b/g,
      (_, a: string, b?: string) => b ? `, no ${a} and ${b},` : `, no ${a},`)
    .replace(/\b(?:dikhao|batao|sujhao|suggest karo)\b/g, 'suggest')
    .replace(/\b(?:mangwa do|mangao|order kar do|order karo|la do|de do|lao)\b/g, 'order')
    .replace(/\b(?:shakahari|shaakahari)\b/g, 'vegetarian')
    .replace(/\b(?:meetha|mithai)\b/g, 'dessert')
    .replace(/\bhalka\b/g, 'light')
    .replace(/\bsasta\b/g, 'cheaper')
    .replace(/\b(?:jaldi|tez)\b/g, 'faster')
    .replace(/\braat ka khana\b/g, 'dinner')
    .replace(/\bdopahar ka khana\b/g, 'lunch')
    .replace(/\bkhana\b/g, 'food')
    .replace(/\b(?:nashta|naashta)\b/g, 'breakfast')
    .replace(/\b(?:mujhe|mere liye|kuch|chahiye|hai|ho|aur|wala|waala)\b/g, ' ')
    .replace(/\bek\b/g, 'one')
    .replace(/\b(teen|chaar|char|paanch|panch|chheh|che|saat|aath|nau|das)(?=\s+(?:mysore|masala|dosa|paneer|chicken|idli|biryani|pav|vada|paratha|chole|samosa|chaat|naan|roti|thali|rice|dal|veg|kadai|butter|aloo|gobi|gulab|rasmalai|kulfi)\b)/g,
      (_, n: string) => ({ teen: 'three', chaar: 'four', char: 'four', paanch: 'five', panch: 'five', chheh: 'six', che: 'six', saat: 'seven', aath: 'eight', nau: 'nine', das: 'ten' }[n] ?? n))
    .replace(/\bdo (?=(?:mysore|masala|dosa|paneer|chicken|idli|biryani|pav|vada|paratha|chole|samosa|chaat|naan|roti|thali|rice|dal|veg|kadai|butter|aloo|gobi|gulab|rasmalai|kulfi)\b)/g, 'two ')
    .replace(/\s+/g, ' ').trim()
}

const spokenOnes: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
}
const spokenTens: Record<string, number> = {
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50,
  sixty: 60, seventy: 70, eighty: 80, ninety: 90,
}

function parseSpokenAmount(phrase: string): number | null {
  const words = phrase.trim().split(/\s+/).filter(w => w !== 'and')
  let total = 0
  let current = 0
  let matched = false
  for (const w of words) {
    if (spokenOnes[w] !== undefined) { current += spokenOnes[w]; matched = true }
    else if (spokenTens[w] !== undefined) { current += spokenTens[w]; matched = true }
    else if (w === 'hundred') { current = (current || 1) * 100; matched = true }
    else if (w === 'thousand') { total += (current || 1) * 1000; current = 0; matched = true }
    else return null
  }
  const value = total + current
  return matched && value > 0 ? value : null
}

function normalizeSpokenBudget(text: string): string {
  const numWord = '(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)'
  const amountExpr = `${numWord}(?:\\s+(?:and\\s+)?${numWord})*`
  // Convert written hundreds/thousands followed by currency or preceded by budget/cap words.
  let out = text.replace(
    new RegExp(`\\b(${amountExpr})\\s+(rupees?|rs\\.?|inr)\\b`, 'g'),
    (full, phrase: string, unit: string) => {
      const value = parseSpokenAmount(phrase)
      return value !== null ? `${value} ${unit}` : full
    }
  )
  out = out.replace(
    new RegExp(`\\b(under|below|less than|at most|no more than|up to|within|max(?:imum)?|budget(?: of)?)\\s+(${amountExpr})\\b(?!\\s*(?:mins?|minutes?|hours?|portions?|plates?|servings?|items?))`, 'g'),
    (full, prefix: string, phrase: string) => {
      if (!/\b(?:hundred|thousand|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\b/.test(phrase)) return full
      const value = parseSpokenAmount(phrase)
      return value !== null ? `${prefix} ${value}` : full
    }
  )
  return out
}

export const negatedAction = /\b(?:dont|do not|never|not)\s+(?:want (?:you )?to |please )?(?:add|buy|order|place|checkout|confirm|cancel)\b|\b(?:order|add|place|cancel)\s+mat\s+(?:karo|karna|kar)\b/

// Deterministic offline request parser. Prices are requested caps only,
// never a source of price truth or a way to relax profile/cart safety limits.
export function readConstraints(input: string) {
  const filters: Filters = {}
  const excluded: string[] = []
  let text = normalizeSpokenBudget(hinglish(clean(input)).replace(/(\d),(?=\d{3}\b)/g, '$1'))

  // A negated instruction is never an invitation to infer an order.
  if (negatedAction.test(text)) {
    throw new Fault('UNCLEAR_REQUEST')
  }
  const explicitOrder = /\b(?:order|add|buy|checkout|get me|give me|bring me|put\b.+\bcart)\b/.test(text)
  const explicitSuggest = /\b(?:suggest|recommend|recommendations?|show|find|browse|list|search|options?|ideas?|whats?|which|any|looking for)\b/.test(text)
  const mode: IntentMode = explicitOrder ? 'order' : explicitSuggest ? 'suggest' : 'order'

  // Extract rating filters before decimal/limit checks (e.g. "rated 4.5+", "4.2 stars", "rating above 4").
  text = text.replace(
    /\b(?:min(?:imum)?\s+)?(?:rated|rating(?:\s+(?:above|over|at least|of))?)\s*(\d(?:\.\d)?)\s*\+?(?:\s*stars?)?|\b(\d(?:\.\d)?)\s*\+?\s*stars?\b/g,
    (_, r1: string | undefined, r2: string | undefined) => {
      const value = Number(r1 ?? r2)
      if (!Number.isFinite(value) || value < 0 || value > 5) throw new Fault('INVALID_LIMIT')
      filters.min_rating = Math.max(filters.min_rating ?? 0, value)
      return ' '
    }
  )

  // Normalize natural hour phrases (including decimal hours like "1.5 hours") before extracting minute caps.
  text = text
    .replace(/\bhalf an? hour\b/g, '30 minutes')
    .replace(/\b(?:an|one)\s+hour\b/g, '60 minutes')
    .replace(/\b(\d+(?:\.\d+)?)\s*hours?\b/g, (_, raw: string) => {
      const mins = Math.round(Number(raw) * 60)
      if (!Number.isFinite(mins) || mins <= 0 || mins > 1440) throw new Fault('INVALID_LIMIT')
      return `${mins} minutes`
    })

  // Extract delivery time caps ("under"/"below" are inclusive <= N to match official intent expectations; "less than" is strict).
  text = text.replace(
    /\b(under|below|less than|in|within|at most|by|up to)?\s*(\d+)\s*(?:mins?|minutes?)\b/g,
    (_, prefix: string | undefined, raw: string) => {
      const mins = Number(raw) - (prefix === 'less than' ? 1 : 0)
      if (mins <= 0 || mins > 1440) throw new Fault('INVALID_LIMIT')
      filters.max_eta_minutes = Math.min(filters.max_eta_minutes ?? Infinity, mins)
      return ' '
    }
  )

  // Allow natural "within my budget" / "on a budget" without failing strict limit checks.
  text = text.replace(/\b(?:(?:within|in) my budget|on a(?: tight)? budget)\b/g, ' ')

  // Strip delivery-inclusive qualifiers before extracting price caps or query words.
  text = text.replace(/\b(?:including|incl\.?|with)\s+delivery\b|\ball[- ]in\b/g, ' ')

  // Extract explicit price ranges ("between 200 and 300" -> upper cap 300).
  text = text.replace(
    /\bbetween\s*(?:\u20b9|rs\.?|inr)?\s*(\d+(?:\.\d{1,2})?)\s*(?:rupees?|rs\.?|inr)?\s*(?:and|to|-)\s*(?:\u20b9|rs\.?|inr)?\s*(\d+(?:\.\d{1,2})?)\b(?:\s*(?:rupees?|rs\.?|inr))?/g,
    (_, lowRaw: string, highRaw: string) => {
      const low = paise(Number(lowRaw))
      const high = paise(Number(highRaw))
      if (high <= 0 || high < low) throw new Fault('INVALID_LIMIT')
      filters.max_price_inr = Math.min(filters.max_price_inr ?? Infinity, high / 100)
      return ' '
    }
  )

  // In "for 2" or "for 25 people" a bare number denotes portions, not rupees. Explicit currency
  // ("for ₹2" or "for 2 rupees") still denotes an all-in price limit.
  // Extract price caps ("under"/"below" are inclusive <= N; "less than" is strict < N).
  text = text.replace(
    /(?:(under|below|less than|at most|no more than|up to|within|max(?:imum)?|budget(?: of)?|for(?!\s+(?:(?:[0-9]|1\d|20)\b|\d+\s*(?:people|persons?|portions?|servings?|guests?|friends?)\b)(?!\s*(?:rupees?|rs\.?|inr)\b))|around|about)\s*(?:\u20b9|rs\.?|inr)?|\u20b9|rs\.?|inr)\s*(\d+(?:\.\d{1,2})?)\b(?:\s*(?:rupees?|rs\.?|inr))?|\b(\d+(?:\.\d{1,2})?)\s*(?:rupees?|rs\.?|inr)\b/g,
    (_, prefix: string | undefined, raw: string | undefined, trailingRaw: string | undefined) => {
      const value = raw ?? trailingRaw!
      const amount = paise(Number(value)) - (prefix === 'less than' ? 1 : 0)
      if (amount <= 0) throw new Fault('INVALID_LIMIT')
      filters.max_price_inr = Math.min(filters.max_price_inr ?? Infinity, amount / 100)
      return ' '
    }
  )

  if (/\u20b9|\b(?:budget|rupees?|inr|minutes?|mins?|under|below|hours?)\b|\d+\.\d+/.test(text)) {
    throw new Fault('INVALID_LIMIT')
  }

  // Strip benign everyday phrases containing "no"/"free" before strict allergen parsing.
  text = text.replace(/\b(?:no hurry|no rush|no worries|no problem|no preference|no allerg(?:y|ies)|without allerg(?:y|ies)|free delivery)\b/g, ' ')

  // Recognize "without/no onion (and garlic)" as Jain dietary preference rather than an unknown allergen.
  if (/\b(?:no|without|avoid)\s+(?:onion(?:\s+(?:and|or)\s+garlic)?|garlic(?:\s+(?:and|or)\s+onion)?)\b/.test(text)) {
    filters.diet = 'jain'
    text = text.replace(/\b(?:no|without|avoid)\s+(?:onion(?:\s+(?:and|or)\s+garlic)?|garlic(?:\s+(?:and|or)\s+onion)?)\b/g, ' ')
  }

  // Parse spice negation & medium spice BEFORE positive "spicy" so "medium spicy" -> medium and "mildly spicy" -> mild.
  const negatedSpice = /\b(?:dont want(?: anything)?|do not want(?: anything)?|nothing|not(?: too| very)?|avoid|no)\s+(?:too\s+|very\s+)?(?:spicy|hot)\b|\b(?:less spicy|not spicy|mildly\s+spicy|mild|milder)\b/
  const mediumSpice = /\b(?:medium|moderate(?:ly)?)\s+(?:spicy|spice|hot)\b|\bmedium\b/
  if (negatedSpice.test(text)) {
    filters.spice = 'mild'
    text = text.replace(negatedSpice, ' ')
  } else if (mediumSpice.test(text)) {
    filters.spice = 'medium'
    text = text.replace(mediumSpice, ' ')
  } else if (/\b(?:hot|spicy|spicier)\b/.test(text)) {
    filters.spice = 'hot'
  }
  text = text.replace(/\b(?:less spicy|not spicy|mildly\s+spicy|mildly|moderately|spicy|mild|milder|hot|spicier|medium|very|extra)\b/g, ' ')

  // "No peanuts, milk and soy" is one exclusion list. Don't interpret a
  // trailing recognized allergen as the dish to order.
  text = text.replace(/\b(no|avoid|without|allergic to|exclude)\s+([^.!?;]+)/g, (phrase: string) =>
    phrase.replace(/,\s*(?:and\s+|or\s+)?((?:tree[ _-]|ground )?[a-z]+)(?=\s*(?:[,.;!?]|$|\b(?:and|or|i am|im|that|for|please|but|under|below)\b))/g, (part, term: string) => {
      try { normalizeAllergens([term]); return ' and ' + term }
      catch { return part }
    }))
  // Parse explicit allergen exclusions. Unknown allergy terms still fail closed.
  text = text.replace(/\b((?:tree[ _]|ground )?[a-z]+)[ -]free\b/g, (_, name: string) => {
    excluded.push(name)
    return ' '
  })
  text = text.replace(
    /\b(?:no|avoid|without|allergic to|exclude)\s+([^,.!?;]+?)(?=\s+(?:i am|im|that|for|please|and i|but|under|below|and (?:quick|fast|spicy|mild|add|order|get))\b|[,.;!?]|$)/g,
    (_, group: string) => {
      excluded.push(...group.trim().split(/\s+(?:or|and)\s+(?:(?:no|without|avoid|exclude)\s+)?/))
      return ' '
    }
  )
  if (excluded.length) filters.exclude_allergens = normalizeAllergens(excluded)
  if (/\b(?:allerg\w*|without|avoid|exclude|free|no|vegan|except|intolerant)\b/.test(text)) {
    throw new Fault('UNKNOWN_ALLERGEN')
  }

  const dietText = text
    .replace(/\bnon[ -]?veg(?:etarian)?\b/g, '')
    .replace(/\bveg (?=(?:manchurian|hakka noodles|dum biryani|thali)\b)/g, '')
  if (/\bjain\b/.test(text) || filters.diet === 'jain') filters.diet = 'jain'
  else if (/\b(?:veg|vegetarian)\b/.test(dietText)) {
    filters.diet = 'veg'
  } else if (/\beggetarian\b/.test(text)) filters.diet = 'eggetarian'

  return {text,filters,mode}
}

export function readRequest(input: string): Request {
  let {text,filters,mode} = readConstraints(input)
  let quantity: number | undefined
  text = text.replace(/\bfor\s+(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|\d+)\b(?:\s+(?:people|persons?|portions?|servings?|guests?|friends?))?/g, (_, raw: string) => {
    if (quantity !== undefined) throw new Fault('UNCLEAR_REQUEST')
    quantity = count(raw)
    return ' '
  })

  let restaurant: string | undefined
  const from = /\bfrom\s+([a-z0-9 &'-]+?)(?=,|\bwhatever\b|\bplease\b|$)/.exec(text)
  if (from) {
    // A trailing Hinglish verb ("from Chaat Hub 1 order kar do") is
    // normalized to "order" and belongs to the command, not the branch.
    restaurant = from[1].trim().replace(/\s+order$/, '')
    text = text.replace(from[0], ' ')
  }

  let meal: MealKind | undefined
  if (/\blight\b/.test(text) && /\b(?:lunch|dinner|breakfast|meal)\b/.test(text)) meal = 'light_meal'
  else if (/\bdinner\b/.test(text)) meal = 'dinner'
  else if (/\blunch\b/.test(text)) meal = 'lunch'
  else if (/\bbreakfast\b/.test(text)) meal = 'breakfast'
  else if (/\bsnacks?\b/.test(text)) meal = 'snack'

  text = text
    .replace(/\b(?:plates?|bowls?|servings?|portions?)\s+of\b/g, ' ')
    .replace(/\bnon[ -]?veg(?:etarian)?\b|\b(?:eggetarian|vegetarian|jain|veg)\b/g, ' ')
    .replace(
      /\b(?:hey|hi|hello|can|could|would|should|you|please|i|im|am|id|dont|do|not|like|want|love|order|give|get|me|some|an|a|the|add|find|show|suggest|recommend|recommendations?|browse|list|search|options?|ideas?|restaurants?|dish(?:es)?|items?|plates?|whats?|what|which|is|are|have|available|looking|good|any|something|anything|nothing|hungry|surprise|that|arrives?|delivered|delivery|in|for|with|of|quick|fast|tasty|delicious|fresh|yummy|craving|now|right|today|only|diet|strictly|strict|food|eat|my|to|cart|and|whatever|they|office|light|nice|lunch|dinner|breakfast|meal|snacks?)\b/g,
      ' '
    )
    .replace(/[,!?;]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  const qty = /^(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|\d+)x?\b\s*/.exec(text)
  if (qty) {
    const parsedQty = count(qty[1])
    if (quantity !== undefined && quantity !== parsedQty) throw new Fault('UNCLEAR_REQUEST')
    quantity = parsedQty
    text = text.slice(qty[0].length)
  }

  // Drop unresolved deictic references ("two of those") so Genie asks for clarification instead of searching "of those".
  if (/^(?:of\s+)?(?:those|these|them|that\s+one|this\s+one)$/.test(text.trim())) {
    text = ''
  }

  text = text.replace(/\bbiryanis\b/g, 'biryani').replace(/\bdosas\b/g, 'dosa').trim()
  if (/^(?:desserts?|sweets?|mithai|meetha)$/.test(text)) filters.cuisine = 'Desserts'
  else if (['chinese', 'north indian', 'south indian', 'street food', 'healthy'].includes(text)) {
    filters.cuisine = text === 'healthy' ? 'Healthy' : text
  } else if (text) {
    const prefix = /^(south indian|north indian|street food|chinese|healthy|desserts?)\s+(.+)$/.exec(text)
    if (prefix) {
      filters.cuisine = prefix[1] === 'healthy' ? 'Healthy' : prefix[1].startsWith('dessert') ? 'Desserts' : prefix[1]
      text = prefix[2].trim()
    }
    if (text.length > 100 || /[^a-z0-9 &'()-]/.test(text)) throw new Fault('UNCLEAR_REQUEST')
    filters.query = text
  }
  if (restaurant && (restaurant.length > 90 || /[^a-z0-9 &'()-]/.test(restaurant))) {
    throw new Fault('UNCLEAR_REQUEST')
  }

  return { filters, quantity, restaurant, meal, mode }
}

// Offline deterministic planner entry point (emits zero-cost telemetry).
export async function plan(text: string, emit: Emit) {
  const started = performance.now()
  try {
    return readRequest(text)
  } finally {
    emit({
      type: 'usage',
      provider: 'offline',
      model: 'rules-v1',
      llm_calls: 0,
      input_tokens: 0,
      output_tokens: 0,
      cached_tokens: 0,
      cost_usd: 0,
      ms: Math.round(performance.now() - started),
    })
  }
}
