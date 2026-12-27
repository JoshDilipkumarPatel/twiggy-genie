import { hasDevanagari, transliterateDevanagari } from './devanagari.ts'

// Only complete commands can edit a cart. Consent is checked on the original input.
const quantities: Record<string,string> = {
  ek:'one', do:'two', teen:'three', chaar:'four', char:'four', paanch:'five', panch:'five',
  chheh:'six', che:'six', saat:'seven', aath:'eight', nau:'nine', das:'ten',
}
const ordinals: Record<string,string> = {
  pehla:'1', pahla:'1', doosra:'2', dusra:'2', teesra:'3', tisra:'3',
  chautha:'4', paanchva:'5', panchva:'5', chhatha:'6',
}
export function commandFor(raw:string) {
  const text = transliterateDevanagari(raw).toLowerCase().replace(/[.!?]+$/, '').replace(/\s+/g, ' ').trim()
  if (/^(?:rehne do|mat karo|chhodo)$/.test(text)) return 'nahi'
  if (/^(?:please )?(?:can you |could you )?(?:double it|make it double)(?: please)?$/.test(text) || /^(?:isko )?double kar do$/.test(text)) return 'double it'
  if (/^(?:please )?(?:add one more|one more)(?: please)?$/.test(text) || /^ek aur(?: add karo| daal do| lao)?$/.test(text)) return 'add one more'
  if (/^(?:please )?(?:can you |could you )?(?:make (?:that|it)|change (?:that|it) to) (?:one|two|three|four|five|six|seven|eight|nine|ten|\d+)(?: instead| please)?$/.test(text)) {
    return text.replace(/^.* (one|two|three|four|five|six|seven|eight|nine|ten|\d+)(?: instead| please)?$/, 'make it $1')
  }
  if (/^(?:show me my cart|what is in my cart|review my basket|cart mein kya hai)$/.test(text)) return 'review cart'
  if (/^(?:where are my orders|track (?:my )?(?:orders|deliveries)|where is my food)$/.test(text)) return 'track order'
  if (/^(?:kitne paise(?: hue)?|kitna hua(?: hue)?|bill kitna hai|total kitna hai)$/.test(text)) return 'kitna hua'
  const qty = /^(?:haan,? (?:lekin|par) )?(?:isko )?(ek|do|teen|chaar|char|paanch|panch|chheh|che|saat|aath|nau|das|\d+) kar do$/.exec(text)
  if (qty) return 'make it ' + (quantities[qty[1]] ?? qty[1])
  const option = /^option ([1-6]) (?:add karo|le lo|kar do)$/.exec(text)
  if (option) return 'add option ' + option[1]
  const hindiOrd = /^(pehla|pahla|doosra|dusra|teesra|tisra|chautha|paanchva|panchva|chhatha)(?: (?:option|wala))?(?: (?:add karo|le lo|kar do|add))?$/.exec(text)
  if (hindiOrd) return 'add option ' + ordinals[hindiOrd[1]]
  const swapJagah = /^(?:please )?(.+?) ki jagah (.+?)(?: (?:de do|lao|kar do|order karo|mangwa do))?$/.exec(text)
  if (swapJagah) return 'swap ' + swapJagah[1] + ' for ' + swapJagah[2]
  const swapBadal = /^(?:please )?(.+?) ko (.+?) se badal do$/.exec(text)
  if (swapBadal) return 'swap ' + swapBadal[1] + ' for ' + swapBadal[2]
  const removeHindi = /^(?:please )?(.+?) (?:hata do|nikal do)$/.exec(text)
  if (removeHindi) return 'remove ' + removeHindi[1]
  if (/^(?:mera )?usual (?:order kar do|order karo|mangwa do|mangao|lao)$/.test(text)) return 'order my usual'
  if (/^(?:mera )?cart dikhao$/.test(text)) return 'review cart'
  if (/^(?:mera )?order (?:kahan hai|track karo)$/.test(text)) return 'track order'
  if (/^(?:mera )?order cancel (?:karo|kar do)$/.test(text)) return 'cancel order'
  if (/^cart (?:khali|khaali|clear) (?:karo|kar do)$/.test(text)) return 'clear cart'
  return text
}

