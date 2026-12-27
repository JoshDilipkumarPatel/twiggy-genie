import { Router } from 'express'
import { authenticate, onSessionRevoked } from '../accounts.ts'
import { limit } from '../app.ts'
import { openSseStream } from '../realtime.ts'
import { buildGroupSummary, onGroupChange, groupStatus, createGroup, closeGroup, sharedCart } from '../commerce/index.ts'

export function groups() {
  const router = Router()
  router.use(limit(90))
  router.get('/status', async (_req, res) => {
    res.json(await groupStatus(res.locals.userId))
  })
  router.get('/summary', async (_req, res) => {
    res.json(await buildGroupSummary(res.locals.userId))
  })
  router.get('/events', async (_req, res) => {
    const { userId, session } = res.locals as { userId: string; session: string }
    await openSseStream({
      res,
      kind: 'group',
      eventName: 'group',
      userId,
      session,
      verifySession: () => authenticate(session, ['web']),
      loadPayload: async notice => JSON.stringify({ summary: await buildGroupSummary(userId), notice: notice ?? null }),
      subscribe: push => onGroupChange(userId, notice => push(notice)),
      onRevoked: close => onSessionRevoked(session, close),
    })
  })
  router.post('/create', async (req, res) => {
    res.json(await createGroup(res.locals.userId, req.body))
  })
  router.post('/close', async (_req, res) => {
    await closeGroup(res.locals.userId)
    res.sendStatus(204)
  })
  router.post('/view', async (req, res) => { res.json(await sharedCart(res.locals.userId, req.body, false)) })
  router.post('/add', async (req, res) => { res.json(await sharedCart(res.locals.userId, req.body, true)) })
  return router
}
