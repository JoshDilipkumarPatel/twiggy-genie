import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { pool } from '../db.ts'
import { Fault } from '../errors.ts'
import type { Cart, Order, ToolName } from '../commerce/schemas.ts'
import type { Request } from './parser.ts'

export const SUGGESTION_TTL_MS = 10 * 60 * 1000

export type Trace = {
  id: string
  name: ToolName
  summary: string
  ms: number
  ok: boolean
  code?: string
  args?: Record<string, unknown>
  badge?: string
  search?: { query?: string; count: number; max_eta_minutes?: number; max_price_inr?: number }
}

export type Usual = {
  restaurant_id: string
  restaurant_name: string
  dish_id: string
  dish_name: string
  quantity: number
  order_count: number
}

export type DishCard = {
  suggestion_id?: string
  dish_id: string
  restaurant_id: string
  name: string
  restaurant_name: string
  cuisine: string
  diet: 'veg' | 'eggetarian' | 'nonveg'
  jain_friendly: boolean
  spice_level: 'mild' | 'medium' | 'hot'
  spice_score?: number | null
  allergens: string[] | null
  rating: number
  price_paise: number
  total_paise: number
  eta_minutes: number
  index: number
}

export type ShieldNotice = {
  kind: 'prompt_injection'
  reason: string
}

export type QuickAction = {
  label: string
  send: string
  kind?: 'primary' | 'secondary'
}

type Message = {
  id: string
  role: 'user' | 'assistant'
  text: string
  trace: Trace[]
  friendSearch?: string
  cards?: DishCard[]
  shield?: ShieldNotice
  actions?: QuickAction[]
}

export type Pending = {
  id: string
  kind: 'place' | 'second' | 'cancel'
  payment_method?: 'cod' | 'upi_on_delivery' | 'simulated_wallet'
  cart: Cart | null
  order: Order | null
  expires_at: string
}

export type ChatState = {
  messages: Message[]
  pending: Pending | null
  order: Order | null
  memory: boolean
  usual?: Usual | null
}

export type Suggestion = {
  id?: string
  dish_id: string
  restaurant_id: string
  name: string
  restaurant_name: string
  total_paise: number
  eta_minutes: number
  quantity: number
  caps: {
    diet?: 'jain' | 'veg' | 'eggetarian' | 'egg' | 'nonveg' | 'non-veg' | 'non_veg' | 'vegetarian'
    exclude_allergens?: string[]
    max_total_inr?: number
    max_eta_minutes?: number
  }
}

export type SealedSuggestions = {
  items: Suggestion[]
  expires_at: string
}

export type ProfileSummary = {
  city: string
  diet: string
  allergens: string[]
  budget_inr: number
}

export type Conversation = {
  remaining?: {
    lines: {dish:string, quantity:number, restaurant?:string}[]
    filters: Request['filters']
    same:boolean
    version:number
    expiresAt:string
  }
  recovery?: { request: Request; expiresAt: string; version: number }
  state: ChatState
  confirmation?: string
  suggestions?: Suggestion[]
  suggestions_expires_at?: string
  profile: ProfileSummary
  policy: number
  stale: boolean
}

// The browser gets only pending.id. The MCP confirmation is never logged or returned.
// When GENIE_STATE_KEY (>=32 chars) is configured, encrypt with a versioned server KEK
// so session rotations/mobile tabs never silently wipe pending reviews. Legacy blobs
// sealed with the raw session token remain readable during transition.
const KEK_PREFIX = Buffer.from('TKV1')

function serverKey(userId: string) {
  const configured = process.env.GENIE_STATE_KEY?.trim()
  if (!configured || configured.length < 32) return null
  return Buffer.from(hkdfSync('sha256', configured, userId, 'twiggy/genie/pending/v2', 32))
}

function key(userId: string, session: string) {
  return Buffer.from(hkdfSync('sha256', session, userId, 'twiggy/genie/pending/v1', 32))
}

function seal(userId: string, session: string, chat: Conversation) {
  const suggestions: SealedSuggestions | undefined = chat.suggestions?.length
    ? {
        items: chat.suggestions,
        expires_at: chat.suggestions_expires_at ?? new Date(Date.now() + SUGGESTION_TTL_MS).toISOString(),
      }
    : undefined
  if (!chat.state.pending && !suggestions && !chat.recovery && !chat.remaining) return null
  const iv = randomBytes(12)
  const kek = serverKey(userId)
  const cipher = createCipheriv('aes-256-gcm', kek ?? key(userId, session), iv)
  const body = JSON.stringify({
    pending: chat.state.pending,
    confirmation: chat.confirmation,
    suggestions,
    recovery: chat.recovery,
    remaining: chat.remaining,
    policy: chat.policy,
  })
  const sealed = Buffer.concat([iv, cipher.update(body, 'utf8'), cipher.final(), cipher.getAuthTag()])
  return kek ? Buffer.concat([KEK_PREFIX, sealed]) : sealed
}

