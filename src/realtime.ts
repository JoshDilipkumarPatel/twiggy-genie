import { randomUUID } from 'node:crypto'
import { runtime } from './config.ts'
import { EventEmitter } from 'node:events'
import type { Response } from 'express'
import pg from 'pg'
import { getSessionConfig, pool } from './db.ts'
import { Fault } from './errors.ts'
import { adjustSseCount, setRealtimeMode } from './metrics.ts'

export type RealtimeEvent = {
  kind: 'order' | 'group' | 'revoke'
  userId: string
  notice?: Record<string, unknown>
  originId?: string
}

const CHANNEL = 'twiggy_events'
const INSTANCE_ID = randomUUID()
const MAX_SSE_PER_USER = 3
const MAX_BUFFER_BYTES = 262_144
const HEARTBEAT_MS = 15_000
const PING_MS = 25_000

const localBus = new EventEmitter()
localBus.setMaxListeners(0)
const activeStreams = new Set<() => void>()
const streamCounts: Record<'orders' | 'group', Map<string, number>> = {
  orders: new Map(),
  group: new Map(),
}

function emitLocal(event: RealtimeEvent) {
  localBus.emit(`${event.kind}:${event.userId}`, event.notice ?? {})
}

// Dispatch locally immediately for zero-jitter UX, and broadcast over PostgreSQL
// LISTEN/NOTIFY so sibling replicas push SSE updates with zero external broker.
export function publishRealtime(event: Omit<RealtimeEvent, 'originId'>) {
  emitLocal(event)
  // On-demand instances reconcile from PostgreSQL snapshots rather than a
  // resident LISTEN socket, which would keep a free database awake.
  if (runtime.onDemand) return
  const payload = JSON.stringify({ ...event, originId: INSTANCE_ID })
  const payloadBytes = Buffer.byteLength(payload, 'utf8')
  if (payloadBytes > 7500) {
    console.error(JSON.stringify({ event: 'realtime_payload_dropped', kind: event.kind, bytes: payloadBytes }))
    return
  }
  void pool.query('SELECT pg_notify($1, $2)', [CHANNEL, payload]).catch(error => {
    const info = error as { name?: string; code?: string }
    console.error(JSON.stringify({
      event: 'realtime_notify_error',
      kind: event.kind,
      error_name: info?.name ?? 'UnknownError',
      pg_code: typeof info?.code === 'string' ? info.code : undefined,
    }))
  })
}

export function subscribeRealtime(
  kind: 'order' | 'group' | 'revoke',
  userId: string,
  listener: (notice: Record<string, unknown>) => void
) {
  const channel = `${kind}:${userId}`
  localBus.on(channel, listener)
  return () => {
    localBus.off(channel, listener)
  }
}

export function closeAllStreams() {
  for (const close of [...activeStreams]) close()
}

export type SseOptions = {
  res: Response
  kind: 'orders' | 'group'
  eventName: string
  userId: string
  session: string
  verifySession: () => Promise<unknown>
  loadPayload: (notice?: Record<string, unknown>) => Promise<string>
  subscribe: (push: (notice?: Record<string, unknown>) => void) => () => void
  onRevoked: (close: () => void) => () => void
  reconcileOnHeartbeat?: boolean
}

