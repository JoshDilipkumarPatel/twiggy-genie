import { parseCookie, stringifySetCookie } from 'cookie'
import { Router, type NextFunction, type Request, type Response } from 'express'
import { allowedOrigins, limit, origin } from './app.ts'
import {
  authenticate,
  disconnectAssistants,
  getProfile,
  issue,
  login,
  memberProfile,
  register,
  registerDemo,
  revoke,
} from './accounts.ts'
import { cities } from './data/config.ts'
import { Fault } from './errors.ts'
import { publishRealtime } from './realtime.ts'
import { updateProfileAndSync } from './preferences.ts'

const cookieName = 'twiggy_session'
const sessionCookie = (value: string, maxAge: number) =>
  stringifySetCookie({
    name: cookieName,
    value,
    httpOnly: true,
    // Lax allows cross-site top-level GET /oauth/authorize redirects from Claude/ChatGPT
    // while mutations keep Origin + X-Twiggy-Request + JSON CSRF enforcement.
    sameSite: 'lax',
    path: '/',
    maxAge,
    secure: origin.startsWith('https:'),
  })

export async function requireSession(req: Request, res: Response, next: NextFunction) {
  const session = parseCookie(req.headers.cookie ?? '')[cookieName]
  const actor = await authenticate(session, ['web'])
  res.locals.userId = actor.user_id
  res.locals.session = session
  next()
}

export function requireWebRequest(req:Request, _res:Response, next:NextFunction) {
    if (!['GET', 'HEAD'].includes(req.method)) {
      if (!allowedOrigins.has(req.headers.origin ?? '') || req.get('X-Twiggy-Request') !== '1') {
        throw new Fault('CSRF_REJECTED', 403)
      }
      if (!req.is('application/json')) throw new Fault('JSON_REQUIRED', 415)
    }
    next()
}

export function webRoutes() {
  const router = Router()
  router.use(requireWebRequest)
  router.get('/cities', (_req, res) => {
    res.json(cities)
  })

  router.use('/auth', limit(20))
  for (const [name, operation] of Object.entries({ register, login, demo: registerDemo })) {
    router.post('/auth/' + name, async (req, res) => {
      const id = name === 'login' ? await login(req.body, req.ip) : await operation(req.body)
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
    await updateProfileAndSync(res.locals.userId, profile)
    publishRealtime({ kind: 'group', userId: res.locals.userId, notice: {} })
    res.json(await getProfile(res.locals.userId))
  })
  return router
}
