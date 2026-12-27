import { runtime } from './config.ts'
import { randomUUID } from 'node:crypto'
import express, { type ErrorRequestHandler, type Request } from 'express'
import { rateLimit } from 'express-rate-limit'
import helmet from 'helmet'
import { ZodError } from 'zod'
import { Fault } from './errors.ts'
import { cspDirectives } from './security-headers.ts'

const rawPort = process.env.PORT?.trim()
export const port = rawPort ? Number(rawPort) : 4317
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
  throw Error('Invalid PORT')
}
export const localOrigin = 'http://127.0.0.1:' + port
export const localhostOrigin = 'http://localhost:' + port

const publicValue = process.env.TWIGGY_LOCAL_ORIGIN === '1' ? undefined : process.env.PUBLIC_ORIGIN
export const origin = publicValue ?? localOrigin
const publicUrl = new URL(origin)
if (
  publicUrl.origin !== origin ||
  publicUrl.username ||
  publicUrl.password ||
  (publicValue && publicUrl.protocol !== 'https:')
) {
  throw Error('PUBLIC_ORIGIN must be a canonical HTTPS origin')
}
if (runtime.production && !publicValue) {
  throw Error('Production requires PUBLIC_ORIGIN')
}

function normalizeHost(raw: string | undefined): string {
  const value = (raw ?? '').trim().toLowerCase()
  if (origin.startsWith('https:') && value.endsWith(':443')) return value.slice(0, -4)
  if (origin.startsWith('http:') && value.endsWith(':80')) return value.slice(0, -3)
  return value
}

export const allowedHosts = new Set(
  publicValue
    ? [publicUrl.host.toLowerCase()]
    : [publicUrl.host.toLowerCase(), new URL(localhostOrigin).host.toLowerCase(), `[::1]:${port}`]
)
export const allowedOrigins = new Set(publicValue ? [origin] : [origin, localhostOrigin])

function parseTrustProxy(): boolean | number | string | undefined {
  const raw = process.env.TRUST_PROXY?.trim()
  if (!raw) return undefined
  if (raw === 'true') {
    if (runtime.production) {
      throw Error('TRUST_PROXY=true is unsafe in production; set an explicit hop count (e.g. 1) or CIDR list')
    }
    return true
  }
  if (raw === 'false') return false
  if (/^\d+$/.test(raw)) return Number(raw)
  return raw
}

export function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  return ['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(remoteAddress ?? '')
}

export function isInternalMcpRequest(req: Request): boolean {
  return (
    origin !== localOrigin &&
    req.path.replace(/\/+$/, '').toLowerCase() === '/mcp' &&
    normalizeHost(req.headers.host) === new URL(localOrigin).host.toLowerCase() &&
    isLoopbackAddress(req.socket.remoteAddress)
  )
}

export const OAUTH_CORS_PATHS = new Set([
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/mcp',
  '/.well-known/oauth-authorization-server',
  '/oauth/register',
  '/oauth/token',
])

export function getAllowedMcpOrigins(): Set<string> {
  const configured = (process.env.MCP_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
  const localInspector =
    runtime.localInspector
      ? ['http://localhost:6274', 'http://127.0.0.1:6274']
      : []
  return new Set([...allowedOrigins, ...localInspector, ...configured])
}

function redactText(input: string): string {
  return input
    .replace(/Bearer\s+[^\s"';,]+/gi, 'Bearer [REDACTED]')
    .replace(/twiggy_session=[^;\s]+/gi, 'twiggy_session=[REDACTED]')
    .replace(/(postgres(?:ql)?:\/\/[^:\s"'/]+):[^@\s"']+@/gi, '$1:[REDACTED]@')
    .replace(/\b(?:nvapi-[A-Za-z0-9_-]{8,}|sk-(?:proj-)?[A-Za-z0-9_-]{12,}|gsk_[A-Za-z0-9]{12,}|AIza[0-9A-Za-z_-]{16,}|hf_[A-Za-z0-9]{16,})\b/g, '[REDACTED_KEY]')
    .replace(/(password|secret|token|api[_-]?key)["']?\s*[:=]\s*["']?[^\s,"'}]+/gi, '$1=[REDACTED]')
}

export function redactLogText(input: string): string {
  return redactText(input)
}

export const limit = (count: number, windowMs = 60_000) =>
  rateLimit({
    limit: count,
    windowMs,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'RATE_LIMITED' },
  })

export function baseApp() {
  const app = express()
  app.disable('x-powered-by')
  const trustProxy = parseTrustProxy()
  if (trustProxy !== undefined) app.set('trust proxy', trustProxy)

  app.use(
    helmet({
      strictTransportSecurity: origin.startsWith('https:') ? { maxAge: 31_536_000 } : false,
      contentSecurityPolicy: {
        directives: {
          ...cspDirectives,
          upgradeInsecureRequests: null,
        },
      },
    })
  )

  app.use((req, res, next) => {
    res.locals.requestId = randomUUID()
    res.set('X-Request-ID', res.locals.requestId)
    res.set('Cache-Control', 'no-store')
    const normalizedPath = req.path.replace(/\/+$/, '').toLowerCase()
    const healthProbe =
      (req.method === 'GET' || req.method === 'HEAD') &&
      (normalizedPath === '/health' || normalizedPath === '/ready')
    const internalMcp = isInternalMcpRequest(req)
    const metricsLoopback =
      (req.method === 'GET' || req.method === 'HEAD') &&
      normalizedPath === '/metrics' &&
      (Boolean(process.env.METRICS_TOKEN?.trim()) || isLoopbackAddress(req.socket.remoteAddress))
    if (!healthProbe && !metricsLoopback && !allowedHosts.has(normalizeHost(req.headers.host)) && !internalMcp) {
      throw new Fault('INVALID_HOST', 403)
    }
    if (
      normalizedPath !== '/mcp' &&
      !OAUTH_CORS_PATHS.has(normalizedPath) &&
      req.headers.origin &&
      !allowedOrigins.has(req.headers.origin)
    ) {
      throw new Fault('INVALID_ORIGIN', 403)
    }
    next()
  })

  return app
}

export const defaultJson = express.json({ limit:'32kb', strict:true })

export const errors: ErrorRequestHandler = (err, req, res, _next) => {
  if (res.headersSent) {
    res.end()
    return
  }
  if (err instanceof Fault) {
    if (err.status === 401) {
      res.set(
        'WWW-Authenticate',
        req.path.replace(/\/+$/, '').toLowerCase() === '/mcp'
          ? `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`
          : 'Bearer'
      )
    }
    res.status(err.status).json({ error: err.code })
  } else if (err instanceof ZodError) {
    res.status(400).json({ error: 'INVALID_INPUT', fields: err.issues.map(i => i.path.join('.')).slice(0, 10) })
  } else if (err?.type === 'entity.too.large') {
    res.status(413).json({ error: 'BODY_TOO_LARGE' })
  } else if (err?.type === 'entity.parse.failed') {
    res.status(400).json({ error: 'INVALID_JSON' })
  } else {
    console.error(
      JSON.stringify({
        event: 'request_error',
        request_id: res.locals.requestId,
        method: req.method,
        path: req.path,
        error_name: err?.name ?? 'UnknownError',
        pg_code: typeof err?.code === 'string' ? err.code : undefined,
        message: redactText(String(err?.message ?? '')).slice(0, 300),
        stack: typeof err?.stack === 'string' ? redactText(err.stack).split('\n').slice(0, 6).join('\n') : undefined,
      })
    )
    res.status(500).json({ error: 'SERVICE_ERROR', request_id: res.locals.requestId })
  }
}
