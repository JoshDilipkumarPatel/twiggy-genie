import { hooks } from '../hooks.ts'
import type { z } from 'zod'
import { pool, tx } from '../db.ts'
import { Fault } from '../errors.ts'
import { editCart, effectiveLimits, expectVersion, lockCart, quoteReadOnly, readContext, reset } from './cart.ts'
import { discover } from './catalog.ts'
import { place, preview } from './checkout.ts'
import { getOrder, notifyOrderChange, trackOrderReadOnly } from './orders.ts'
import { inputs, outputs, type Channel, type ToolName } from './schemas.ts'

export { inputs, outputs } from './schemas.ts'
export type { Cart, Channel, Dish, Order, Preview, ToolName } from './schemas.ts'
export { advanceOrders, listUserOrders } from './orders.ts'

const REQUIRED_NON_EMPTY_FIELDS = new Set(['confirmation_id', 'order_id', 'restaurant_id'])

function normalizeToolArgs(name: ToolName, args: unknown): unknown {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args
  const shape = inputs[name].shape as Record<string, z.ZodTypeAny>
  const normalized: Record<string, unknown> = { ...(args as Record<string, unknown>) }
  for (const [k, v] of Object.entries(normalized)) {
    if (!Object.hasOwn(shape, k)) continue
    if (v === null || (typeof v === 'string' && v.trim() === '')) {
      if (!REQUIRED_NON_EMPTY_FIELDS.has(k)) delete normalized[k]
      continue
    }
    if (k === 'diet' && typeof v === 'string') {
      const cleaned = v.trim().toLowerCase().replace(/\s+/g, '_')
      normalized[k] = cleaned === 'non_vegetarian' || cleaned === 'non-vegetarian' ? 'non-veg' : cleaned
    } else if ((k === 'spice' || k === 'spice_level') && typeof v === 'string') {
      normalized[k] = v.trim().toLowerCase()
    }
  }
  return normalized
}

type Invocation = {
  [T in ToolName]: { name:T, args:z.infer<(typeof inputs)[T]> }
}[ToolName]

// Reject malformed input before taking locks or even creating a cart row.
function parse(name: ToolName, args: unknown): Invocation {
  const result = inputs[name].safeParse(normalizeToolArgs(name, args))
  if (!result.success) {
    const invalid_fields = result.error.issues
      .map(i => (i.path.length ? i.path.join('.') : i.code))
      .slice(0, 5)
      .join(', ')
    throw new Fault('INVALID_ARGUMENTS', 400, invalid_fields ? { invalid_fields } : undefined)
  }
  return {name, args:result.data} as Invocation
}

export function runTool<T extends ToolName>(
  userId: string,
  name: T,
  args: unknown,
  channel?: Channel
): Promise<z.infer<(typeof outputs)[T]>>
export async function runTool(
  userId: string,
  name: ToolName,
  args: unknown,
  channel: Channel = 'external'
) {
  if (!Object.hasOwn(inputs, name)) throw new Fault('UNKNOWN_TOOL', 404)
  const started = performance.now()
  const source = channel === 'external' ? 'mcp' : channel
  try {
    const out = await executeTool(userId, parse(name, args), channel)
    hooks.record(userId, source, name, performance.now() - started, true)
    return out
  } catch (err) {
    hooks.record(userId, source, name, performance.now() - started, false, err instanceof Fault ? err.code : 'SERVICE_ERROR')
    throw err
  }
}

async function executeTool(
  userId: string,
  {name, args}: Invocation,
  channel: Channel
) {

  // Read-only tools avoid FOR UPDATE row locks and lazy cart inserts.
  if (name === 'search_restaurants') {
    const ctx = await readContext(userId)
    const limits = effectiveLimits(ctx.state, ctx.contributors)
    return outputs.search_restaurants.parse(await discover(pool, ctx.profile, limits, args))
  }
  if (name === 'get_menu') {
    const ctx = await readContext(userId)
    const limits = effectiveLimits(ctx.state, ctx.contributors)
    return outputs.get_menu.parse(await discover(pool, ctx.profile, limits, args, args.restaurant_id))
  }
  if (name === 'view_cart') {
    const ctx = await readContext(userId)
    return outputs.view_cart.parse(await quoteReadOnly(ctx))
  }
  if (name === 'track_order') {
    const { order_id } = args
    return outputs.track_order.parse(await trackOrderReadOnly(userId, order_id))
  }

  if (name === 'cancel_order') {
    const { order_id, idempotency_key } = args
    const validated = await tx(async db => {
      const profile = await db.query('SELECT 1 FROM profiles WHERE user_id = $1 FOR UPDATE', [userId])
      if (!profile.rowCount) throw new Fault('UNAUTHORIZED', 401)
      return outputs.cancel_order.parse(await getOrder(db, userId, order_id, true, idempotency_key))
    })
    if (validated.status !== 'CANCELLED') {
      throw new Fault('CANCEL_TOO_LATE', 409)
    }
    notifyOrderChange(userId)
    return validated
  }

  // Mutating cart and commit tools acquire canonical row locks inside a transaction.
  const validated = await tx(async db => {
    const ctx = await lockCart(db, userId)
    let result: unknown
    switch (name) {
      case 'add_to_cart':
        result = await editCart(ctx, args)
        break
      case 'preview_order':
        result = await preview(ctx, channel, args)
        break
      case 'place_order':
        result = await place(ctx, channel, args)
        break
    }
    // Invalid service output must abort the whole transaction before commit.
    return outputs[name].parse(result)
  })

  if (name === 'place_order') {
    notifyOrderChange(userId)
  }
  if (name === 'add_to_cart' || name === 'place_order') {
    hooks.publish({ kind: 'group', userId, notice: {} })
  }
  return validated
}

// Authenticated, explicit first-party action. This is deliberately not an MCP tool.
export async function resetCart(userId: string, expected_cart_version: number) {
  const result = await tx(async db => {
    const ctx = await lockCart(db, userId)
    expectVersion(ctx.state, expected_cart_version)
    return outputs.view_cart.parse(await reset(ctx))
  })
  hooks.publish({ kind: 'group', userId, notice: {} })
  return result
}

export { updateKitchenNote } from './cart.ts'
export { onUserOrderChange, reorderLines } from './orders.ts'
export { tokenizeQuery, tokenMatchKind } from './catalog.ts'
export { groupStatus, createGroup, closeGroup, sharedCart, buildGroupSummary, onGroupChange, notifyGroupChange } from './groups.ts'

export async function eligibleMenu(userId:string) {
  const { profile, state, contributors } = await readContext(userId)
  return discover(pool, profile, effectiveLimits(state, contributors), {limit:25}, undefined, true)
}
