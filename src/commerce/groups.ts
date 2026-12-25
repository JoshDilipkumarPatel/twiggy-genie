import { randomBytes } from 'node:crypto'
import { Router } from 'express'
import { z } from 'zod'
import { pool, tx } from '../db.ts'
import { Fault } from '../errors.ts'
import { digest, editCart, expectVersion, lockCart, quote, requireEligible } from './cart.ts'
import { discover, narrow, type Profile } from './catalog.ts'
import { outputs } from './schemas.ts'
import { DELIVERY_FEE_PAISE } from '../policy-constants.ts'
import { limit } from '../web-auth.ts'

const version = z.int().nonnegative()
const invite = z.strictObject({ token: z.string().regex(/^[\w-]{43}$/) })
const addition = invite.extend({ dish_id:z.string().min(1).max(100), cart_version:version })
const inactive = () => new Fault('GROUP_INACTIVE', 410)

export function groups() {
  const router = Router()
  router.use(limit(90))
  router.post('/create', async (req,res) => {
    const { cart_version } = z.strictObject({ cart_version:version }).parse(req.body)
    const token = randomBytes(32).toString('base64url')
    await tx(async db => {
      const ctx = await lockCart(db,res.locals.userId)
      expectVersion(ctx.state,cart_version)
      const cart = await quote(ctx)
      requireEligible(cart)
      await db.query(`INSERT INTO group_links(owner_id,token_hash,restaurant_id,policy_version,expires_at)
        VALUES ($1,$2,$3,$4,clock_timestamp()+interval '30 minutes')
        ON CONFLICT (owner_id) DO UPDATE SET token_hash=excluded.token_hash, restaurant_id=excluded.restaurant_id,
          policy_version=excluded.policy_version, expires_at=excluded.expires_at`,
        [ctx.profile.user_id,digest(token),cart.restaurant_id,ctx.profile.policy_version])
    })
    res.json({token})
  })
  router.post('/close',async (_req,res) => {
    await pool.query('DELETE FROM group_links WHERE owner_id=$1',[res.locals.userId])
    res.sendStatus(204)
  })
  router.post(['/view','/add'],async (req,res) => {
    const input = req.path === '/add' ? addition.parse(req.body) : invite.parse(req.body)
    const hash = digest(input.token)
    const guest = res.locals.userId
    const shared = await tx(async db => {
      const { rows:[link] } = await db.query('SELECT owner_id FROM group_links WHERE token_hash=$1',[hash])
      if (!link || link.owner_id === guest) throw inactive()
      // Stable lock order also covers two hosts contributing to one another.
      const {rows} = await db.query<Profile>(
        'SELECT * FROM profiles WHERE user_id IN ($1,$2) ORDER BY user_id FOR UPDATE',[guest,link.owner_id])
      const member = rows.find(p=>p.user_id === guest)
      const ctx = await lockCart(db,link.owner_id)
      const {rows:[group]} = await db.query(`SELECT restaurant_id FROM group_links WHERE token_hash=$1
        AND owner_id=$2 AND policy_version=$3 AND expires_at>clock_timestamp() FOR UPDATE`,
        [hash,link.owner_id,ctx.profile.policy_version])
      if (!group || !member || ctx.profile.city !== member.city) throw inactive()
      // Union exclusions and take the stricter diet and total budget. Persist
      // these limits only with a successful addition, never on link open.
      const policy = {diet:member.diet,exclude_allergens:member.allergens,max_total:member.budget_paise/100}
      const state = {...ctx.state,...narrow(ctx.state,policy,policy.max_total)}
      const cart = 'dish_id' in input
        ? await editCart(ctx,{...policy,allow_split:true,operation:'add',dish_id:input.dish_id as string,
            quantity:1,expected_cart_version:(input as z.infer<typeof addition>).cart_version})
        : await quote({...ctx,state})
      if (!cart.restaurant_id) throw inactive()
      if (!cart.eligible) throw new Fault('GROUP_LIMITS',409)
      const results = outputs.search_restaurants.parse(await discover(db,ctx.profile,state,{limit:25},undefined,true))
      const existing = new Set(cart.deliveries?.map(d=>d.restaurant_id) ?? [cart.restaurant_id])
      const choices = results.restaurants.flatMap(r=>{
        const fee = existing.has(r.restaurant_id) ? 0 : DELIVERY_FEE_PAISE
        return r.dishes.filter(d=>d.price_paise + fee + cart.total_paise <= Math.round(cart.max_total*100)
          && (ctx.quantities.get(d.dish_id) ?? 0) < 20)
          .map(d=>({id:d.dish_id,name:d.name,price:d.price_paise,allergens:d.allergens,
            restaurant:r.name,fee,eta:d.eta_minutes}))
      }).sort((a,b)=>a.fee-b.fee)
      return {restaurant:cart.restaurant_name,version:cart.cart_version,total:cart.total_paise,
        lines:cart.items.map(d=>({name:d.name,quantity:d.quantity,
          restaurant:cart.deliveries?.find(k=>k.dish_ids.includes(d.dish_id))?.restaurant_name ?? cart.restaurant_name})),
        choices}
    })
    res.json(shared)
  })
  return router
}
