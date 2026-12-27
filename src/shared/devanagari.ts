// Browser-safe Devanagari -> Romanized Hinglish normalizer.
// Zero Node dependencies so both server parsing and browser voice chat share one dictionary.

const DEVANAGARI_RE = /[\u0900-\u097F]/

export function hasDevanagari(text: string): boolean {
  return DEVANAGARI_RE.test(text)
}

const DEVANAGARI_DIGITS: Record<string, string> = {
  '०': '0', '१': '1', '२': '2', '३': '3', '४': '4',
  '५': '5', '६': '6', '७': '7', '८': '8', '९': '9',
}

// Ordered multi-word phrases first, then single words.
// Exact replacements run only on Devanagari runs so Latin/English text is never modified.
const PHRASES: Array<[string, string]> = [
  ['मैसूर मसाला डोसा', 'mysore masala dosa'],
  ['दोपहर का खाना', 'lunch'],
  ['रात का खाना', 'dinner'],
  ['मसाला डोसा', 'masala dosa'],
  ['साउथ इंडियन', 'south indian'],
  ['नॉर्थ इंडियन', 'north indian'],
  ['स्ट्रीट फूड', 'street food'],
  ['फ्राइड राइस', 'fried rice'],
  ['गुलाब जामुन', 'gulab jamun'],
  ['आलू पराठा', 'aloo paratha'],
  ['छोले भटूरे', 'chole bhature'],
  ['पाव भाजी', 'pav bhaji'],
  ['वड़ा पाव', 'vada pav'],
  ['वडा पाव', 'vada pav'],
  ['पानी पूरी', 'pani puri'],
  ['ग्रुप लिंक', 'group link'],
  ['कितना हुआ', 'kitna hua'],
  ['कितने पैसे हुए', 'kitna hua'],
  ['कितने पैसे', 'kitna hua'],
  ['कम तीखा', 'kam teekha'],
  ['हल्का तीखा', 'kam teekha'],
  ['नॉन वेज', 'nonveg'],
  ['नॉन-वेज', 'nonveg'],
  ['ड्राई फ्रूट', 'tree_nut'],
  ['के अंदर', 'ke andar'],
  ['के बिना', 'ke bina'],
  ['की जगह', 'ki jagah'],
  ['से कम', 'se kam'],
  ['कहाँ है', 'kahan hai'],
  ['कहां है', 'kahan hai'],
  ['रहने दो', 'rehne do'],
  ['बंद करो', 'band karo'],
  ['कर दो', 'kar do'],
  ['मंगवा दो', 'mangwa do'],
  ['दे दो', 'de do'],
  ['हटा दो', 'hata do'],
  ['निकाल दो', 'hata do'],
  ['बदल दो', 'badal do'],
  ['बना दो', 'banao'],
  ['बनाओ', 'banao'],
]

