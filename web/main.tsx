import { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Assistants } from './assistants.tsx'
import { JoinCart, type GroupActions } from './groups.tsx'
import { Plug, History, MapPin, MessageCircle, ShoppingBag, UserRound } from 'lucide-react'
import { Access, Brand, EditProfile } from './account.tsx'
import {
  api,
  chat as streamChat,
  explain,
  RequestError,
  type Cart,
  type ChatState,
  type Cities,
  type Profile,
  type Turn,
} from './api.ts'
import { Basket, Review } from './cart.tsx'
import { Chat, type Streaming } from './chat.tsx'
import { Timeline, useOrders } from './orders.tsx'
import './style.css'

function Workspace({
  initial,
  cities,
  exit,
}: {
  initial: Profile
  cities: Cities
  exit: () => void
}) {
  const [profile, setProfile] = useState(initial)
  const [cart, setCart] = useState<Cart | null>(null)
  const [state, setState] = useState<ChatState>({
    messages: [],
    pending: null,
    order: null,
    memory: initial.remember,
  })
  const [busy, setBusy] = useState(false)
  const [streaming, setStreaming] = useState<Streaming | null>(null)
  const [error, setError] = useState('')
  const [profileError, setProfileError] = useState('')
  const [modal, setModal] = useState(false)
  const [showOrders, setShowOrders] = useState(false)
  const [connecting, setConnecting] = useState(false)
  const [mobileCart, setMobileCart] = useState(false)

  const { orders, connection } = useOrders(exit, state.order)

  const groupRef = useRef<GroupActions>(null)
  const [groupMessage,setGroupMessage] = useState('')
  const revision = useRef(0)
  const refresh = useCallback(async () => {
    const request = ++revision.current
    const [nextCart, nextChat] = await Promise.all([api<Cart>('cart'), api<ChatState>('chat')])
    if (request !== revision.current) return
    setCart(nextCart)
    setState(nextChat)
  }, [])

  function fail(cause: unknown) {
    if (cause instanceof RequestError && cause.code === 'UNAUTHORIZED') exit()
    else setError(explain(cause))
  }

  useEffect(() => {
    void refresh().catch(fail)
  }, [])

  async function send(turn: Turn):Promise<string | undefined> {
    if (busy) return
    revision.current++
    setGroupMessage('')
    if ('text' in turn && /^(?:(?:please|can you|could you) )?(?:(?:create|make|start|generate|open) (?:a |the |my )?group (?:order|link|order link)|group (?:order )?link (?:banao|bana do))[.!?]?$/i.test(turn.text.trim())) {
      setBusy(true)
      try {
        const notice=await groupRef.current?.create()
        setGroupMessage(notice ?? '')
        return notice
      } finally { setBusy(false) }
    }
    setBusy(true)
    setError('')
    setStreaming({
      input: 'text' in turn ? turn.text : turn.action === 'confirm' ? 'Confirm' : 'Decline',
      reply: '',
      trace: [],
    })
    try {
      const next = await streamChat(turn, event => {
        if (event.type === 'text') {
          setStreaming(s => (s ? { ...s, reply: s.reply + event.text } : s))
        }
        if (event.type === 'tool') {
          setStreaming(s => (s ? { ...s, trace: [...s.trace, event.trace] } : s))
        }
      })
      setState(next)
      setStreaming(null)
      setCart(await api<Cart>('cart'))
      return next.messages.at(-1)?.text
    } catch (cause) {
      fail(cause)
      await refresh().catch(() => {})
    } finally {
      setStreaming(null)
      setBusy(false)
    }
  }

  async function edit(id?: string, quantity?: number) {
    if (busy || !cart) return
    revision.current++
    setBusy(true)
    setError('')
    try {
      const nextCart = id
        ? await api<Cart>('cart/edit', {
            dish_id: id,
            operation: quantity ? 'set' : 'remove',
            ...(quantity ? { quantity } : {}),
            expected_cart_version: cart.cart_version,
          })
        : await api<Cart>('cart/reset', { cart_version: cart.cart_version })
      setCart(nextCart)
      setState(await api<ChatState>('chat'))
    } catch (cause) {
      fail(cause)
      // Automatically resync cart_version and chat state on conflicts such as CART_CHANGED.
      await refresh().catch(() => {})
    } finally {
      setBusy(false)
    }
  }

  async function save(nextProfile: Profile) {
    if (busy) return
    setBusy(true)
    setProfileError('')
    try {
      setProfile(await api<Profile>('profile', nextProfile, 'PATCH'))
      await refresh()
      setModal(false)
    } catch (cause) {
      if (cause instanceof RequestError && cause.code === 'UNAUTHORIZED') exit()
      else setProfileError(explain(cause))
    } finally {
      setBusy(false)
    }
  }

  async function logout() {
    if (busy) return
    setBusy(true)
    setProfileError('')
    try {
      await api('auth/logout', {})
      exit()
    } catch (cause) {
      if (cause instanceof RequestError && cause.code === 'UNAUTHORIZED') exit()
      else setProfileError(explain(cause))
    } finally {
      setBusy(false)
    }
  }

  // Refresh external assistant edits when the user returns to Genie.
  useEffect(() => {
    if (busy) return
    let active = true
    const sync = async () => {
      try {
        const [next, chat] = await Promise.all([api<Cart>('cart'), api<ChatState>('chat')])
        if (active) {
          setCart(next)
          setState(chat)
        }
      } catch (error) {
        if (active) fail(error)
      }
    }
    window.addEventListener('focus', sync)
    return () => {
      active = false
      window.removeEventListener('focus', sync)
    }
  }, [busy])

  if (!cart) {
    return (
      <main className="loading">
        <Brand />
        <p>{error || 'Getting your cart ready…'}</p>
        {error && (
          <button className="secondary" onClick={() => void refresh().catch(fail)}>
            Retry
          </button>
        )}
      </main>
    )
  }

  const receipt = state.order ? [state.order, ...state.order.additional_orders ?? []] : []
  const newFlowStarted = cart.items.length > 0 || Boolean(state.pending) || Boolean(streaming)
  const liveOrders = receipt.map(item=>orders.find(o=>o.order_id===item.order_id) ?? item)
    .filter(item=>!newFlowStarted || !['DELIVERED','CANCELLED'].includes(item.status))

  return (
    <div className="app-shell">
      <aside className="rail">
        <Brand />
        <div className="rail-caption">WORKSPACE</div>
        <button className={!showOrders ? 'nav active' : 'nav'} onClick={() => setShowOrders(false)}>
          <MessageCircle size={19} /> Genie chat
        </button>
        <button className={showOrders ? 'nav active' : 'nav'} onClick={() => setShowOrders(true)}>
          <History size={19} /> Order history
        </button>
        <button className="nav" aria-label="Connect an assistant" title="Connect an assistant" onClick={() => setConnecting(true)}>
          <Plug size={19} /> Assistants
        </button>
        <div className="rail-bottom">
          <span className="demo">
            <i /> Simulated ordering
          </span>
          <button
            className="account-button"
            onClick={() => {
              setProfileError('')
              setModal(true)
            }}
          >
            <UserRound size={20} />
            <span>
              My profile
              <small>{profile.city}</small>
            </span>
          </button>
        </div>
      </aside>

      <section className="workspace">
        <header className="workspace-header">
          <div>
            <span className="kicker">TWIGGY GENIE</span>
            <strong>{showOrders ? 'Your orders' : 'What’s on the menu?'}</strong>
          </div>
          <button
            className="header-location secondary"
            onClick={() => {
              setProfileError('')
              setModal(true)
            }}
          >
            <MapPin size={18} />
            {profile.city}
          </button>
          <button className="mobile-toggle secondary" onClick={() => setMobileCart(v => !v)}>
            <ShoppingBag size={18} /> Cart
          </button>
        </header>

        {showOrders ? (
          <main className="orders-view">
            <div className="spread">
              <h1>Order history</h1>
              <small className="demo">
                <i />
                {connection}
              </small>
            </div>
            {orders.length === 0 ? (
              <p>No simulated orders yet. Start a chat with Genie.</p>
            ) : (
              orders.map(order => (
                <Timeline
                  key={order.order_id}
                  order={order}
                  cancel={() => {
                    setShowOrders(false)
                    void send({ text: 'cancel order ' + order.order_id })
                  }}
                  busy={busy}
                />
              ))
            )}
          </main>
        ) : (
          <Chat
            state={state}
            busy={busy}
            streaming={streaming}
            send={send}
            error={error}
            clearError={() => setError('')}
          >
            {state.pending && !busy && (
              <Review
                key={state.pending.id}
                pending={state.pending}
                profile={profile}
                send={turn => void send(turn)}
              />
            )}
            {groupMessage && <p role="status" className="limits">{groupMessage}</p>}
            {liveOrders.map(liveChatOrder=>(
              <Timeline
                key={liveChatOrder.order_id} order={liveChatOrder}
                cancel={() => void send({ text: 'cancel order ' + liveChatOrder.order_id })}
                busy={busy}
              />
            ))}
          </Chat>
        )}
      </section>

      <div className={'basket-wrap' + (mobileCart ? ' open' : '')}>
        <Basket
          groupRef={groupRef}
          cart={cart}
          refresh={refresh}
          profile={profile}
          busy={busy}
          edit={(id, q) => void edit(id, q)}
          explore={() => {
            setShowOrders(false)
            setMobileCart(false)
            void send({ text: 'What else can I get from another restaurant?' })
          }}
          review={() => {
            setShowOrders(false)
            setMobileCart(false)
            void send({ text: 'review cart' })
          }}
          showProfile={() => {
            setProfileError('')
            setModal(true)
          }}
        />
      </div>

      <JoinCart />
      {connecting && <Assistants close={() => setConnecting(false)} />}
      {modal && (
        <EditProfile
          cities={cities}
          profile={profile}
          close={() => {
            setProfileError('')
            setModal(false)
          }}
          save={nextProfile => void save(nextProfile)}
          logout={() => void logout()}
          busy={busy}
          error={profileError}
        />
      )}
    </div>
  )
}

function App() {
  const [cities, setCities] = useState<Cities | null>(null)
  const [profile, setProfile] = useState<Profile | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState('')
  const exit = useCallback(() => setProfile(null), [])

  useEffect(() => {
    void (async () => {
      try {
        setCities(await api<Cities>('cities'))
        try {
          setProfile(await api<Profile>('profile'))
        } catch (cause) {
          if (!(cause instanceof RequestError && cause.code === 'UNAUTHORIZED')) throw cause
        }
      } catch (cause) {
        setError(explain(cause))
      } finally {
        setLoaded(true)
      }
    })()
  }, [])

  if (!loaded || !cities) {
    return (
      <main className="loading">
        <Brand />
        <p>{error || 'Opening Genie…'}</p>
        {error && (
          <button className="secondary" onClick={() => location.reload()}>
            Retry
          </button>
        )}
      </main>
    )
  }

  return profile ? (
    <Workspace initial={profile} cities={cities} exit={exit} />
  ) : (
    <Access cities={cities} enter={setProfile} notice={error} />
  )
}

createRoot(document.getElementById('root')!).render(<App />)
