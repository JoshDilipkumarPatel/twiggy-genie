import { randomBytes } from 'node:crypto'
import { Router } from 'express'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { authenticate, onSessionRevoked } from '../accounts.ts'
import { pool, tx } from '../db.ts'
import { Fault } from '../errors.ts'
import { adjustSseCount } from '../metrics.ts'
import { publishRealtime, subscribeRealtime } from '../realtime.ts'
import { digest, editCart, effectiveLimits, expectVersion, lockCart, quote, quoteReadOnly, readContext, requireEligible } from './cart.ts'
import { discover, type Profile } from './catalog.ts'
import { outputs } from './schemas.ts'
import { DELIVERY_FEE_PAISE } from '../policy-constants.ts'
import { limit } from '../web-auth.ts'

const version = z.int().nonnegative()
const invite = z.strictObject({ token: z.string().regex(/^[\w-]{43}$/) })
const addition = invite.extend({ dish_id: z.string().min(1).max(100), cart_version: version })
const inactive = () => new Fault('GROUP_INACTIVE', 410)

export type GroupChangeNotice = {
  actor?: string
  dish_name?: string
  restaurant_name?: string
  cart_version?: number
}

const groupConnections = new Map<string, number>()

export function notifyGroupChange(ownerId: string, notice: GroupChangeNotice = {}) {
  publishRealtime({ kind: 'group', userId: ownerId, notice })
}

export function onGroupChange(ownerId: string, listener: (notice: GroupChangeNotice) => void) {
  return subscribeRealtime('group', ownerId, payload => listener(payload as GroupChangeNotice))
}

async function resolveContributorLabel(db: PoolClient, ownerId: string, guestId: string): Promise<string> {
  const { rows: [existing] } = await db.query<{ contributor_label: string }>(
    'SELECT contributor_label FROM group_contributions WHERE owner_id = $1 AND contributor_id = $2 LIMIT 1',
    [ownerId, guestId]
  )
  if (existing) return existing.contributor_label
  const { rows: [user] } = await db.query<{ email: string | null }>('SELECT email FROM users WHERE id = $1', [guestId])
  const local = user?.email?.split('@')[0] ?? ''
  // Avoid leaking UUIDs, demo prefixes, or test addresses; use a friendly name only for plain human names.
  if (local && !/^(?:demo-|test)/i.test(local) && /^[a-zA-Z]{2,18}(?:[._][a-zA-Z]+)?$/.test(local) && !/[0-9a-f]{8}/i.test(local)) {
    const first = local.split(/[._]/)[0]
    if (first.length >= 2) return first[0].toUpperCase() + first.slice(1).toLowerCase()
  }
  const { rows: [countRow] } = await db.query<{ n: number }>(
    'SELECT count(DISTINCT contributor_id)::int AS n FROM group_contributions WHERE owner_id = $1 AND contributor_id <> $1',
    [ownerId]
  )
  return `Guest ${(countRow?.n ?? 0) + 1}`
}

export type GroupSummary = {
  active: boolean
  expires_at: string | null
  cart_version: number
  total_paise: number
  fees_paise: number
  items: Array<{
    dish_id: string
    dish_name: string
    restaurant_name: string
    quantity: number
    contributors: Array<{ label: string; is_host: boolean; quantity: number; subtotal_paise: number }>
  }>
  splits: Array<{
    label: string
    is_host: boolean
    items_count: number
    subtotal_paise: number
    fee_share_paise: number
    total_paise: number
  }>
}

