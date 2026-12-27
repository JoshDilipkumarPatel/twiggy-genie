import { Router } from 'express'
import { z } from 'zod'
import { authenticate, onSessionRevoked } from '../accounts.ts'
import { inputs, resetCart, runTool, listUserOrders, onUserOrderChange, reorderLines } from '../commerce/index.ts'
import { Fault } from '../errors.ts'
import { openSseStream } from '../realtime.ts'
import { selectSuggestion } from '../genie/suggestions.ts'

function pickScalar(value: unknown): string | undefined {
  const raw = Array.isArray(value) ? value.at(-1) : value
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
}

function parseCatalogQuery(query: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const strKeys = ['city', 'query', 'cuisine', 'diet', 'spice', 'sort_by', 'dish_name']
  const numKeys = ['max_price', 'max_price_inr', 'min_rating', 'max_eta_minutes', 'max_eta', 'limit', 'cursor']
  for (const key of strKeys) {
    const val = pickScalar(query[key])
    if (val !== undefined) out[key] = val
  }
  for (const key of numKeys) {
    const val = pickScalar(query[key])
    if (val !== undefined) out[key] = Number(val)
  }
  const spiceLevel = pickScalar(query.spice_level)
  if (spiceLevel !== undefined) {
    out.spice_level = /^\d+$/.test(spiceLevel) ? Number(spiceLevel) : spiceLevel
  }
  const veg = pickScalar(query.veg)
  if (veg === 'true') out.veg = true
  else if (veg === 'false') out.veg = false
  const exclude = query.exclude_allergens
  if (typeof exclude === 'string' && exclude.trim() !== '') {
    out.exclude_allergens = exclude.split(',').map(s => s.trim()).filter(Boolean)
  } else if (Array.isArray(exclude)) {
    out.exclude_allergens = exclude.flatMap(v => String(v).split(',')).map(s => s.trim()).filter(Boolean)
  }
  return out
}

export function commerceRoutes() {
  const router = Router()
  router.get('/restaurants', async (req, res) => {
    res.json(await runTool(res.locals.userId, 'search_restaurants', parseCatalogQuery(req.query as Record<string, unknown>), 'web'))
  })

  router.get('/restaurants/:restaurantId/menu', async (req, res) => {
    res.json(await runTool(res.locals.userId, 'get_menu', {
      ...parseCatalogQuery(req.query as Record<string, unknown>),
      restaurant_id: String(req.params.restaurantId),
    }, 'web'))
  })

  router.get('/cart', async (_req, res) => {
    const cart = await runTool(res.locals.userId, 'view_cart', {}, 'web')
    res.json(cart)
  })

  router.post('/cart/edit', async (req, res) => {
    const edit = inputs.add_to_cart.parse(req.body)
    const cart = await runTool(res.locals.userId, 'add_to_cart', edit, 'web')
    res.json(cart)
  })

  router.post('/cart/suggestion', async (req, res) => {
    const { suggestion_id, expected_cart_version } = z.strictObject({
      suggestion_id: z.uuid(),
      expected_cart_version: z.int().nonnegative(),
    }).parse(req.body)
    const cart = await selectSuggestion(res.locals.userId, res.locals.session, suggestion_id, expected_cart_version)
    res.json(cart)
  })

  router.post('/cart/reset', async (req, res) => {
    const { cart_version } = z.strictObject({ cart_version: z.int().nonnegative() }).parse(req.body)
    const cart = await resetCart(res.locals.userId, cart_version)
    res.json(cart)
  })

  router.get('/orders', async (_req, res) => {
    res.json(await listUserOrders(res.locals.userId))
  })

  router.post('/orders/preview', async (req, res) => {
    res.json(await runTool(res.locals.userId, 'preview_order', req.body ?? {}, 'web'))
  })

  router.post('/orders', async (req, res) => {
    res.json(await runTool(res.locals.userId, 'place_order', req.body ?? {}, 'web'))
  })

  // Keep /orders/events registered BEFORE /orders/:orderId so SSE is never captured as an order ID.
  router.get('/orders/events', async (_req, res) => {
    const { userId, session } = res.locals as { userId: string; session: string }
    await openSseStream({
      res,
      kind: 'orders',
      eventName: 'orders',
      userId,
      session,
      verifySession: () => authenticate(session, ['web']),
      loadPayload: async () => JSON.stringify(await listUserOrders(userId)),
      subscribe: push => onUserOrderChange(userId, () => push()),
      onRevoked: close => onSessionRevoked(session, close),
      reconcileOnHeartbeat: true,
    })
  })

  router.post('/orders/:orderId/reorder', async (req, res) => {
    const orderId = z.uuid().parse(req.params.orderId)
    const consent = z.strictObject({
      allow_split: z.boolean().optional(), expected_cart_version: z.int().nonnegative().optional()
    }).parse(req.body ?? {})
    if (consent.allow_split && consent.expected_cart_version === undefined) throw new Fault('CART_CHANGED',409)
    const rows = await reorderLines(res.locals.userId, orderId)
    const expectedVersion =
      consent.expected_cart_version ??
      (await runTool(res.locals.userId, 'view_cart', {}, 'web')).cart_version
    const cart = await runTool(res.locals.userId, 'add_to_cart', {
      items: rows,
      allow_split: consent.allow_split === true,
      expected_cart_version: expectedVersion,
    }, 'web')
    res.json(cart)
  })

  router.post('/orders/:orderId/cancel', async (req, res) => {
    res.json(await runTool(res.locals.userId, 'cancel_order', {
      ...(req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}),
      order_id: String(req.params.orderId),
    }, 'web'))
  })

  router.get('/orders/:orderId', async (req, res) => {
    res.json(await runTool(res.locals.userId, 'track_order', {
      order_id: String(req.params.orderId),
    }, 'web'))
  })

  return router
}
