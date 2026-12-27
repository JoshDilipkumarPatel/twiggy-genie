import { hooks } from './hooks.ts'
import { runtime } from './config.ts'
import { OPAQUE_TOKEN_RE } from './shared/tokens.ts'
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { city } from './shared/city.ts'
export { city }
import { cities } from './data/config.ts'
import { pool, tx } from './db.ts'
import { Fault } from './errors.ts'
import { normalizeAllergens, paise } from './policy.ts'

const diet = z
  .string()
  .trim()
  .transform(s => s.toLowerCase().replace(/[\s_-]+/g, '-'))
  .pipe(z.enum(['veg', 'vegetarian', 'jain', 'eggetarian', 'egg', 'nonveg', 'non-veg', 'non-vegetarian']))
  .transform(s =>
    s === 'non-veg' || s === 'non-vegetarian'
      ? 'nonveg'
      : s === 'vegetarian'
        ? 'veg'
        : s === 'egg'
          ? 'eggetarian'
          : s
  )

const address = z.string().trim().min(3).max(240).regex(/^[^\p{Cc}\p{Cf}]+$/u)

export const evalProfile = z.strictObject({
  city,
  diet,
  allergens: z.array(z.string().trim().min(1).max(48)).max(24).nullish().transform(v => v ?? []),
  budget: z.number().positive().max(100_000).nullish().transform(v => v ?? 100_000),
  address: address.optional(),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
})

export const memberProfile = z.strictObject({
  city,
  diet,
  allergens: z.array(z.string().trim().min(1).max(48)).max(24).default([]),
  budget: z.number().positive().max(100_000),
  address,
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  remember: z.boolean().default(true),
})

const loginFields = z.strictObject({
  email: z.email().max(254).toLowerCase(),
  password: z.string().min(12).max(128),
})

export const registration = loginFields.extend({ profile: memberProfile })
export const demoRegistration = z.strictObject({ profile: memberProfile })

type ProfileInput = {
  city: string
  diet: string
  allergens?: string[] | null
  budget?: number | null
  address?: string
  latitude?: number
  longitude?: number
  remember?: boolean
}

function profileValues(input: ProfileInput) {
  const parsed = evalProfile.parse({
    city: input.city,
    diet: input.diet,
    allergens: input.allergens,
    budget: input.budget,
    address: input.address,
    latitude: input.latitude,
    longitude: input.longitude,
  })
  const [lat, lon] = cities[parsed.city]
  const { latitude = lat, longitude = lon } = parsed
  if (Math.abs(latitude - lat) > 0.5 || Math.abs(longitude - lon) > 0.5) {
    throw new Fault('OUTSIDE_CITY')
  }
  return [
    parsed.city,
    parsed.address ? address.parse(parsed.address) : 'Synthetic eval location, ' + parsed.city,
    latitude,
    longitude,
    parsed.diet,
    normalizeAllergens(parsed.allergens),
    paise(parsed.budget),
    input.remember ?? true,
  ]
}

