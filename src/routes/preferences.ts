import { Router } from 'express'
import { applySavedPreference, getPreferences, savePreferences } from '../preferences.ts'
import { publishRealtime } from '../realtime.ts'

export function preferenceRoutes() {
  const router = Router()
  router.get('/preferences', async (_req, res) => {
    res.json(await getPreferences(res.locals.userId))
  })

  router.put('/preferences', async (req, res) => {
    res.json(await savePreferences(res.locals.userId, req.body))
  })

  router.post('/preferences/apply', async (req, res) => {
    const updated = await applySavedPreference(res.locals.userId, req.body)
    publishRealtime({ kind: 'group', userId: res.locals.userId, notice: {} })
    res.json(updated)
  })

  return router
}
