import { SIMULATOR_STAGE_SECONDS_PER_ETA_MINUTE } from '../policy-constants.ts'
import { randomBytes } from 'node:crypto'
import type { z } from 'zod'
import { Fault } from '../errors.ts'
import { HIGH_VALUE_THRESHOLD_PAISE } from '../policy.ts'
import { digest, expectVersion, quote, requireEligible, reset, type Context } from './cart.ts'
import { getOrder } from './orders.ts'
import type { Cart, Channel, inputs, Preview } from './schemas.ts'

const threshold = HIGH_VALUE_THRESHOLD_PAISE // paise. Exactly INR 2,000 is a normal order.
const nonce = () => randomBytes(32).toString('base64url')

async function paymentFor({ db, profile }: Context) {
  // Preference writes take the same profile lock, even on first insertion.
  const { rows: [pref] } = await db.query<{payment_method: 'cod' | 'upi_on_delivery' | 'simulated_wallet'}>(
    'SELECT payment_method FROM user_preferences WHERE user_id=$1 FOR SHARE', [profile.user_id])
  return pref?.payment_method ?? 'cod'
}

function snapshot(ctx: Context, cart: Cart, paymentMethod: string) {
  const { profile: p, state, contributors } = ctx
  const contributorVersions = [...contributors]
    .sort((a, b) => (a.user_id < b.user_id ? -1 : a.user_id > b.user_id ? 1 : 0))
    .map(c => [c.user_id, c.policy_version])
  // Cart rows are always read in dish ID order. Bind private fields without
  // returning the address or profile in summaries or preview responses.
  return digest(JSON.stringify([cart, paymentMethod, p.user_id, p.policy_version, p.city, p.address, p.latitude,
    p.longitude, p.diet, p.allergens, p.budget_paise, state.diet, state.exclude_allergens, contributorVersions]))
}

type PreviewRow = {
  cart_version: number, policy_version: number, total_paise: number, expires_at: Date,
  confirmation_hash: string, high_value_hash: string | null, snapshot_hash: string, ids: string[],
}

async function lockPreview(ctx: Context, channel: Channel, token: string) {
  const { rows: [row] } = await ctx.db.query<PreviewRow>(`
    SELECT p.cart_version,p.policy_version,p.total_paise,p.expires_at,p.confirmation_hash,
           p.high_value_hash,p.snapshot_hash,
      ARRAY(SELECT order_id FROM orders o WHERE o.user_id=p.user_id AND o.confirmation_hash=p.confirmation_hash
            ORDER BY o.restaurant_id COLLATE "C") AS ids
      FROM previews p
    WHERE p.user_id=$1 AND p.channel=$2 AND p.confirmation_hash=$3 FOR UPDATE OF p`,
  [ctx.profile.user_id, channel, digest(token)])
  if (!row) throw new Fault('INVALID_CONFIRMATION', 409)
  return row
}

async function revalidate(ctx: Context, row: PreviewRow) {
  if (row.ids.length || row.cart_version !== ctx.state.cart_version ||
      row.policy_version !== ctx.profile.policy_version) throw new Fault('STALE_PREVIEW', 409)
  const cart = await quote(ctx)
  requireEligible(cart)
  const paymentMethod = await paymentFor(ctx)
  if (row.total_paise !== cart.total_paise || row.snapshot_hash !== snapshot(ctx, cart, paymentMethod)) {
    throw new Fault('STALE_PREVIEW', 409)
  }
  return { cart, paymentMethod }
}

export async function preview(ctx: Context, channel: Channel,
  args: z.infer<typeof inputs.preview_order>): Promise<Preview> {
  expectVersion(ctx.state, args.expected_cart_version)
  const { db, profile } = ctx
  const id = args.acknowledge_confirmation_id
  if (id || args.acknowledge_high_value) {
    // External MCP: client attestation only. No proof that a particular person
    // saw the quote. The separate first-party Genie flow handles human consent.
    if (!id || !args.acknowledge_high_value) throw new Fault('INVALID_ACKNOWLEDGEMENT')
    const row = await lockPreview(ctx, channel, id)
    const { cart, paymentMethod } = await revalidate(ctx, row)
    if (cart.total_paise <= threshold) throw new Fault('INVALID_ACKNOWLEDGEMENT')
    const second = nonce()
    const update = await db.query(`UPDATE previews SET high_value_hash=$3
      WHERE user_id=$1 AND confirmation_hash=$2 AND expires_at>clock_timestamp()`,
    [profile.user_id, row.confirmation_hash, digest(second)])
    if (!update.rowCount) throw new Fault('CONFIRMATION_EXPIRED', 409)
    return { cart, payment_method: paymentMethod, confirmation_id: id, expires_at: row.expires_at.toISOString(),
      requires_second_confirmation: true, high_value_confirmation_id: second }
  }
  const cart = await quote(ctx)
  requireEligible(cart)
  const paymentMethod = await paymentFor(ctx)
  const token = nonce()
  const { rows: [saved] } = await db.query(`
    INSERT INTO previews(user_id,confirmation_hash,channel,cart_version,policy_version,
      snapshot_hash,snapshot,total_paise,expires_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp()+interval '5 minutes') RETURNING expires_at`,
  [profile.user_id, digest(token), channel, cart.cart_version, profile.policy_version,
    snapshot(ctx, cart, paymentMethod), { ...cart, payment_method: paymentMethod }, cart.total_paise])
  return { cart, payment_method: paymentMethod, confirmation_id: token, expires_at: saved.expires_at.toISOString(),
    requires_second_confirmation: cart.total_paise > threshold }
}