const WORDS: Array<[string, string]> = [
  ['नॉनवेज', 'nonveg'], ['एगेटेरियन', 'eggetarian'], ['शाकाहारी', 'veg'], ['वेज', 'veg'], ['जैन', 'jain'],
  ['हाँ', 'haan'], ['हां', 'haan'], ['जी', 'ji'], ['नहीं', 'nahi'], ['नही', 'nahi'],
  ['मत', 'mat'], ['छोड़ो', 'chhodo'],
  ['कन्फ़र्म', 'confirm'], ['कन्फर्म', 'confirm'], ['कनफर्म', 'confirm'],
  ['दोबारा', 'dobara'], ['दुबारा', 'dobara'],
  ['ऑर्डर', 'order'], ['आर्डर', 'order'], ['प्लेस', 'place'],
  ['कैंसल', 'cancel'], ['केंसल', 'cancel'], ['रद्द', 'cancel'],
  ['करो', 'karo'], ['कॉल', 'call'], ['रुकिए', 'ruko'], ['रुको', 'ruko'],
  ['कार्ट', 'cart'], ['दिखाइए', 'dikhao'], ['दिखाओ', 'dikhao'],
  ['बताइए', 'batao'], ['बताओ', 'batao'], ['सुझाओ', 'sujhao'],
  ['मंगवाओ', 'mangwa do'], ['मंगाओ', 'mangwa do'], ['लाओ', 'lao'],
  ['ऐड', 'add'], ['जोड़ो', 'add'], ['हटाओ', 'hata do'], ['बदलो', 'badal do'],
  ['खाली', 'khali'], ['ट्रैक', 'track'], ['ऑप्शन', 'option'],
  ['मेरा', 'mera'], ['मेरी', 'mera'], ['मुझे', 'mujhe'],
  ['कृपया', 'please'], ['धन्यवाद', 'shukriya'], ['शुक्रिया', 'shukriya'], ['नमस्ते', 'namaste'],
  ['और', 'aur'], ['या', 'or'], ['से', 'se'], ['में', 'mein'],
  ['बिना', 'bina'], ['बग़ैर', 'bagair'], ['बगैर', 'bagair'], ['तक', 'tak'],
  ['रुपये', 'rupees'], ['रुपए', 'rupees'], ['रूपये', 'rupees'], ['रुपया', 'rupees'],
  ['मिनट', 'minutes'], ['घंटा', 'ghanta'], ['घंटे', 'ghanta'],
  ['आधा', 'aadha'], ['आधे', 'aadha'],
  ['मौसम', 'mausam'], ['बारिश', 'barish'], ['गर्मी', 'garmi'], ['ठंडी', 'thandi'], ['ठंड', 'thandi'],
  ['लेकिन', 'lekin'], ['पर', 'par'], ['इसको', 'isko'], ['कुछ', 'kuch'],
  ['चाहिए', 'chahiye'], ['डबल', 'double'], ['वाला', 'wala'],
  // Numbers & ordinals
  ['पैंतालीस', '45'], ['चालीस', '40'], ['पच्चीस', '25'], ['पंद्रह', '15'],
  ['पचास', '50'], ['साठ', '60'], ['बीस', '20'], ['तीस', '30'],
  ['पाँचवा', 'paanchva'], ['पांचवा', 'paanchva'], ['पाँच', 'paanch'], ['पांच', 'paanch'],
  ['पहला', 'pehla'], ['दूसरा', 'doosra'], ['तीसरा', 'teesra'], ['चौथा', 'chautha'], ['छठा', 'chhatha'],
  ['एक', 'ek'], ['दो', 'do'], ['तीन', 'teen'], ['चार', 'chaar'],
  ['छह', 'chheh'], ['छः', 'chheh'], ['सात', 'saat'], ['आठ', 'aath'], ['नौ', 'nau'], ['दस', 'das'],
  ['हज़ार', 'hazaar'], ['हजार', 'hazaar'], ['सौ', 'sau'], ['डेढ़', 'dedh'], ['ढाई', 'dhai'],
  // Spice, taste & allergens
  ['माइल्ड', 'kam teekha'], ['स्पाइसी', 'teekha'], ['चटपटा', 'teekha'], ['तीखा', 'teekha'], ['तिखा', 'teekha'],
  ['मिठाई', 'meetha'], ['मीठा', 'meetha'], ['हल्का', 'halka'], ['सस्ता', 'sasta'], ['जल्दी', 'jaldi'],
  ['मूंगफली', 'moongfali'], ['मूँगफली', 'moongfali'],
  ['दूध', 'doodh'], ['डेयरी', 'dairy'], ['दही', 'dahi'], ['पनीर', 'paneer'], ['मक्खन', 'makkhan'], ['घी', 'ghee'], ['खोया', 'khoya'],
  ['गेहूँ', 'wheat'], ['गेहूं', 'wheat'], ['आटा', 'wheat'], ['मैदा', 'maida'], ['ग्लूटेन', 'gluten'],
  ['प्लेट', 'plate'],
  ['अंडे', 'anda'], ['अंडा', 'anda'],
  ['काजू', 'cashew'], ['बादाम', 'almond'], ['पिस्ता', 'pistachio'], ['अखरोट', 'walnut'], ['मेवे', 'tree_nut'],
  ['झींगा', 'shellfish'], ['प्रॉन', 'shellfish'], ['मछली', 'fish'],
  ['सोया', 'soy'], ['तिल', 'sesame'],
  ['प्याज़', 'pyaz'], ['प्याज', 'pyaz'], ['लहसुन', 'lehsun'],
  ['नाश्ता', 'nashta'], ['लंच', 'lunch'], ['डिनर', 'dinner'], ['खाना', 'khana'], ['हेल्दी', 'healthy'],
  // Dishes & cuisines
  ['डोसा', 'dosa'], ['दोसा', 'dosa'], ['इडली', 'idli'], ['बिरयानी', 'biryani'],
  ['चिकन', 'chicken'], ['कड़ाही', 'kadai'], ['कढ़ाई', 'kadai'], ['कड़ाई', 'kadai'],
  ['परांठा', 'paratha'], ['पराठा', 'paratha'], ['समोसा', 'samosa'], ['चाट', 'chaat'], ['भेल', 'bhel'],
  ['मंचूरियन', 'manchurian'], ['नूडल्स', 'noodles'], ['हक्का', 'hakka'],
  ['राइस', 'rice'], ['चावल', 'rice'], ['दाल', 'dal'], ['थाली', 'thali'], ['नान', 'naan'], ['रोटी', 'roti'],
  ['करी', 'curry'], ['टिक्का', 'tikka'], ['बटर', 'butter'], ['चीज़', 'cheese'], ['चीज', 'cheese'],
  ['रसमलाई', 'rasmalai'], ['कुल्फ़ी', 'kulfi'], ['कुल्फी', 'kulfi'],
  ['खिचड़ी', 'khichdi'], ['उपमा', 'upma'], ['पोहा', 'poha'], ['सलाद', 'salad'], ['सूप', 'soup'],
  ['चाइनीज़', 'chinese'], ['चाइनीज', 'chinese'], ['सीफ़ूड', 'seafood'], ['सीफूड', 'seafood'],
  ['डेज़र्ट', 'dessert'], ['डेजर्ट', 'dessert'],
]

