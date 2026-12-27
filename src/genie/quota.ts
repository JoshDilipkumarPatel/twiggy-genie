import { runtime } from '../config.ts'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { PoolClient } from 'pg'
import { Fault } from '../errors.ts'

// Bind hosted calls, including retries and list extraction, to the authenticated turn.
const actor = new AsyncLocalStorage<string>()
export function withQuotaUser<T>(id: string, work: () => Promise<T>) {
  return actor.run(id, work)
}
export function currentQuotaUser() {
  return actor.getStore()
}

let hostedCalls = 0
let hostedWindowStart = Date.now()

export function resetHostedQuota() {
  hostedCalls = 0
  hostedWindowStart = Date.now()
}

export function hostedWindowMs() {
  return runtime.quotaWindowMs
}

let transaction: typeof import('../db.ts').tx | undefined
export function configureQuotaStore(store: typeof import('../db.ts').tx) {
  transaction = store
}

export function hasHostedQuotaConfig() {
  const cap = Number(process.env.GENIE_MAX_HOSTED_CALLS ?? 0)
  return Number.isInteger(cap) && cap >= 1 && cap <= 1000
}

function consumeHostedQuota(errorCode = 'PROVIDER_ERROR', status = 502) {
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

async function consumeBucket(db: PoolClient, bucket: string, cap: number, windowMs: number): Promise<boolean> {
  const windowSeconds = Math.max(1, Math.round(windowMs / 1000))
  const { rows } = await db.query<{ used: number }>(
    `INSERT INTO hosted_quota(bucket, window_start, used)
     VALUES ($1, clock_timestamp(), 1)
     ON CONFLICT (bucket) DO UPDATE SET
       window_start = CASE
         WHEN hosted_quota.window_start + make_interval(secs => $2) <= clock_timestamp()
           THEN clock_timestamp()
         ELSE hosted_quota.window_start
       END,
       used = CASE
         WHEN hosted_quota.window_start + make_interval(secs => $2) <= clock_timestamp()
           THEN 1
         ELSE hosted_quota.used + 1
       END
     WHERE hosted_quota.used < $3
        OR hosted_quota.window_start + make_interval(secs => $2) <= clock_timestamp()
     RETURNING used`,
    [bucket, windowSeconds, cap]
  )
  return (rows.length ?? 0) === 1
}

// Distributed quota backed by Postgres in production/dev (falls back to in-process
// during isolated tests so unit suites never touch the database).
export async function consumeHostedQuotaForUser(
  kind: 'chat' | 'vision',
  userId = actor.getStore(),
  errorCode = 'PROVIDER_ERROR',
  status = 502
) {
  const cap = Number(process.env.GENIE_MAX_HOSTED_CALLS ?? 0)
  if (!Number.isInteger(cap) || cap < 1 || cap > 1000) {
    throw new Fault(errorCode, status)
  }
  if (runtime.memoryQuota) {
    consumeHostedQuota(errorCode, status)
    return
  }
  const windowMs = hostedWindowMs() || 3_600_000
  const rawVision = process.env.GENIE_MAX_VISION_CALLS?.trim()
  const rawPerUser = process.env.GENIE_MAX_USER_HOSTED_CALLS?.trim()
  const globalCap = kind === 'vision' ? Math.max(1, Math.min(cap, Number(rawVision || Math.ceil(cap / 2)))) : cap
  const perUserCap = Number(rawPerUser || (kind === 'vision' ? 15 : 60))
  if (!userId || ![globalCap, perUserCap, windowMs].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new Fault(errorCode, status)
  }
  if (!transaction) throw new Fault(errorCode, status)
  // A rejected user must not consume another customer's allowance.
  await transaction(async db => {
    if (!await consumeBucket(db, 'global:' + kind, globalCap, windowMs) ||
        !await consumeBucket(db, 'user:' + kind + ':' + userId, perUserCap, windowMs)) {
      throw new Fault(errorCode, status)
    }
  })
}
