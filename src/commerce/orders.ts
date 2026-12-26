import type { PoolClient } from 'pg'
import { pool, tx } from '../db.ts'
import { Fault } from '../errors.ts'
import { publishRealtime, subscribeRealtime } from '../realtime.ts'
import { digest } from './cart.ts'
import type { Order } from './schemas.ts'

const lifecycle = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']
type Schedule = Pick<Order, 'order_id' | 'status' | 'eta_minutes'> & {
  user_id?: string
  next_transition_at: Date | null
}
// Snapshot the purchased lines, never the current menu or the user's next cart.
// The correlated aggregate keeps order events and items from multiplying each other.
const lineSummary = `o.fees_paise, o.kitchen_note, (
  SELECT COALESCE(json_agg(json_build_object('name',i.name,'quantity',i.quantity,'price_paise',i.price_paise)
    ORDER BY i.dish_id), '[]'::json) FROM order_items i WHERE i.order_id=o.order_id
) AS items`
type Row = { kitchen_note?:string | null } & Required<Pick<Order,'fees_paise'|'items'>> & Schedule & Pick<Order, 'total_paise' | 'restaurant_id' | 'restaurant_name'> & { placed_at: Date }

export function notifyOrderChange(userId: string) {
  publishRealtime({ kind: 'order', userId })
}

export function onUserOrderChange(userId: string, listener: () => void) {
  return subscribeRealtime('order', userId, () => listener())
}

async function transition(db: PoolClient, row: Schedule, status: Order['status'], at: Date) {
  // The simulator runs at 15x. Four stages, each lasting ETA seconds.
  row.status = status
  row.next_transition_at = ['CANCELLED', 'DELIVERED'].includes(status)
    ? null
    : new Date(at.getTime() + row.eta_minutes * 1000)
  await db.query('UPDATE orders SET status=$2,next_transition_at=$3 WHERE order_id=$1', [
    row.order_id,
    status,
    row.next_transition_at,
  ])
  await db.query('INSERT INTO order_events(order_id,status,occurred_at) VALUES($1,$2,$3)', [
    row.order_id,
    status,
    at,
  ])
}

// Caller holds the order row lock. Advance from scheduled timestamps, so delayed
// workers and restarts do not extend the cancellation window or skip history.
async function catchUp(db: PoolClient, row: Schedule, now: Date) {
  while (row.next_transition_at && row.next_transition_at <= now) {
    const next = lifecycle[lifecycle.indexOf(row.status) + 1] as Order['status']
    await transition(db, row, next, row.next_transition_at)
  }
}

async function databaseNow(db: PoolClient): Promise<Date> {
  return (await db.query('SELECT clock_timestamp() AS instant')).rows[0].instant
}

export async function advanceOrders() {
  const affectedUsers = await tx(async db => {
    const { rows } = await db.query<Schedule>(`
      SELECT order_id, user_id, status, eta_minutes, next_transition_at
        FROM orders
       WHERE next_transition_at <= statement_timestamp()
       ORDER BY next_transition_at
       LIMIT 50
         FOR UPDATE SKIP LOCKED`)
    if (!rows.length) return [] as string[]
    const now = await databaseNow(db)
    const users = new Set<string>()
    for (const row of rows) {
      await catchUp(db, row, now)
      if (row.user_id) users.add(row.user_id)
    }
    return [...users]
  })
  for (const userId of affectedUsers) notifyOrderChange(userId)
  return affectedUsers.length
}

async function advanceDueOrdersForUser(userId: string) {
  // Fast non-locking pre-check so read-heavy polling/SSE never acquires row locks when nothing is due.
  const due = await pool.query(
    `SELECT 1 FROM orders
      WHERE user_id = $1 AND next_transition_at IS NOT NULL AND next_transition_at <= clock_timestamp()
      LIMIT 1`,
    [userId]
  )
  if (!due.rowCount) return false
  const advanced = await tx(async db => {
    const { rows } = await db.query<Schedule>(
      `SELECT order_id, status, eta_minutes, next_transition_at
         FROM orders
        WHERE user_id = $1 AND next_transition_at IS NOT NULL AND next_transition_at <= clock_timestamp()
        ORDER BY next_transition_at
        LIMIT 30
          FOR UPDATE SKIP LOCKED`,
      [userId]
    )
    if (!rows.length) return false
    const now = await databaseNow(db)
    for (const row of rows) await catchUp(db, row, now)
    return true
  })
  return advanced
}

