import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import pg from 'pg'
import { getDatabaseConfig, pool } from './db.ts'
import { setRealtimeMode } from './metrics.ts'

export type RealtimeEvent = {
  kind: 'order' | 'group'
  userId: string
  notice?: Record<string, unknown>
  originId?: string
}

const CHANNEL = 'twiggy_events'
const INSTANCE_ID = randomUUID()
const localBus = new EventEmitter()
localBus.setMaxListeners(0)

function emitLocal(event: RealtimeEvent) {
  localBus.emit(`${event.kind}:${event.userId}`, event.notice ?? {})
}

// Dispatch locally immediately for zero-jitter UX, and broadcast over PostgreSQL
// LISTEN/NOTIFY so sibling replicas push SSE updates with zero external broker.
export function publishRealtime(event: Omit<RealtimeEvent, 'originId'>) {
  emitLocal(event)
  const payload = JSON.stringify({ ...event, originId: INSTANCE_ID })
  if (payload.length <= 7500) {
    void pool.query('SELECT pg_notify($1, $2)', [CHANNEL, payload]).catch(() => {
      // Single-replica local emitter already delivered the event above.
    })
  }
}

export function subscribeRealtime(
  kind: 'order' | 'group',
  userId: string,
  listener: (notice: Record<string, unknown>) => void
) {
  const channel = `${kind}:${userId}`
  localBus.on(channel, listener)
  return () => {
    localBus.off(channel, listener)
  }
}

export async function startRealtimeListener(): Promise<{ stop: () => Promise<void> }> {
  let stopped = false
  let client: pg.Client | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined

  const scheduleReconnect = () => {
    if (stopped || retryTimer) return
    setRealtimeMode('local_fallback')
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      void connect()
    }, 3000)
    retryTimer.unref()
  }

  const connect = async () => {
    if (stopped) return
    let next: pg.Client | undefined
    try {
      next = new pg.Client(getDatabaseConfig())
      next.on('notification', msg => {
        if (msg.channel !== CHANNEL || !msg.payload) return
        try {
          const parsed = JSON.parse(msg.payload) as RealtimeEvent
          if (parsed.originId === INSTANCE_ID) return
          if ((parsed.kind === 'order' || parsed.kind === 'group') && typeof parsed.userId === 'string') {
            emitLocal(parsed)
          }
        } catch {
          // Ignore malformed notification payload.
        }
      })
      const created = next
      next.on('error', () => {
        if (client === created) client = undefined
        void created.end().catch(() => {})
        scheduleReconnect()
      })
      next.on('end', () => {
        if (client === created) client = undefined
        if (!stopped) scheduleReconnect()
      })
      await next.connect()
      if (stopped) {
        await next.end().catch(() => {})
        return
      }
      await next.query(`LISTEN ${CHANNEL}`)
      if (stopped) {
        await next.end().catch(() => {})
        return
      }
      client = next
      setRealtimeMode('pg_listen_notify')
    } catch {
      void next?.end().catch(() => {})
      scheduleReconnect()
    }
  }

  await connect()

  return {
    stop: async () => {
      stopped = true
      if (retryTimer) {
        clearTimeout(retryTimer)
        retryTimer = undefined
      }
      const active = client
      client = undefined
      setRealtimeMode('local_fallback')
      if (active) {
        await active.end().catch(() => {})
      }
    },
  }
}
