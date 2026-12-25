import { Router } from 'express'
import { z } from 'zod'
import { authenticate, onSessionRevoked } from '../accounts.ts'
import { inputs, resetCart } from '../commerce/index.ts'
import { listUserOrders, onUserOrderChange } from '../commerce/orders.ts'
import { Fault } from '../errors.ts'
import { withGenieTools } from '../mcp-client.ts'
import { limit } from '../web-auth.ts'
import { lockUser, runTurn, turnSchema } from './flow.ts'
import { getChat } from './state.ts'
import { groups } from '../commerce/groups.ts'

const connections = new Map<string, number>()

export function genieRoutes() {
  const router = Router()
  router.use('/group', groups())

  router.get('/cart', async (_req, res) => {
    const cart = await withGenieTools(res.locals.userId, res.locals.session, call => call('view_cart', {}))
    res.json(cart)
  })

  router.post('/cart/edit', async (req, res) => {
    const edit = inputs.add_to_cart.parse(req.body)
    const cart = await lockUser(res.locals.userId, () =>
      withGenieTools(res.locals.userId, res.locals.session, call => call('add_to_cart', edit))
    )
    res.json(cart)
  })

  router.post('/cart/reset', async (req, res) => {
    const { cart_version } = z.strictObject({ cart_version: z.int().nonnegative() }).parse(req.body)
    const cart = await lockUser(res.locals.userId, () => resetCart(res.locals.userId, cart_version))
    res.json(cart)
  })

  router.get('/chat', async (_req, res) => {
    res.json(await getChat(res.locals.userId, res.locals.session))
  })

  router.post('/chat', limit(30), async (req, res) => {
    const turn = turnSchema.parse(req.body)
    res.set({
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'X-Accel-Buffering': 'no',
    })
    const emit = (event: object) => {
      if (!res.destroyed && !res.writableEnded) {
        res.write(JSON.stringify(event) + '\n')
      }
    }
    try {
      await runTurn(res.locals.userId, res.locals.session, turn, emit)
    } catch (error) {
      emit({ type: 'error', error: error instanceof Fault ? error.code : 'SERVICE_ERROR' })
    } finally {
      if (!res.destroyed) res.end()
    }
  })

  router.get('/orders', async (_req, res) => {
    res.json(await listUserOrders(res.locals.userId))
  })

  router.get('/orders/events', async (_req, res) => {
    const { userId, session } = res.locals as { userId: string; session: string }
    const count = connections.get(userId) ?? 0
    if (count >= 3) throw new Fault('STREAM_LIMIT', 429)
    connections.set(userId, count + 1)

    res.set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    res.flushHeaders()

    let closed = false
    let busy = false
    let pendingPush = false
    let lastSnapshot = ''

    const closeStream = () => {
      if (closed) return
      closed = true
      if (!res.destroyed && !res.writableEnded) res.end()
    }

    async function push(heartbeatOnly = false) {
      if (closed) return
      if (busy) {
        pendingPush = true
        return
      }
      busy = true
      try {
        await authenticate(session, ['web'])
        if (closed) return
        if (heartbeatOnly) {
          res.write('event: heartbeat\ndata: {}\n\n')
        } else {
          const snapshot = JSON.stringify(await listUserOrders(userId))
          if (closed) return
          if (snapshot !== lastSnapshot) {
            lastSnapshot = snapshot
            res.write(`event: orders\ndata: ${snapshot}\n\n`)
          } else {
            res.write('event: heartbeat\ndata: {}\n\n')
          }
        }
        if (res.writableLength > 262_144) closeStream()
      } catch {
        closeStream()
      } finally {
        busy = false
        if (pendingPush && !closed) {
          pendingPush = false
          void push(false)
        }
      }
    }

    const unsubscribeOrders = onUserOrderChange(userId, () => {
      void push(false)
    })
    const unsubscribeRevoke = onSessionRevoked(session, () => {
      closeStream()
    })
    // Lightweight 15s heartbeat validates session revocation without hammering PostgreSQL.
    const heartbeat = setInterval(() => {
      void push(true)
    }, 15_000)

    res.once('close', () => {
      closed = true
      clearInterval(heartbeat)
      unsubscribeOrders()
      unsubscribeRevoke()
      const current = (connections.get(userId) ?? 1) - 1
      if (current <= 0) connections.delete(userId)
      else connections.set(userId, current)
    })

    await push(false)
  })

  return router
}