export function usesHinglish(text:string) {
  return hasDevanagari(text) || /\b(?:kuch|bhi|dusre|doosra|pehla|teesra|alag|mujhe|mera|dikhao|batao|sujhao|karo|kar do|haan|nahi|nahin|chahiye|teekha|tikha|ke andar|bina|moongfali|doodh|kaju|badam|gehun|pyaz|lehsun|shakahari|sau|hazaar|hajar|rupaye|kahan hai|namaste|shukriya|kitna|kitne|lao|mangao|mangwa|meetha|mithai|nashta|khana|halka|sasta|jaldi|mausam|barish|garmi|thandi|rehne do|mat karo|badal do|hata do|ki jagah)\b/i.test(text)
}

const replies = new Map([
  ['Which dish would you like to change the quantity of?', 'Kis dish ki quantity badalni hai?'],
  ['What would you prefer: a cuisine, a dish, a budget, or delivery time?', 'Kya pasand hai, koi dish, cuisine, budget ya delivery time?'],
  ['What dish, cuisine, or dietary preference do you have in mind?', 'Aapko kaunsi dish ya cuisine pasand hai?'],
  ['Which dish or cuisine should I look for?', 'Kaunsi dish ya cuisine dhoondhun?'],
  ['Which cart item should I replace?', 'Cart mein kaunsi dish badalni hai?'],
  ['Which cart item should I remove?', 'Cart mein se kaunsi dish hatani hai?'],
  ['Your cart is already empty.', 'Aapka cart pehle se khaali hai.'],
  ['I left your cart and orders unchanged. What would you like to do next?', 'Theek hai, cart aur orders waise hi hain. Aage kya karna hai?'],
  ['Which order would you like to track?', 'Kaunsa order track karna hai?'],
  ['Which order do you want to cancel?', 'Kaunsa order cancel karna hai?'],
  ['Confirm cancellation of this order?', 'Ye order cancel karna hai? Confirm karne ke liye “haan” boliye.'],
  ['Order cancelled.', 'Order cancel ho gaya.'],
  ['Cancellation declined. Your order is unchanged.', 'Theek hai, order cancel nahi hua.'],
  ['Declined. No order was placed.', 'Theek hai, order place nahi hua.'],
  ['No matching review is active. Ask me to review your cart.', 'Abhi valid review nahi hai. “Cart dikhao” likhiye.'],
  ['This review expired or changed. Ask for a fresh review.', 'Review expire ho gaya ya cart badal gaya. “Cart dikhao” likhiye.'],
  ['Your cart is now empty. What would you like to order?', 'Cart khaali hai. Kya order karna hai?'],
  ['That exceeds your budget including delivery. Would you like a smaller quantity or a cheaper option?', 'Delivery mila kar budget se zyada ho raha hai. Quantity kam karein ya sasta option dekhein?'],
  ['That dish contains an allergen you must avoid.', 'Is dish mein aapka allergen hai. Ise add nahi kar sakte.'],
  ['That dish conflicts with your diet.', 'Ye dish aapki diet mein fit nahi hoti.'],
])

// Never translate or parse catalog fields, IDs, prices or safety constraints.
export function replyInHinglish(answer:string) {
  if (answer.startsWith('Here are eligible options (')) {
    const lines = answer.split('\n')
    const heading = lines[0].includes('nothing added') ? 'Abhi cart mein kuch add nahi hua.' : 'Aapka cart nahi badla.'
    return [heading + ' Ye options hain', ...lines.slice(1,-1), 'Review ke liye option chuniye, jaise “option 1 add karo”.'].join('\n')
  }
  if (answer.startsWith('Order placed: ')) {
    return answer.replace('Order placed: ', 'Order place ho gaya! ').replace(/Track it live\.$/, 'Live status dekh sakte hain.')
  }
  if (answer.startsWith('Removed ')) {
    return answer.replace(/^Removed /, '').replace(/\. Your cart is now empty\.$/, ' hata diya gaya. Ab aapka cart khaali hai.')
  }
  if (answer.startsWith('Your order is ')) return answer.replace('Your order is ', 'Aapka order abhi ').slice(0,-1) + ' hai.'
  return replies.get(answer) ?? answer
}
