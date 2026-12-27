import { useEffect, useId, useRef, useState } from 'react'
import { Bike, Check, ChevronDown, CircleCheck, CircleX, Flame, RotateCcw, ThumbsUp } from 'lucide-react'
import { api, amount, RequestError, type Order, type TasteNote } from './api.ts'

export const orderStatusNames: Record<Order['status'], string> = {
  PLACED: 'Placed', ACCEPTED: 'Accepted', PREPARING: 'Preparing',
  OUT_FOR_DELIVERY: 'On the way', DELIVERED: 'Delivered', CANCELLED: 'Cancelled'
}
const names = orderStatusNames
const stages = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const
const timestamp = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })
const clock = new Intl.DateTimeFormat('en-IN', { hour: 'numeric', minute: '2-digit', second: '2-digit' })

// A delayed HTTP snapshot must never roll the live timeline backwards.
function latest(current: Order[], updates: Order[]) {
  const indexed = new Map(current.map(order => [order.order_id, order]))
  for (const order of updates) {
    const previous = indexed.get(order.order_id)
    if (!previous || previous.history.length < order.history.length ||
        (previous.history.length === order.history.length && !previous.items && order.items)) indexed.set(order.order_id, order)
  }
  return [...indexed.values()].sort((a, b) => b.placed_at.localeCompare(a.placed_at)).slice(0, 30)
}

export function useOrders(expired: () => void, lastOrder?: Order | null) {
  const [orders, setOrders] = useState<Order[]>([])
  const [connection, setConnection] = useState('Connecting…')
  useEffect(() => {
    if (lastOrder) {
      const list = [lastOrder, ...(lastOrder.additional_orders ?? [])]
      setOrders(previous => latest(previous, list))
    }
  }, [lastOrder])
  useEffect(() => {
    const source = new EventSource('/api/orders/events')
    let active = true
    let polling = false
    let timer: number | undefined
    let watchdog: number | undefined
    let loading = false
    async function refresh() {
      if (loading || document.hidden) return
      loading = true
      try {
        const snapshot = await api<Order[]>('orders')
        if (!active) return
        setOrders(previous => latest(previous, snapshot))
        if (polling) setConnection('Checking every 5 seconds')
      } catch (cause) {
        if (!active) return
        if (cause instanceof RequestError && cause.code === 'UNAUTHORIZED') expired()
        else if (polling) setConnection('Offline · retrying')
      } finally {
        loading = false
      }
    }
    function stopPolling() {
      polling = false
      window.clearInterval(timer)
      timer = undefined
    }
    function fallback() {
      if (!active || polling) return
      polling = true
      setConnection('Reconnecting…')
      void refresh()
      timer = window.setInterval(refresh, 5000)
    }
    function received() {
      window.clearTimeout(watchdog)
      if (polling) {
        stopPolling()
        setConnection('Live')
      }
      // Some proxies send 200 and then buffer the event stream without errors.
      watchdog = window.setTimeout(fallback, 22000)
    }
    void refresh()
    watchdog = window.setTimeout(fallback, 3500)
    source.addEventListener('orders', event => {
      let snapshot: Order[]
      try {
        snapshot = JSON.parse(event.data) as Order[]
      } catch {
        return
      }
      if (!Array.isArray(snapshot)) return
      received()
      stopPolling()
      setConnection('Live')
      setOrders(previous => latest(previous, snapshot))
    })
    source.addEventListener('heartbeat', received)
    source.onerror = fallback
    return () => {
      active = false
      window.clearTimeout(watchdog)
      source.close()
      window.clearInterval(timer)
    }
  }, [expired])
  return { orders, connection }
}

export function cancellable(order: Order) {
  return order.status === 'PLACED' || order.status === 'ACCEPTED'
}

const riderUpdate: Record<Order['status'],string> = {
  PLACED: 'Waiting for the kitchen to confirm.',
  ACCEPTED: 'The kitchen confirmed your order.',
  PREPARING: 'Your food is being prepared.',
  OUT_FOR_DELIVERY: 'I’ve picked up your food and I’m on my way!',
  DELIVERED: 'Delivered. Enjoy your meal!',
  CANCELLED: 'This delivery was cancelled.',
}