export async function buildGroupSummary(ownerId: string): Promise<GroupSummary> {
  const [{ rows: [link] }, ctx, { rows: contribs }] = await Promise.all([
    pool.query<{ expires_at: Date }>(
      'SELECT expires_at FROM group_links WHERE owner_id = $1 AND expires_at > clock_timestamp()',
      [ownerId]
    ),
    readContext(ownerId),
    pool.query<{ contributor_id: string; contributor_label: string; dish_id: string; quantity: number }>(
      `SELECT contributor_id, contributor_label, dish_id, quantity
         FROM group_contributions
        WHERE owner_id = $1
        ORDER BY contributor_label, dish_id`,
      [ownerId]
    ),
  ])
  const cart = await quoteReadOnly(ctx)
  const byDish = new Map<string, Array<{ contributor_id: string; label: string; quantity: number }>>()
  for (const row of contribs) {
    const list = byDish.get(row.dish_id) ?? []
    list.push({ contributor_id: row.contributor_id, label: row.contributor_label, quantity: Number(row.quantity) })
    byDish.set(row.dish_id, list)
  }

  const splitMap = new Map<string, { label: string; is_host: boolean; items_count: number; subtotal_paise: number }>()
  const addSplit = (key: string, label: string, is_host: boolean, qty: number, subtotal: number) => {
    const existing = splitMap.get(key) ?? { label, is_host, items_count: 0, subtotal_paise: 0 }
    existing.items_count += qty
    existing.subtotal_paise += subtotal
    splitMap.set(key, existing)
  }

  const items = cart.items.map(item => {
    const restaurant_name =
      cart.deliveries?.find(d => d.dish_ids.includes(item.dish_id))?.restaurant_name ??
      cart.restaurant_name ??
      ''
    const rawContribs = byDish.get(item.dish_id) ?? []
    let remaining = item.quantity
    const contributors: GroupSummary['items'][number]['contributors'] = []
    for (const c of rawContribs) {
      if (c.contributor_id === ownerId || remaining <= 0) continue
      const qty = Math.min(c.quantity, remaining)
      remaining -= qty
      const subtotal = qty * item.price_paise
      contributors.push({ label: c.label, is_host: false, quantity: qty, subtotal_paise: subtotal })
      addSplit(c.contributor_id, c.label, false, qty, subtotal)
    }
    if (remaining > 0) {
      const subtotal = remaining * item.price_paise
      contributors.unshift({ label: 'Host', is_host: true, quantity: remaining, subtotal_paise: subtotal })
      addSplit(ownerId, 'Host', true, remaining, subtotal)
    }
    return {
      dish_id: item.dish_id,
      dish_name: item.name,
      restaurant_name,
      quantity: item.quantity,
      contributors,
    }
  })

  const rawSplits = [...splitMap.values()].sort((a, b) => (a.is_host === b.is_host ? a.label.localeCompare(b.label) : a.is_host ? -1 : 1))
  const participantCount = rawSplits.length
  const baseFee = participantCount > 0 ? Math.floor(cart.fees_paise / participantCount) : 0
  let remainder = participantCount > 0 ? cart.fees_paise - baseFee * participantCount : 0
  const splits = rawSplits.map(entry => {
    const fee_share_paise = baseFee + (entry.is_host ? remainder : 0)
    if (entry.is_host) remainder = 0
    return {
      ...entry,
      fee_share_paise,
      total_paise: entry.subtotal_paise + fee_share_paise,
    }
  })
  // If host has no items left in the cart (all added by guests), assign remainder to the first participant so totals always match.
  if (remainder > 0 && splits.length > 0) {
    splits[0].fee_share_paise += remainder
    splits[0].total_paise += remainder
  }

  return {
    active: Boolean(link),
    expires_at: link ? link.expires_at.toISOString() : null,
    cart_version: cart.cart_version,
    total_paise: cart.total_paise,
    fees_paise: cart.fees_paise,
    items,
    splits,
  }
}

