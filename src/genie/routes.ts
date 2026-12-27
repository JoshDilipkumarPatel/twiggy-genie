import { mealRoutes } from '../meals.ts'
import { hybridEnabled } from './nvidia.ts'
import { hasHostedQuotaConfig } from './quota.ts'
import { Router } from 'express'
import express from 'express'
import { z } from 'zod'
import { authenticate, onSessionRevoked } from '../accounts.ts'
import { inputs, resetCart, runTool } from '../commerce/index.ts'
import { listUserOrders, onUserOrderChange } from '../commerce/orders.ts'
import { groups, notifyGroupChange } from '../commerce/groups.ts'
import { pool } from '../db.ts'
import { Fault } from '../errors.ts'
import { withGenieTools } from '../mcp-client.ts'
import { adjustSseCount, getObservabilitySnapshot } from '../metrics.ts'
import { applySavedPreference, getPreferences, savePreferences } from '../preferences.ts'
import { limit, origin } from '../web-auth.ts'
import { getContextForUser } from './context.ts'
import { lockUser, runTurn, selectSuggestion, turnSchema } from './flow.ts'
import { getChat } from './state.ts'
import { analyzeCravingImage } from './vision.ts'

function parseCatalogQuery(query: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const strKeys = ['city', 'query', 'cuisine', 'diet', 'spice', 'sort_by', 'dish_name']
  const numKeys = ['max_price', 'max_price_inr', 'min_rating', 'max_eta_minutes', 'max_eta', 'limit', 'cursor']
  for (const key of strKeys) {
    const val = query[key]
    if (typeof val === 'string' && val.trim() !== '') out[key] = val.trim()
  }
  for (const key of numKeys) {
    const val = query[key]
    if (typeof val === 'string' && val.trim() !== '') out[key] = Number(val)
  }
  const spiceLevel = query.spice_level
  if (typeof spiceLevel === 'string' && spiceLevel.trim() !== '') {
    const trimmed = spiceLevel.trim()
    out.spice_level = /^\d+$/.test(trimmed) ? Number(trimmed) : trimmed
  }
  const veg = query.veg
  if (veg === 'true') out.veg = true
  else if (veg === 'false') out.veg = false
  const exclude = query.exclude_allergens
  if (typeof exclude === 'string' && exclude.trim() !== '') {
    out.exclude_allergens = exclude.split(',').map(s => s.trim()).filter(Boolean)
  } else if (Array.isArray(exclude)) {
    out.exclude_allergens = exclude.map(String).map(s => s.trim()).filter(Boolean)
  }
  return out
}

const connections = new Map<string, number>()

