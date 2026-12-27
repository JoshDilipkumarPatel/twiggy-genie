import { runtime } from '../config.ts'
import { Router } from 'express'
import { hybridEnabled } from './nvidia.ts'
import { hasHostedQuotaConfig } from './quota.ts'
import { Fault } from '../errors.ts'
import { getObservabilitySnapshot } from '../metrics.ts'
import { limit, origin } from '../app.ts'
import { getContextForUser } from './context.ts'
import { runTurn, turnSchema } from './flow.ts'
import { getChat } from './state.ts'

export function genieRoutes() {
  const router = Router()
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
      const streamDelayMs = runtime.streamDelayMs
      await runTurn(res.locals.userId, res.locals.session, turn, emit, { streamDelayMs })
    } catch (error) {
      emit({ type: 'error', error: error instanceof Fault ? error.code : 'SERVICE_ERROR' })
    } finally {
      if (!res.destroyed) res.end()
    }
  })

  return router
}
