import { Router } from 'express'
import { z } from 'zod'
import { pool, tx } from './db.ts'
import { Fault } from './errors.ts'
import { effectiveLimits, expectVersion, lockCart, quote, readContext } from './commerce/cart.ts'
import { discover } from './commerce/catalog.ts'
import { notifyGroupChange } from './commerce/groups.ts'
import { limit } from './web-auth.ts'

// Four simulated seconds per ETA minute, with the same one-second
// scheduling allowance in the spending ledger and the credit decision.
const onTime = "e.occurred_at <= o.placed_at + (o.eta_minutes * 4 + 1) * interval '1 second'"

const line = z.strictObject({
  name: z.string().trim().min(1).max(100),
  qty: z.int().min(1).max(20)
})
const settings = z.strictObject({
  version: z.int().nonnegative(),
  cuisines: z.array(z.string().trim().min(1).max(50)).max(16),
  avoid: z.array(z.string().trim().min(1).max(40)).max(12),
  spice: z.enum(['any','mild','medium','hot']),
  portions: z.enum(['regular','large','small']),
  weekly: z.int().min(1).max(700000),
  monthly: z.int().min(1).max(3100000),
  interests: z.array(z.enum(['plus','teams','restaurant'])).max(3),
  plans: z.array(z.strictObject({
    name: z.string().trim().min(1).max(45),
    day: z.int().min(0).max(6),
    slot: z.enum(['Breakfast','Lunch','Dinner']),
    club: z.boolean(), cap: z.int().min(1).max(100000),
    eta: z.int().min(1).max(180),
    lines: z.array(line).min(1).max(4)
  })).max(21)
})
export type MealSettings = z.infer<typeof settings>
const feedback = z.strictObject({
  stars: z.int().min(1).max(5).optional(),
  portion: z.enum(['small','enough','leftovers']).optional(),
  issue: z.enum(['late','missing','wrong']).optional()
}).refine(x=>Object.keys(x).length>0)