export async function place(ctx: Context, channel: Channel, args: z.infer<typeof inputs.place_order>) {
  const { profile, db } = ctx
  const row = await lockPreview(ctx, channel, args.confirmation_id)
  if (row.total_paise > threshold) {
    const second = args.high_value_confirmation_id
    if (!second || digest(second) !== row.high_value_hash) throw new Fault('HIGH_VALUE_CONFIRMATION_REQUIRED', 409)
  }
  // A retry can return the original receipt only within the approval window.
  // After expiry the caller must use track_order, never place_order.
  async function receipt(ids:string[]) {
    const orders = []
    for (const id of ids) orders.push(await getOrder(db, profile.user_id, id))
    const [first,...rest] = orders
    return rest.length ? {...first,additional_orders:rest} : first
  }
  if (row.ids.length) {
    const valid = await db.query(`SELECT 1 FROM previews WHERE user_id=$1
      AND confirmation_hash=$2 AND expires_at>clock_timestamp()`, [profile.user_id, row.confirmation_hash])
    if (!valid.rowCount) throw new Fault('CONFIRMATION_EXPIRED', 409)
    return receipt(row.ids)
  }
  const { cart, paymentMethod } = await revalidate(ctx, row)
  const paymentStatus = paymentMethod === 'simulated_wallet' ? 'COLLECTED' : 'PENDING_ON_DELIVERY'
  const ids:string[] = []
  const deliveries = cart.deliveries ?? [{...cart,dish_ids:cart.items.map(item=>item.dish_id)}]
  // Every delivery shares one transaction. Any failed insert rolls back all of them.
  for (const delivery of deliveries) {
    // Check expiry after every potentially blocking lock, using the database clock.
    const { rows: [created] } = await db.query(`
      WITH instant AS (SELECT clock_timestamp()::timestamptz(3) AS t)
      INSERT INTO orders(user_id,confirmation_hash,restaurant_id,restaurant_name,address,city,
        fees_paise,total_paise,eta_minutes,placed_at,next_transition_at,kitchen_note,
        payment_method,payment_status,paid_at)
      SELECT user_id,confirmation_hash,$3,$4,$5,$6,$7,$8,$9,t,t + $9::int * ${SIMULATOR_STAGE_SECONDS_PER_ETA_MINUTE} * interval '1 second',$10,
        $11,$12,CASE WHEN $12 = 'COLLECTED' THEN t ELSE NULL END
        FROM previews, instant WHERE user_id=$1 AND confirmation_hash=$2 AND expires_at>clock_timestamp()
      RETURNING order_id,placed_at`,
    [profile.user_id, row.confirmation_hash, delivery.restaurant_id, delivery.restaurant_name,
      profile.address, profile.city, delivery.fees_paise, delivery.total_paise, delivery.eta_minutes,
      cart.kitchen_note ?? null, paymentMethod, paymentStatus])
    if (!created) throw new Fault('CONFIRMATION_EXPIRED', 409)
    await db.query(`INSERT INTO order_items(order_id,dish_id,name,quantity,price_paise,customizations)
      SELECT $1,dish_id,name,quantity,price_paise,COALESCE(customizations,'{}'::jsonb)
        FROM jsonb_to_recordset($2::jsonb)
        AS items(dish_id text,name text,quantity integer,price_paise integer,customizations jsonb)`,
    [created.order_id, JSON.stringify(cart.items.filter(item=>delivery.dish_ids.includes(item.dish_id)))])
    await db.query("INSERT INTO order_events(order_id,status,occurred_at) VALUES($1,'PLACED',$2)",
      [created.order_id, created.placed_at])
    ids.push(created.order_id)
  }
  await reset(ctx)
  return receipt(ids)
}
