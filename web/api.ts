import { ALLERGEN_LABELS } from '../src/policy-constants.ts'
import type { Cart, Dish, Order } from '../src/commerce/schemas.ts'
import type { GroupChangeNotice, GroupSummary } from '../src/commerce/groups.ts'
import type { ContextSuggestion } from '../src/genie/context.ts'
import type { ChatState, DishCard, QuickAction, ShieldNotice } from '../src/genie/state.ts'
import type { VisionResult } from '../src/genie/vision.ts'
import type { PaymentMethod, SavedAddress, SavedProfile, TasteNote, UserPreferences } from '../src/preferences.ts'
export type {
  Cart,
  ChatState,
  ContextSuggestion,
  Dish,
  DishCard,
  GroupChangeNotice,
  GroupSummary,
  Order,
  PaymentMethod,
  QuickAction,
  SavedAddress,
  SavedProfile,
  ShieldNotice,
  TasteNote,
  UserPreferences,
  VisionResult,
}

export type Trace = ChatState['messages'][number]['trace'][number]
export type Pending = NonNullable<ChatState['pending']>
export type Usage = { provider: string, model: string, ms: number, llm_calls?: number }
export type Cities = Record<string, [number, number]>
export type Profile = {
  city: string, address: string, latitude: number, longitude: number,
  diet: string, allergens: string[], budget: number, remember: boolean
}
export type BrowseRestaurant = {
  restaurant_id: string
  name: string
  city: string
  cuisines: string[]
  rating: number
  distance_km: number
  eta_minutes: number
  dishes: Dish[]
}
export type BrowseResult = {
  correction?: string
  restaurant_correction?: string
  restaurants: BrowseRestaurant[]
  next_cursor: number | null
}
export type RestaurantMenu = {
  restaurant_id: string
  name: string
  dishes: Dish[]
  next_cursor: number | null
}
export type Turn = { text: string, pending_id?: string } | { action: 'confirm' | 'decline', pending_id: string }
type Event =
  | { type: 'tool', trace: Trace }
  | { type: 'text', text: string }
  | { type: 'cards', cards: DishCard[] }
  | { type: 'shield', shield: ShieldNotice }
  | { type: 'state', state: ChatState }
  | { type: 'error', error: string }
  | ({ type: 'usage' } & Usage)

const currency = new Intl.NumberFormat('en-IN', {
  style: 'currency', currency: 'INR', minimumFractionDigits: 0, maximumFractionDigits: 2
})
export const rupees = (n: number) => currency.format(n)
export const amount = (paise: number) => rupees(paise / 100)
export const label = (code: string) => code.replaceAll('_', ' ').toLowerCase()
export const allergenName = (code: string) => ALLERGEN_LABELS[code] ?? label(code)

const messages: Record<string, string> = {
  ALLERGEN_CONFLICT: 'This dish conflicts with the allergy limits on this cart. Your cart is unchanged.',
  ALLERGEN_UNKNOWN: 'Allergen information is missing. This dish cannot be added.',
  DIET_CONFLICT: 'This dish conflicts with the diet on this cart.',
  GROUP_INACTIVE: 'This invite is unavailable. Check that you are a guest in the host’s city and the link is current.',
  GROUP_LIMITS: 'This change doesn’t fit the group’s limits. Choose another dish from the shared menu.',
  INVALID_LOGIN: 'Check your email and password and try again.',
  ACCOUNT_UNAVAILABLE: 'That email is unavailable. Try logging in or use another email.',
  INVALID_INPUT: 'Check the form fields and try again.',
  OUTSIDE_CITY: 'Choose coordinates within half a degree of the example city location.',
  AUTH_BUSY: 'Login is busy. Try again in a moment.',
  CHAT_BUSY: 'Genie is busy right now. Try again in a moment.',
  RATE_LIMITED: 'Too many requests. Wait a minute and try again.',
  SERVICE_ERROR: 'Twiggy could not complete this request. Check your cart and orders before retrying.',
  CART_CHANGED: 'Your cart has changed. Review it again before confirming.',
  STALE_SUGGESTION: 'Those suggestions expired or changed. Ask Genie for fresh options.',
  BUDGET_EXCEEDED: 'That would exceed your limit including delivery. Try a smaller quantity.',
  CART_LIMIT: 'The cart holds up to 25 different dishes.',
  QUANTITY_LIMIT: 'Choose up to 20 of each dish.',
  CANCEL_TOO_LATE: 'Preparation has started. Cancellation is no longer available.',
  VISION_UNAVAILABLE: 'Image recognition is temporarily unavailable. Type the dish name or add a short note with the photo.',
  PROMPT_INJECTION_BLOCKED: 'Blocked an untrusted instruction to protect your diet, allergen, budget, and confirmation guardrails.',
  BODY_TOO_LARGE: 'That image is too large. Choose a photo under 2.5 MB.',
  PROFILE_NOT_FOUND: 'That saved household profile could not be found.',
  ADDRESS_NOT_FOUND: 'That saved address could not be found.',
  PREFERENCES_CHANGED: 'Another session changed your plan. Reload before saving.',
  DELIVERY_REQUIRED: 'This delivery is still in progress. Check its timeline.',
  ORDER_NOT_FOUND: 'That order could not be found.',
  UNAUTHORIZED: 'Your session has expired. Please log in again.',
  INTERRUPTED: 'Connection interrupted. Check your cart and orders before trying again.',
}
export class RequestError extends Error {
  code: string
  constructor(code: string, fields?: string[]) {
    const hint = fields?.length ? ' Check ' + fields.join(', ') + '.' : ''
    super((messages[code] ?? 'Request stopped (' + label(code) + ').') + hint)
    this.code = code
  }
}
export function explain(error: unknown) {
  return error instanceof RequestError ? error.message : messages.INTERRUPTED
}

async function request(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') {
  const response = await fetch('/api/' + path, {
    method, signal: AbortSignal.timeout(60_000), credentials: 'same-origin',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'X-Twiggy-Request': '1' },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    const data = await response.json().catch(() => ({}))
    throw new RequestError(data.error ?? 'SERVICE_ERROR', data.fields)
  }
  return response
}

export async function api<T>(path: string, body?: unknown, method?: string): Promise<T> {
  const response = await request(path, body, method)
  return response.status === 204 ? undefined as T : response.json()
}

// Both a UTF-8 character and a single NDJSON record can cross chunk boundaries.
// Only the final server state may create a confirmation control.
export async function chat(input: Turn, onEvent: (event: Event) => void): Promise<ChatState> {
  const response = await request('chat', input)
  if (!response.body) throw new RequestError('INTERRUPTED')
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let tail = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      const records = (tail + (value ?? '')).split('\n')
      tail = done ? '' : records.pop()!
      for (const record of records) {
        if (!record.trim()) continue
        const event: Event = JSON.parse(record)
        if (event.type === 'error') throw new RequestError(event.error)
        if (event.type === 'state') return event.state
        onEvent(event)
      }
      if (done) throw new RequestError('INTERRUPTED')
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}
