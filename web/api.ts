import type { Cart, Order } from '../src/commerce/schemas.ts'
import type { ChatState } from '../src/genie/state.ts'
export type { Cart, Order, ChatState }

export type Trace = ChatState['messages'][number]['trace'][number]
export type Pending = NonNullable<ChatState['pending']>
export type Cities = Record<string, [number, number]>
export type Profile = {
  city: string, address: string, latitude: number, longitude: number,
  diet: string, allergens: string[], budget: number, remember: boolean
}
export type Turn = {text: string, pending_id?: string} | {action: 'confirm' | 'decline', pending_id: string}
type Event = {type: 'tool', trace: Trace} | {type: 'text', text: string}
  | {type: 'state', state: ChatState} | {type: 'error', error: string}
  | {type: 'usage', provider: string, model: string, ms: number}

const currency = new Intl.NumberFormat('en-IN', {
  style: 'currency', currency: 'INR', minimumFractionDigits: 0, maximumFractionDigits: 2
})
export const rupees = (n: number) => currency.format(n)
export const amount = (paise: number) => rupees(paise / 100)
export const label = (code: string) => code.replaceAll('_', ' ').toLowerCase()

const messages: Record<string, string> = {
  GROUP_INACTIVE: 'This invite is unavailable. Check that you are a guest in the host’s city and the link is current.',
  GROUP_LIMITS: 'This cart falls outside your diet, allergy or total budget limits.',
  INVALID_LOGIN: 'Check your email and password and try again.',
  ACCOUNT_UNAVAILABLE: 'That email is unavailable. Try logging in or use another demo email.',
  INVALID_INPUT: 'Check the form fields and try again.',
  OUTSIDE_CITY: 'Choose coordinates within half a degree of the example city location.',
  AUTH_BUSY: 'Login is busy. Try again in a moment.',
  RATE_LIMITED: 'Too many requests. Wait a minute and try again.',
  SERVICE_ERROR: 'Twiggy could not complete this request. Check your cart and orders before retrying.',
  CART_CHANGED: 'Your cart has changed. Review it again before confirming.',
  BUDGET_EXCEEDED: 'That would exceed your limit including delivery. Try a smaller quantity.',
  CART_LIMIT: 'The cart holds up to 25 different dishes.',
  QUANTITY_LIMIT: 'Choose up to 20 of each dish.',
  CANCEL_TOO_LATE: 'Preparation has started. Cancellation is no longer available.',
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
      const {done, value} = await reader.read()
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