async function insertAccount(
  input: ProfileInput,
  email?: string,
  passwordHash?: string,
  maxExpiringCap?: number,
  expiresInterval?: '1 hour' | '24 hours'
) {
  const values = profileValues(input)
  const interval = expiresInterval ?? (email ? undefined : '1 hour')
  return tx(async client => {
    if (interval && maxExpiringCap !== undefined) {
      await client.query('SELECT pg_advisory_xact_lock(7894124)')
      const { rows: [stats] } = await client.query<{ total: number }>(
        'SELECT count(*)::int AS total FROM users WHERE expires_at IS NOT NULL AND expires_at > clock_timestamp()'
      )
      if ((stats?.total ?? 0) >= maxExpiringCap) {
        throw new Fault('RATE_LIMITED', 429)
      }
    }
    const row = await client.query<{ id: string }>(
      `INSERT INTO users(kind, email, password_hash, expires_at)
       VALUES ($1, $2, $3, CASE WHEN $4::text IS NOT NULL THEN now() + $4::interval END)
       ON CONFLICT (email) DO NOTHING
       RETURNING id`,
      [email ? 'member' : 'eval', email, passwordHash, interval ?? null]
    )
    if (!row.rowCount) throw new Fault('ACCOUNT_UNAVAILABLE', 409)
    const id = row.rows[0].id
    await client.query(
      `INSERT INTO profiles(user_id, city, address, latitude, longitude, diet, allergens, budget_paise, remember)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [id, ...values]
    )
    return id
  })
}

// Only the evaluation endpoint and isolated test runner can create passwordless accounts.
export function createUser(input: ProfileInput) {
  return insertAccount(input)
}

export async function getProfile(userId: string) {
  const { rows } = await pool.query(
    `SELECT city, address, latitude, longitude, diet, allergens,
            budget_paise / 100.0::float8 AS budget, remember, policy_version
       FROM profiles
      WHERE user_id = $1`,
    [userId]
  )
  if (!rows.length) throw new Fault('UNAUTHORIZED', 401)
  return rows[0]
}

export async function updateProfile(userId: string, input: ProfileInput, db?: import('pg').PoolClient) {
  const executor = db ?? pool
  const result = await executor.query(
    `UPDATE profiles
        SET city = $2, address = $3, latitude = $4, longitude = $5,
            diet = $6, allergens = $7, budget_paise = $8, remember = $9,
            policy_version = policy_version + 1
      WHERE user_id = $1`,
    [userId, ...profileValues(input)]
  )
  if (!result.rowCount) throw new Fault('UNAUTHORIZED', 401)
}

// OWASP interactive scrypt parameters (~32 MB per hash). Legacy 131072 hashes remain readable.
const DEFAULT_SCRYPT_N = 32_768
const LEGACY_SCRYPT_N = 131_072
const RAW_SCRYPT_CONCURRENT = Number(process.env.SCRYPT_MAX_CONCURRENT?.trim() || 3)
const MAX_CONCURRENT_HASHES = Number.isFinite(RAW_SCRYPT_CONCURRENT)
  ? Math.max(2, Math.min(8, Math.trunc(RAW_SCRYPT_CONCURRENT)))
  : 3
const MAX_CONCURRENT_LEGACY = 1
let hashing = 0
let legacyHashing = 0

// Per-(email, ip) failure throttling with LRU cap prevents global lockout & Map growth DoS.
const failedLogins = new Map<string, { count: number; resetAt: number }>()
const LOGIN_WINDOW_MS = 60_000
const LOGIN_MAX_FAILS_PER_KEY = 8
const MAX_FAILED_LOGIN_ENTRIES = 10_000

function throttleKey(email: string, ip?: string) {
  return ip ? `${email}\0${ip}` : email
}

function checkLoginThrottle(key: string) {
  const now = Date.now()
  const entry = failedLogins.get(key)
  if (!entry) return
  if (entry.resetAt <= now) {
    failedLogins.delete(key)
    return
  }
  if (entry.count >= LOGIN_MAX_FAILS_PER_KEY) {
    throw new Fault('RATE_LIMITED', 429)
  }
}

function recordLoginFailure(key: string) {
  const now = Date.now()
  const existing = failedLogins.get(key)
  if (!existing || existing.resetAt <= now) {
    failedLogins.delete(key)
    failedLogins.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS })
  } else {
    existing.count++
    failedLogins.delete(key)
    failedLogins.set(key, existing)
  }
  while (failedLogins.size > MAX_FAILED_LOGIN_ENTRIES) {
    const oldest = failedLogins.keys().next().value
    if (!oldest) break
    failedLogins.delete(oldest)
  }
}

async function derive(password: string, salt: string, costN = DEFAULT_SCRYPT_N) {
  const isLegacy = costN > DEFAULT_SCRYPT_N
  if (hashing >= MAX_CONCURRENT_HASHES || (isLegacy && legacyHashing >= MAX_CONCURRENT_LEGACY)) {
    throw new Fault('AUTH_BUSY', 429)
  }
  hashing++
  if (isLegacy) legacyHashing++
  try {
    const maxmem = isLegacy ? 192 * 1024 * 1024 : 64 * 1024 * 1024
    return await new Promise<Buffer>((resolve, reject) =>
      scrypt(password, salt, 64, { N: costN, r: 8, p: 1, maxmem }, (err, key) =>
        err ? reject(err) : resolve(key)
      )
    )
  } finally {
    hashing--
    if (isLegacy) legacyHashing--
  }
}

function parseStoredHash(stored?: string) {
  const dummy = { costN: DEFAULT_SCRYPT_N, salt: randomBytes(16).toString('hex'), digest: '00'.repeat(64), valid: false }
  if (!stored) return dummy
  if (stored.startsWith('scrypt$')) {
    const parts = stored.split('$')
    if (parts.length !== 3) return dummy
    const costN = Number(parts[1])
    const [salt, digest] = parts[2].split(':')
    if (!Number.isInteger(costN) || costN < 16_384 || costN > LEGACY_SCRYPT_N || !salt || !/^[0-9a-f]{128}$/i.test(digest ?? '')) {
      return dummy
    }
    return { costN, salt, digest, valid: true }
  }
  const [salt, digest] = stored.split(':')
  if (!salt || !/^[0-9a-f]{128}$/i.test(digest ?? '')) return dummy
  return { costN: LEGACY_SCRYPT_N, salt, digest, valid: true }
}

export async function register(body: unknown) {
  const { email, password, profile } = registration.parse(body)
  const salt = randomBytes(16).toString('hex')
  const key = await derive(password, salt, DEFAULT_SCRYPT_N)
  return insertAccount(profile, email, `scrypt$${DEFAULT_SCRYPT_N}$${salt}:${key.toString('hex')}`)
}

// Disposable quick-start web account that expires automatically after 24 hours.
export async function registerDemo(body: unknown) {
  const { profile } = demoRegistration.parse(body)
  const email = `demo-${randomBytes(8).toString('hex')}@example.test`
  const unusableHash = `scrypt$${DEFAULT_SCRYPT_N}$${randomBytes(16).toString('hex')}:${randomBytes(64).toString('hex')}`
  return insertAccount(profile, email, unusableHash, runtime.maxEvalUsers, '24 hours')
}

export async function login(body: unknown, clientIp?: string) {
  const { email, password } = loginFields.parse(body)
  const keyId = throttleKey(email, clientIp)
  checkLoginThrottle(keyId)
  const { rows } = await pool.query(
    "SELECT id, password_hash FROM users WHERE kind = 'member' AND email = $1 AND (expires_at IS NULL OR expires_at > clock_timestamp())",
    [email]
  )
  const { costN, salt, digest, valid } = parseStoredHash(rows[0]?.password_hash)
  const key = await derive(password, salt, costN)
  const expected = Buffer.from(digest, 'hex')
  const ok = valid && rows.length > 0 && key.length === expected.length && timingSafeEqual(key, expected)
  if (!ok) {
    recordLoginFailure(keyId)
    throw new Fault('INVALID_LOGIN', 401)
  }
  failedLogins.delete(keyId)
  // Rehash legacy N=131072 passwords down to interactive N=32768 to reduce RAM DoS surface.
  if (costN > DEFAULT_SCRYPT_N) {
    const freshSalt = randomBytes(16).toString('hex')
    const freshKey = await derive(password, freshSalt, DEFAULT_SCRYPT_N).catch(() => null)
    if (freshKey) {
      await pool.query(
        'UPDATE users SET password_hash = $2 WHERE id = $1',
        [rows[0].id, `scrypt$${DEFAULT_SCRYPT_N}$${freshSalt}:${freshKey.toString('hex')}`]
      ).catch(() => undefined)
    }
  }
  return rows[0].id as string
}

export type Audience = 'web' | 'mcp' | 'genie' | 'assistant'
export const tokenDigest = (raw: string) => createHash('sha256').update(raw).digest('hex')

export function onSessionRevoked(rawToken: string, listener: () => void) {
  return hooks.subscribe('revoke', tokenDigest(rawToken), () => listener())
}

export async function issue(userId: string, audience: Audience, parent?: string, scope = 'mcp:read mcp:order') {
  return issueWithParentHash(userId, audience, parent && tokenDigest(parent), scope)
}

export async function issueWithParentHash(userId: string, audience: Audience, parentHash?: string, scope = 'mcp:read mcp:order') {
  const token = randomBytes(32).toString('base64url')
  const ttl = { web: 8 * 3600, mcp: 3600, assistant: 3600, genie: 60 }[audience]
  const validScopes = new Set(['mcp:read', 'mcp:order', 'mcp:read mcp:order'])
  if (!validScopes.has(scope)) throw new Fault('INVALID_SCOPE', 400)
  const safeScope = scope
  const result = await pool.query(
    `INSERT INTO credentials(token_hash, user_id, audience, expires_at, parent_hash, scope)
     SELECT $1, id, $3, now() + make_interval(secs => $4), $5, $6
       FROM users
      WHERE id = $2
        AND ((kind = 'member' AND $3 = 'web' AND $5::text IS NULL)
          OR (kind = 'eval' AND $3 = 'mcp' AND $5::text IS NULL)
          OR (kind = 'member' AND $3 IN ('genie', 'assistant') AND EXISTS (
            SELECT 1 FROM credentials p WHERE p.token_hash = $5 AND p.user_id = $2
              AND p.audience = 'web' AND p.revoked_at IS NULL AND p.expires_at > clock_timestamp()
          )))
        AND (expires_at IS NULL OR expires_at > now())`,
    [tokenDigest(token), userId, audience, ttl, parentHash, safeScope]
  )
  if (!result.rowCount) throw new Fault('FORBIDDEN', 403)
  return token
}

export async function authenticate(raw: string | undefined, allowed: Audience[]) {
  if (!raw || !OPAQUE_TOKEN_RE.test(raw)) throw new Fault('UNAUTHORIZED', 401)
  const result = await pool.query<{ user_id: string; audience: Audience; scope: string }>(
    `SELECT c.user_id, c.audience, c.scope
       FROM credentials c
       JOIN users u ON c.user_id = u.id
       LEFT JOIN credentials p ON c.parent_hash = p.token_hash AND p.user_id = c.user_id
      WHERE c.token_hash = $1
        AND c.revoked_at IS NULL
        AND c.expires_at > clock_timestamp()
        AND (u.expires_at IS NULL OR u.expires_at > clock_timestamp())
        AND (c.parent_hash IS NULL OR (p.audience = 'web' AND p.revoked_at IS NULL AND p.expires_at > clock_timestamp()))`,
    [tokenDigest(raw)]
  )
  const actor = result.rows[0]
  if (!actor) throw new Fault('UNAUTHORIZED', 401)
  if (!allowed.includes(actor.audience)) throw new Fault('FORBIDDEN', 403)
  return actor
}

export async function revoke(token: string) {
  const digest = tokenDigest(token)
  const { rows } = await pool.query('DELETE FROM credentials WHERE token_hash = $1 OR parent_hash = $1 RETURNING audience', [digest])
  if (rows.some(row => row.audience === 'web')) hooks.publish({ kind: 'revoke', userId: digest, notice: {} })
}

export async function disconnectAssistants(userId: string) {
  await tx(async db => {
    await db.query("DELETE FROM credentials WHERE user_id=$1 AND audience='assistant'", [userId])
    await db.query('DELETE FROM oauth_codes WHERE user_id=$1', [userId])
  })
}

async function deleteBatched(client: import('pg').PoolClient, sql: string, batchSize = 500, maxBatches = 10) {
  for (let i = 0; i < maxBatches; i++) {
    const res = await client.query(sql, [batchSize])
    if ((res.rowCount ?? 0) < batchSize) break
  }
}

export async function cleanup() {
  await tx(async client => {
    const lock = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_xact_lock(7894123) AS locked')
    if (!lock.rows[0]?.locked) return
    await deleteBatched(client, 'DELETE FROM credentials WHERE token_hash IN (SELECT token_hash FROM credentials WHERE expires_at <= now() LIMIT $1)')
    await deleteBatched(client, 'DELETE FROM credentials WHERE token_hash IN (SELECT token_hash FROM credentials WHERE revoked_at IS NOT NULL LIMIT $1)')
    await deleteBatched(client, 'DELETE FROM oauth_codes WHERE code_hash IN (SELECT code_hash FROM oauth_codes WHERE expires_at <= now() LIMIT $1)')
    await deleteBatched(client, 'DELETE FROM oauth_codes WHERE code_hash IN (SELECT code_hash FROM oauth_codes WHERE used_at IS NOT NULL LIMIT $1)')
    await deleteBatched(client, 'DELETE FROM users WHERE id IN (SELECT id FROM users WHERE expires_at IS NOT NULL AND expires_at <= now() LIMIT $1)')
    await deleteBatched(client, "DELETE FROM group_links WHERE owner_id IN (SELECT owner_id FROM group_links WHERE expires_at <= now() LIMIT $1)")
    await deleteBatched(client, "DELETE FROM oauth_clients WHERE client_id IN (SELECT client_id FROM oauth_clients WHERE last_used_at < now() - interval '30 days' LIMIT $1)")
    await deleteBatched(client, "DELETE FROM request_keys WHERE (user_id, action, key) IN (SELECT user_id, action, key FROM request_keys WHERE created_at < now() - interval '24 hours' LIMIT $1)")
    await deleteBatched(client, "DELETE FROM hosted_quota WHERE bucket IN (SELECT bucket FROM hosted_quota WHERE window_start < now() - interval '7 days' LIMIT $1)")
    await deleteBatched(client, `
      DELETE FROM previews
       WHERE (user_id, confirmation_hash) IN (
         SELECT p.user_id, p.confirmation_hash FROM previews p
          WHERE p.expires_at < now() - interval '1 day'
            AND NOT EXISTS (
              SELECT 1 FROM orders o
               WHERE (o.user_id, o.confirmation_hash) = (p.user_id, p.confirmation_hash)
            )
          LIMIT $1
       )`)
  })
}

export async function issueEvalToken(input: unknown) {
  const user = await insertAccount(evalProfile.parse(input), undefined, undefined, runtime.maxEvalUsers)
  return issue(user, 'mcp')
}
