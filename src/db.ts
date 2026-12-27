import { runtime } from './config.ts'
import { readFileSync } from 'node:fs'
import pg from 'pg'
import { databaseUrl, localConfig } from './local-db.ts'

const ALLOWED_QUERY_PARAMS = new Set([
  'sslmode',
  'sslrootcert',
  'sslnegotiation',
  'uselibpqcompat',
  'target_session_attrs',
  'pool_mode',
  'channel_binding',
  'options',
  'pgbouncer',
  'application_name',
  'connect_timeout',
  'schema',
])
const INSECURE_SSL_MODES = new Set(['disable', 'allow', 'prefer'])

export function parseDatabaseConfig(databaseUrl: string) {
  const url = new URL(databaseUrl)
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw Error('DATABASE_URL must use postgres:// or postgresql://')
  }
  const database = decodeURIComponent(url.pathname.slice(1))
  if (!url.hostname || !url.username || !url.password || !database || url.hash) {
    throw Error('DATABASE_URL must include host, user, password, and database name')
  }

  for (const key of url.searchParams.keys()) {
    if (!ALLOWED_QUERY_PARAMS.has(key)) {
      throw Error('Unsupported DATABASE_URL query parameter: ' + key)
    }
  }

  const sslmode = url.searchParams.get('sslmode')?.toLowerCase()
  if (sslmode && INSECURE_SSL_MODES.has(sslmode)) {
    throw Error('DATABASE_URL sslmode must require verified TLS (disable/allow/prefer are rejected)')
  }

  const caInline = process.env.DATABASE_CA_CERT
  const caPath = process.env.PGSSLROOTCERT || url.searchParams.get('sslrootcert') || undefined
  const ca = caInline
    ? caInline.replaceAll('\\n', '\n')
    : caPath && caPath.toLowerCase() !== 'system'
      ? readFileSync(caPath, 'utf8')
      : undefined

  const privateInternalHost =
    process.env.DATABASE_SSL_INTERNAL === 'off' &&
    !sslmode &&
    (url.hostname.endsWith('.internal') ||
      url.hostname.endsWith('.flycast') ||
      /^dpg-[a-z0-9-]+-a$/.test(url.hostname))
  const ssl = sslmode === 'no-verify'
    ? (() => { throw Error('DATABASE_URL sslmode=no-verify is rejected') })()
    : privateInternalHost
      ? false
      : { rejectUnauthorized: true, ...(ca ? { ca } : {}) }

  const options = url.searchParams.get('options') ?? undefined
  const application_name = url.searchParams.get('application_name') ?? undefined
  const connectTimeoutRaw = url.searchParams.get('connect_timeout')
  const connectTimeoutMillis =
    connectTimeoutRaw && /^\d+$/.test(connectTimeoutRaw) && Number(connectTimeoutRaw) > 0
      ? Number(connectTimeoutRaw) * 1000
      : 5000
  const transactionPooling =
    url.searchParams.get('pgbouncer')?.toLowerCase() === 'true' ||
    url.searchParams.get('pool_mode')?.toLowerCase() === 'transaction' ||
    (url.hostname.includes('-pooler.') && url.hostname.endsWith('.neon.tech'))

  return {
    host: url.hostname,
    port: Number(url.port || 5432),
    database,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    ssl,
    connectionTimeoutMillis: connectTimeoutMillis,
    ...(options ? { options } : {}),
    ...(application_name ? { application_name } : {}),
    ...(transactionPooling ? { transactionPooling: true as const } : {}),
  }
}

if (runtime.production && !databaseUrl) {
  throw Error('Production requires DATABASE_URL')
}

export function getDatabaseConfig() {
  if (!databaseUrl) return localConfig()
  return parseDatabaseConfig(databaseUrl)
}

const { transactionPooling, ...baseConfig } = getDatabaseConfig() as ReturnType<typeof parseDatabaseConfig>

// Session locks and LISTEN must stay on one physical PostgreSQL connection.
export function sessionDatabase(config: typeof baseConfig & { transactionPooling?: boolean }, direct?: string) {
  if (direct) {
    const parsed = parseDatabaseConfig(direct)
    if (parsed.transactionPooling) throw Error('DATABASE_DIRECT_URL requires session pooling or a direct PostgreSQL connection')
    return parsed
  }
  if (config.transactionPooling) throw Error('Transaction pooling requires DATABASE_DIRECT_URL for chat locks and LISTEN')
  return config
}

const sessionConfig = sessionDatabase({ ...baseConfig, transactionPooling },
  databaseUrl && !runtime.test ? (process.env.DATABASE_DIRECT_URL ?? process.env.DATABASE_URL_UNPOOLED) : undefined)
export const getSessionConfig = () => sessionConfig
const poolMax = runtime.poolSize
export const chatLimit = runtime.chatLimit
// Keep all commerce connections available to nested tool calls during provider waits.
export const chatLocks = new pg.Pool({
  ...sessionConfig,
  max: chatLimit,
  connectionTimeoutMillis: 5000,
  idleTimeoutMillis: 5000,
  query_timeout: 5000,
  statement_timeout: 5000,
  allowExitOnIdle: true,
})
chatLocks.on('error', () => console.error('Chat lock connection closed'))

export const pool = new pg.Pool({
  ...baseConfig,
  max: poolMax,
  connectionTimeoutMillis: baseConfig.connectionTimeoutMillis ?? 5000,
  query_timeout: 10000,
  ...(transactionPooling
    ? {}
    : {
        statement_timeout: 10000,
        idle_in_transaction_session_timeout: 10000,
        lock_timeout: 5000,
      }),
  allowExitOnIdle: true,
})

pool.on('error', err => {
  const info = err as { name?: string; code?: string; message?: string }
  console.error(
    JSON.stringify({
      event: 'pg_pool_error',
      error_name: info?.name ?? 'UnknownError',
      pg_code: typeof info?.code === 'string' ? info.code : undefined,
      message: String(info?.message ?? '')
        .replace(/(postgres(?:ql)?:\/\/[^:\s"'/]+):[^@\s"']+@/gi, '$1:[REDACTED]@')
        .replace(/password\s*=\s*[^\s]+/gi, 'password=[REDACTED]')
        .slice(0, 200),
    })
  )
})

export function createMigrationClient() {
  return new pg.Client({
    ...sessionConfig,
    connectionTimeoutMillis: sessionConfig.connectionTimeoutMillis ?? 10000,
  })
}

export async function tx<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  let destroy = false
  try {
    await client.query('BEGIN')
    const result = await work(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {
      destroy = true
    })
    throw error
  } finally {
    client.release(destroy)
  }
}
