import { runtime } from './config.ts'
import './env.ts'
import { timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import type { Server } from 'node:http'
import express from 'express'
import { cleanup, issueEvalToken } from './accounts.ts'
import { advanceOrders } from './commerce/index.ts'
import { catalogOrigin } from './data/config.ts'
import { configureQuotaStore } from './genie/quota.ts'
import { pool, chatLocks, tx } from './db.ts'
import { databaseReady } from './readiness.ts'
import { genieRoutes } from './genie/routes.ts'
import { registerMcp } from './mcp.ts'
import { configureHooks } from './hooks.ts'
import { recordToolCall, renderPrometheusMetrics, setRealtimeMode } from './metrics.ts'
import { publishRealtime, subscribeRealtime, closeAllStreams, startRealtimeListener } from './realtime.ts'
import { baseApp, errors, isLoopbackAddress, limit, origin, port, defaultJson, redactLogText } from './app.ts'
import { requireSession, requireWebRequest, webRoutes } from './web-auth.ts'
import { commerceRoutes } from './routes/commerce.ts'
import { groups } from './routes/groups.ts'
import { preferenceRoutes } from './routes/preferences.ts'
import { mealRoutes } from './routes/meals.ts'
import { analyzeCravingImage } from './genie/vision.ts'
import { Fault } from './errors.ts'

function authorizeMetrics(req: express.Request): boolean {
  const configured = process.env.METRICS_TOKEN?.trim()
  if (configured) {
    const auth = req.get('Authorization') ?? ''
    const match = /^Bearer\s+(.+)$/i.exec(auth)?.[1]
    if (!match) return false
    const a = Buffer.from(match)
    const b = Buffer.from(configured)
    return a.length === b.length && timingSafeEqual(a, b)
  }
  return isLoopbackAddress(req.socket.remoteAddress) && !req.get('X-Forwarded-For')
}

function logBackgroundError(task: string, error: unknown) {
  const err = error as { name?: string; code?: string; message?: string }
  console.error(
    JSON.stringify({
      event: 'background_error',
      task,
      error_name: err?.name ?? 'UnknownError',
      pg_code: typeof err?.code === 'string' ? err.code : undefined,
      message: redactLogText(String(err?.message ?? '')).slice(0, 200),
    })
  )
}

export async function startServer(reserved?: Server) {
  if (runtime.production) {
    for (const name of ['OAUTH_CSRF_SECRET', 'GENIE_STATE_KEY']) {
      if ((process.env[name]?.trim().length ?? 0) < 32) throw Error(name + ' must contain at least 32 characters in production')
    }
    if (!await databaseReady(pool)) {
      const diag = await pool.query(`
        SELECT
          to_regclass('public.fixture_version') IS NOT NULL AS has_fixtures,
          to_regclass('public.migrations') IS NOT NULL AS has_migrations
      `).then(r => r.rows[0]).catch((e: { name?: string; code?: string; message?: string }) => ({
        error_name: e?.name ?? 'UnknownError',
        pg_code: typeof e?.code === 'string' ? e.code : undefined,
        message: redactLogText(String(e?.message ?? '')).slice(0, 200),
      }))
      console.error(JSON.stringify({ event: 'database_not_ready', catalog: catalogOrigin, diag }))
      throw Error('Database not ready. Run node src/setup.ts with TWIGGY_OFFICIAL_ZIP before starting.')
    }
  }
  configureQuotaStore(tx)
  configureHooks({ publish: publishRealtime, subscribe: subscribeRealtime, record: recordToolCall })
  const app = baseApp()
  let readyCache: { at: number; ready: boolean } | undefined
  let readyInFlight: Promise<boolean> | undefined
  let lastReadyState: boolean | undefined
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' })
  })
  app.get('/ready', async (_req, res) => {
    const now = Date.now()
    if (!readyCache || now - readyCache.at > 1500) {
      readyInFlight ??= databaseReady(pool).finally(() => {
        readyInFlight = undefined
      })
      const ready = await readyInFlight
      if (lastReadyState !== undefined && lastReadyState !== ready) {
        console.warn(JSON.stringify({ event: 'readiness_changed', ready, catalog: catalogOrigin }))
      }
      lastReadyState = ready
      readyCache = { at: Date.now(), ready }
    }
    res.status(readyCache.ready ? 200 : 503).json({ ready: readyCache.ready, catalog: catalogOrigin })
  })
  app.get('/metrics', limit(60), (req, res) => {
    if (!authorizeMetrics(req)) {
      res.status(403).json({ error: 'FORBIDDEN' })
      return
    }
    res.set('Content-Type', 'text/plain; version=0.0.4; charset=utf-8').send(renderPrometheusMetrics())
  })
  app.use(limit(1200))
  // Serverless containers may suspend between requests; enforce expiry in auth
  // and reclaim expired test accounts only when serving actual traffic.
  let lastCleanup = 0
  app.use(async (req, _res, next) => {
    if (runtime.onDemand && /^(\/api\/|\/mcp(?:\/|$)|\/oauth\/)/.test(req.path) && Date.now() - lastCleanup >= 300_000) {
      lastCleanup = Date.now()
      await cleanup().catch(error => logBackgroundError('session_cleanup', error))
    }
    next()
  })
  // Authenticate before accepting an image. The normal JSON limit applies everywhere else.
  app.post('/api/vision/craving', requireWebRequest, requireSession, limit(10),
    express.json({ limit:'4mb', strict:true }), async (req,res) => {
      res.json(await analyzeCravingImage(req.body, res.locals.userId))
    })
  app.use(defaultJson)
  // Public evaluator bootstrap accepts JSON without a browser session.
  app.post('/api/eval/token', limit(120), async (req, res) => {
    if (process.env.EVAL_TOKEN_ENABLED === '0' || (runtime.production && process.env.EVAL_TOKEN_ENABLED !== '1')) {
      throw new Fault('EVAL_DISABLED', 403)
    }
    if (!req.is('application/json')) throw new Fault('JSON_REQUIRED', 415)
    res.json({ token: await issueEvalToken(req.body) })
  })

  registerMcp(app)
  const web = webRoutes()
  web.use('/group', groups())
  web.use('/meals', mealRoutes())
  web.use(preferenceRoutes())
  web.use(commerceRoutes())
  web.use(genieRoutes())
  app.use('/api', web)
  app.use(express.static('dist'))
  app.use(errors)
  const external = process.env.TWIGGY_BIND_ALL === '1'
  if (external && !runtime.production) {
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
  const realtime = runtime.onDemand ? undefined : await startRealtimeListener()
  if (runtime.onDemand) setRealtimeMode('on_demand_poll')

  let busy = false
  let activeSim: Promise<void> | undefined
  let activeCleanup: Promise<void> | undefined
  const simulation = runtime.onDemand ? undefined : setInterval(() => {
    if (busy) return
    busy = true
    activeSim = advanceOrders()
      .then(() => undefined)
      .catch(error => logBackgroundError('order_simulator', error))
      .finally(() => {
        busy = false
        activeSim = undefined
      })
  }, 1000)

  const expiry = runtime.onDemand ? undefined : setInterval(() => {
    if (activeCleanup) return
    activeCleanup = cleanup()
      .catch(error => logBackgroundError('session_cleanup', error))
      .finally(() => {
        activeCleanup = undefined
      })
  }, 300_000)

  let stopPromise: Promise<void> | undefined
  const stopBackground = () => {
    clearInterval(simulation)
    clearInterval(expiry)
    closeAllStreams()
    stopPromise ??= Promise.allSettled([
      activeSim,
      activeCleanup,
      realtime?.stop().catch(error => logBackgroundError('realtime_stop', error)),
    ]).then(() => undefined)
    return stopPromise
  }
  server.once('close', () => {
    void stopBackground()
  })
  return Object.assign(server, { stopBackground })
}

if (import.meta.main) {
  process.on('unhandledRejection', reason => {
    logBackgroundError('unhandled_rejection', reason)
  })
  const server = await startServer()
  console.log(JSON.stringify({ event: 'server_started', origin, catalog: catalogOrigin }))
  let shuttingDown = false
  const shutdown = () => {
    if (shuttingDown) return
    shuttingDown = true
    const bgStop = server.stopBackground()
    server.closeIdleConnections?.()
    const forceExit = setTimeout(() => {
      server.closeAllConnections?.()
      void Promise.allSettled([bgStop, pool.end(), chatLocks.end()]).finally(() => process.exit(0))
    }, 10_000)
    forceExit.unref()
    server.close(() => {
      clearTimeout(forceExit)
      void bgStop.finally(() => Promise.allSettled([pool.end(), chatLocks.end()]))
    })
  }
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, shutdown)
  }
}