function unseal(userId: string, session: string, bytes: Buffer | null) {
  if (!bytes) return null
  const decryptWith = (k: Buffer, payload: Buffer) => {
    const cipher = createDecipheriv('aes-256-gcm', k, payload.subarray(0, 12))
    cipher.setAuthTag(payload.subarray(-16))
    const plain = Buffer.concat([cipher.update(payload.subarray(12, -16)), cipher.final()])
    return JSON.parse(plain.toString('utf8')) as {
      pending: Pending | null
      confirmation?: string
      suggestions?: SealedSuggestions | Suggestion[]
      recovery?: Conversation['recovery']
      remaining?: Conversation['remaining']
      policy: number
    }
  }
  const hasPrefix = bytes.length > 32 && bytes.subarray(0, 4).equals(KEK_PREFIX)
  try {
    if (hasPrefix) {
      const kek = serverKey(userId)
      if (!kek) throw Error('Missing GENIE_STATE_KEY for versioned blob')
      return decryptWith(kek, bytes.subarray(4))
    }
    return decryptWith(key(userId, session), bytes)
  } catch (err) {
    console.warn(JSON.stringify({
      event: 'genie_state_decrypt_failed',
      versioned: hasPrefix,
      error_name: (err as { name?: string })?.name ?? 'Error',
    }))
    return null
  }
}

function activeSuggestions(raw: SealedSuggestions | Suggestion[] | undefined, policyChanged: boolean) {
  if (policyChanged || !raw) return { suggestions: undefined, expiresAt: undefined }
  // Backwards-compatible handling for array-shaped sealed state from prior sessions.
  if (Array.isArray(raw)) return { suggestions: raw.length ? raw : undefined, expiresAt: undefined }
  if (Date.parse(raw.expires_at) <= Date.now()) return { suggestions: undefined, expiresAt: undefined }
  return {
    suggestions: raw.items.length ? raw.items : undefined,
    expiresAt: raw.expires_at,
  }
}

export async function load(userId: string, session: string): Promise<Conversation> {
  const { rows: [row] } = await pool.query(`
    SELECT p.city, p.diet, p.allergens, p.budget_paise, p.remember, p.policy_version,
           c.cart_version, g.messages, g.pending, g.last_order
      FROM profiles p
      LEFT JOIN genie_chats g USING (user_id)
      LEFT JOIN carts c USING (user_id)
     WHERE p.user_id = $1`, [userId])
  if (!row) throw new Fault('UNAUTHORIZED', 401)
  const saved = unseal(userId, session, row.pending)
  const pending = saved?.pending ?? null
  const policyChanged = saved?.policy !== row.policy_version
  const stale = !!pending && (policyChanged ||
    (pending.cart !== null && pending.cart.cart_version !== row.cart_version))
  const recovery = saved?.recovery
  const expired = !!recovery && (Date.parse(recovery.expiresAt) <= Date.now() || recovery.version !== (row.cart_version ?? 0))
  const { suggestions, expiresAt } = activeSuggestions(saved?.suggestions, policyChanged || expired)
  const remainingExpired = !!saved?.remaining && (
    Date.parse(saved.remaining.expiresAt) <= Date.now() || saved.remaining.version !== (row.cart_version ?? 0)
  )
  const savedUsual = row.remember ? await usual(userId) : undefined
  return {
    remaining: !policyChanged && !remainingExpired ? saved?.remaining : undefined,
    recovery: policyChanged || expired ? undefined : recovery,
    state: {
      messages: row.messages ?? [],
      pending,
      order: row.last_order,
      memory: row.remember,
      usual: savedUsual ?? null,
    },
    confirmation: saved?.confirmation,
    suggestions,
    suggestions_expires_at: expiresAt,
    profile: {
      city: row.city,
      diet: row.diet,
      allergens: row.allergens ?? [],
      budget_inr: Number(row.budget_paise) / 100,
    },
    policy: row.policy_version,
    stale,
  }
}

export async function getChat(userId: string, session: string): Promise<ChatState> {
  const { state, stale } = await load(userId, session)
  if (stale || (state.pending && Date.parse(state.pending.expires_at) <= Date.now())) {
    state.pending = null
  }
  return state
}

export async function save(userId: string, session: string, chat: Conversation) {
  const { state } = chat
  state.messages = state.messages.slice(-24)
  await pool.query(`
    INSERT INTO genie_chats (user_id, messages, pending, last_order)
    VALUES ($1, $2, $3, $4)
    ON CONFLICT (user_id) DO UPDATE SET
      messages = excluded.messages,
      pending = excluded.pending,
      last_order = excluded.last_order,
      updated_at = now()`,
  [userId, JSON.stringify(state.messages), seal(userId, session, chat), state.order])
}

// Only structured IDs from delivered history. The live MCP menu must still
// contain this item under the current policy before we can suggest it again.
export async function usual(userId: string, restaurantQuery?: string): Promise<Usual | undefined> {
  const filter = restaurantQuery?.trim()
  const params: unknown[] = filter ? [userId, `%${filter.toLowerCase()}%`] : [userId]
  const whereRestaurant = filter ? 'AND lower(r.name) LIKE $2' : ''
  const result = await pool.query<Usual>(`
    SELECT o.restaurant_id, r.name AS restaurant_name, i.dish_id, d.name AS dish_name,
           max(i.quantity)::int AS quantity, count(*)::int AS order_count
      FROM orders o
      JOIN order_items i USING (order_id)
      JOIN restaurants r ON r.restaurant_id = o.restaurant_id
      JOIN dishes d ON d.dish_id = i.dish_id
      JOIN profiles p ON p.user_id = o.user_id
     WHERE o.user_id = $1 AND p.remember AND o.status = 'DELIVERED' ${whereRestaurant}
     GROUP BY o.restaurant_id, r.name, i.dish_id, d.name
     ORDER BY count(*) DESC, max(o.placed_at) DESC, i.dish_id
     LIMIT 1`, params)
  return result.rows[0]
}