export function mealRoutes() {
  const router = Router()
  router.get('/menu', limit(30), async (_, res) => {
    const { profile, state, contributors } = await readContext(res.locals.userId)
    const menu = await discover(pool, profile, effectiveLimits(state, contributors), {limit:25}, undefined, true)
    res.json(menu)
  })

  router.get('/', async (_,res)=>{
    const user = res.locals.userId
    const {rows:[saved]} = await pool.query('SELECT version,preferences FROM meal_settings WHERE user_id=$1',[user])
    const {rows:reviews} = await pool.query(`
      SELECT o.order_id, f.portion, f.stars, f.issue, COALESCE(f.credit_paise, 0) AS credit_paise, EXISTS(SELECT 1 FROM delivery_photos p WHERE p.order_id=o.order_id) AS attached
      FROM orders o LEFT JOIN meal_feedback f USING(order_id)
      WHERE o.user_id=$1 ORDER BY o.placed_at DESC LIMIT 30`,[user])
    const {rows:ledger} = await pool.query(`
      SELECT o.order_id, o.restaurant_id, o.restaurant_name, o.status, o.placed_at, o.total_paise, o.fees_paise,
        COALESCE(f.credit_paise,0) AS credit, f.stars, f.portion, f.issue,
        ${onTime} AS on_time,
        (SELECT sum(quantity) FROM order_items i WHERE i.order_id=o.order_id)::int AS units
      FROM orders o LEFT JOIN meal_feedback f USING(order_id)
      LEFT JOIN order_events e ON e.order_id=o.order_id AND e.status='DELIVERED'
      WHERE o.user_id=$1 AND o.placed_at>=LEAST(date_trunc('month',now() AT TIME ZONE 'Asia/Kolkata'),date_trunc('week',now() AT TIME ZONE 'Asia/Kolkata')) AT TIME ZONE 'Asia/Kolkata'
      ORDER BY o.placed_at DESC`,[user])
    const now=new Date(Date.now()+19800000)
    const monthStart=Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),1)-19800000
    const monday=Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),now.getUTCDate()-(now.getUTCDay()+6)%7)-19800000
    res.json({settings:saved ? {...saved.preferences,version:saved.version} : null,reviews,
      ledger:ledger.filter(r=>r.placed_at.getTime()>=monthStart),
      week:ledger.filter(r=>r.placed_at.getTime()>=monday)})
  })

  router.put('/',limit(50),async(req,res)=>{
    const {version,...preferences}=settings.parse(req.body)
    const {rows:[row]}=await pool.query(`
      INSERT INTO meal_settings(user_id,preferences)
      SELECT $1,$2::jsonb WHERE $3::int=0 OR EXISTS (SELECT 1 FROM meal_settings WHERE user_id=$1 AND version=$3)
      ON CONFLICT (user_id) DO UPDATE SET preferences=excluded.preferences,version=meal_settings.version+1
      WHERE meal_settings.version=$3 RETURNING version`,[res.locals.userId,preferences,version])
    if(!row) throw new Fault('PREFERENCES_CHANGED',409)
    res.json({...preferences,version:row.version})
  })

  router.post('/request',limit(30),async(req,res)=>{
    const {version,note}=z.strictObject({
      version:z.int().nonnegative(),
      note:z.array(z.enum(['Less oil','Mild spice','Chutney separately','Pack separately','No cutlery'])).max(5)
    }).parse(req.body)
    const user=res.locals.userId
    const updated=await tx(async db=>{
      const ctx=await lockCart(db,user)
      expectVersion(ctx.state,version)
      if(!ctx.quantities.size) throw new Fault('EMPTY_CART')
      ctx.state.kitchen_note=[...new Set(note)].join(', ') || null
      ctx.state.cart_version++
      await db.query('UPDATE carts SET kitchen_note=$2,cart_version=$3 WHERE user_id=$1',
        [user,ctx.state.kitchen_note,ctx.state.cart_version])
      return quote(ctx)
    })
    notifyGroupChange(user)
    res.json(updated)
  })

  router.post('/feedback/:id',limit(45),async(req,res)=>{
    const id=z.uuid().parse(req.params.id)
    const input=feedback.parse(req.body)
    const result=await tx(async db=>{
      const {rows:[order]}=await db.query(
        `SELECT o.status, o.fees_paise, ${onTime} AS on_time
         FROM orders o LEFT JOIN order_events e ON e.order_id=o.order_id AND e.status='DELIVERED'
         WHERE o.user_id=$1 AND o.order_id=$2 FOR UPDATE OF o`,[res.locals.userId,id])
      if(!order) throw new Fault('ORDER_NOT_FOUND',404)
      if(order.status!=='DELIVERED') throw new Fault('DELIVERY_REQUIRED',409)
      const credit=input.issue==='late' && order.on_time===false ? order.fees_paise : 0
      const {rows:[row]}=await db.query(`
        INSERT INTO meal_feedback(order_id,portion,stars,issue,credit_paise) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(order_id) DO UPDATE SET
          portion=COALESCE(excluded.portion,meal_feedback.portion),
          stars=COALESCE(excluded.stars,meal_feedback.stars),
          issue=COALESCE(meal_feedback.issue,excluded.issue),
          credit_paise=CASE WHEN meal_feedback.issue IS NULL THEN excluded.credit_paise ELSE meal_feedback.credit_paise END
        RETURNING *`,[id,input.portion,input.stars,input.issue,credit])
      return row
    })
    res.json(result)
  })
  router.get('/photo/:id', limit(30), async (req,res)=>{
    const id = z.uuid().parse(req.params.id)
    const {rows:[file]}=await pool.query(
      'SELECT photo FROM delivery_photos JOIN orders USING(order_id) WHERE order_id=$1 AND user_id=$2',
      [id,res.locals.userId])
    if (!file) throw new Fault('ORDER_NOT_FOUND',404)
    res.json(file)
  })

  router.post('/photo/:id', limit(12), async(req,res)=>{
    const id=z.uuid().parse(req.params.id)
    const {photo}=z.strictObject({photo:z.string().max(28000).nullable()}).parse(req.body)
    if(photo!==null){
      if(!photo.startsWith('data:image/jpeg;base64,'))throw new Fault('INVALID_INPUT')
      const bytes=Buffer.from(photo.slice(23),'base64')
      if(bytes.length<12 || bytes.readUInt16BE(0)!==0xffd8 || bytes.readUInt16BE(bytes.length-2)!==0xffd9)
        throw new Fault('INVALID_INPUT')
    }
    const owner=[id,res.locals.userId]
    if(photo===null){
      const result=await pool.query('DELETE FROM delivery_photos p USING orders o WHERE p.order_id=o.order_id AND o.order_id=$1 AND o.user_id=$2',owner)
      if(!result.rowCount)throw new Fault('ORDER_NOT_FOUND',404)
    }else{
      const {rows:[order]}=await pool.query('SELECT status FROM orders WHERE order_id=$1 AND user_id=$2',owner)
      if(!order)throw new Fault('ORDER_NOT_FOUND',404)
      if(order.status!=='DELIVERED')throw new Fault('DELIVERY_REQUIRED',409)
      await pool.query(`INSERT INTO delivery_photos(order_id,photo) VALUES($1,$2)
        ON CONFLICT(order_id) DO UPDATE SET photo=excluded.photo`,[id,photo])
    }
    res.status(204).end()
  })
  return router
}
