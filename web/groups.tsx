import { useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react'
import { createPortal } from 'react-dom'
import { Copy, UsersRound } from 'lucide-react'
import { Modal } from './account.tsx'
import { allergenName, amount, api, explain, RequestError, type Cart, type GroupChangeNotice, type GroupSummary } from './api.ts'

type Shared = {
  restaurant: string, version: number, total: number,
  lines: { restaurant: string, name: string, quantity: number, added_by?: string }[],
  choices: { restaurant: string, fee: number, eta: number, id: string, name: string, price: number, allergens: string[] | null }[]
}

export type GroupActions = { create: () => Promise<string> }

export function ShareCart({
  cart,
  summary,
  refresh,
  busyEditing,
  onSummary,
  onGuestAdded,
  onUnauthorized,
  ref,
}: {
  ref: Ref<GroupActions>
  cart: Cart
  summary?: GroupSummary | null
  refresh: () => Promise<void>
  busyEditing: boolean
  onSummary?: (summary: GroupSummary | null) => void
  onGuestAdded?: (notice: GroupChangeNotice) => void
  onUnauthorized?: () => void
}) {
  const [open, setOpen] = useState(false)
  const [url, setUrl] = useState('')
  const [activeOnServer, setActiveOnServer] = useState(false)
  const [expiresAt, setExpiresAt] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(busyEditing)
  busyRef.current = busyEditing
  const cartVersionRef = useRef(cart.cart_version)
  cartVersionRef.current = cart.cart_version
  const isActive = Boolean(url) || activeOnServer || Boolean(summary?.active)
  const needsLiveStream = cart.items.length > 0 && (isActive || (summary?.splits.length ?? 0) > 1)

  useEffect(() => {
    if (!cart.items.length) {
      setUrl('')
      setActiveOnServer(false)
      setExpiresAt(null)
      setOpen(false)
      onSummary?.(null)
      return
    }
    let mounted = true
    void api<GroupSummary>('group/summary')
      .then(s => {
        if (!mounted) return
        setActiveOnServer(s.active)
        if (!s.active) setUrl('')
        setExpiresAt(s.expires_at)
        onSummary?.(s)
      })
      .catch(e => { if (e instanceof RequestError && e.code === 'UNAUTHORIZED') onUnauthorized?.() })
    return () => { mounted = false }
  }, [cart.items.length > 0])

  // Real-time host SSE stream for active group carts only; avoids teardown during local edits.
  useEffect(() => {
    if (!needsLiveStream) return
    let active = true
    let polling = false
    let pollTimer: number | undefined
    let watchdog: number | undefined
    const source = new EventSource('/api/group/events')
    let serverVersion = cartVersionRef.current
    let refreshing = false
    function refreshChangedCart() {
      if (!active || refreshing || busyRef.current || serverVersion <= cartVersionRef.current) return
      refreshing = true
      void refresh().catch(() => {}).finally(() => { refreshing = false })
    }

    function stopPolling() {
      polling = false
      window.clearInterval(pollTimer)
      pollTimer = undefined
    }

    function startPolling() {
      if (!active || polling) return
      polling = true
      pollTimer = window.setInterval(() => {
        if (document.hidden || busyRef.current) return
        void refresh().catch(e => {
          if (e instanceof RequestError && e.code === 'UNAUTHORIZED') {
            active = false
            stopPolling()
            onUnauthorized?.()
          } else setNotice(explain(e))
        })
        void api<GroupSummary>('group/summary')
          .then(s => { if (active) { setActiveOnServer(s.active); if (!s.active) setUrl(''); setExpiresAt(s.expires_at); onSummary?.(s) } })
          .catch(e => {
            if (e instanceof RequestError && e.code === 'UNAUTHORIZED') {
              active = false
              stopPolling()
              onUnauthorized?.()
            }
          })
      }, 4000)
    }

    function markAlive() {
      window.clearTimeout(watchdog)
      if (polling) stopPolling()
      watchdog = window.setTimeout(startPolling, 22000)
    }

    watchdog = window.setTimeout(startPolling, 3500)
    source.addEventListener('group', event => {
      if (!active) return
      markAlive()
      try {
        const payload = JSON.parse(event.data) as { summary: GroupSummary; notice: GroupChangeNotice | null }
        setActiveOnServer(payload.summary.active)
        if (!payload.summary.active) setUrl('')
        setExpiresAt(payload.summary.expires_at)
        onSummary?.(payload.summary)
        serverVersion = Math.max(serverVersion, payload.summary.cart_version)
        if (payload.notice?.dish_name && payload.notice.actor) onGuestAdded?.(payload.notice)
        refreshChangedCart()
      } catch {
        // Ignore malformed SSE payload safely.
      }
    })
    source.addEventListener('heartbeat', () => {
      if (active) { markAlive(); refreshChangedCart() }
    })
    source.onerror = startPolling

    return () => {
      active = false
      window.clearTimeout(watchdog)
      stopPolling()
      source.close()
    }
  }, [needsLiveStream])

  const summaryRef = useRef(summary)
  summaryRef.current = summary

  useEffect(() => {
    if (!isActive || !expiresAt) return
    const remaining = Math.max(0, Date.parse(expiresAt) - Date.now())
    const timer = setTimeout(() => {
      setUrl('')
      setActiveOnServer(false)
      setExpiresAt(null)
      if (summaryRef.current) onSummary?.({ ...summaryRef.current, active: false, expires_at: null })
      setNotice('The link expired. Create another to keep sharing.')
    }, remaining)
    return () => clearTimeout(timer)
  }, [isActive, expiresAt])

  async function change(end: boolean): Promise<string> {
    setBusy(true)
    try {
      if (end) {
        await api('group/close', {})
        setUrl('')
        setActiveOnServer(false)
        setExpiresAt(null)
        if (summary) onSummary?.({ ...summary, active: false, expires_at: null })
        setNotice('Sharing stopped. Existing items and limits stay in your cart.')
        return 'Sharing stopped.'
      } else {
        const link = await api<{ token: string }>('group/create', { cart_version: cart.cart_version })
        setUrl(location.origin + '/#group=' + link.token)
        setActiveOnServer(true)
        setExpiresAt(new Date(Date.now() + 30 * 60 * 1000).toISOString())
        setNotice('Group link created. Ready to share for 30 minutes.')
        return 'Your group link is ready. You can copy it from the pop-up.'
      }
    } catch (e) {
      if (e instanceof RequestError && e.code === 'UNAUTHORIZED') {
        onUnauthorized?.()
        return explain(e)
      }
      setNotice(explain(e))
      return explain(e)
    }
    finally { setBusy(false) }
  }

  useImperativeHandle(ref, () => ({
    create: async () => {
      if (!cart.items.length || !cart.eligible) return 'Add an eligible dish before starting a group order.'
      setOpen(true)
      if (url) return 'Your group link is open. Copy it from the pop-up.'
      return change(false)
    }
  }))

  if (!cart.items.length) return null
  return <>
    <button className="secondary" onClick={() => setOpen(true)}><UsersRound size={18} />{isActive ? 'Manage group order' : 'Start group order'}</button>
    {open && createPortal(<Modal title="Group order" close={() => setOpen(false)}>
      <div className="stack">
        <p>Share with trusted friends in your city. Signed-in guests with the link can see items and add dishes from open restaurants. Each new restaurant adds ₹20 for a separate delivery. You control checkout.</p>
        <p className="small">Each contribution keeps the stricter diet, allergies and total budget for everyone. A new link replaces the previous one.</p>
        {!url && activeOnServer && expiresAt && <p className="small">A group link is active until {new Date(expiresAt).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })}. Create a new link to copy a fresh URL or stop sharing.</p>}
        {summary && summary.splits.length > 1 && (
          <div className="limits stack compact">
            <strong>Itemized bill split</strong>
            {summary.splits.map(s => (
              <div className="spread small" key={s.label}>
                <span>{s.label} ({s.items_count} item{s.items_count === 1 ? '' : 's'} · incl. {amount(s.fee_share_paise)} fee)</span>
                <strong>{amount(s.total_paise)}</strong>
              </div>
            ))}
          </div>
        )}
        {url ? <>
          <label>Group link<input readOnly value={url} onFocus={e => e.target.select()} /></label>
          <button className="primary" onClick={async () => {
            try { await navigator.clipboard.writeText(url); setNotice('Link copied') }
            catch { setNotice('Select the link above to copy it.') }
          }}><Copy size={18} /> Copy group link</button>
        </> : <button className="primary" disabled={busy || !cart.eligible} onClick={() => void change(false)}>{activeOnServer ? 'Replace group link' : 'Create group link'}</button>}
        {isActive && <button className="secondary" disabled={busy} onClick={() => void change(true)}>Stop sharing</button>}
        <small role="status">{notice}</small>
      </div>
    </Modal>, document.body)}
  </>
}

