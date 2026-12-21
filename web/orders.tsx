import { useEffect, useState } from 'react'
import { Bike, Check } from 'lucide-react'
import { api, amount, RequestError, type Order } from './api.ts'

const names = {
  PLACED: 'Placed', ACCEPTED: 'Accepted', PREPARING: 'Preparing',
  OUT_FOR_DELIVERY: 'On the way', DELIVERED: 'Delivered', CANCELLED: 'Cancelled'
}
const stages = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const
const timestamp = new Intl.DateTimeFormat('en-IN', {day:'numeric', month:'short', hour:'numeric', minute:'2-digit'})
const clock = new Intl.DateTimeFormat('en-IN', {hour:'numeric', minute:'2-digit', second:'2-digit'})

// A delayed HTTP snapshot must never roll the live timeline backwards.
function latest(current: Order[], updates: Order[]) {
  const indexed = new Map(current.map(order => [order.order_id, order]))
  for (const order of updates) {
    const previous = indexed.get(order.order_id)
    if (!previous || previous.history.length < order.history.length) indexed.set(order.order_id, order)
  }
  return [...indexed.values()].sort((a,b) => b.placed_at.localeCompare(a.placed_at)).slice(0, 30)
}

export function useOrders(expired: () => void, lastOrder?: Order | null) {
  const [orders, setOrders] = useState<Order[]>([])
  const [connection, setConnection] = useState('Connecting…')
  useEffect(() => {
    if (lastOrder) setOrders(previous => latest(previous, [lastOrder]))
  }, [lastOrder])
  useEffect(() => {
    const source = new EventSource('/api/orders/events')
    let active = true
    let polling = false
    let timer: number | undefined
    let watchdog: number | undefined
    let loading = false
    async function refresh() {
      if (loading) return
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
    function fallback() {
      if (!active || polling) return
      polling = true
      setConnection('Reconnecting…')
      void refresh()
      timer = window.setInterval(refresh, 5000)
    }
    function received() {
      window.clearTimeout(watchdog)
      // Some proxies send 200 and then buffer the event stream without errors.
      watchdog = window.setTimeout(fallback, 22000)
    }
    void refresh()
    watchdog = window.setTimeout(fallback, 3500)
    source.addEventListener('orders', event => {
      const snapshot: Order[] = JSON.parse(event.data)
      received()
      polling = false
      window.clearInterval(timer)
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

export function Timeline({order, cancel, busy}: {order: Order, cancel: () => void, busy: boolean}) {
  const progress: Order['status'][] = order.status === 'CANCELLED'
    ? order.history.map(event => event.status) : [...stages]
  return <section className="timeline stack compact" aria-label="Order status">
    <div className="spread">
      <strong><Bike size={20}/> {order.restaurant_name}</strong>
      <strong>{amount(order.total_paise)}</strong>
    </div>
    <small>#{order.order_id.slice(0, 8)} · {timestamp.format(new Date(order.placed_at))} · 15× simulation</small>
    <p role="status">{names[order.status]}</p>
    <ol aria-label="Delivery progress">
      {progress.map(status => {
        const event = order.history.find(item => item.status === status)
        return <li key={status} className={event ? 'done' : ''} aria-current={order.status === status ? 'step' : undefined}>
          <span>{event && <Check size={14} strokeWidth={3}/>}</span>
          {names[status]}
          {event && <time dateTime={event.occurred_at}>{clock.format(new Date(event.occurred_at))}</time>}
        </li>
      })}
    </ol>
    {cancellable(order) && <button className="link" disabled={busy} onClick={cancel}>Cancel my order</button>}
  </section>
}
