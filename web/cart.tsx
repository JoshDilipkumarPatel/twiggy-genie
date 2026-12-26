import { useEffect, useState } from 'react'
import { Clock3, Minus, Plus, ShieldCheck, ShoppingBag, Trash2 } from 'lucide-react'
import { ALLERGEN_LABELS, HIGH_VALUE_THRESHOLD_PAISE } from '../src/policy-constants.ts'
import { diets } from './account.tsx'
import type { Ref } from 'react'
import { ShareCart, type GroupActions } from './groups.tsx'
import { amount, label, rupees, type Cart, type Pending, type Profile, type Turn } from './api.ts'

const allergenName = (code: string) => ALLERGEN_LABELS[code] ?? label(code)

export const count = (cart: Cart) => cart.items.reduce((sum, item) => sum + item.quantity, 0)
export type Edit = (dishId?: string, quantity?: number) => void

function Deliveries({cart}:{cart:Cart}) {
  if (!cart.deliveries) return null
  return <div className="delivery-list">
    <strong>{cart.deliveries.length} separate deliveries</strong>
    {cart.deliveries.map(d=><div key={d.restaurant_id}>
      <div className="spread"><strong>{d.restaurant_name}</strong><strong>{amount(d.total_paise)}</strong></div>
      <div>{cart.items.filter(i=>d.dish_ids.includes(i.dish_id)).map(i=>i.quantity+' × '+i.name).join(', ')}</div>
      <small>{d.eta_minutes} min · Includes {amount(d.fees_paise)} delivery</small>
    </div>)}
  </div>
}
function kitchen(cart:Cart,id:string) {
  return cart.deliveries?.find(d=>d.dish_ids.includes(id))?.restaurant_name
}

function Bill({ cart }: {cart: Cart}) {
  return <div className="bill stack compact">
    <div className="spread small"><span>Subtotal</span>{amount(cart.subtotal_paise)}</div>
    <div className="spread small"><span>{cart.deliveries ? cart.deliveries.length+' deliveries' : 'Delivery'}</span>{amount(cart.fees_paise)}</div>
    <div className="spread total"><strong>Total</strong><strong>{amount(cart.total_paise)}</strong></div>
  </div>
}

export function Basket({ cart, profile, busy, edit, review, explore, showProfile, refresh, groupRef }: {
  groupRef: Ref<GroupActions>
  explore: () => void
  refresh: () => Promise<void>
  cart: Cart, profile: Profile, busy: boolean, edit: Edit, review: () => void, showProfile: () => void
}) {
  const [resetting, setResetting] = useState(false)
  const empty = !cart.items.length
  return <aside className="basket stack" aria-label="Your cart">
    <div className="spread">
      <h2><ShoppingBag size={22}/> Your cart</h2>
      <span className="count">{count(cart)}</span>
    </div>
    {empty ? <div className="empty-cart">
      <ShoppingBag size={48} strokeWidth={1.3} />
      <strong>Room for something good</strong>
      <p className="small">Ask Genie for a dish. Your picks and delivery fee will appear here.</p>
    </div> : <>
      {cart.deliveries ? <Deliveries cart={cart}/> : <div className="spread kitchen">
        <strong>{cart.restaurant_name}</strong>
        <span><Clock3 size={16}/> {cart.eta_minutes} min</span>
      </div>}
      <ul className="items">
        {cart.items.map(item => <li className="stack compact" key={item.dish_id}>
          <div className="spread"><strong>{item.name}</strong><b>{amount(item.line_total_paise)}</b></div>
          {cart.deliveries && <small>{kitchen(cart,item.dish_id)}</small>}
          <small>{item.jain_friendly ? 'Jain' : diets[item.diet]} · {item.spice_level}
            {' · '}{!item.allergens ? 'Unknown allergens' : item.allergens.length
              ? 'Contains ' + item.allergens.map(allergenName).join(', ') : 'No listed allergens'}</small>
          <div className="spread">
            <div className="stepper">
              <button className="icon" disabled={busy || item.quantity <= 1} aria-label={'Decrease ' + item.name}
                onClick={() => edit(item.dish_id, item.quantity - 1)}><Minus size={16}/></button>
              {item.quantity}
              <button className="icon" disabled={busy || item.quantity >= 20} aria-label={'Increase ' + item.name}
                onClick={() => edit(item.dish_id, item.quantity + 1)}><Plus size={16}/></button>
            </div>
            <button className="icon" aria-label={'Remove ' + item.name} disabled={busy}
              onClick={() => edit(item.dish_id)}><Trash2 size={16}/></button>
          </div>
        </li>)}
      </ul>
      <button className="link" disabled={busy} onClick={explore}>+ Explore other restaurants</button>
      <small>Ask for another dish in chat. Each new restaurant adds ₹20 delivery.</small>
      <Bill cart={cart}/>
      {!cart.eligible && <p role="alert" className="error">Check your cart for {cart.issues.map(label).join(', ')}.</p>}
      <button className="primary" disabled={busy || !cart.eligible} onClick={review}>Review cart</button>
    </>}
    <ShareCart ref={groupRef} cart={cart} refresh={refresh} busyEditing={busy}/>
    <section className="limits stack compact">
      <div className="spread">
        <strong><ShieldCheck size={18}/> Your limits</strong>
        <button disabled={busy} className="link" onClick={showProfile}>Edit profile</button>
      </div>
      <p>Up to {rupees(cart.max_total)} including delivery{cart.max_eta_minutes && ' · ' + cart.max_eta_minutes + ' min max'}</p>
      <small>{diets[profile.diet]} · {profile.allergens.length
        ? 'Avoid ' + profile.allergens.map(allergenName).join(', ') : 'No profile allergens'}</small>
      <small>Recipe data cannot rule out kitchen cross contact.</small>
    </section>
    {resetting ? <div className="stack compact">
      <p className="small">Clear dishes and requests for this cart? Your profile will stay the same.</p>
      <div className="spread">
        <button className="secondary" disabled={busy} onClick={() => setResetting(false)}>Keep cart</button>
        <button className="primary" disabled={busy} onClick={() => {setResetting(false); edit()}}>Clear cart</button>
      </div>
    </div> : <button className="link" disabled={busy} onClick={() => setResetting(true)}>Start over</button>}
  </aside>
}