export function JoinCart({browseOwn,onUnauthorized}:{browseOwn:(query:string)=>void,onUnauthorized?:()=>void}) {
  const [rawHash, setRawHash] = useState(() => location.hash)
  const token = /^#group=([\w-]{43})$/.exec(rawHash)?.[1]
  const invalidInvite = rawHash.startsWith('#group=') && !token
  const [cart, setCart] = useState<Shared>()
  const [kitchen, setKitchen] = useState('')
  const [query, setQuery] = useState('')
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean)
  const matches = cart?.choices.filter(d => terms.every(t => (d.name + ' ' + d.restaurant).toLowerCase().includes(t))) ?? []
  const kitchens = [...new Set(matches.map(c => c.restaurant))]
  const selected = kitchens.includes(kitchen) ? kitchen : kitchens.includes(cart?.restaurant ?? '') ? cart?.restaurant : kitchens[0]
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(busy)
  busyRef.current = busy
  useEffect(() => {
    const changed = () => { setCart(undefined); setNotice(''); setRawHash(location.hash) }
    window.addEventListener('hashchange', changed)
    return () => window.removeEventListener('hashchange', changed)
  }, [])
  useEffect(() => {
    if (!token) return
    let active = true
    let timer: ReturnType<typeof setInterval> | undefined
    async function load() {
      try {
        const result = await api<Shared>('group/view', { token })
        if (active) setCart(old => old && old.version > result.version ? old : result)
      } catch (e) {
        if (e instanceof RequestError && e.code === 'UNAUTHORIZED') {
          active = false
          if (timer) clearInterval(timer)
          onUnauthorized?.()
        } else if (active) { setCart(undefined); setNotice(explain(e)) }
      }
    }
    void load()
    timer = setInterval(() => { if (!document.hidden && !busyRef.current) void load() }, 4000)
    return () => { active = false; if (timer) clearInterval(timer) }
  }, [token])
  if (invalidInvite) {
    return <Modal title="Group invite link" close={() => { setRawHash(''); history.replaceState(null, '', location.pathname) }}>
      <p role="alert" className="error">That group invite link looks incomplete or invalid. Ask the host to copy a fresh link.</p>
    </Modal>
  }
  if (!token) return null
  async function add(id: string) {
    if (!cart || busy) return
    setBusy(true)
    try {
      setCart(await api<Shared>('group/add', { token, cart_version: cart.version, dish_id: id, allow_split: Boolean(cart.choices.find(d => d.id === id)?.fee) }))
      setNotice('Added. The host will review the final order.')
    } catch (e) {
      if (e instanceof RequestError && e.code === 'UNAUTHORIZED') onUnauthorized?.()
      else setNotice(explain(e))
    }
    finally { setBusy(false) }
  }
  return <Modal title="Join group order" close={() => { setRawHash(''); history.replaceState(null, '', location.pathname) }}>
    <div className="stack">
      <small role="status">{notice || (cart ? 'Only the host can check out. Your personal cart stays separate.' : 'Opening group cart…')}</small>
      <div className="personal-order stack compact">
        <small>Need something outside the group limits? Check it in your own cart with separate checkout and delivery.</small>
        <button type="button" className="link" disabled={busy} onClick={()=>{
          setRawHash('')
          history.replaceState(null,'',location.pathname)
          browseOwn(query.trim())
        }}>Browse in my own cart</button>
      </div>
      {cart && <>
        <div className="limits stack compact">
          <div className="spread"><strong>Group cart</strong><strong>{amount(cart.total)}</strong></div>
          {cart.lines.map((line, i) => <small key={i}>{line.quantity} × {line.name} · {line.restaurant}{line.added_by ? ` (${line.added_by})` : ''}</small>)}
        </div>
        <p className="small">Adding a dish applies your diet, allergies and budget to this entire order. Menu labels cannot rule out cross contact.</p>
        <strong>{cart.choices.length ? 'Add a dish' : 'No more dishes fit the shared limits.'}</strong>
        {cart.choices.length > 0 && <label>Find a dish across restaurants
          <input type="search" value={query} placeholder="Try Pav Bhaji" maxLength={100} onChange={e => setQuery(e.target.value)} />
        </label>}
        {query && !matches.length && <small role="status">No matching dishes fit the shared limits.</small>}
        {kitchens.length > 0 && <label>Choose a restaurant
          <select value={selected} onChange={e => setKitchen(e.target.value)}>
            {kitchens.map(name => <option key={name} value={name}>{name}</option>)}
          </select>
        </label>}
        {matches.filter(c => c.restaurant === selected).map(d => <div key={d.id} className="spread">
          <div className="stack compact"><strong>{d.name}</strong><small>{amount(d.price)}{d.fee ? ' + ' + amount(d.fee) + ' separate delivery' : ''} · {d.eta} min · {d.allergens?.length ? d.allergens.map(allergenName).join(', ') : (d.allergens ? 'No listed allergens' : 'Unknown allergens')}</small></div>
          <button className="secondary" aria-label={'Add ' + d.name} disabled={busy} onClick={() => void add(d.id)}>+ Add</button>
        </div>)}
      </>}
    </div>
  </Modal>
}