export function groups() {
  const router = Router()
  router.use(limit(90))
  router.get('/status', async (_req, res) => {
    const { rows: [row] } = await pool.query<{ expires_at: Date }>(
      'SELECT expires_at FROM group_links WHERE owner_id = $1 AND expires_at > clock_timestamp()',
      [res.locals.userId]
    )
    res.json({ active: Boolean(row), expires_at: row ? row.expires_at.toISOString() : null })
  })
  router.get('/summary', async (_req, res) => {
    res.json(await buildGroupSummary(res.locals.userId))
  })
  router.get('/events', async (_req, res) => {
    const { userId, session } = res.locals as { userId: string; session: string }
    const count = groupConnections.get(userId) ?? 0
    if (count >= 3) throw new Fault('STREAM_LIMIT', 429)
    groupConnections.set(userId, count + 1)
    adjustSseCount('group', 1)

    res.set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    res.flushHeaders()

    let closed = false
    let busy = false
    let pendingPush = false
    let pendingNotice: GroupChangeNotice | undefined

    const closeStream = () => {
      if (closed) return
      closed = true
      if (!res.destroyed && !res.writableEnded) res.end()
    }

    async function push(heartbeatOnly = false, notice?: GroupChangeNotice) {
      if (closed) return
      if (busy) {
        if (!heartbeatOnly) {
          pendingPush = true
          pendingNotice = notice
        }
        return
      }
      busy = true
      try {
        await authenticate(session, ['web'])
        if (closed) return
        if (heartbeatOnly) {
          res.write('event: heartbeat\ndata: {}\n\n')
        } else {
          const summary = await buildGroupSummary(userId)
          if (closed) return
          res.write(`event: group\ndata: ${JSON.stringify({ summary, notice: notice ?? null })}\n\n`)
        }
        if (res.writableLength > 262_144) closeStream()
      } catch {
        closeStream()
      } finally {
        busy = false
        if (pendingPush && !closed) {
          const nextNotice = pendingNotice
          pendingPush = false
          pendingNotice = undefined
          void push(false, nextNotice)
        }
      }
    }

    const unsubscribeGroup = onGroupChange(userId, notice => {
      void push(false, notice)
    })
    const unsubscribeRevoke = onSessionRevoked(session, () => {
      closeStream()
    })
    const heartbeat = setInterval(() => {
      void push(true)
    }, 15_000)

    res.once('close', () => {
      closed = true
      clearInterval(heartbeat)
      unsubscribeGroup()
      unsubscribeRevoke()
      const current = (groupConnections.get(userId) ?? 1) - 1
      if (current <= 0) groupConnections.delete(userId)
      else groupConnections.set(userId, current)
      adjustSseCount('group', -1)
    })

    await push(false)
  })
  router.post('/create', async (req, res) => {
    const { cart_version } = z.strictObject({ cart_version: version }).parse(req.body)
    const token = randomBytes(32).toString('base64url')
    await tx(async db => {
      const ctx = await lockCart(db, res.locals.userId)
      expectVersion(ctx.state, cart_version)
      const cart = await quote(ctx)
      requireEligible(cart)
      await db.query(
        `INSERT INTO group_links(owner_id,token_hash,restaurant_id,policy_version,expires_at)
         VALUES ($1,$2,$3,$4,clock_timestamp()+interval '30 minutes')
         ON CONFLICT (owner_id) DO UPDATE SET token_hash=excluded.token_hash, restaurant_id=excluded.restaurant_id,
           policy_version=excluded.policy_version, expires_at=excluded.expires_at`,
        [ctx.profile.user_id, digest(token), cart.restaurant_id, ctx.profile.policy_version]
      )
    })
    notifyGroupChange(res.locals.userId)
    res.json({ token })
  })
  router.post('/close', async (_req, res) => {
    await pool.query('DELETE FROM group_links WHERE owner_id=$1', [res.locals.userId])
    notifyGroupChange(res.locals.userId)
    res.sendStatus(204)
  })
  router.post(['/view', '/add'], async (req, res) => {
    const input = req.path === '/add' ? addition.parse(req.body) : invite.parse(req.body)
    const hash = digest(input.token)
    const guest = res.locals.userId
    let notice: GroupChangeNotice | undefined
    let ownerId = ''
    const shared = await tx(async db => {
      const { rows: [link] } = await db.query('SELECT owner_id FROM group_links WHERE token_hash=$1', [hash])
      if (!link || link.owner_id === guest) throw inactive()
      ownerId = link.owner_id
      // Stable lock order across owner, guest, and existing contributors prevents deadlocks.
      const { rows: existingContribs } = await db.query<{ contributor_id: string }>(
        `SELECT DISTINCT contributor_id
           FROM group_contributions
          WHERE owner_id = $1 AND contributor_id <> $1
          ORDER BY contributor_id`,
        [link.owner_id]
      )
      const lockIds = [...new Set([guest, link.owner_id, ...existingContribs.map(r => r.contributor_id)])].sort()
      const { rows } = await db.query<Profile>(
        'SELECT * FROM profiles WHERE user_id = ANY($1::uuid[]) ORDER BY user_id FOR UPDATE', [lockIds]
      )
      const member = rows.find(p => p.user_id === guest)
      // Re-verify contributor set after acquiring the owner lock before entering lockCart
      // so we never lock a newly added contributor out of UUID order (avoids 40P01 deadlocks).
      const { rows: verifiedContribs } = await db.query<{ contributor_id: string }>(
        `SELECT DISTINCT contributor_id
           FROM group_contributions
          WHERE owner_id = $1 AND contributor_id <> $1
          ORDER BY contributor_id`,
        [link.owner_id]
      )
      if (verifiedContribs.length !== existingContribs.length ||
          verifiedContribs.some((r, i) => r.contributor_id !== existingContribs[i].contributor_id)) {
        throw new Fault('CART_CHANGED', 409)
      }
      const ctx = await lockCart(db, link.owner_id)
      const { rows: [group] } = await db.query(
        `SELECT restaurant_id FROM group_links WHERE token_hash=$1
          AND owner_id=$2 AND policy_version=$3 AND expires_at>clock_timestamp() FOR UPDATE`,
        [hash, link.owner_id, ctx.profile.policy_version]
      )
      if (!group || !member || ctx.profile.city !== member.city) throw inactive()
      // Enforce the guest's diet, allergens, and budget via live contributors instead of
      // persisting private guest limits onto the host's carts row.
      if (!ctx.contributors.some(p => p.user_id === member.user_id)) {
        ctx.contributors = [...ctx.contributors, member]
      }
      const isAdd = 'dish_id' in input
      const cart = isAdd
        ? await editCart(ctx, {
            allow_split: true,
            operation: 'add',
            dish_id: input.dish_id as string,
            quantity: 1,
            expected_cart_version: (input as z.infer<typeof addition>).cart_version,
          })
        : await quote(ctx)
      if (!cart.restaurant_id) throw inactive()
      if (!cart.eligible) throw new Fault('GROUP_LIMITS', 409)
      if (isAdd) {
        const addedDishId = input.dish_id as string
        const actor = await resolveContributorLabel(db, link.owner_id, guest)
        await db.query(
          `INSERT INTO group_contributions(owner_id, contributor_id, contributor_label, dish_id, quantity, updated_at)
           VALUES ($1, $2, $3, $4, 1, now())
           ON CONFLICT (owner_id, contributor_id, dish_id) DO UPDATE SET
             quantity = LEAST(20, group_contributions.quantity + 1),
             updated_at = now()`,
          [link.owner_id, guest, actor, addedDishId]
        )
        const dishInfo = cart.items.find(i => i.dish_id === addedDishId)
        const kitchen = cart.deliveries?.find(d => d.dish_ids.includes(addedDishId))?.restaurant_name ?? cart.restaurant_name ?? ''
        notice = { actor, dish_name: dishInfo?.name, restaurant_name: kitchen, cart_version: cart.cart_version }
      }
      const { rows: contribRows } = await db.query<{ dish_id: string; contributor_label: string; quantity: number }>(
        'SELECT dish_id, contributor_label, quantity FROM group_contributions WHERE owner_id = $1 ORDER BY contributor_label',
        [link.owner_id]
      )
      const labelByDish = new Map<string, string[]>()
      for (const r of contribRows) {
        const arr = labelByDish.get(r.dish_id) ?? []
        arr.push(r.contributor_label)
        labelByDish.set(r.dish_id, arr)
      }
      const results = outputs.search_restaurants.parse(await discover(db, ctx.profile, effectiveLimits(ctx.state, ctx.contributors), { limit: 25 }, undefined, true))
      const existing = new Set(cart.deliveries?.map(d => d.restaurant_id) ?? [cart.restaurant_id])
      const choices = results.restaurants.flatMap(r => {
        const fee = existing.has(r.restaurant_id) ? 0 : DELIVERY_FEE_PAISE
        return r.dishes.filter(d => d.price_paise + fee + cart.total_paise <= Math.round(cart.max_total * 100)
          && (ctx.quantities.get(d.dish_id) ?? 0) < 20)
          .map(d => ({
            id: d.dish_id, name: d.name, price: d.price_paise, allergens: d.allergens,
            restaurant: r.name, fee, eta: d.eta_minutes,
          }))
      }).sort((a, b) => a.fee - b.fee)
      // Preserve the exact 5 top-level keys required by tests/sharing.integration.ts.
      return {
        restaurant: cart.restaurant_name,
        version: cart.cart_version,
        total: cart.total_paise,
        lines: cart.items.map(d => ({
          name: d.name,
          quantity: d.quantity,
          restaurant: cart.deliveries?.find(k => k.dish_ids.includes(d.dish_id))?.restaurant_name ?? cart.restaurant_name,
          ...(labelByDish.has(d.dish_id) ? { added_by: labelByDish.get(d.dish_id)!.join(', ') } : {}),
        })),
        choices,
      }
    })
    if (notice && ownerId) notifyGroupChange(ownerId, notice)
    res.json(shared)
  })
  return router
}
