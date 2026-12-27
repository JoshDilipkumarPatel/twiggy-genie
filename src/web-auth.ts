import { randomUUID } from 'node:crypto'
import { parseCookie, stringifySetCookie } from 'cookie'
import express, {
  Router,
  type ErrorRequestHandler,
  type NextFunction,
  type Request,
  type Response,
} from 'express'
import { rateLimit } from 'express-rate-limit'
import helmet from 'helmet'
import { ZodError } from 'zod'
import {
  authenticate,
  disconnectAssistants,
  getProfile,
  issue,
  login,
  memberProfile,
  register,
  revoke,
  updateProfile,
} from './accounts.ts'
import { cities } from './data/config.ts'
import { Fault } from './errors.ts'
import { publishRealtime } from './realtime.ts'
import { syncPersonalPreset } from './preferences.ts'

export const port = Number(process.env.PORT ?? 4317)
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
if (process.env.NODE_ENV === 'production' && !publicValue) {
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
  if (raw === 'true') return true
  if (raw === 'false') return false
  if (/^\d+$/.test(raw)) return Number(raw)
  return raw
}

function redactText(input: string): string {
  return input
    .replace(/Bearer\s+[\w-]+/gi, 'Bearer [REDACTED]')
    .replace(/twiggy_session=[^;\s]+/gi, 'twiggy_session=[REDACTED]')
    .replace(/(password|secret|token|api[_-]?key)["']?\s*[:=]\s*["']?[^\s,"'}]+/gi, '$1=[REDACTED]')
}

const cookieName = 'twiggy_session'
const sessionCookie = (value: string, maxAge: number) =>
  stringifySetCookie({
    name: cookieName,
    value,
    httpOnly: true,
    sameSite: 'strict',
    path: '/',
    maxAge,
    secure: origin.startsWith('https:'),
  })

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
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'"],
          fontSrc: ["'self'"],
          imgSrc: ["'self'", 'data:'],
          frameAncestors: ["'none'"],
          upgradeInsecureRequests: null,
        },
      },
    })
  )

  app.use((req, res, next) => {
    res.locals.requestId = randomUUID()
    res.set('X-Request-ID', res.locals.requestId)
    res.set('Cache-Control', 'no-store')
    const healthProbe =
      (req.method === 'GET' || req.method === 'HEAD') &&
      (req.path === '/health' || req.path === '/ready' || req.path === '/metrics')
    const internalMcp =
      origin !== localOrigin &&
      req.path === '/mcp' &&
      normalizeHost(req.headers.host) === new URL(localOrigin).host.toLowerCase() &&
      ['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(req.socket.remoteAddress ?? '')
    if (!healthProbe && !allowedHosts.has(normalizeHost(req.headers.host)) && !internalMcp) {
      throw new Fault('INVALID_HOST', 403)
    }
    const oauthCorsPath =
      req.path === '/.well-known/oauth-protected-resource' ||
      req.path === '/.well-known/oauth-authorization-server' ||
      req.path === '/oauth/register' ||
      req.path === '/oauth/token'
    if (req.path !== '/mcp' && !oauthCorsPath && req.headers.origin && !allowedOrigins.has(req.headers.origin)) {
      throw new Fault('INVALID_ORIGIN', 403)
    }
    next()
  })

  app.use(limit(1200))
  const defaultJson = express.json({ limit: '32kb', strict: true })
  app.use((req, res, next) => {
    if (req.method === 'POST' && req.path === '/api/vision/craving') return next()
    return defaultJson(req, res, next)
  })
  return app
}

export async function requireSession(req: Request, res: Response, next: NextFunction) {
  const session = parseCookie(req.headers.cookie ?? '')[cookieName]
  const actor = await authenticate(session, ['web'])
  res.locals.userId = actor.user_id
  res.locals.session = session
  next()
}

export function webRoutes() {
  const router = Router()
  router.use((req, _res, next) => {
    if (!['GET', 'HEAD'].includes(req.method)) {
      if (!allowedOrigins.has(req.headers.origin ?? '') || req.get('X-Twiggy-Request') !== '1') {
        throw new Fault('CSRF_REJECTED', 403)
      }
      if (!req.is('application/json')) throw new Fault('JSON_REQUIRED', 415)
    }
    next()
  })

  router.get('/cities', (_req, res) => {
    res.json(cities)
  })

  router.use('/auth', limit(20))
  for (const [name, operation] of Object.entries({ register, login })) {
    router.post('/auth/' + name, async (req, res) => {
      const id = await operation(req.body)
      const previous = parseCookie(req.headers.cookie ?? '')[cookieName]
      if (previous) await revoke(previous)
      res.set('Set-Cookie', sessionCookie(await issue(id, 'web'), 8 * 3600))
      res.json(await getProfile(id))
    })
  }

  router.use(requireSession)
  router.post('/assistants/token', limit(10), async (_req, res) => {
    const token = await issue(res.locals.userId, 'assistant', res.locals.session)
    res.json({ token })
  })
  router.post('/assistants/disconnect', async (_req, res) => {
    await disconnectAssistants(res.locals.userId)
    res.status(204).end()
  })
  router.post('/auth/logout', async (_req, res) => {
    await revoke(res.locals.session)
    res.set('Set-Cookie', sessionCookie('', 0))
    res.status(204).end()
  })
  router.get('/profile', async (_req, res) => {
    res.json(await getProfile(res.locals.userId))
  })
  router.patch('/profile', async (req, res) => {
    const profile = memberProfile.parse(req.body)
    await updateProfile(res.locals.userId, profile)
    await syncPersonalPreset(res.locals.userId, profile)
    publishRealtime({ kind: 'group', userId: res.locals.userId, notice: {} })
    res.json(await getProfile(res.locals.userId))
  })
  return router
}

export const errors: ErrorRequestHandler = (err, req, res, _next) => {
  if (res.headersSent) {
    res.end()
    return
  }
  if (err instanceof Fault) {
    if (err.status === 401) {
      res.set(
        'WWW-Authenticate',
        req.path === '/mcp'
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
