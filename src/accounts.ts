import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { z } from 'zod'
import { catalogOrigin, cities } from './data/config.ts'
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

export const city = z
  .string()
  .trim()
  .min(1)
  .max(50)
  .transform(value => {
    const key = value.toLowerCase()
    const normalized =
      key === 'bangalore'
        ? 'bengaluru'
        : ['delhi', 'new delhi'].includes(key)
          ? catalogOrigin === 'official'
            ? 'delhi'
            : 'new delhi'
          : key
    const result = Object.keys(cities).find(name => name.toLowerCase() === normalized)
    if (!result) throw new Fault('UNSUPPORTED_CITY')
    return result
  })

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

async function insertAccount(input: ProfileInput, email?: string, passwordHash?: string) {
  const values = profileValues(input)
  return tx(async client => {
    const row = await client.query<{ id: string }>(
      `INSERT INTO users(kind, email, password_hash, expires_at)
       VALUES ($1, $2, $3, CASE WHEN $1 = 'eval' THEN now() + interval '2 hours' END)
       ON CONFLICT (email) DO NOTHING
       RETURNING id`,
      [email ? 'member' : 'eval', email, passwordHash]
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

export async function updateProfile(userId: string, input: ProfileInput) {
  const result = await pool.query(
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
const MAX_CONCURRENT_HASHES = 6
let hashing = 0

// Per-email failure throttling prevents one account from triggering global auth DoS.
const failedLogins = new Map<string, { count: number; resetAt: number }>()
const LOGIN_WINDOW_MS = 60_000
const LOGIN_MAX_FAILS_PER_EMAIL = 8

function checkEmailThrottle(email: string) {
  const now = Date.now()
  const entry = failedLogins.get(email)
  if (!entry) return
  if (entry.resetAt <= now) {
    failedLogins.delete(email)
    return
  }
  if (entry.count >= LOGIN_MAX_FAILS_PER_EMAIL) {
    throw new Fault('RATE_LIMITED', 429)
  }
}

function recordLoginFailure(email: string) {
  const now = Date.now()
  const entry = failedLogins.get(email)
  if (!entry || entry.resetAt <= now) {
    failedLogins.set(email, { count: 1, resetAt: now + LOGIN_WINDOW_MS })
  } else {
    entry.count++
  }
  if (failedLogins.size > 10_000) {
    for (const [k, v] of failedLogins) {
      if (v.resetAt <= now) failedLogins.delete(k)
    }
  }
}

async function derive(password: string, salt: string, costN = DEFAULT_SCRYPT_N) {
  if (hashing >= MAX_CONCURRENT_HASHES) throw new Fault('AUTH_BUSY', 429)
  hashing++
  try {
    const maxmem = costN > DEFAULT_SCRYPT_N ? 192 * 1024 * 1024 : 64 * 1024 * 1024
    return await new Promise<Buffer>((resolve, reject) =>
      scrypt(password, salt, 64, { N: costN, r: 8, p: 1, maxmem }, (err, key) =>
        err ? reject(err) : resolve(key)
      )
    )
  } finally {
    hashing--
  }
}

function parseStoredHash(stored?: string) {
  if (!stored) {
    return { costN: DEFAULT_SCRYPT_N, salt: randomBytes(16).toString('hex'), digest: '00'.repeat(64) }
  }
  if (stored.startsWith('scrypt$')) {
    const [, nRaw, rest] = stored.split('$')
    const [salt, digest] = rest.split(':')
    return { costN: Number(nRaw), salt, digest }
  }
  const [salt, digest] = stored.split(':')
  return { costN: LEGACY_SCRYPT_N, salt, digest }
}

export async function register(body: unknown) {
  const { email, password, profile } = registration.parse(body)
  const salt = randomBytes(16).toString('hex')
  const key = await derive(password, salt, DEFAULT_SCRYPT_N)
  return insertAccount(profile, email, `scrypt$${DEFAULT_SCRYPT_N}$${salt}:${key.toString('hex')}`)
}

export async function login(body: unknown) {
  const { email, password } = loginFields.parse(body)
  checkEmailThrottle(email)
  const { rows } = await pool.query(
    "SELECT id, password_hash FROM users WHERE kind = 'member' AND email = $1",
    [email]
  )
  const { costN, salt, digest } = parseStoredHash(rows[0]?.password_hash)
  const key = await derive(password, salt, costN)
  if (!timingSafeEqual(key, Buffer.from(digest, 'hex')) || !rows.length) {
    recordLoginFailure(email)
    throw new Fault('INVALID_LOGIN', 401)
  }
  failedLogins.delete(email)
  return rows[0].id as string
}

export type Audience = 'web' | 'mcp' | 'genie' | 'assistant'
export const tokenDigest = (raw: string) => createHash('sha256').update(raw).digest('hex')

const sessionBus = new EventEmitter()
sessionBus.setMaxListeners(0)

export function onSessionRevoked(rawToken: string, listener: () => void) {
  const channel = 'revoke:' + tokenDigest(rawToken)
  sessionBus.on(channel, listener)
  return () => {
    sessionBus.off(channel, listener)
  }
}

export async function issue(userId: string, audience: Audience, parent?: string, scope = 'mcp:read mcp:order') {
  return issueWithParentHash(userId, audience, parent && tokenDigest(parent), scope)
}

export async function issueWithParentHash(userId: string, audience: Audience, parentHash?: string, scope = 'mcp:read mcp:order') {
  const token = randomBytes(32).toString('base64url')
  const ttl = { web: 8 * 3600, mcp: 3600, assistant: 3600, genie: 60 }[audience]
  const safeScope = scope === 'mcp:read' || scope === 'mcp:order' ? scope : 'mcp:read mcp:order'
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
  if (!raw || !/^[\w-]{43}$/.test(raw)) throw new Fault('UNAUTHORIZED', 401)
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
  await pool.query('DELETE FROM credentials WHERE token_hash = $1', [digest])
  sessionBus.emit('revoke:' + digest)
}

export async function disconnectAssistants(userId: string) {
  await pool.query("DELETE FROM credentials WHERE user_id=$1 AND audience='assistant'", [userId])
}

export async function cleanup() {
  await pool.query('DELETE FROM credentials WHERE expires_at <= now() OR revoked_at IS NOT NULL')
  await pool.query('DELETE FROM oauth_codes WHERE expires_at <= now() OR used_at IS NOT NULL')
  await pool.query("DELETE FROM users WHERE kind = 'eval' AND expires_at <= now()")
  await pool.query("DELETE FROM request_keys WHERE created_at < now() - interval '24 hours'")
  await pool.query(`
    DELETE FROM previews p
     WHERE expires_at < now() - interval '1 day'
       AND NOT EXISTS (
         SELECT 1 FROM orders o
          WHERE (o.user_id, o.confirmation_hash) = (p.user_id, p.confirmation_hash)
       )`)
}
