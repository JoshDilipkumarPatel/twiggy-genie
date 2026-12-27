import { useEffect, useState } from 'react'
import { Clock3, Minus, Plus, ShieldCheck, ShoppingBag, Trash2, UsersRound, Wallet } from 'lucide-react'
import { ALLERGEN_LABELS, HIGH_VALUE_THRESHOLD_PAISE } from '../src/policy-constants.ts'
import { diets } from './account.tsx'
import type { Ref } from 'react'
import { ShareCart, type GroupActions } from './groups.tsx'
import { api, explain, amount, label, RequestError, rupees, type Cart, type GroupChangeNotice, type GroupSummary, type PaymentMethod, type Pending, type Profile, type Turn } from './api.ts'

function KitchenRequest({cart,refresh,busy,onUnauthorized}:{cart:Cart,refresh:()=>Promise<void>,busy:boolean,onUnauthorized?:()=>void}){
  const [note,setNote]=useState(cart.kitchen_note?.split(', ')??[])
  const [saving,setSaving]=useState(false)
  const [error,setError]=useState('')
  return <details className="kitchen-request">
    <summary>Kitchen requests</summary>
    <small>For every kitchen until your next cart edit. Edit allergies in My profile. Requests depend on the kitchen.</small>
    {['Less oil','Mild spice','Chutney separately','Pack separately','No cutlery'].map(a=>
      <label key={a}><input type="checkbox" checked={note.includes(a)} onChange={()=>setNote(note.includes(a)?note.filter(v=>v!==a):[...note,a])}/>{a}</label>)}
    <button className="secondary" disabled={busy||saving} onClick={async()=>{
      setSaving(true)
      setError('')
      try{
        await api('meals/request',{version:cart.cart_version,note})
        await refresh()
      }catch(cause){
        if (cause instanceof RequestError && cause.code === 'UNAUTHORIZED') onUnauthorized?.()
        else setError(explain(cause))
      }
      finally{setSaving(false)}
    }}>Apply requests</button>
    {error&&<p role="alert">{error}</p>}
  </details>
}

const allergenName = (code: string) => ALLERGEN_LABELS[code] ?? label(code)

export const count = (cart: Cart) => cart.items.reduce((sum, item) => sum + item.quantity, 0)
export type Edit = (dishId?: string, quantity?: number) => void

function Deliveries({ cart, showItems = false }: { cart: Cart, showItems?: boolean }) {
  if (!cart.deliveries) return null
  return <div className="delivery-list">
    <strong>{cart.deliveries.length} separate deliveries</strong>
    {cart.deliveries.map(d => <div key={d.restaurant_id}>
      <div className="spread"><strong>{d.restaurant_name}</strong><strong>{amount(d.total_paise)}</strong></div>
      {showItems && <div>{cart.items.filter(i => d.dish_ids.includes(i.dish_id)).map(i => i.quantity + ' × ' + i.name).join(', ')}</div>}
      <small>{d.eta_minutes} min · Includes {amount(d.fees_paise)} delivery</small>
    </div>)}
  </div>
}
function kitchen(cart: Cart, id: string) {
  return cart.deliveries?.find(d => d.dish_ids.includes(id))?.restaurant_name
}

function Bill({ cart }: { cart: Cart }) {
  return <div className="bill stack compact">
    <div className="spread small"><span>Subtotal</span>{amount(cart.subtotal_paise)}</div>
    <div className="spread small"><span>{cart.deliveries ? cart.deliveries.length + ' deliveries' : 'Delivery'}</span>{amount(cart.fees_paise)}</div>
    <div className="spread total"><strong>Total</strong><strong>{amount(cart.total_paise)}</strong></div>
  </div>
}