export function genieRoutes() {
  const router = Router()
  router.use('/group', groups())
  router.use('/meals', mealRoutes())

  router.get('/restaurants', async (req, res) => {
    res.json(await runTool(res.locals.userId, 'search_restaurants', parseCatalogQuery(req.query as Record<string, unknown>)))
  })

  router.get('/restaurants/:restaurantId/menu', async (req, res) => {
    res.json(await runTool(res.locals.userId, 'get_menu', {
      ...parseCatalogQuery(req.query as Record<string, unknown>),
      restaurant_id: String(req.params.restaurantId),
    }))
  })

  router.get('/cart', async (_req, res) => {
    const cart = await withGenieTools(res.locals.userId, res.locals.session, call => call('view_cart', {}))
    res.json(cart)
  })

  router.post('/cart/edit', async (req, res) => {
    const edit = inputs.add_to_cart.parse(req.body)
    const cart = await lockUser(res.locals.userId, () =>
      withGenieTools(res.locals.userId, res.locals.session, call => call('add_to_cart', edit))
    )
    notifyGroupChange(res.locals.userId)
    res.json(cart)
  })

  router.post('/cart/suggestion', async (req, res) => {
    const { suggestion_id, expected_cart_version } = z.strictObject({
      suggestion_id: z.uuid(),
      expected_cart_version: z.int().nonnegative(),
    }).parse(req.body)
    const cart = await selectSuggestion(res.locals.userId, res.locals.session, suggestion_id, expected_cart_version)
    notifyGroupChange(res.locals.userId)
    res.json(cart)
  })

  router.post('/cart/reset', async (req, res) => {
    const { cart_version } = z.strictObject({ cart_version: z.int().nonnegative() }).parse(req.body)
    const cart = await lockUser(res.locals.userId, () => resetCart(res.locals.userId, cart_version))
    notifyGroupChange(res.locals.userId)
    res.json(cart)
  })

  router.get('/preferences', async (_req, res) => {
    res.json(await getPreferences(res.locals.userId))
  })

  router.put('/preferences', async (req, res) => {
    res.json(await savePreferences(res.locals.userId, req.body))
  })

  router.post('/preferences/apply', async (req, res) => {
    res.json(await applySavedPreference(res.locals.userId, req.body))
  })

  router.post('/vision/craving', limit(10), express.json({ limit: '4mb', strict: true }), async (req, res) => {
    res.json(await analyzeCravingImage(req.body))
  })

  router.get('/context', async (_req, res) => {
    res.json(await getContextForUser(res.locals.userId))
  })

  router.get('/observability', (_req, res) => {
    res.json({
      ...getObservabilitySnapshot(res.locals.userId),
      planner: hybridEnabled() && process.env.NVIDIA_API_KEY && hasHostedQuotaConfig()
        ? 'NVIDIA hybrid'
        : hybridEnabled()
          ? 'NVIDIA hybrid (offline fallback)'
          : process.env.GENIE_PROVIDER ?? 'offline',
      mcp_url: origin + '/mcp',
      oauth_discovery_url: origin + '/.well-known/oauth-protected-resource',
    })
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
      const streamDelayMs = process.env.NODE_ENV === 'test' ? 0 : 14
      await runTurn(res.locals.userId, res.locals.session, turn, emit, { streamDelayMs })
    } catch (error) {
      emit({ type: 'error', error: error instanceof Fault ? error.code : 'SERVICE_ERROR' })
    } finally {
      if (!res.destroyed) res.end()
    }
  })

  router.get('/orders', async (_req, res) => {
    res.json(await listUserOrders(res.locals.userId))
  })

  router.post('/orders/preview', async (req, res) => {
    res.json(await runTool(res.locals.userId, 'preview_order', req.body ?? {}, 'external'))
  })

  router.post('/orders', async (req, res) => {
    res.json(await runTool(res.locals.userId, 'place_order', req.body ?? {}, 'external'))
  })

  // Keep /orders/events registered BEFORE /orders/:orderId so SSE is never captured as an order ID.
  router.get('/orders/events', async (_req, res) => {
    const { userId, session } = res.locals as { userId: string; session: string }
    const count = connections.get(userId) ?? 0
    if (count >= 3) throw new Fault('STREAM_LIMIT', 429)
    connections.set(userId, count + 1)
    adjustSseCount('orders', 1)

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

    async function push() {
      if (closed) return
      if (busy) {
        pendingPush = true
        return
      }
      busy = true
      try {
        await authenticate(session, ['web'])
        if (closed) return
        const snapshot = JSON.stringify(await listUserOrders(userId))
        if (closed) return
        if (snapshot !== lastSnapshot) {
          lastSnapshot = snapshot
          res.write(`event: orders\ndata: ${snapshot}\n\n`)
        } else {
          res.write('event: heartbeat\ndata: {}\n\n')
        }
        if (res.writableLength > 262_144) closeStream()
      } catch {
        closeStream()
      } finally {
        busy = false
        if (pendingPush && !closed) {
          pendingPush = false
          void push()
        }
      }
    }

    const unsubscribeOrders = onUserOrderChange(userId, () => {
      void push()
    })
    const unsubscribeRevoke = onSessionRevoked(session, () => {
      closeStream()
    })
    // Reconcile on heartbeat too. Other workers can advance orders without emitting on this process.
    const heartbeat = setInterval(() => {
      void push()
    }, 15_000)

    res.once('close', () => {
      closed = true
      clearInterval(heartbeat)
      unsubscribeOrders()
      unsubscribeRevoke()
      const current = (connections.get(userId) ?? 1) - 1
      if (current <= 0) connections.delete(userId)
      else connections.set(userId, current)
      adjustSseCount('orders', -1)
    })

    await push()
  })

  router.post('/orders/:orderId/reorder', async (req, res) => {
    const orderId = z.uuid().parse(req.params.orderId)
    const { rows } = await pool.query<{ dish_id: string; quantity: number }>(
      `SELECT i.dish_id, i.quantity
         FROM orders o
         JOIN order_items i USING (order_id)
        WHERE o.user_id = $1 AND o.order_id = $2
        ORDER BY i.dish_id`,
      [res.locals.userId, orderId]
    )
    if (!rows.length) throw new Fault('ORDER_NOT_FOUND', 404)
    const cart = await lockUser(res.locals.userId, async () => {
      const current = await withGenieTools(res.locals.userId, res.locals.session, call => call('view_cart', {}))
      return withGenieTools(res.locals.userId, res.locals.session, call => call('add_to_cart', {
        items: rows.map(({ dish_id, quantity }) => ({ dish_id, quantity })),
        allow_split: true,
        expected_cart_version: current.cart_version,
      }))
    })
    notifyGroupChange(res.locals.userId)
    res.json(cart)
  })

  router.post('/orders/:orderId/cancel', async (req, res) => {
    res.json(await runTool(res.locals.userId, 'cancel_order', {
      ...(req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}),
      order_id: String(req.params.orderId),
    }, 'external'))
  })

  router.get('/orders/:orderId', async (req, res) => {
    res.json(await runTool(res.locals.userId, 'track_order', {
      order_id: String(req.params.orderId),
    }, 'external'))
  })

  return router
}
