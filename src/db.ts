import { readFileSync } from 'node:fs'
import pg from 'pg'
import { localConfig } from './local-db.ts'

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
  const caPath = process.env.PGSSLROOTCERT
  const ca = caInline ? caInline.replaceAll('\\n', '\n') : caPath ? readFileSync(caPath, 'utf8') : undefined

  const privateInternalHost =
    process.env.DATABASE_SSL_INTERNAL === 'off' &&
    !sslmode &&
    (url.hostname.endsWith('.internal') || url.hostname.endsWith('.flycast'))
  const ssl = sslmode === 'no-verify'
    ? (() => { throw Error('DATABASE_URL sslmode=no-verify is rejected') })()
    : privateInternalHost
      ? false
      : { rejectUnauthorized: true, ...(ca ? { ca } : {}) }

  const options = url.searchParams.get('options') ?? undefined
  return {
    host: url.hostname,
    port: Number(url.port || 5432),
    database,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    ssl,
    ...(options ? { options } : {}),
  }
}

const databaseUrl = process.env.DATABASE_URL
if (process.env.NODE_ENV === 'production' && !databaseUrl) {
  throw Error('Production requires DATABASE_URL')
}

export function getDatabaseConfig() {
  if (!databaseUrl) return localConfig()
  return parseDatabaseConfig(databaseUrl)
}

export const pool = new pg.Pool({
  ...getDatabaseConfig(),
  max: 20,
  connectionTimeoutMillis: 5000,
  statement_timeout: 10000,
  idle_in_transaction_session_timeout: 10000,
  allowExitOnIdle: true,
})

export async function tx<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await work(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}