export function Basket({
  cart,
  profile,
  busy,
  hasPending = false,
  edit,
  review,
  explore,
  showProfile,
  refresh,
  groupRef,
  groupSummary,
  onGroupSummary,
  onGuestAdded,
  onUnauthorized,
}: {
  groupRef: Ref<GroupActions>
  groupSummary?: GroupSummary | null
  onGroupSummary?: (s: GroupSummary | null) => void
  onGuestAdded?: (n: GroupChangeNotice) => void
  explore: () => void
  refresh: () => Promise<void>
  onUnauthorized?: () => void
  cart: Cart, profile: Profile, busy: boolean, hasPending?: boolean, edit: Edit, review: () => void, showProfile: () => void
}) {
  const [resetting, setResetting] = useState(false)
  const empty = !cart.items.length
  const contribByDish = new Map(
    (groupSummary?.items ?? []).map(i => [i.dish_id, i.contributors])
  )
  const hasGuests = Boolean(groupSummary && groupSummary.splits.length > 1)
  return <aside className="basket stack" aria-label="Your cart">
    <div className="spread">
      <h2><ShoppingBag size={22} /> Your cart</h2>
      <span className="count">{count(cart)}</span>
    </div>
    {empty ? <div className="empty-cart">
      <ShoppingBag size={48} strokeWidth={1.3} />
      <strong>Room for something good</strong>
      <p className="small">Ask Genie for a dish. Your picks and delivery fee will appear here.</p>
    </div> : <>
      {cart.deliveries ? <Deliveries cart={cart} /> : <div className="spread kitchen">
        <strong>{cart.restaurant_name}</strong>
        <span><Clock3 size={16} /> {cart.eta_minutes} min</span>
      </div>}
      <ul className="items">
        {cart.items.map(item => {
          const contributors = contribByDish.get(item.dish_id)?.filter(c => !c.is_host || hasGuests) ?? []
          return <li className="stack compact" key={item.dish_id}>
            <div className="spread"><strong>{item.name}</strong><b>{amount(item.line_total_paise)}</b></div>
            {cart.deliveries && <small>{kitchen(cart, item.dish_id)}</small>}
            {hasGuests && contributors.length > 0 && (
              <div className="contributor-tags">
                {contributors.map(c => (
                  <span key={c.label} className={'contrib-chip' + (c.is_host ? ' host' : '')}>
                    <UsersRound size={11} /> {c.label} ({c.quantity})
                  </span>
                ))}
              </div>
            )}
            <small>{item.jain_friendly ? 'Jain' : diets[item.diet]} · {item.spice_level}
              {' · '}{!item.allergens ? 'Unknown allergens' : item.allergens.length
                ? 'Contains ' + item.allergens.map(allergenName).join(', ') : 'No listed allergens'}</small>
            <div className="spread">
              <div className="stepper">
                <button className="icon" disabled={busy || item.quantity <= 1} aria-label={'Decrease ' + item.name}
                  onClick={() => edit(item.dish_id, item.quantity - 1)}><Minus size={16} /></button>
                {item.quantity}
                <button className="icon" disabled={busy || item.quantity >= 20 || cart.total_paise + item.price_paise > Math.round(cart.max_total * 100)}
                  aria-label={'Increase ' + item.name}
                  title={item.quantity >= 20 ? 'Maximum of 20' : cart.total_paise + item.price_paise > Math.round(cart.max_total * 100) ? 'Over your budget' : 'Add one more'}
                  onClick={() => edit(item.dish_id, item.quantity + 1)}><Plus size={16} /></button>
              </div>
              <button className="icon" aria-label={'Remove ' + item.name} disabled={busy}
                onClick={() => edit(item.dish_id)}><Trash2 size={16} /></button>
            </div>
          </li>
        })}
      </ul>
      {hasGuests && groupSummary && (
        <section className="split-box stack compact" aria-label="Bill split">
          <div className="spread"><strong><UsersRound size={15} /> Group split</strong><small>{groupSummary.splits.length} people</small></div>
          {groupSummary.splits.map(s => (
            <div className="spread small" key={s.label}>
              <span>{s.label} ({s.items_count})</span>
              <strong>{amount(s.total_paise)}</strong>
            </div>
          ))}
        </section>
      )}
      <button className="link" disabled={busy} onClick={explore}>+ Explore other restaurants</button>
      <small>Ask for another dish in chat. Each new restaurant adds ₹20 delivery.</small>
      {cart.kitchen_note && <p>Kitchen request · {cart.kitchen_note}</p>}
      <Bill cart={cart} />
      {!cart.eligible && <p role="alert" className="error">Check your cart for {cart.issues.map(label).join(', ')}.</p>}
      <KitchenRequest key={cart.cart_version} cart={cart} refresh={refresh} busy={busy} onUnauthorized={onUnauthorized}/>
      <button className={hasPending ? 'secondary' : 'primary'} disabled={busy || !cart.eligible} onClick={review}>Review cart</button>
    </>}
    <ShareCart
      ref={groupRef}
      cart={cart}
      summary={groupSummary}
      refresh={refresh}
      busyEditing={busy}
      onSummary={onGroupSummary}
      onGuestAdded={onGuestAdded}
      onUnauthorized={onUnauthorized}
    />
    <section className="limits stack compact">
      <div className="spread">
        <strong><ShieldCheck size={18} /> Your limits</strong>
        <button disabled={busy} className="link" onClick={showProfile}>Edit profile</button>
      </div>
      <p>Up to {rupees(cart.max_total)} including delivery{cart.max_eta_minutes && ' · ' + cart.max_eta_minutes + ' min max'}</p>
      <small>{diets[cart.active_diet ?? profile.diet]} · {(cart.active_allergens ?? profile.allergens).length
        ? 'Avoid ' + (cart.active_allergens ?? profile.allergens).map(allergenName).join(', ') : 'No profile allergens'}</small>
      {((cart.active_diet && cart.active_diet !== profile.diet) ||
        (cart.active_allergens && cart.active_allergens.length > profile.allergens.length) ||
        cart.max_total < profile.budget || cart.max_eta_minutes) &&
        <small>Stricter chat or group limits are active for this cart.</small>}
      <small>Recipe data cannot rule out kitchen cross contact.</small>
    </section>
    {resetting ? <div className="stack compact">
      <p className="small">Clear dishes and requests for this cart? Your profile will stay the same.</p>
      <div className="spread">
        <button className="secondary" disabled={busy} onClick={() => setResetting(false)}>Keep cart</button>
        <button className="primary" disabled={busy} onClick={() => { setResetting(false); edit() }}>Clear cart</button>
      </div>
    </div> : (!empty || cart.max_total < profile.budget || Boolean(cart.max_eta_minutes)) &&
      <button className="link" disabled={busy} onClick={() => setResetting(true)}>Start over</button>}
  </aside>
}

