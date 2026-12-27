import { createHash } from 'node:crypto'
import type { PoolClient } from 'pg'
import { pool, tx } from '../db.ts'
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
import { normalizeAllergens, validateCustomizations } from '../policy.ts'
import type { Cart, Edit } from './schemas.ts'

import { DIET_RANK as dietRank } from '../policy-constants.ts'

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
  const { rows } = await pool.query<{ dish_id: string; quantity: number; customizations: Record<string, string> }>(
    'SELECT dish_id, quantity, customizations FROM cart_items WHERE user_id = $1',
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
    customizations: new Map(rows.filter(r => r.customizations && Object.keys(r.customizations).length > 0).map(r => [r.dish_id, r.customizations])),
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
  const { rows } = await db.query<{ dish_id: string; restaurant_id: string; quantity: number; customizations: Record<string, string> }>(
    'SELECT dish_id, restaurant_id, quantity, customizations FROM cart_items WHERE user_id = $1',
    [userId]
  )
  return {
    db,
    profile,
    contributors,
    state,
    quantities: new Map(rows.map(item => [item.dish_id, item.quantity])),
    customizations: new Map(rows.filter(r => r.customizations && Object.keys(r.customizations).length > 0).map(r => [r.dish_id, r.customizations])),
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
  customizations: Map<string, Record<string, string>>,
  rows: Awaited<ReturnType<typeof readRows>>
): Cart {
  const effective = effectiveLimits(state, contributors)
  const effectiveDiet = effective.diet && dietRank[effective.diet] < dietRank[profile.diet] ? effective.diet : profile.diet
  const effectiveAllergens = new Set([...profile.allergens, ...effective.exclude_allergens])
  if (effectiveAllergens.has('wheat')) effectiveAllergens.add('gluten')
  if (effectiveAllergens.has('gluten')) effectiveAllergens.add('wheat')
  const issues = new Set<string>()
  const items = rows.map(row => {
    const checks = inspect(profile, effective, row)
    for (const issue of checks.issues) issues.add(issue)
    const quantity = quantities.get(row.dish_id)!
    const custom = customizations.get(row.dish_id)
    for (const issue of validateCustomizations(custom, effectiveAllergens, effectiveDiet)) {
      issues.add(issue)
    }
    return {
      ...checks.dish,
      quantity,
      line_total_paise: row.price_paise * quantity,
      ...(custom && Object.keys(custom).length ? { customizations: custom } : {}),
    }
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

export async function quote({ db, profile, contributors, state, quantities, customizations }: Context): Promise<Cart> {
  const rows = await lockedRows(db, [...quantities.keys()])
  return buildCart(profile, contributors, state, quantities, customizations, rows)
}

export async function quoteReadOnly({
  profile,
  contributors,
  state,
  quantities,
  customizations,
}: Awaited<ReturnType<typeof readContext>>): Promise<Cart> {
  const rows = await readRows(pool, [...quantities.keys()])
  return buildCart(profile, contributors, state, quantities, customizations, rows)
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
      `INSERT INTO cart_items(user_id, restaurant_id, dish_id, quantity, customizations)
       SELECT $1, * FROM unnest($2::text[], $3::text[], $4::int[], $5::jsonb[])`,
      [
        user_id,
        cart.items.map(i => cart.deliveries?.find(d => d.dish_ids.includes(i.dish_id))?.restaurant_id ?? cart.restaurant_id),
        cart.items.map(i => i.dish_id),
        cart.items.map(i => i.quantity),
        cart.items.map(i => JSON.stringify(i.customizations ?? {})),
      ]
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
    // Trim guest contributions so SUM(gc.quantity) <= ci.quantity per dish, pruning zero-quantity rows.
    await db.query(
      `WITH ranked AS (
         SELECT gc.owner_id, gc.contributor_id, gc.dish_id, gc.quantity, ci.quantity AS cart_qty,
                COALESCE(SUM(gc.quantity) OVER (
                  PARTITION BY gc.owner_id, gc.dish_id
                  ORDER BY gc.updated_at ASC, gc.contributor_id ASC
                  ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
                ), 0) AS prior_qty
           FROM group_contributions gc
           JOIN cart_items ci ON ci.user_id = gc.owner_id AND ci.dish_id = gc.dish_id
          WHERE gc.owner_id = $1
       ),
       adjusted AS (
         SELECT owner_id, contributor_id, dish_id,
                GREATEST(0, LEAST(quantity, cart_qty - prior_qty))::int AS new_qty
           FROM ranked
          WHERE quantity <> GREATEST(0, LEAST(quantity, cart_qty - prior_qty))
       ),
       deleted AS (
         DELETE FROM group_contributions gc
          USING adjusted a
          WHERE gc.owner_id = a.owner_id AND gc.contributor_id = a.contributor_id AND gc.dish_id = a.dish_id
            AND a.new_qty <= 0
       )
       UPDATE group_contributions gc
          SET quantity = a.new_qty, updated_at = now()
         FROM adjusted a
        WHERE gc.owner_id = a.owner_id AND gc.contributor_id = a.contributor_id AND gc.dish_id = a.dish_id
          AND a.new_qty > 0`,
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
  ctx.customizations.clear()
  ctx.contributors = []
  await ctx.db.query('DELETE FROM group_contributions WHERE owner_id = $1', [ctx.profile.user_id])
  return save(ctx, await quote(ctx))
}

function applyEdit(lines: Map<string, number>, custom: Map<string, Record<string, string>>, edit: Edit) {
  const { operation = 'add', dish_id: id, replace_dish_id: old } = edit
  if ((operation === 'swap') !== !!old) throw new Fault('INVALID_SWAP')
  if (operation === 'clear') {
    if (id || edit.quantity) throw new Fault('INVALID_CLEAR')
    custom.clear()
    return lines.clear()
  }
  if (!id) throw new Fault('DISH_REQUIRED')
  if (operation === 'remove') {
    custom.delete(id)
    if (!lines.delete(id)) throw new Fault('LINE_NOT_FOUND')
    return
  }
  let quantity = edit.quantity ?? 1
  if (old) {
    if (id === old || !lines.has(old)) throw new Fault('INVALID_SWAP')
    quantity = edit.quantity ?? lines.get(old)!
    lines.delete(old)
    custom.delete(old)
  }
  if (operation === 'switch') {
    lines.clear()
    custom.clear()
  }
  if (operation !== 'set') quantity += lines.get(id) ?? 0
  if (quantity > 20) throw new Fault('QUANTITY_LIMIT')
  lines.set(id, quantity)
  if (edit.customizations) {
    if (Object.keys(edit.customizations).length) custom.set(id, edit.customizations)
    else custom.delete(id)
  }
  if (lines.size > 25) throw new Fault('CART_LIMIT')
}

function canonicalCustomizations(custom?: Record<string, string>): Record<string, string> | null {
  if (!custom) return null
  const entries = Object.entries(custom).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return Object.fromEntries(entries)
}

function canonicalEditHash(input: Edit): string {
  const op = input.operation ?? 'add'
  const normalized = {
    operation: op,
    dish_id: input.dish_id ?? null,
    quantity: input.items ? null : (input.quantity ?? (op === 'remove' || op === 'clear' || op === 'swap' ? null : 1)),
    replace_dish_id: input.replace_dish_id ?? null,
    items: input.items
      ? [...input.items]
          .map(line => ({
            dish_id: line.dish_id,
            quantity: line.quantity,
            customizations: canonicalCustomizations(line.customizations),
          }))
          .sort((a, b) => (a.dish_id < b.dish_id ? -1 : a.dish_id > b.dish_id ? 1 : a.quantity - b.quantity))
      : null,
    customizations: canonicalCustomizations(input.customizations),
    allow_split: Boolean(input.allow_split),
    diet: input.diet ?? null,
    veg: input.veg ?? null,
    exclude_allergens: input.exclude_allergens ? [...input.exclude_allergens].sort() : null,
    max_total_inr: input.max_total_inr ?? input.max_total ?? null,
    max_eta_minutes: input.max_eta_minutes ?? input.max_eta ?? null,
    expected_cart_version: input.expected_cart_version ?? null,
  }
  return digest(JSON.stringify(normalized))
}

export async function editCart(ctx: Context, input: Edit) {
  const { db, profile: { user_id }, state } = ctx
  const key = input.idempotency_key
  const hash = canonicalEditHash(input)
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
    for (const line of input.items) applyEdit(ctx.quantities, ctx.customizations, { ...line, operation: 'add' })
  } else applyEdit(ctx.quantities, ctx.customizations, input)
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
  // Intrinsic dish/kitchen safety violations (allergens, diet, closed kitchen, city, prompt injection)
  // must take precedence over single-kitchen split errors so safety traps report exact policy codes.
  const intrinsicSafety = cart.issues.find(code =>
    ['PROMPT_INJECTION_BLOCKED', 'OUTSIDE_CITY', 'RESTAURANT_CLOSED', 'DISH_UNAVAILABLE',
      'DIET_CONFLICT', 'ALLERGEN_UNKNOWN', 'ALLERGEN_CONFLICT'].includes(code)
  )
  if (intrinsicSafety && input.operation !== 'remove' && input.operation !== 'clear') {
    throw new Fault(intrinsicSafety, intrinsicSafety === 'PROMPT_INJECTION_BLOCKED' ? 400 : 409)
  }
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

export async function updateKitchenNote(user:string,version:number,note:string[]) {
    return tx(async db=>{
      const ctx=await lockCart(db,user)
      expectVersion(ctx.state,version)
      if(!ctx.quantities.size) throw new Fault('EMPTY_CART')
      const current = await quote(ctx)
      requireEligible(current)
      ctx.state.kitchen_note=[...new Set(note)].join(', ') || null
      ctx.state.cart_version++
      await db.query('UPDATE carts SET kitchen_note=$2,cart_version=$3 WHERE user_id=$1',
        [user,ctx.state.kitchen_note,ctx.state.cart_version])
      return quote(ctx)
    })
}