// Single deep SSE lifecycle shared by /api/orders/events and /api/group/events.
export async function openSseStream(opts: SseOptions) {
  const { res } = opts
  if (res.closed || res.destroyed) return
  const counts = streamCounts[opts.kind]
  const currentCount = counts.get(opts.userId) ?? 0
  if (currentCount >= MAX_SSE_PER_USER) throw new Fault('STREAM_LIMIT', 429)
  counts.set(opts.userId, currentCount + 1)
  adjustSseCount(opts.kind, 1, opts.userId)

  res.setTimeout(0)
  res.set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  res.flushHeaders()

  let closed = false
  let cleanedUp = false
  let busy = false
  let pendingPush = false
  let pendingNotice: Record<string, unknown> | undefined
  let lastSnapshot = ''
  let heartbeat: NodeJS.Timeout | undefined
  let streamDeadline: NodeJS.Timeout | undefined
  let unsubscribeEvent: (() => void) | undefined
  let unsubscribeRevoke: (() => void) | undefined

  const cleanup = () => {
    if (cleanedUp) return
    cleanedUp = true
    closed = true
    activeStreams.delete(closeStream)
    if (heartbeat) clearInterval(heartbeat)
    if (streamDeadline) clearTimeout(streamDeadline)
    unsubscribeEvent?.()
    unsubscribeRevoke?.()
    const remaining = (counts.get(opts.userId) ?? 1) - 1
    if (remaining <= 0) counts.delete(opts.userId)
    else counts.set(opts.userId, remaining)
    adjustSseCount(opts.kind, -1, opts.userId)
  }

  const closeStream = () => {
    if (closed) return
    closed = true
    cleanup()
    if (!res.destroyed && !res.writableEnded) res.end()
  }
  activeStreams.add(closeStream)

  async function push(heartbeatOnly = false, notice?: Record<string, unknown>) {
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
      await opts.verifySession()
      if (closed) return
      if (res.writableLength > MAX_BUFFER_BYTES) {
        closeStream()
        return
      }
      if (heartbeatOnly && !opts.reconcileOnHeartbeat && !runtime.onDemand) {
        res.write('event: heartbeat\ndata: {}\n\n')
      } else {
        const snapshot = await opts.loadPayload(notice)
        if (closed) return
        if ((runtime.onDemand || opts.kind === 'orders') && snapshot === lastSnapshot && heartbeatOnly) {
          res.write('event: heartbeat\ndata: {}\n\n')
        } else {
          const retry = runtime.onDemand && !lastSnapshot ? 'retry: 3000\n' : ''
          lastSnapshot = snapshot
          res.write(`${retry}event: ${opts.eventName}\ndata: ${snapshot}\n\n`)
        }
      }
      if (res.writableLength > MAX_BUFFER_BYTES) closeStream()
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

  unsubscribeEvent = opts.subscribe(notice => {
    void push(false, notice)
  })
  unsubscribeRevoke = opts.onRevoked(closeStream)
  heartbeat = setInterval(() => {
    void push(true)
  }, runtime.onDemand ? 3000 : HEARTBEAT_MS)
  if (runtime.onDemand) {
    streamDeadline = setTimeout(closeStream, 30_000)
  }

  res.once('close', cleanup)
  if (res.closed || res.destroyed) {
    cleanup()
    return
  }

  await push(false)
}

export async function startRealtimeListener(): Promise<{ stop: () => Promise<void> }> {
  let stopped = false
  let client: pg.Client | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let pingTimer: ReturnType<typeof setInterval> | undefined
  let attempt = 0

  const stopPing = () => {
    if (pingTimer) {
      clearInterval(pingTimer)
      pingTimer = undefined
    }
  }

  const scheduleReconnect = () => {
    if (stopped || retryTimer) return
    stopPing()
    setRealtimeMode('local_fallback')
    const base = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5))
    const delay = Math.round(base * (0.75 + Math.random() * 0.5))
    attempt++
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      void connect()
    }, delay)
    retryTimer.unref()
  }

  const connect = async () => {
    if (stopped) return
    let next: pg.Client | undefined
    try {
      const cfg = getSessionConfig()
      next = new pg.Client({
        ...cfg,
        keepAlive: true,
        keepAliveInitialDelayMillis: 10_000,
        connectionTimeoutMillis: 5000,
      })
      next.on('notification', msg => {
        if (msg.channel !== CHANNEL || !msg.payload) return
        try {
          const parsed = JSON.parse(msg.payload) as RealtimeEvent
          if (parsed.originId === INSTANCE_ID) return
          if (
            (parsed.kind === 'order' || parsed.kind === 'group' || parsed.kind === 'revoke') &&
            typeof parsed.userId === 'string'
          ) {
            emitLocal(parsed)
          }
        } catch {
          // Ignore malformed notification payload.
        }
      })
      const created = next
      let lastLogAt = 0
      const logListener = (event: string, err?: unknown) => {
        const now = Date.now()
        if (now - lastLogAt < 5000) return
        lastLogAt = now
        const info = err as { name?: string; code?: string } | undefined
        console.warn(JSON.stringify({
          event,
          ...(info?.name ? { error_name: info.name } : {}),
          ...(typeof info?.code === 'string' ? { pg_code: info.code } : {}),
        }))
      }
      next.on('error', err => {
        if (client === created) client = undefined
        logListener('realtime_listener_error', err)
        void created.end().catch(() => {})
        scheduleReconnect()
      })
      next.on('end', () => {
        if (client === created) client = undefined
        if (!stopped) {
          logListener('realtime_listener_disconnected')
          scheduleReconnect()
        }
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
      const recovered = attempt > 0
      client = next
      attempt = 0
      setRealtimeMode('pg_listen_notify')
      if (recovered) {
        console.warn(JSON.stringify({ event: 'realtime_listener_reconnected' }))
      }
      stopPing()
      pingTimer = setInterval(() => {
        const active = client
        if (!active || stopped) return
        void active.query('SELECT 1').catch(err => {
          if (client === active) client = undefined
          logListener('realtime_ping_failed', err)
          void active.end().catch(() => {})
          scheduleReconnect()
        })
      }, PING_MS)
      pingTimer.unref()
    } catch (err) {
      const info = err as { name?: string; code?: string } | undefined
      console.warn(JSON.stringify({
        event: 'realtime_connect_failed',
        error_name: info?.name ?? 'UnknownError',
        ...(typeof info?.code === 'string' ? { pg_code: info.code } : {}),
      }))
      void next?.end().catch(() => {})
      scheduleReconnect()
    }
  }

  await connect()

  return {
    stop: async () => {
      stopped = true
      stopPing()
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