const VOWELS: Record<string, string> = {
  'अ': 'a', 'आ': 'aa', 'इ': 'i', 'ई': 'ee', 'उ': 'u', 'ऊ': 'oo', 'ऋ': 'ri',
  'ए': 'e', 'ऐ': 'ai', 'ओ': 'o', 'औ': 'au', 'ऑ': 'o', 'ऍ': 'e',
}
const MATRAS: Record<string, string> = {
  'ा': 'a', 'ि': 'i', 'ी': 'ee', 'ु': 'u', 'ू': 'oo', 'ृ': 'ri',
  'े': 'e', 'ै': 'ai', 'ो': 'o', 'ौ': 'au', 'ॉ': 'o', 'ॅ': 'e',
}
const CONSONANTS: Record<string, string> = {
  'क': 'k', 'ख': 'kh', 'ग': 'g', 'घ': 'gh', 'ङ': 'n',
  'च': 'ch', 'छ': 'chh', 'ज': 'j', 'झ': 'jh', 'ञ': 'n',
  'ट': 't', 'ठ': 'th', 'ड': 'd', 'ढ': 'dh', 'ण': 'n',
  'त': 't', 'थ': 'th', 'द': 'd', 'ध': 'dh', 'न': 'n',
  'प': 'p', 'फ': 'ph', 'ब': 'b', 'भ': 'bh', 'म': 'm',
  'य': 'y', 'र': 'r', 'ल': 'l', 'व': 'v', 'श': 'sh', 'ष': 'sh', 'स': 's', 'ह': 'h',
  'ळ': 'l', 'क़': 'q', 'ख़': 'kh', 'ग़': 'gh', 'ज़': 'z', 'ड़': 'd', 'ढ़': 'dh', 'फ़': 'f',
}

function phoneticWord(word: string): string {
  const chars = [...word]
  let out = ''
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]
    const next = chars[i + 1]
    if (ch === '़' || ch === '्') continue
    if (next === '़' && CONSONANTS[ch + next]) {
      const base = CONSONANTS[ch + next]
      const after = chars[i + 2]
      if (after === '्') { out += base; i += 2; continue }
      if (after && MATRAS[after]) { out += base + MATRAS[after]; i += 2; continue }
      out += i + 2 < chars.length ? base + 'a' : base
      i++
      continue
    }
    if (ch === 'ं' || ch === 'ँ') { out += 'n'; continue }
    if (ch === 'ः') { out += 'h'; continue }
    if (VOWELS[ch]) { out += VOWELS[ch]; continue }
    if (CONSONANTS[ch]) {
      const base = CONSONANTS[ch]
      if (next === '्') { out += base; i++; continue }
      if (next && MATRAS[next]) { out += base + MATRAS[next]; i++; continue }
      out += i + 1 < chars.length ? base + 'a' : base
      continue
    }
    if (MATRAS[ch]) { out += MATRAS[ch]; continue }
    out += ch
  }
  return out
}

const PHRASE_BOUNDARY = (term: string) =>
  new RegExp(`(?<![\\u0900-\\u097F])${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\u0900-\\u097F])`, 'g')

const COMPILED_PHRASES = PHRASES.map(([src, dst]) => [PHRASE_BOUNDARY(src), dst] as const)
const COMPILED_WORDS = WORDS.map(([src, dst]) => [PHRASE_BOUNDARY(src), dst] as const)

export function transliterateDevanagari(input: string): string {
  if (!hasDevanagari(input)) return input
  let out = input.normalize('NFKC')
    .replace(/[०-९]/g, d => DEVANAGARI_DIGITS[d] ?? d)
    .replace(/[।॥]/g, '.')
  for (const [pattern, replacement] of COMPILED_PHRASES) {
    out = out.replace(pattern, replacement)
  }
  for (const [pattern, replacement] of COMPILED_WORDS) {
    out = out.replace(pattern, replacement)
  }
  if (hasDevanagari(out)) {
    out = out.replace(/[\u0900-\u097F]+/g, word => phoneticWord(word))
  }
  return out.replace(/\s+/g, ' ').trim()
}