const time = new Intl.DateTimeFormat('en-IN', { hour: 'numeric', minute: '2-digit', second: '2-digit' })

export function Review({pending, profile, send}: {pending: Pending, profile: Profile, send: (input: Turn) => void}) {
  const { cart, order, kind } = pending
  const expires = Date.parse(pending.expires_at)
  const second = kind === 'second'
  const cancellation = kind === 'cancel'
  const high = cart && cart.total_paise > HIGH_VALUE_THRESHOLD_PAISE
  const [expired, setExpired] = useState(Date.now() >= expires)
  useEffect(() => {
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, expires - Date.now()))
    return () => window.clearTimeout(timer)
  }, [expires])
  function choose(action: 'confirm' | 'decline') {
    send({action, pending_id: pending.id})
  }
  return <section className={'review stack ' + (second ? 'second' : '')} aria-label="Review">
    <div className="spread">
      <h3>{cancellation ? 'Cancel this order?' : second ? 'One more confirmation' : 'Review your order'}</h3>
      {high && <b>{second ? '2' : '1'} of 2</b>}
    </div>
    {cancellation && order && <p>{order.restaurant_name} · #{order.order_id.slice(0, 8)} · {amount(order.total_paise)}</p>}
    {!cancellation && cart && <>
      {cart.deliveries ? <Deliveries cart={cart}/> : <div className="spread"><strong>{cart.restaurant_name}</strong><span>{cart.eta_minutes} min estimate</span></div>}
      {cart.items.map(item => <div className="spread" key={item.dish_id}>
        <span>{item.quantity} × {item.name}{cart.deliveries && ' · '+kitchen(cart,item.dish_id)}</span>{amount(item.line_total_paise)}
      </div>)}
      <Bill cart={cart}/>
      <small>Deliver to {profile.address}, {profile.city} · Cart revision {cart.cart_version}</small>
      {high && <p>{second ? 'Confirm the full total above to place this simulated order.' : 'Totals above ₹2,000 require two confirmations.'}</p>}
    </>}
    {expired ? <p className="error" role="status">This request expired. Ask Genie for a fresh review.</p> : <>
      <small>Expires at {time.format(new Date(expires))} · Simulation only</small>
      <div className="actions">
        <button className="primary" onClick={() => choose('confirm')}>
          {cancellation ? 'Confirm cancellation' : second ? 'Confirm again' : high ? 'Review high value order' : 'Confirm order'}
        </button>
        <button className="secondary" onClick={() => choose('decline')}>Decline</button>
      </div>
    </>}
  </section>
}
