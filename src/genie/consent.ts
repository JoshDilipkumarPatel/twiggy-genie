import { transliterateDevanagari } from '../shared/devanagari.ts'
import type { Pending } from './state.ts'

const general = new Set(['yes', 'yes please', 'confirm', 'proceed', 'go ahead', 'haan', 'haan ji'])
const specific = new Map<string, Pending['kind']>([
  ['confirm order', 'place'], ['yes confirm order', 'place'], ['yes confirm the order', 'place'],
  ['place the order', 'place'], ['yes place order', 'place'], ['yes place the order', 'place'],
  ['haan order place karo', 'place'], ['haan order place kar do', 'place'],
  ['haan order confirm karo', 'place'], ['order confirm kar do', 'place'],
  ['yes confirm again', 'second'], ['confirm again', 'second'],
  ['dobara confirm', 'second'], ['dobara confirm karo', 'second'],
  ['haan dobara confirm', 'second'], ['haan dobara confirm karo', 'second'],
  ['yes cancel order', 'cancel'], ['yes cancel the order', 'cancel'], ['cancel the order', 'cancel'],
  ['confirm cancellation', 'cancel'],
  ['haan order cancel karo', 'cancel'], ['haan order cancel kar do', 'cancel'],
])

// A matching review ID is necessary but insufficient. Never interpret an
// explicit cancellation as consent to buy (or the reverse), even with "yes".
export function textConsent(text: string, kind?: Pending['kind']) {
  const phrase = transliterateDevanagari(text).normalize('NFKC').trim().toLowerCase().replace(/[.!]+$/, '')
    .replace(/^(yes|haan),\s*/, '$1 ').replace(/\s+/g, ' ')
  const action = specific.get(phrase.replace(/\?+$/, ''))
  if (!action && !general.has(phrase.replace(/\?+$/, ''))) return 'none'
  if (phrase.endsWith('?') || (action && action !== kind)) return 'mismatch'
  return 'approve'
}