export function Timeline({
  order,
  cancel,
  reorder,
  onFeedback,
  feedbackSaved,
  busy,
}: {
  order: Order
  cancel: () => void
  reorder?: () => void
  onFeedback?: (sentiment: TasteNote['sentiment']) => void
  feedbackSaved?: TasteNote['sentiment']
  busy: boolean
}) {
  const [expanded,setExpanded] = useState(false)
  const detailsId = useId()
  const preview=useRef<HTMLElement>(null)
  useEffect(()=>{
    if (expanded) preview.current?.scrollIntoView({block:'nearest'})
  },[expanded])
  const items = order.items ?? []
  const subtotalPaise = items.reduce((sum, i) => sum + i.quantity * i.price_paise, 0)
  const headline = items.slice(0,2).map(i=>(i.quantity>1 ? i.quantity+' × ' : '')+i.name).join(', ')
  const Rider = order.status==='DELIVERED' ? CircleCheck : order.status==='CANCELLED' ? CircleX : Bike
  const progress: Order['status'][] = order.status === 'CANCELLED'
    ? order.history.map(event => event.status) : [...stages]
  const finished = order.status === 'DELIVERED' || order.status === 'CANCELLED'
  return (
    <section ref={preview} className={'timeline delivery-preview '+order.status.toLowerCase()} aria-label="Order status">
      <span className="sr-only" role="status" aria-atomic="true">{names[order.status]}: {riderUpdate[order.status]}</span>
      <button type="button" className="delivery-toggle" aria-expanded={expanded}
        aria-controls={detailsId} onClick={()=>setExpanded(open=>!open)}>
        <span className="delivery-toggle-top">
          <span className="delivery-title">
            <strong>{headline || 'Order'}{items.length>2 ? ' +'+(items.length-2)+' more' : ''}</strong>
            <span>({order.restaurant_name})</span>
          </span>
          <span className="delivery-price">{amount(order.total_paise)}</span>
          <ChevronDown className="delivery-chevron" size={18} aria-hidden/>
        </span>
        <span className="rider-update">
          <span className="rider-icon"><Rider size={23} aria-hidden/></span>
          <span key={order.status} className="rider-bubble"><b>{names[order.status]}</b> <span>{riderUpdate[order.status]}</span></span>
        </span>
        {order.status !== 'CANCELLED' && (
          <span className="rider-route compact-route" aria-hidden="true">
            <span className="rider-track">
              <span className="rider-fill" style={{ width: `${([8, 28, 54, 80, 100][Math.max(0, stages.indexOf(order.status))] ?? 0)}%` }} />
              <span className="rider-node start done" style={{ left: '0%' }} />
              <span className={'rider-node end' + (order.status === 'DELIVERED' ? ' done' : '')} style={{ left: '100%' }} />
              <span
                className={'rider-dot' + (order.status === 'OUT_FOR_DELIVERY' ? ' moving' : '')}
                style={{ left: `${([8, 28, 54, 80, 100][Math.max(0, stages.indexOf(order.status))] ?? 0)}%` }}
              />
            </span>
          </span>
        )}
      </button>
      <div id={detailsId} hidden={!expanded}>
        <div className="delivery-details stack">
          <small>#{order.order_id.slice(0, 8)} · {timestamp.format(new Date(order.placed_at))}</small>
          {order.payment_method && (
            <small>
              Payment · {order.payment_method === 'cod' ? 'Cash on delivery' : order.payment_method === 'upi_on_delivery' ? 'UPI on delivery' : 'Wallet'}
              {order.payment_status ? ` (${order.payment_status.replaceAll('_', ' ').toLowerCase()})` : ''}
            </small>
          )}
          {order.kitchen_note && <small>Kitchen request · {order.kitchen_note}</small>}
          {items.length>0 && <div className="delivery-lines stack compact">
            {items.map((i,index)=><div className="spread" key={index}>
              <span>
                {i.quantity} × {i.name}
                {i.customizations && Object.keys(i.customizations).length > 0 && (
                  <small> ({Object.entries(i.customizations).map(([k, v]) => `${k.replaceAll('_', ' ')}: ${v}`).join(', ')})</small>
                )}
              </span>
              <span>{amount(i.quantity*i.price_paise)}</span>
            </div>)}
            {order.fees_paise!=null && <>
              <div className="spread delivery-subtotal"><span>Item subtotal</span><span>{amount(subtotalPaise)}</span></div>
              <div className="spread"><span>Delivery</span><span>{amount(order.fees_paise)}</span></div>
            </>}
            <div className="spread delivery-total"><strong>Order total</strong><strong>{amount(order.total_paise)}</strong></div>
          </div>}
          {!finished && <small>Original estimate · {order.eta_minutes} minutes</small>}
      <ol aria-label="Delivery progress">
        {progress.map(status => {
          const event = order.history.find(item => item.status === status)
          return (
            <li key={status} className={event ? 'done' : ''} aria-current={order.status === status ? 'step' : undefined}>
              <span>{event && <Check size={14} strokeWidth={3} />}</span>
              {names[status]}
              {event && <time dateTime={event.occurred_at}>{clock.format(new Date(event.occurred_at))}</time>}
            </li>
          )
        })}
      </ol>
      <div className="timeline-actions">
        {cancellable(order) && <button className="link" disabled={busy} onClick={cancel}>Cancel my order</button>}
        {finished && reorder && (
          <button type="button" className="mini-btn add" disabled={busy} onClick={reorder}>
            <RotateCcw size={13} /> Order again
          </button>
        )}
        {order.status === 'DELIVERED' && onFeedback && (
          <div className="feedback-chips">
            <button
              type="button"
              className={'mini-btn ghost' + (feedbackSaved === 'liked' ? ' selected' : '')}
              disabled={busy}
              onClick={() => onFeedback('liked')}
            >
              <ThumbsUp size={12} /> Loved it
            </button>
            <button
              type="button"
              className={'mini-btn ghost' + (feedbackSaved === 'too_spicy' ? ' selected' : '')}
              disabled={busy}
              onClick={() => onFeedback('too_spicy')}
            >
              <Flame size={12} /> Too spicy
            </button>
          </div>
        )}
      </div>
        </div>
      </div>
    </section>
  )
}
