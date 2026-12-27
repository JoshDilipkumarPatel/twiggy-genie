import { createHash } from 'node:crypto'
import type { PoolClient } from 'pg'
import { pool } from '../db.ts'
import { Fault } from '../errors.ts'
import {
  budget,
  deliveryFee,
  inspect,
  lockedRows,
  narrow,
  readRows,
  type Profile,
  type State,
} from './catalog.ts'
import { normalizeAllergens } from '../policy.ts'
import type { Cart, Edit } from './schemas.ts'

const dietRank = { jain: 0, veg: 1, eggetarian: 2, nonveg: 3 }

export function digest(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

export function expectVersion(state: State, expected?: number) {
  if (expected !== undefined && expected !== state.cart_version) throw new Fault('CART_CHANGED', 409)
}

// Read-only context for discovery and view_cart (no FOR UPDATE row locks, no lazy INSERT).
export async function readContext(userId: string) {
  const { rows: [profile] } = await pool.query<Profile>('SELECT * FROM profiles WHERE user_id = $1', [userId])
  if (!profile) throw new Fault('UNAUTHORIZED', 401)
  const { rows: [cartRow] } = await pool.query<State>('SELECT * FROM carts WHERE user_id = $1', [userId])
  const state: State = cartRow ?? {
    cart_version: 0,
    max_total_paise: null,
    max_eta_minutes: null,
    diet: null,
    exclude_allergens: [],
  }
  const { rows } = await pool.query<{ dish_id: string; quantity: number }>(
    'SELECT dish_id, quantity FROM cart_items WHERE user_id = $1',
    [userId]
  )
  const { rows: contribRows } = await pool.query<Profile>(
    `SELECT p.*
       FROM group_contributions gc
       JOIN profiles p ON p.user_id = gc.contributor_id
      WHERE gc.owner_id = $1 AND gc.contributor_id <> $1
      GROUP BY p.user_id
      ORDER BY p.user_id`,
    [userId]
  )
  return {
    profile,
    contributors: contribRows,
    state,
    quantities: new Map(rows.map(item => [item.dish_id, item.quantity])),
  }
}

export async function lockCart(db: PoolClient, userId: string) {
  // Always lock in owner/contributor profiles (sorted by user_id) -> cart -> preview -> order order.
  const { rows: contribIds } = await db.query<{ contributor_id: string }>(
    `SELECT DISTINCT contributor_id
       FROM group_contributions
      WHERE owner_id = $1 AND contributor_id <> $1
      ORDER BY contributor_id`,
    [userId]
  )
  const lockIds = [...new Set([userId, ...contribIds.map(r => r.contributor_id)])].sort()
  const { rows: profiles } = await db.query<Profile>(
    'SELECT * FROM profiles WHERE user_id = ANY($1::uuid[]) ORDER BY user_id FOR UPDATE',
    [lockIds]
  )
  const profile = profiles.find(p => p.user_id === userId)
  if (!profile) throw new Fault('UNAUTHORIZED', 401)
  const contributors = profiles.filter(p => p.user_id !== userId)
  // A group addition may have committed while we waited for the owner lock.
  // Don't quote using a stale contributor set or take new locks out of order.
  const members = await db.query<{ contributor_id: string }>(
    `SELECT DISTINCT contributor_id FROM group_contributions
      WHERE owner_id=$1 AND contributor_id<>$1 ORDER BY contributor_id`, [userId]
  )
  if (members.rows.length !== contributors.length ||
      members.rows.some((row,i) => row.contributor_id !== contributors[i].user_id)) {
    throw new Fault('CART_CHANGED', 409)
  }
  await db.query('INSERT INTO carts(user_id) VALUES($1) ON CONFLICT DO NOTHING', [userId])
  const state = (
    await db.query<State>('SELECT * FROM carts WHERE user_id = $1 FOR UPDATE', [userId])
  ).rows[0]
  const { rows } = await db.query<{ dish_id: string; restaurant_id: string; quantity: number }>(
    'SELECT dish_id, restaurant_id, quantity FROM cart_items WHERE user_id = $1',
    [userId]
  )
  return {
    db,
    profile,
    contributors,
    state,
    quantities: new Map(rows.map(item => [item.dish_id, item.quantity])),
    previousRestaurants: new Set(rows.map(item => item.restaurant_id)),
  }
}
export type Context = Awaited<ReturnType<typeof lockCart>>

export function effectiveLimits(state: State, contributors: Profile[]) {
  let limits = {
    max_total_paise: state.max_total_paise,
    max_eta_minutes: state.max_eta_minutes,
    diet: state.diet,
    exclude_allergens: state.exclude_allergens,
  }
  for (const guest of contributors) {
    limits = narrow(
      limits,
      { diet: guest.diet, exclude_allergens: guest.allergens },
      guest.budget_paise / 100
    )
  }
  return limits
}

function buildCart(
  profile: Profile,
  contributors: Profile[],
  state: State,
  quantities: Map<string, number>,
  rows: Awaited<ReturnType<typeof readRows>>
): Cart {
  const effective = effectiveLimits(state, contributors)
  const issues = new Set<string>()
  const items = rows.map(row => {
    const checks = inspect(profile, effective, row)
    for (const issue of checks.issues) issues.add(issue)
    const quantity = quantities.get(row.dish_id)!
    return { ...checks.dish, quantity, line_total_paise: row.price_paise * quantity }
  })
  const subtotal = items.reduce((sum, line) => sum + line.line_total_paise, 0)
  const kitchens = new Map<string, NonNullable<Cart['deliveries']>[number]>()
  for (const [index, row] of rows.entries()) {
    const delivery = kitchens.get(row.restaurant_id) ?? {
      restaurant_id:row.restaurant_id, restaurant_name:row.restaurant_name, dish_ids:[] as string[],
      fees_paise:deliveryFee, total_paise:deliveryFee, eta_minutes:0,
    }
    delivery.dish_ids.push(row.dish_id)
    delivery.total_paise += items[index].line_total_paise
    delivery.eta_minutes = Math.max(delivery.eta_minutes,items[index].eta_minutes)
    kitchens.set(row.restaurant_id,delivery)
  }
  const deliveries = [...kitchens.values()].sort((a,b)=>a.restaurant_id < b.restaurant_id ? -1 : a.restaurant_id > b.restaurant_id ? 1 : 0)
  const fees = deliveries.length * deliveryFee
  const total = subtotal + fees
  const effectiveBudget = budget(profile, effective)
  if (!items.length) issues.add('EMPTY_CART')
  if (!profile.address.trim()) issues.add('ADDRESS_REQUIRED')
  if (total > effectiveBudget) issues.add('BUDGET_EXCEEDED')
  // Do not expose live guest-only private exclusions on the host cart summary.
  const active_diet =
    state.diet && dietRank[state.diet] < dietRank[profile.diet] ? state.diet : profile.diet
  const active_allergens = normalizeAllergens([...profile.allergens, ...state.exclude_allergens])
  return {
    ...(state.kitchen_note ? { kitchen_note: state.kitchen_note } : {}),
    cart_version: state.cart_version,
    restaurant_id: deliveries[0]?.restaurant_id ?? null,
    restaurant_name: deliveries[0]?.restaurant_name ?? null,
    ...(deliveries.length > 1 ? {deliveries} : {}),
    items,
    subtotal_paise: subtotal,
    fees_paise: fees,
    total_paise: total,
    total_inr: total / 100,
    eta_minutes: items.length ? Math.max(...items.map(item => item.eta_minutes)) : null,
    eligible: !issues.size,
    issues: [...issues],
    max_total: effectiveBudget / 100,
    max_eta_minutes: state.max_eta_minutes,
    active_diet,
    active_allergens,
  }
}

export async function quote({ db, profile, contributors, state, quantities }: Context): Promise<Cart> {
  const rows = await lockedRows(db, [...quantities.keys()])
  return buildCart(profile, contributors, state, quantities, rows)
}

export async function quoteReadOnly({
  profile,
  contributors,
  state,
  quantities,
}: Awaited<ReturnType<typeof readContext>>): Promise<Cart> {
  const rows = await readRows(pool, [...quantities.keys()])
  return buildCart(profile, contributors, state, quantities, rows)
}

export function requireEligible(cart: Cart) {
  if (!cart.eligible) throw new Fault(cart.issues[0], 409)
}

async function save(ctx: Context, cart: Cart) {
  // Kitchen requests belong to a specific basket version.
  ctx.state.kitchen_note = null
  delete cart.kitchen_note
  const { db, state, profile: { user_id } } = ctx
  await db.query('DELETE FROM cart_items WHERE user_id = $1', [user_id])
  await db.query(
    `UPDATE carts
        SET kitchen_note=NULL, restaurant_id = $2, cart_version = $3, max_total_paise = $4,
            max_eta_minutes = $5, diet = $6, exclude_allergens = $7
      WHERE user_id = $1`,
    [
      user_id,
      cart.restaurant_id,
      state.cart_version,
      state.max_total_paise,
      state.max_eta_minutes,
      state.diet,
      state.exclude_allergens,
    ]
  )
  if (cart.items.length) {
    await db.query(
      `INSERT INTO cart_items(user_id, restaurant_id, dish_id, quantity)
       SELECT $1, * FROM unnest($2::text[], $3::text[], $4::int[])`,
      [user_id, cart.items.map(i => cart.deliveries?.find(d=>d.dish_ids.includes(i.dish_id))?.restaurant_id ?? cart.restaurant_id),
        cart.items.map(i => i.dish_id), cart.items.map(i => i.quantity)]
    )
    // Remove contributions for deleted dishes and clamp guest quantities to what remains in the cart.
    await db.query(
      `DELETE FROM group_contributions gc
        WHERE gc.owner_id = $1
          AND NOT EXISTS (
            SELECT 1 FROM cart_items ci WHERE ci.user_id = $1 AND ci.dish_id = gc.dish_id
          )`,
      [user_id]
    )
    await db.query(
      `UPDATE group_contributions gc
          SET quantity = LEAST(gc.quantity, ci.quantity), updated_at = now()
         FROM cart_items ci
        WHERE gc.owner_id = $1 AND ci.user_id = $1 AND ci.dish_id = gc.dish_id
          AND gc.quantity > ci.quantity`,
      [user_id]
    )
  } else {
    await db.query('DELETE FROM group_contributions WHERE owner_id = $1', [user_id])
  }
  return cart
}

// Clears items and ephemeral cart-level caps; immutable profile diet/allergens/budget always remain enforced.
export async function reset(ctx: Context) {
  ctx.state = {
    cart_version: ctx.state.cart_version + 1,
    max_total_paise: null,
    max_eta_minutes: null,
    diet: null,
    exclude_allergens: [],
  }
  ctx.quantities.clear()
  ctx.contributors = []
  await ctx.db.query('DELETE FROM group_contributions WHERE owner_id = $1', [ctx.profile.user_id])
  return save(ctx, await quote(ctx))
}

function applyEdit(lines: Map<string, number>, edit: Edit) {
  const { operation = 'add', dish_id: id, replace_dish_id: old } = edit
  if ((operation === 'swap') !== !!old) throw new Fault('INVALID_SWAP')
  if (operation === 'clear') {
    if (id || edit.quantity) throw new Fault('INVALID_CLEAR')
    return lines.clear()
  }
  if (!id) throw new Fault('DISH_REQUIRED')
  if (operation === 'remove') {
    if (!lines.delete(id)) throw new Fault('LINE_NOT_FOUND')
    return
  }
  let quantity = edit.quantity ?? 1
  if (old) {
    if (id === old || !lines.has(old)) throw new Fault('INVALID_SWAP')
    quantity = edit.quantity ?? lines.get(old)!
    lines.delete(old)
  }
  if (operation === 'switch') lines.clear()
  if (operation !== 'set') quantity += lines.get(id) ?? 0
  if (quantity > 20) throw new Fault('QUANTITY_LIMIT')
  lines.set(id, quantity)
  if (lines.size > 25) throw new Fault('CART_LIMIT')
}

export async function editCart(ctx: Context, input: Edit) {
  const { db, profile: { user_id }, state } = ctx
  const key = input.idempotency_key
  // Zod assembles fields in schema order, independent of incoming JSON key order.
  const hash = digest(JSON.stringify(input))
  if (key) {
    const replay = (
      await db.query(
        `SELECT request_hash, cart_version FROM request_keys
          WHERE user_id = $1 AND action = 'cart' AND key = $2`,
        [user_id, key]
      )
    ).rows[0]
    if (replay) {
      if (hash !== replay.request_hash) throw new Fault('IDEMPOTENCY_CONFLICT', 409)
      expectVersion(state, replay.cart_version)
      return quote(ctx)
    }
  }
  expectVersion(state, input.expected_cart_version)
  if (input.items) {
    if (input.expected_cart_version === undefined) {
      throw new Fault('INVALID_ARGUMENTS', 400, { invalid_fields: 'expected_cart_version (required with items)' })
    }
    if (input.dish_id || input.quantity || input.replace_dish_id ||
        (input.operation && input.operation !== 'add')) throw new Fault('INVALID_ARGUMENTS')
    for (const line of input.items) applyEdit(ctx.quantities, line)
  } else applyEdit(ctx.quantities, input)
  if (input.operation === 'switch') {
    await db.query('DELETE FROM group_links WHERE owner_id=$1', [user_id])
    await db.query('DELETE FROM group_contributions WHERE owner_id=$1', [user_id])
    ctx.contributors = []
  }
  if (input.operation === 'clear' || (input.operation === 'remove' && ctx.quantities.size === 0)) {
    // Clearing/emptying a cart releases ephemeral cart-only request caps so MCP clients cannot deadlock;
    // profile diet, profile allergens, and profile budget remain enforced on every subsequent call.
    ctx.state = {
      cart_version: state.cart_version + 1,
      max_total_paise: null,
      max_eta_minutes: null,
      diet: null,
      exclude_allergens: [],
    }
    ctx.contributors = []
  } else {
    if ((input.operation === 'remove' || input.operation === 'swap') && ctx.contributors.length > 0) {
      const remaining = [...ctx.quantities.keys()]
      const { rows: stillActive } = await db.query<{ contributor_id: string }>(
        `SELECT DISTINCT contributor_id FROM group_contributions
          WHERE owner_id = $1 AND dish_id = ANY($2::text[])`,
        [user_id, remaining]
      )
      const activeIds = new Set(stillActive.map(r => r.contributor_id))
      ctx.contributors = ctx.contributors.filter(p => activeIds.has(p.user_id))
    }
    ctx.state = {
      ...narrow(state, input, input.max_total, input.max_total_inr),
      cart_version: state.cart_version + 1,
    }
  }
  const cart = await quote(ctx)
  if (!input.allow_split && cart.deliveries?.some(d => !ctx.previousRestaurants.has(d.restaurant_id))) {
    throw new Fault('RESTAURANT_CONFLICT')
  }
  if (input.operation === 'swap' && ctx.previousRestaurants.size === 1 && cart.restaurant_id &&
      !cart.deliveries && !ctx.previousRestaurants.has(cart.restaurant_id)) {
    await db.query('DELETE FROM group_links WHERE owner_id=$1', [user_id])
  }
  // Removal is allowed even when more than one line was invalidated by a profile change.
  if (input.operation !== 'remove' && input.operation !== 'clear') requireEligible(cart)
  await save(ctx, cart)
  if (key) {
    await db.query(
      `INSERT INTO request_keys(user_id, action, key, request_hash, cart_version)
       VALUES ($1, 'cart', $2, $3, $4)`,
      [user_id, key, hash, cart.cart_version]
    )
  }
  return cart
}
