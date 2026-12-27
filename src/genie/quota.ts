import { Fault } from '../errors.ts'

let hostedCalls = 0
let hostedWindowStart = Date.now()

export function resetHostedQuota() {
  hostedCalls = 0
  hostedWindowStart = Date.now()
}

export function hostedWindowMs() {
  const raw = process.env.GENIE_HOSTED_WINDOW_MS?.trim()
  if (raw) return Number(raw)
  return process.env.NODE_ENV === 'production' ? 3_600_000 : 0
}

export function hasHostedQuotaConfig() {
  const cap = Number(process.env.GENIE_MAX_HOSTED_CALLS ?? 0)
  return Number.isInteger(cap) && cap >= 1 && cap <= 1000
}

export function consumeHostedQuota(errorCode = 'PROVIDER_ERROR', status = 502) {
  const windowMs = hostedWindowMs()
  if (windowMs > 0 && Date.now() - hostedWindowStart >= windowMs) {
    hostedCalls = 0
    hostedWindowStart = Date.now()
  }
  const cap = Number(process.env.GENIE_MAX_HOSTED_CALLS ?? 0)
  if (!Number.isInteger(cap) || cap < 1 || cap > 1000 || hostedCalls >= cap) {
    throw new Fault(errorCode, status)
  }
  hostedCalls++
}
