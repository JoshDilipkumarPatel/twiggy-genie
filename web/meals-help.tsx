import { useState } from 'react'
import { amount, type Order } from './api.ts'
import { Evidence } from './evidence.tsx'
import type { Review, Section } from './meals-shared.ts'

export function MealHelp(props: {
  orders: Order[]
  reviews: Review[]
  working: boolean
  onUnauthorized?: () => void
  open: (next: Section | 'chat' | 'orders', seed?: string) => void
  feedback: (id: string, patch: Partial<Review>) => void
}) {
  const { orders, reviews, working, open, feedback } = props
  const [issue, setIssue] = useState<{ orderId: string; value: string } | null>(null)

  return (
    <>
      <h2>Delivery support</h2>
      <p>Each kitchen has a separate receipt. Report an issue once per delivery. Resolutions appear in My food.</p>
      <button className="secondary" onClick={() => open('orders')}>
        Track, cancel or order again
      </button>
      {!orders.length && <p className="meal-tip">Your deliveries will appear here after checkout.</p>}
      {orders.map(o => {
        const r = reviews.find(v => v.order_id === o.order_id)
        const eta = new Date(Date.parse(o.placed_at) + o.eta_minutes * 4000)
        const missing = o.status === 'CANCELLED' || r?.issue === 'missing' || r?.issue === 'wrong'
        return (
          <section className="meal-block" key={o.order_id}>
            <div className="spread">
              <h3>{o.restaurant_name}</h3>
              <b>{amount(o.total_paise)}</b>
            </div>
            <small>
              #{o.order_id.slice(0, 8)} · {new Date(o.placed_at).toLocaleString('en-IN')} · {o.status.replaceAll('_', ' ')}
            </small>
            {o.items?.map((i, n) => (
              <div className="meal-row" key={n}>
                <span>
                  {i.quantity} × {i.name}
                </span>
                {missing && (
                  <button className="link" onClick={() => open('week', i.name)}>
                    Find replacement
                  </button>
                )}
              </div>
            ))}
            {o.status === 'DELIVERED' ? (
              <>
                <div className="meal-pills">
                  {[1, 2, 3, 4, 5].map(s => (
                    <button disabled={working} key={s} aria-pressed={s === r?.stars} onClick={() => feedback(o.order_id, { stars: s })}>
                      {s} ★
                    </button>
                  ))}
                </div>
                <div className="meal-pills">
                  {(['small', 'enough', 'leftovers'] as const).map((v, i) => (
                    <button
                      disabled={working}
                      key={v}
                      aria-pressed={r?.portion === v}
                      onClick={() => feedback(o.order_id, { portion: v })}
                    >
                      {['Too little', 'Just right', 'Leftovers'][i]}
                    </button>
                  ))}
                </div>
                <Evidence key={o.order_id} orderId={o.order_id} attached={!!r?.attached} onUnauthorized={props.onUnauthorized} />
                {r?.issue ? (
                  <p className="meal-tip">
                    Recorded · {r.issue}.{' '}
                    {r.credit_paise
                      ? amount(r.credit_paise) + ' fee credit applied.'
                      : r.issue === 'late'
                        ? 'The delivery timeline does not show a delay. No fee credit applied.'
                        : 'A replacement requires a separate review and payment.'}
                  </p>
                ) : (
                  <div className="meal-row">
                    <select
                      aria-label={'Issue at ' + o.restaurant_name}
                      value={issue?.orderId === o.order_id ? issue.value : ''}
                      onChange={e => setIssue(e.target.value ? { orderId: o.order_id, value: e.target.value } : null)}
                    >
                      <option value="">Choose an issue</option>
                      <option value="late">Late delivery</option>
                      <option value="missing">Missing item</option>
                      <option value="wrong">Wrong dish</option>
                    </select>
                    <button
                      className="secondary"
                      disabled={working || issue?.orderId !== o.order_id || !issue.value}
                      onClick={() => issue?.value && feedback(o.order_id, { issue: issue.value })}
                    >
                      Report issue
                    </button>
                  </div>
                )}
              </>
            ) : o.status === 'CANCELLED' ? (
              <p>Cancelled · excluded from spending. Other deliveries keep their own status.</p>
            ) : (
              <p>Estimated arrival around {eta.toLocaleTimeString('en-IN')}. Follow live updates in Order history.</p>
            )}
          </section>
        )
      })}
    </>
  )
}