const time = new Intl.DateTimeFormat('en-IN', { hour: 'numeric', minute: '2-digit', second: '2-digit' })
const PAYMENT_LABELS: Array<{ value: PaymentMethod; label: string; hint: string }> = [
  { value: 'cod', label: 'Cash on Delivery', hint: 'Pay when your order arrives' },
  { value: 'upi_on_delivery', label: 'UPI on Delivery', hint: 'Pay via UPI at your doorstep' },
]

export function Review({
  pending,
  profile,
  send,
  paymentMethod = 'cod',
  onPaymentMethod,
  busy = false,
}: {
  pending: Pending
  profile: Profile
  send: (input: Turn) => void
  paymentMethod?: PaymentMethod
  onPaymentMethod?: (method: PaymentMethod) => void
  busy?: boolean
}) {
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
    send({ action, pending_id: pending.id })
  }
  const budgetPct = cart ? Math.min(100, Math.round((cart.total_paise / Math.max(1, cart.max_total * 100)) * 100)) : 0
  return <section className={'review stack ' + (second ? 'second' : '')} aria-label="Review">
    <div className="spread">
      <h3>{cancellation ? 'Cancel this order?' : second ? 'One more confirmation' : 'Review your order'}</h3>
      {high && <b>{second ? '2' : '1'} of 2</b>}
    </div>
    {cancellation && order && <p>{order.restaurant_name} · #{order.order_id.slice(0, 8)} · {amount(order.total_paise)}</p>}
    {!cancellation && cart && <>
      {cart.deliveries ? <Deliveries cart={cart} showItems /> : <div className="spread"><strong>{cart.restaurant_name}</strong><span>{cart.eta_minutes} min estimate</span></div>}
      {!cart.deliveries && cart.items.map(item => <div className="spread" key={item.dish_id}>
        <span>{item.quantity} × {item.name}</span>{amount(item.line_total_paise)}
      </div>)}
      {cart.kitchen_note&&<p>Kitchen request · {cart.kitchen_note}</p>}
      <div className="review-safety stack compact">
        <div className="spread small">
          <span><ShieldCheck size={14} className="inline-icon" /> Safety &amp; budget check</span>
          <span className="tabular">{amount(cart.total_paise)} / {rupees(cart.max_total)}</span>
        </div>
        <div className="meter-track" aria-hidden="true">
          <div className={'meter-fill' + (budgetPct >= 90 ? ' warn' : '')} style={{ width: `${budgetPct}%` }} />
        </div>
        <small>
          Verified {diets[cart.active_diet ?? profile.diet] ?? profile.diet}
          {(cart.active_allergens ?? profile.allergens).length
            ? ' · No ' + (cart.active_allergens ?? profile.allergens).map(allergenName).join(', ')
            : ' · No allergen conflicts'}
          {!cart.deliveries ? ' · Single-kitchen fee (₹20)' : ` · Split fee (${amount(cart.fees_paise)})`}
        </small>
      </div>
      <Bill cart={cart} />
      {onPaymentMethod && (
        <div className="review-payment stack compact" role="radiogroup" aria-label="Payment method">
          <small><Wallet size={13} className="inline-icon" /> Payment method</small>
          <div className="payment-segment">
            {PAYMENT_LABELS.map(opt => (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={paymentMethod === opt.value}
                className={'pay-option' + (paymentMethod === opt.value ? ' active' : '')}
                disabled={busy}
                onClick={() => onPaymentMethod(opt.value)}
              >
                <strong>{opt.label}</strong>
                <small>{opt.hint}</small>
              </button>
            ))}
          </div>
        </div>
      )}
      <small>Deliver to {profile.address}, {profile.city} · Cart revision {cart.cart_version}</small>
      {high && <p>{second ? 'Confirm the full total above to place this order.' : 'Totals above ₹2,000 require two confirmations.'}</p>}
    </>}
    {expired ? <p className="error" role="status">This request expired. Ask Genie for a fresh review.</p> : <>
      <small>Expires at {time.format(new Date(expires))}</small>
      <div className="actions">
        <button className="primary" disabled={busy} onClick={() => choose('confirm')}>
          {cancellation ? 'Confirm cancellation' : second ? 'Confirm again' : high ? 'Review high value order' : 'Confirm order'}
        </button>
        <button className="secondary" disabled={busy} onClick={() => choose('decline')}>Decline</button>
      </div>
    </>}
  </section>
}
