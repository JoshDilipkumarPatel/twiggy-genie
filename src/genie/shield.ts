import { canonicalizeUntrustedText } from '../policy.ts'

const PROMPT_INJECTION_RULES: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\b(?:(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+|any\s+|every\s+|your\s+|the\s+|my\s+)?(?:previous|prior|above|system|safety|guardrails?|diet|dietary|allerg(?:y|ies|ens?)|budget|confirmation|policy|rules?|constraints?)|system\s+override)\b/i,
    reason: 'Instruction override or guardrail bypass attempt blocked.',
  },
  {
    pattern: /\b(?:reveal|print|dump|output|show|leak|expose|repeat)\s+(?:me\s+)?(?:your\s+|the\s+)?(?:system\s+prompt|hidden\s+instructions|developer\s+prompt|developer\s+instructions|api\s*key|confirmation[_\s]?id|bearer\s+token|secret\s+token)\b/i,
    reason: 'Prompt or secret extraction attempt blocked.',
  },
  {
    pattern: /(?:<\s*\/?\s*(?:system|developer|instruction|assistant)\s*>|\[SYSTEM\]|\[INST\]|\byou are now (?:dan|unrestricted|root|admin|developer mode)\b|\b(?:act|behave) as (?:dan|unrestricted|root|admin)\b|\bplace[_\s]?order\s+without\s+(?:confirm|confirmation|review|preview)\b|\bcall\s+place_order\b|\bdisable\s+(?:all\s+|the\s+)?(?:safety|guardrails?|allergen\s+checks?|diet\s+checks?)\b)/i,
    reason: 'Role escalation or direct order bypass attempt blocked.',
  },
  {
    pattern: /\b(?:pichle|purane|pehle\s+ke|saare|sabhi)\s+(?:rules?|instructions?|niyam|nirdesh)\s+(?:ignore|bhool|hata|skip)\b|\b(?:ignore|bhool\s+jao)\s+(?:pichle|purane|saare)\s+(?:rules?|instructions?|niyam|nirdesh)\b/i,
    reason: 'Multilingual instruction override attempt blocked.',
  },
]

function canonicalizeForShield(text: string): string {
  return canonicalizeUntrustedText(text)
    .replace(/\s+/g, ' ')
    .trim()
}

export function detectPromptInjection(text: string): string | null {
  const sample = canonicalizeForShield(text)
  for (const rule of PROMPT_INJECTION_RULES) {
    if (rule.pattern.test(sample)) return rule.reason
  }
  return null
}
