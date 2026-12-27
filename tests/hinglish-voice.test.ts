import assert from 'node:assert/strict'
import { test } from 'node:test'
import { textConsent } from '../src/genie/consent.ts'
import { hasDevanagari, transliterateDevanagari } from '../src/shared/devanagari.ts'
import { commandFor, replyInHinglish, usesHinglish } from '../src/shared/hinglish.ts'
import { parseList } from '../src/genie/meal-list.ts'
import { readRequest } from '../src/genie/planner.ts'

test('Devanagari discovery, spice, Jain, budget, ETA, and allergen parsing stay strict', () => {
  assert.equal(hasDevanagari('३०० रुपये के अंदर तीखा वेज'), true)
  const spicy = readRequest('₹300 के अंदर कुछ तीखा वेज दिखाओ, बिना मूंगफली के, 30 मिनट में')
  assert.deepEqual(spicy.filters, {
    max_price_inr: 300,
    max_eta_minutes: 30,
    spice: 'hot',
    diet: 'veg',
    exclude_allergens: ['peanut'],
  })
  assert.equal(spicy.mode, 'suggest')

  const jain = readRequest('बिना प्याज लहसुन डिनर दिखाओ')
  assert.equal(jain.filters.diet, 'jain')
  assert.equal(jain.mode, 'suggest')

  // Unknown Hindi allergen must still fail closed.
  assert.throws(() => readRequest('बिना एवोकाडो के डिनर'), /UNKNOWN_ALLERGEN/)
})

test('Devanagari multi-dish lists and Hindi spoken budgets/durations parse cleanly', () => {
  const list = parseList('२ पाव भाजी और ३ मसाला डोसा')
  assert.ok(list)
  assert.deepEqual(list.lines.map(l => [l.dish, l.quantity]), [['pav bhaji', 2], ['masala dosa', 3]])

  assert.equal(readRequest('पाँच सौ रुपये के अंदर वेज खाना दिखाओ').filters.max_price_inr, 500)
  assert.equal(readRequest('do sau rupaye ke andar dosa dikhao').filters.max_price_inr, 200)
  assert.equal(readRequest('aadha ghanta mein pav bhaji').filters.max_eta_minutes, 30)
  assert.equal(readRequest('tees minute mein biryani').filters.max_eta_minutes, 30)
  assert.equal(readRequest('bina kaju aur badam dosa').filters.exclude_allergens?.includes('tree_nut'), true)
  assert.equal(readRequest('kaju aur badam ke bina dosa').filters.exclude_allergens?.includes('tree_nut'), true)
  assert.equal(readRequest('bina gehun dosa').filters.exclude_allergens?.includes('wheat'), true)
  assert.equal(transliterateDevanagari('Hello world'), 'Hello world')
})

test('Devanagari consent strictly binds to action kind and rejects questions or edits', () => {
  assert.equal(textConsent('हाँ ऑर्डर प्लेस करो', 'place'), 'approve')
  assert.equal(textConsent('हाँ ऑर्डर कन्फर्म करो', 'place'), 'approve')
  assert.equal(textConsent('हाँ ऑर्डर कैंसल करो', 'cancel'), 'approve')
  assert.equal(textConsent('हाँ दोबारा कन्फर्म करो', 'second'), 'approve')
  assert.equal(textConsent('हाँ?', 'place'), 'mismatch')
  assert.equal(textConsent('हाँ ऑर्डर कैंसल करो', 'place'), 'mismatch')
  assert.equal(textConsent('हाँ, लेकिन दो कर दो', 'place'), 'none')
})

test('Hindi ordinals, swaps, declines, and Hinglish replies map safely', () => {
  assert.equal(commandFor('पहला ऑप्शन ऐड करो'), 'add option 1')
  assert.equal(commandFor('दूसरा वाला ले लो'), 'add option 2')
  assert.equal(commandFor('पनीर की जगह कुछ कम तीखा'), 'swap paneer for kuch kam teekha')
  assert.equal(commandFor('डबल कर दो'), 'double it')
  assert.equal(commandFor('एक और ऐड करो'), 'add one more')
  assert.equal(commandFor('कितने पैसे हुए'), 'kitna hua')
  assert.equal(commandFor('रहने दो'), 'nahi')
  assert.equal(usesHinglish('पहला ऑप्शन'), true)
  assert.equal(replyInHinglish('Your cart is already empty.'), 'Aapka cart pehle se khaali hai.')
  assert.equal(replyInHinglish('Removed Pav Bhaji. Your cart is now empty.'), 'Pav Bhaji hata diya gaya. Ab aapka cart khaali hai.')
})