// Read-only batched order list for REST and SSE: avoids N+1 FOR UPDATE locks on terminal orders.
export async function listUserOrders(userId: string): Promise<Order[]> {
  await advanceDueOrdersForUser(userId)
  const { rows } = await pool.query<
    Row & { history: Array<{ status: Order['status']; occurred_at: string }> }
  >(
    `SELECT o.order_id, o.status, o.total_paise, o.eta_minutes,
            o.restaurant_id, o.restaurant_name, o.placed_at, ${lineSummary},
            COALESCE(
              json_agg(
                json_build_object('status', e.status, 'occurred_at', e.occurred_at)
                ORDER BY e.event_id
              ) FILTER (WHERE e.event_id IS NOT NULL),
              '[]'::json
            ) AS history
       FROM orders o
       LEFT JOIN order_events e USING (order_id)
      WHERE o.user_id = $1
      GROUP BY o.order_id
      ORDER BY o.placed_at DESC
      LIMIT 30`,
    [userId]
  )
  return rows.map(row => ({
    order_id: row.order_id,
    ...(row.kitchen_note && {kitchen_note:row.kitchen_note}), items: row.items, fees_paise: row.fees_paise,
    status: row.status,
    total_paise: Number(row.total_paise),
    total_inr: Number(row.total_paise) / 100,
    eta_minutes: row.eta_minutes,
    restaurant_id: row.restaurant_id,
    restaurant_name: row.restaurant_name,
    placed_at: row.placed_at.toISOString(),
    history: row.history.map(event => ({
      status: event.status,
      occurred_at: new Date(event.occurred_at).toISOString(),
    })),
  }))
}

export async function getOrder(
  db: PoolClient,
  userId: string,
  orderId: string,
  cancel = false,
  key?: string
): Promise<Order> {
  const { rows: [row] } = await db.query<Row>(
    `SELECT order_id, status, total_paise, eta_minutes, restaurant_id, restaurant_name, placed_at, next_transition_at, ${lineSummary}
       FROM orders o
      WHERE user_id = $1 AND order_id = $2
        FOR UPDATE`,
    [userId, orderId]
  )
  if (!row) throw new Fault('ORDER_NOT_FOUND', 404)
  const now = await databaseNow(db)
  await catchUp(db, row, now)
  // A late cancellation leaves the order untouched. The caller reports the
  // rejection after COMMIT so any missed transitions above remain durable.
  if (cancel && ['PLACED', 'ACCEPTED', 'CANCELLED'].includes(row.status)) {
    if (key) {
      const hash = digest(row.order_id)
      const result = await db.query(
        `INSERT INTO request_keys(user_id, action, key, request_hash)
         VALUES ($1, 'cancel', $2, $3)
         ON CONFLICT DO NOTHING`,
        [userId, key, hash]
      )
      if (!result.rowCount) {
        const previous = await db.query(
          `SELECT request_hash FROM request_keys
            WHERE user_id = $1 AND action = 'cancel' AND key = $2`,
          [userId, key]
        )
        if (previous.rows[0].request_hash !== hash) throw new Fault('IDEMPOTENCY_CONFLICT', 409)
      }
    }
    if (row.status !== 'CANCELLED') await transition(db, row, 'CANCELLED', now)
  }
  const { rows: events } = await db.query(
    'SELECT status, occurred_at FROM order_events WHERE order_id = $1 ORDER BY event_id',
    [orderId]
  )
  return {
    order_id: row.order_id,
    ...(row.kitchen_note && {kitchen_note:row.kitchen_note}), items: row.items, fees_paise: row.fees_paise,
    status: row.status,
    total_paise: row.total_paise,
    total_inr: row.total_paise / 100,
    eta_minutes: row.eta_minutes,
    restaurant_id: row.restaurant_id,
    restaurant_name: row.restaurant_name,
    placed_at: row.placed_at.toISOString(),
    history: events.map(e => ({ status: e.status, occurred_at: e.occurred_at.toISOString() })),
  }
}

// Read-only single-order lookup (catches up due transitions only if needed, avoiding unnecessary row locks on terminal orders).
export async function trackOrderReadOnly(userId: string, orderId: string): Promise<Order> {
  const { rows: [meta] } = await pool.query<{ due: boolean }>(
    'SELECT (next_transition_at IS NOT NULL AND next_transition_at <= clock_timestamp()) AS due FROM orders WHERE user_id = $1 AND order_id = $2',
    [userId, orderId]
  )
  if (!meta) throw new Fault('ORDER_NOT_FOUND', 404)
  if (meta.due) {
    return tx(db => getOrder(db, userId, orderId))
  }
  const { rows: [row] } = await pool.query<
    Row & { history: Array<{ status: Order['status']; occurred_at: string }> }
  >(
    `SELECT o.order_id, o.status, o.total_paise, o.eta_minutes,
            o.restaurant_id, o.restaurant_name, o.placed_at, ${lineSummary},
            COALESCE(
              json_agg(
                json_build_object('status', e.status, 'occurred_at', e.occurred_at)
                ORDER BY e.event_id
              ) FILTER (WHERE e.event_id IS NOT NULL),
              '[]'::json
            ) AS history
       FROM orders o
       LEFT JOIN order_events e USING (order_id)
      WHERE o.user_id = $1 AND o.order_id = $2
      GROUP BY o.order_id`,
    [userId, orderId]
  )
  if (!row) throw new Fault('ORDER_NOT_FOUND', 404)
  return {
    order_id: row.order_id,
    ...(row.kitchen_note && {kitchen_note:row.kitchen_note}), items: row.items, fees_paise: row.fees_paise,
    status: row.status,
    total_paise: Number(row.total_paise),
    total_inr: Number(row.total_paise) / 100,
    eta_minutes: row.eta_minutes,
    restaurant_id: row.restaurant_id,
    restaurant_name: row.restaurant_name,
    placed_at: row.placed_at.toISOString(),
    history: row.history.map(event => ({
      status: event.status,
      occurred_at: new Date(event.occurred_at).toISOString(),
    })),
  }
}
