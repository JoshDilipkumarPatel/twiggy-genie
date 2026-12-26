import './env.ts'
import { once } from 'node:events'
import type { Server } from 'node:http'
import express from 'express'
import { cleanup } from './accounts.ts'
import { advanceOrders } from './commerce/index.ts'
import { catalogOrigin } from './data/config.ts'
import { pool } from './db.ts'
import { genieRoutes } from './genie/routes.ts'
import { registerMcp } from './mcp.ts'
import { renderPrometheusMetrics } from './metrics.ts'
import { startRealtimeListener } from './realtime.ts'
import { baseApp, errors, origin, port, webRoutes } from './web-auth.ts'

function logBackgroundError(task: string, error: unknown) {
  const err = error as { name?: string; code?: string; message?: string }
  console.error(
    JSON.stringify({
      event: 'background_error',
      task,
      error_name: err?.name ?? 'UnknownError',
      pg_code: typeof err?.code === 'string' ? err.code : undefined,
      message: String(err?.message ?? '').slice(0, 200),
    })
  )
}

export async function startServer(reserved?: Server) {
  const app = baseApp()
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' })
  })
  app.get('/ready', async (_req, res) => {
    const { rowCount } = await pool.query(
      'SELECT 1 FROM fixture_version WHERE origin = $1 AND (SELECT count(*) FROM restaurants) = 120 AND (SELECT count(*) FROM dishes) = 3000',
      [catalogOrigin]
    )
    res.status(rowCount ? 200 : 503).json({ ready: !!rowCount })
  })
  app.get('/metrics', (_req, res) => {
    res.set('Content-Type', 'text/plain; version=0.0.4; charset=utf-8').send(renderPrometheusMetrics())
  })
  registerMcp(app)
  const web = webRoutes()
  web.use(genieRoutes())
  app.use('/api', web)
  app.use(express.static('dist'))
  app.use(errors)
  const realtime = await startRealtimeListener()

  const external = process.env.TWIGGY_BIND_ALL === '1'
  if (external && process.env.NODE_ENV !== 'production') {
    throw Error('Public binding requires production configuration')
  }
  const server = reserved ?? app.listen(port, external ? '0.0.0.0' : '127.0.0.1')
  if (reserved) {
    const address = reserved.address()
    if (!address || typeof address === 'string' || address.address !== '127.0.0.1' || address.port !== port) {
      throw Error('Expected the reserved demo port on loopback')
    }
    reserved.on('request', app)
  } else {
    await once(server, 'listening')
  }
  server.keepAliveTimeout = 65_000
  server.headersTimeout = 66_000
  server.requestTimeout = 30_000

  let busy = false
  const simulation = setInterval(async () => {
    if (busy) return
    busy = true
    try {
      await advanceOrders()
    } catch (error) {
      logBackgroundError('order_simulator', error)
    } finally {
      busy = false
    }
  }, 1000)

  const expiry = setInterval(() => {
    void cleanup().catch(error => logBackgroundError('session_cleanup', error))
  }, 300_000)

  server.once('close', () => {
    clearInterval(simulation)
    clearInterval(expiry)
    void realtime.stop()
  })
  return server
}

if (import.meta.main) {
  const server = await startServer()
  console.log('Twiggy Genie • simulated orders only • ' + origin)
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () =>
      server.close(() => {
        void pool.end()
      })
    )
  }
}
