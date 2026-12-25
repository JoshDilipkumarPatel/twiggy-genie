import { useEffect, useState } from 'react'
import { Copy, UsersRound } from 'lucide-react'
import { Modal } from './account.tsx'
import { amount, api, explain, type Cart } from './api.ts'

type Shared = {
  restaurant:string, version:number, total:number,
  lines:{name:string,quantity:number}[],
  choices:{id:string,name:string,price:number,allergens:string[] | null}[]
}

export function ShareCart({cart, refresh, busyEditing}:{cart:Cart, refresh:()=>Promise<void>, busyEditing:boolean}) {
  const [open,setOpen] = useState(false)
  const [url,setUrl] = useState('')
  const [notice,setNotice] = useState('')
  const [busy,setBusy] = useState(false)
  useEffect(() => {
    if (!cart.items.length) { setUrl(''); setOpen(false); return }
    if (!url || busyEditing) return
    const timer = setInterval(() => {
      if (!document.hidden) void refresh().catch(e=>setNotice(explain(e)))
    },4000)
    return () => clearInterval(timer)
  },[url,cart.items.length,refresh,busyEditing])
  async function change(end:boolean) {
    setBusy(true)
    try {
      if (end) {
        await api('group/close', {})
        setUrl('')
        setNotice('Sharing stopped. Existing items and limits stay in your cart.')
      } else {
        const link = await api<{token:string}>('group/create',{cart_version:cart.cart_version})
        setUrl(location.origin + '/#group=' + link.token)
        setNotice('Ready to share for 30 minutes.')
      }
    } catch (e) { setNotice(explain(e)) }
    finally { setBusy(false) }
  }
  if (!cart.items.length) return null
  return <>
    <button className="secondary" onClick={()=>setOpen(true)}><UsersRound size={18}/>{url ? 'Manage group order' : 'Start group order'}</button>
    {open && <Modal title="Group order" close={()=>setOpen(false)}>
      <div className="stack">
        <p>Share with trusted friends in your city. Signed-in guests with the link can see items and add dishes from {cart.restaurant_name}. You control checkout.</p>
        <p className="small">Each contribution keeps the stricter diet, allergies and total budget for everyone. A new link replaces the previous one.</p>
        {url ? <>
          <label>Group link<input readOnly value={url} onFocus={e=>e.target.select()}/></label>
          <button className="primary" onClick={async()=>{
            try { await navigator.clipboard.writeText(url); setNotice('Link copied') }
            catch { setNotice('Select the link above to copy it.') }
          }}><Copy size={18}/> Copy group link</button>
        </> : <button className="primary" disabled={busy || !cart.eligible} onClick={()=>void change(false)}>Create group link</button>}
        <button className="secondary" disabled={busy} onClick={()=>void change(true)}>Stop sharing</button>
        <small role="status">{notice}</small>
      </div>
    </Modal>}
  </>
}

export function JoinCart() {
  const [token,setToken] = useState(()=>/^#group=([\w-]{43})$/.exec(location.hash)?.[1])
  const [cart,setCart] = useState<Shared>()
  const [notice,setNotice] = useState('')
  const [busy,setBusy] = useState(false)
  useEffect(()=>{
    const changed = () => { setCart(undefined);setNotice('');setToken(/^#group=([\w-]{43})$/.exec(location.hash)?.[1]) }
    window.addEventListener('hashchange',changed)
    return ()=>window.removeEventListener('hashchange',changed)
  },[])
  useEffect(()=>{
    if (!token || busy) return
    let active = true
    async function load() {
      try {
        const result = await api<Shared>('group/view',{token})
        if (active) setCart(old=>old && old.version > result.version ? old : result)
      } catch (e) {
        if (active) { setCart(undefined); setNotice(explain(e)) }
      }
    }
    void load()
    const timer = setInterval(()=>{ if (!document.hidden) void load() },4000)
    return ()=>{ active=false; clearInterval(timer) }
  },[token,busy])
  if (!token) return null
  async function add(id:string) {
    if (!cart || busy) return
    setBusy(true)
    try {
      setCart(await api<Shared>('group/add',{token,cart_version:cart.version,dish_id:id}))
      setNotice('Added. The host will review the final order.')
    } catch (e) { setNotice(explain(e)) }
    finally { setBusy(false) }
  }
  return <Modal title="Join group order" close={()=>{setToken(undefined);history.replaceState(null,'',location.pathname)}}>
    <div className="stack">
      <small role="status">{notice || (cart ? 'Only the host can check out. Your personal cart stays separate.' : 'Opening group cart…')}</small>
      {cart && <>
        <div className="limits stack compact">
          <div className="spread"><strong>{cart.restaurant}</strong><strong>{amount(cart.total)}</strong></div>
          {cart.lines.map((line,i)=><small key={i}>{line.quantity} × {line.name}</small>)}
        </div>
        <p className="small">Adding a dish applies your diet, allergies and budget to this entire order. Menu labels cannot rule out cross contact.</p>
        <strong>{cart.choices.length ? 'Add a dish' : 'No more dishes fit the shared limits.'}</strong>
        {cart.choices.map(d=><div key={d.id} className="spread">
          <div className="stack compact"><strong>{d.name}</strong><small>{amount(d.price)} · {d.allergens?.join(', ') || (d.allergens ? 'No listed allergens' : 'Unknown allergens')}</small></div>
          <button className="secondary" aria-label={'Add '+d.name} disabled={busy} onClick={()=>void add(d.id)}>+ Add</button>
        </div>)}
      </>}
    </div>
  </Modal>
}
