import { randomUUID } from 'node:crypto'
import { authenticate } from '../accounts.ts'
import { Fault } from '../errors.ts'
import type { CallTool } from '../mcp-client.ts'
import { HIGH_VALUE_THRESHOLD_PAISE } from '../policy-constants.ts'
import { clearPending, clearSuggestions } from './suggestions.ts'
import { fmt } from './replies.ts'
import type { Conversation } from './state.ts'

// Only a review-bound human response reaches this path. No model is involved.
export async function resolveApproval(c: Conversation, session: string, pendingId: string | undefined,
  reject: boolean, mixed: boolean, call: CallTool): Promise<string> {
  const p = c.state.pending
  if (!p && c.remaining) {
    if (reject) clearSuggestions(c)
    return reject ? 'Okay, your cart is unchanged.' : 'Say “add the rest” to review the available dishes first.'
  }
  if (!p && (c.suggestions?.length || c.recovery)) {
    if (reject) {
      clearSuggestions(c)
      return 'No problem — nothing was added to your cart. Let me know if you want different options.'
    }
    return c.suggestions?.length
      ? 'No matching review is active. Choose an option number (for example, "add option 1") to add it to your cart and review it first.'
      : 'No review is active. Which other dish or quantity would you like me to check?'
  }
  if (!p || !pendingId || pendingId !== p.id) {
    return 'No matching review is active. Ask me to review your cart.'
  }
  if (c.stale || Date.parse(p.expires_at) <= Date.now()) {
    clearPending(c)
    return 'This review expired or changed. Ask for a fresh review.'
  }
  if (reject) {
    const isCancel = p.kind === 'cancel'
    clearPending(c)
    clearSuggestions(c)
    return isCancel ? 'Cancellation declined. Your order is unchanged.' : 'Declined. No order was placed.'
  }
  await authenticate(session, ['web'])
  if (p.kind === 'cancel' && p.order) {
    const cancelled = await call('cancel_order', { order_id: p.order.order_id })
    const receipt = c.state.order
    if (receipt?.additional_orders && [receipt,...receipt.additional_orders].some(o=>o.order_id===cancelled.order_id)) {
      c.state.order = {...(receipt.order_id===cancelled.order_id ? cancelled : receipt),
        additional_orders:receipt.additional_orders.map(o=>o.order_id===cancelled.order_id ? cancelled : o)}
    } else c.state.order = cancelled
    clearPending(c)
    clearSuggestions(c)
    return 'Order cancelled.'
  }
  if (!p.cart || !c.confirmation) {
    clearPending(c)
    throw new Fault('STALE_PREVIEW')
  }
  if (p.kind === 'place' && p.cart.total_paise > HIGH_VALUE_THRESHOLD_PAISE) {
    c.state.pending = { ...p, id: randomUUID(), kind: 'second' }
    return mixed ? `Total ${fmt(p.cart.total_paise)} hai. Is bade order ke liye dobara “haan” boliye.`
      : `The total is ${fmt(p.cart.total_paise)}. Confirm a second time to place this high-value order.`
  }
  // Only this bound, separate authenticated approval path commits an order.
  const acknowledgement = p.kind === 'second'
    ? await call('preview_order', { acknowledge_confirmation_id: c.confirmation, acknowledge_high_value: true })
    : undefined
  c.state.order = await call('place_order', {
    confirmation_id: c.confirmation,
    ...(acknowledgement && { high_value_confirmation_id: acknowledgement.high_value_confirmation_id }),
  })
  clearPending(c)
  clearSuggestions(c)
  if (c.state.order.additional_orders) {
    const all = [c.state.order,...c.state.order.additional_orders]
    return mixed ? all.length+' orders place ho gaye. Total '+fmt(p.cart.total_paise)+'. Har delivery alag track karein.'
      : 'Placed '+all.length+' orders for '+fmt(p.cart.total_paise)+'. Track each delivery separately below.'
  }
  return `Order placed: ${c.state.order.restaurant_name} • ${fmt(c.state.order.total_paise)}. Track it live.`
}
