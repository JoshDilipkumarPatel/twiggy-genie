import { Router } from 'express'
import { z } from 'zod'
import { limit } from '../app.ts'
import { eligibleMenu, updateKitchenNote, notifyGroupChange } from '../commerce/index.ts'
import { mealSummary, saveMealSettings, saveFeedback, readPhoto, savePhoto } from '../meals.ts'

export function mealRoutes() {
  const router = Router()
  router.get('/menu', limit(30), async (_, res) => {
    res.json(await eligibleMenu(res.locals.userId))
  })

  router.get('/', async (_,res)=>{
    res.json(await mealSummary(res.locals.userId))
  })

  router.put('/',limit(50),async(req,res)=>{
    res.json(await saveMealSettings(res.locals.userId, req.body))
  })

  router.post('/request',limit(30),async(req,res)=>{
    const {version,note}=z.strictObject({
      version:z.int().nonnegative(),
      note:z.array(z.enum(['Less oil','Mild spice','Chutney separately','Pack separately','No cutlery'])).max(5)
    }).parse(req.body)
    const user=res.locals.userId
    const updated = await updateKitchenNote(user,version,note)
    notifyGroupChange(user)
    res.json(updated)
  })

  router.post('/feedback/:id',limit(45),async(req,res)=>{
    res.json(await saveFeedback(res.locals.userId, req.params.id, req.body))
  })
  router.get('/photo/:id', limit(30), async (req,res)=>{
    res.json(await readPhoto(res.locals.userId, req.params.id))
  })

  router.post('/photo/:id', limit(12), async(req,res)=>{
    await savePhoto(res.locals.userId, req.params.id, req.body)
    res.status(204).end()
  })
  return router
}
