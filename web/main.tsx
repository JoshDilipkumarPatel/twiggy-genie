import { CalendarDays, Heart, Wallet, Utensils, LifeBuoy } from 'lucide-react'
import { Meals } from './meals.tsx'
import './meals.css'
import { Component, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { Assistants } from './assistants.tsx'
import { Browse } from './browse.tsx'
import { Inspector } from './inspector.tsx'
import { JoinCart, type GroupActions } from './groups.tsx'
import { Check, ChevronDown, History, Home, Briefcase, MapPin, MessageCircle, Plug, ShieldCheck, ShoppingBag, Store, UserRound } from 'lucide-react'
import { Access, Brand, EditProfile, Modal } from './account.tsx'
import {
  api,
  chat as streamChat,
  explain,
  RequestError,
  type Cart,
  type ChatState,
  type Cities,
  type ContextSuggestion,
  type DishCard,
  type GroupChangeNotice,
  type GroupSummary,
  type Order,
  type PaymentMethod,
  type Profile,
  type TasteNote,
  type Turn,
  type Usage,
  rupees,
  type UserPreferences,
} from './api.ts'
import { Basket, count as cartCount, Review } from './cart.tsx'
import { Chat, type Streaming } from './chat.tsx'
import { Timeline, useOrders } from './orders.tsx'
import './fonts.css'
import './style.css'
import './delivery.css'

const mealTabs = [
  {id:'discover', name:'For you', icon:Heart},
  {id:'club', name:'Lunch Club', icon:Utensils},
  {id:'week', name:'Meal planner', icon:CalendarDays},
  {id:'insights', name:'My food', icon:Wallet},
  {id:'help', name:'Order help', icon:LifeBuoy}
] as const
type Tab = 'chat' | 'browse' | 'orders' | typeof mealTabs[number]['id']

function Workspace({
  initial,
  cities,
  exit,
}: {
  initial: Profile
  cities: Cities
  exit: () => void
}) {
  const [planSeed,setPlanSeed]=useState('')
  const [profile, setProfile] = useState(initial)
  const [cart, setCart] = useState<Cart | null>(null)
  const [state, setState] = useState<ChatState>({
    messages: [],
    pending: null,
    order: null,
    memory: initial.remember,
  })
  const [prefs, setPrefs] = useState<UserPreferences | null>(null)
  const [groupSummary, setGroupSummary] = useState<GroupSummary | null>(null)
  const [busy, setBusy] = useState(false)
  const [streaming, setStreaming] = useState<Streaming | null>(null)
  const [lastUsage, setLastUsage] = useState<Usage | undefined>(undefined)
  const [context, setContext] = useState<ContextSuggestion | null>(null)
  const [error, setError] = useState('')
  const [locationNotice, setLocationNotice] = useState('')
  const [profileError, setProfileError] = useState('')
  const [modal, setModal] = useState(false)
  const [tab, setTab] = useState<Tab>('chat')
  const [browseQuery, setBrowseQuery] = useState('')
  const [browseQuerySeq, setBrowseQuerySeq] = useState(0)
  const [browseRestaurant, setBrowseRestaurant] = useState<{ id: string; name: string } | null>(null)
  const [connecting, setConnecting] = useState(false)
  const [inspecting, setInspecting] = useState(false)
  const [mobileCart, setMobileCart] = useState(false)
  const mobileToggleRef = useRef<HTMLButtonElement>(null)
  const mobileDrawerRef = useRef<HTMLDivElement>(null)
  const wasMobileCartOpen = useRef(false)
  const [lastEventSpeech, setLastEventSpeech] = useState<{ id: number; text: string } | null>(null)
  const speechSeq = useRef(0)

  const [selectLocation,setSelectLocation] = useState(false)
  const { orders, connection } = useOrders(exit, state.order)

  const groupRef = useRef<GroupActions>(null)
  const [groupMessage, setGroupMessage] = useState('')
  const revision = useRef(0)

  const speakCanvasEvent = useCallback((text: string) => {
    speechSeq.current++
    setLastEventSpeech({ id: speechSeq.current, text })
  }, [])

  const refresh = useCallback(async () => {
    const request = ++revision.current
    const [nextCart, nextChat] = await Promise.all([api<Cart>('cart'), api<ChatState>('chat')])
    if (request !== revision.current) return
    setCart(nextCart)
    setState(nextChat)
  }, [])

  const selectTab = useCallback((next: Tab) => {
    setError('')
    setGroupMessage('')
    setTab(next)
    setMobileCart(false)
  }, [])

  useEffect(() => {
    if (!mobileCart) {
      if (wasMobileCartOpen.current) {
        wasMobileCartOpen.current = false
        mobileToggleRef.current?.focus()
      }
      return
    }
    wasMobileCartOpen.current = true
    const drawer = mobileDrawerRef.current
    if (!drawer) return
    const focusables = () =>
      Array.from(
        drawer.querySelectorAll<HTMLElement>(
          'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])'
        )
      ).filter(el => el.offsetParent !== null)
    const first = focusables()[0] ?? drawer
    first.focus()
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setMobileCart(false)
        return
      }
      if (e.key !== 'Tab') return
      const items = focusables()
      if (!items.length) {
        e.preventDefault()
        drawer.focus()
        return
      }
      const head = items[0]
      const tail = items[items.length - 1]
      if (e.shiftKey && (document.activeElement === head || !drawer.contains(document.activeElement))) {
        e.preventDefault()
        tail.focus()
      } else if (!e.shiftKey && (document.activeElement === tail || !drawer.contains(document.activeElement))) {
        e.preventDefault()
        head.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    const wide = window.matchMedia('(min-width: 801px)')
    if (wide.matches) setMobileCart(false)
    const onResize = (e: MediaQueryListEvent) => { if (e.matches) setMobileCart(false) }
    wide.addEventListener('change', onResize)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      wide.removeEventListener('change', onResize)
    }
  }, [mobileCart])

  useEffect(()=>{
    function openDishSearch() {
      if (!location.hash.startsWith('#dish=')) return
      const term=new URLSearchParams(location.hash.slice(1)).get('dish')?.trim()
      history.replaceState(null,'',location.pathname)
      if(!term || term.length>80 || /[\u0000-\u001f]/.test(term)) return
      setBrowseRestaurant(null)
      setBrowseQuery(term)
      setBrowseQuerySeq(s => s + 1)
      selectTab('browse')
    }
    openDishSearch()
    window.addEventListener('hashchange',openDishSearch)
    return ()=>window.removeEventListener('hashchange',openDishSearch)
  },[selectTab])

  function fail(cause: unknown) {
    if (cause instanceof RequestError && cause.code === 'UNAUTHORIZED') exit()
    else setError(explain(cause))
  }

  useEffect(() => {
    void refresh().catch(fail)
    void api<UserPreferences>('preferences').then(setPrefs).catch(() => {})
  }, [])
  useEffect(() => {
    let active = true
    void api<ContextSuggestion>('context').then(c => { if (active) setContext(c) }).catch(() => {})
    return () => { active = false }
  }, [profile.city, profile.diet, profile.budget])

  async function send(turn: Turn): Promise<string | undefined> {
    if (busy) return
    revision.current++
    setGroupMessage('')
    if ('text' in turn && !state.pending) {
      const request = turn.text.trim().toLowerCase().replace(/[.!?]+$/, '')
        .replace(/^(?:please )?(?:show|open|go to|take me to|start) (?:the |my )?/, '')
      const destination = mealTabs.find(item=>request===item.name.toLowerCase())
      if (destination) {
        setPlanSeed('')
        setTab(destination.id)
        setMobileCart(false)
        return 'Opened '+destination.name+'.'
      }
    }
    if ('text' in turn && /^(?:(?:please|can you|could you) )?(?:(?:create|make|start|generate|open) (?:a |the |my )?group (?:order|link|order link)|group (?:order )?link (?:banao|bana do))[.!?]?$/i.test(turn.text.trim())) {
      setBusy(true)
      try {
        const notice = await groupRef.current?.create()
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
        if (event.type === 'cards') {
          setStreaming(s => (s ? { ...s, cards: event.cards } : s))
        }
        if (event.type === 'shield') {
          setStreaming(s => (s ? { ...s, shield: event.shield } : s))
        }
        if (event.type === 'usage') {
          const info: Usage = { provider: event.provider, model: event.model, ms: event.ms, llm_calls: event.llm_calls }
          setLastUsage(info)
          setStreaming(s => (s ? { ...s, usage: info } : s))
        }
      })
      if (next.pending?.cart) setCart(next.pending.cart)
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
    setGroupMessage('')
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
      await refresh().catch(() => {})
    } finally {
      setBusy(false)
    }
  }

  async function addCard(card: DishCard) {
    if (busy || !cart) return
    revision.current++
    setBusy(true)
    setError('')
    try {
      const nextCart = card.suggestion_id
        ? await api<Cart>('cart/suggestion', {
            suggestion_id: card.suggestion_id,
            expected_cart_version: cart.cart_version,
          })
        : await api<Cart>('cart/edit', {
            dish_id: card.dish_id,
            operation: 'add',
            quantity: 1,
            allow_split: true,
            expected_cart_version: cart.cart_version,
          })
      setCart(nextCart)
      setState(await api<ChatState>('chat'))
      setGroupMessage(`Added ${card.name} from ${card.restaurant_name}. Review your cart before ordering.`)
      speakCanvasEvent(`Added ${card.name} from ${card.restaurant_name}.`)
    } catch (cause) {
      fail(cause)
      await refresh().catch(() => {})
    } finally {
      setBusy(false)
    }
  }

  async function reorder(orderId: string) {
    if (busy) return
    revision.current++
    setBusy(true)
    setError('')
    try {
      const path = 'orders/' + orderId + '/reorder'
      const version = cart?.cart_version
      let nextCart: Cart
      try {
        nextCart = await api<Cart>(path, { expected_cart_version: version })
      } catch (error) {
        if (!(error instanceof RequestError) || error.code !== 'RESTAURANT_CONFLICT' || version === undefined) throw error
        if (!window.confirm('Keep your current items and add this restaurant as a separate delivery for ₹20 more?')) return
        nextCart = await api<Cart>(path, { expected_cart_version: version, allow_split: true })
      }
      setCart(nextCart)
      setState(await api<ChatState>('chat'))
      setTab('chat')
    } catch (cause) {
      fail(cause)
      await refresh().catch(() => {})
      return
    } finally {
      setBusy(false)
    }
    void send({ text: 'review cart' })
  }

  async function savePaymentMethod(method: PaymentMethod) {
    if (!prefs) return
    if (busy) return
    setBusy(true)
    const previous = prefs
    setPrefs({ ...prefs, payment_method: method })
    try {
      setPrefs(await api<UserPreferences>('preferences', { payment_method: method }, 'PUT'))
    } catch (cause) {
      setPrefs(previous)
      fail(cause)
      return
    } finally { setBusy(false) }
    if (state.pending?.cart) await send({ text: 'review cart' })
  }

  async function saveFeedback(order: Order, sentiment: TasteNote['sentiment']) {
    if (!prefs) return
    const firstItem = order.items?.[0]?.name
    const targetId = firstItem ? `${order.restaurant_id}:${firstItem}` : order.restaurant_id
    const targetName = firstItem ?? order.restaurant_name
    const existing = prefs.taste_notes.filter(n => n.dish_id !== targetId)
    const nextNotes = [
      ...existing.slice(-19),
      { dish_id: targetId, dish_name: targetName, sentiment },
    ]
    try {
      setPrefs(await api<UserPreferences>('preferences', { taste_notes: nextNotes }, 'PUT'))
      setGroupMessage(`Saved feedback for ${targetName}. Genie will remember it next time.`)
    } catch (cause) {
      fail(cause)
    }
  }

  async function applyPreference(payload: { profile_id?: string; address_id?: string }) {
    if (busy) return
    setBusy(true)
    setError('')
    setLocationNotice('')
    try {
      const updated = await api<Profile>('preferences/apply', payload)
      const unchangedProfile =
        Boolean(payload.profile_id) &&
        !payload.address_id &&
        updated.diet === profile.diet &&
        updated.budget === profile.budget &&
        updated.allergens.length === profile.allergens.length &&
        updated.allergens.every(a => profile.allergens.includes(a))
      setProfile(updated)
      await Promise.all([
        refresh(),
        api<UserPreferences>('preferences').then(setPrefs).catch(() => {}),
      ])
      if (unchangedProfile) {
        setLocationNotice('Household presets only tighten limits. Use Edit address and profile to relax diet, allergens, or budget.')
      } else {
        setSelectLocation(false)
      }
    } catch (cause) {
      fail(cause)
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
      await Promise.all([
        refresh(),
        api<UserPreferences>('preferences').then(setPrefs).catch(() => {}),
      ])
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

  function handleGuestAdded(notice: GroupChangeNotice) {
    const msg = `${notice.actor} added ${notice.dish_name} (${notice.restaurant_name}) to the group cart.`
    setGroupMessage(msg)
    speakCanvasEvent(msg)
  }

  // Refresh external assistant edits when the user returns to Genie.
  useEffect(() => {
    if (busy) return
    let active = true
    const sync = async () => {
      const req = ++revision.current
      try {
        const [next, chat] = await Promise.all([api<Cart>('cart'), api<ChatState>('chat')])
        if (active && req === revision.current) {
          setCart(next)
          setState(chat)
        }
      } catch (error) {
        if (active && req === revision.current) fail(error)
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
  const liveById = new Map<string, (typeof orders)[number]>()
  for (const order of orders) {
    if (!['DELIVERED', 'CANCELLED'].includes(order.status)) liveById.set(order.order_id, order)
  }
  for (const item of receipt) {
    const resolved = orders.find(o => o.order_id === item.order_id) ?? item
    if (!newFlowStarted || !['DELIVERED', 'CANCELLED'].includes(resolved.status)) {
      liveById.set(resolved.order_id, resolved)
    }
  }
  const liveOrders = [...liveById.values()].sort((a, b) => b.placed_at.localeCompare(a.placed_at))
  const totalItems = cartCount(cart)
  const activeProfileId = prefs?.saved_profiles.find(
    p => p.diet === profile.diet && p.budget === profile.budget &&
      p.allergens.length===profile.allergens.length && p.allergens.every(a=>profile.allergens.includes(a))
  )?.id ?? ''
  const activeAddressId = prefs?.saved_addresses.find(
    a => a.address === profile.address && a.city === profile.city &&
      Number(a.latitude)===Number(profile.latitude) && Number(a.longitude)===Number(profile.longitude)
  )?.id ?? ''

  return (
    <div className="app-shell">
      <a href="#workspace-main" className="skip-link">Skip to main content</a>
      <aside className="rail">
        <Brand />
        <nav aria-label="Workspace" className="rail-nav">
          <div className="rail-caption">WORKSPACE</div>
          <button title="Genie chat" className={tab === 'chat' ? 'nav active' : 'nav'} aria-current={tab === 'chat' ? 'page' : undefined} onClick={() => selectTab('chat')}>
            <MessageCircle size={19} /> Genie chat
          </button>
          <button title="Browse" className={tab === 'browse' ? 'nav active' : 'nav'} aria-current={tab === 'browse' ? 'page' : undefined} onClick={() => { setBrowseRestaurant(null); setBrowseQuery(''); setBrowseQuerySeq(s => s + 1); selectTab('browse') }}>
            <Store size={19} /> Browse
          </button>
          {mealTabs.map(({id,name,icon:Icon})=><button key={id} title={name} aria-label={name} aria-current={tab===id?'page':undefined}
            className={tab===id?'nav active':'nav'} onClick={()=>{setPlanSeed('');selectTab(id)}}>
            <Icon size={19}/>{name}
          </button>)}
          <button title="Order history" className={tab === 'orders' ? 'nav active' : 'nav'} aria-current={tab === 'orders' ? 'page' : undefined} onClick={() => selectTab('orders')}>
            <History size={19} /> Order history
          </button>
          <button className="nav" aria-label="Connect an assistant" title="Connect an assistant" onClick={() => { setMobileCart(false); setConnecting(true) }}>
            <Plug size={19} /> Assistants
          </button>
          <button className="nav" aria-label="Safety and MCP Inspector" title="Safety & MCP Inspector" onClick={() => { setMobileCart(false); setInspecting(true) }}>
            <ShieldCheck size={19} /> Inspector
          </button>
        </nav>
        <div className="rail-bottom">
          <span className="demo">
            <i /> Live guardrails active
          </span>
          <button
            className="account-button"
            aria-label="My profile"
            title="My profile"
            onClick={() => {
              setMobileCart(false)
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

      <section className="workspace" id="workspace-main" tabIndex={-1}>
        <header className="workspace-header">
          <div className="header-title">
            <h1>{tab === 'orders' ? 'Your orders' : tab === 'browse' ? 'Open kitchens' : mealTabs.find(m=>m.id===tab)?.name ?? 'What’s on the menu?'}</h1>
          </div>
          <div className="header-actions">
            <button type="button" className="header-location secondary" aria-haspopup="dialog"
              aria-label={'Delivery location, '+profile.city} disabled={busy}
              onClick={()=>{setError('');setLocationNotice('');setSelectLocation(true)}}>
              <MapPin size={17}/><span>{profile.city}</span><ChevronDown size={15}/>
            </button>
            <button
              ref={mobileToggleRef}
              type="button"
              className="mobile-toggle secondary"
              aria-expanded={mobileCart}
              aria-controls="mobile-cart-drawer"
              onClick={() => setMobileCart(v => !v)}
            >
              <ShoppingBag size={18} /> Cart{totalItems > 0 ? ` (${totalItems})` : ''}
            </button>
          </div>
        </header>

        {tab !== 'chat' && tab !== 'orders' && tab !== 'browse' ? (
          <Meals key={tab+profile.city+profile.latitude+','+profile.longitude+profile.budget+profile.diet+profile.allergens.join()} section={tab}
            profile={profile} prefs={prefs} cart={cart} orders={orders} seed={planSeed}
            busy={busy} errorMessage={error} clearError={()=>setError('')} onUnauthorized={exit}
            open={(next,seed='')=>{setPlanSeed(seed);selectTab(next)}}
            inspectKitchen={(id,name)=>{setBrowseRestaurant({id,name});setBrowseQuery('');setBrowseQuerySeq(s=>s+1);selectTab('browse')}}
            group={()=>{selectTab('chat');void send({text:'create group link'})}}
            saveNotes={async taste_notes=>setPrefs(await api<UserPreferences>('preferences',{taste_notes},'PUT'))}
            add={async input=>{
              if(busy || !cart) return
              revision.current++
              setBusy(true)
              setError('')
              try {
                const result=await api<Cart>('cart/edit',{...input,expected_cart_version:cart.cart_version,allow_split:true})
                setCart(result)
                setState(await api<ChatState>('chat'))
                selectTab('chat')
              } catch(err) {
                if (err instanceof RequestError && err.code === 'UNAUTHORIZED') {
                  exit()
                  return
                }
                await refresh().catch(()=>{})
                throw err
              } finally {setBusy(false)}
              await send({text:'review cart'})
            }}
          />
        ) : tab === 'orders' ? (
          <main className="orders-view">
            {error && <div className="error spread" role="alert"><p>{error}</p><button className="link" onClick={() => setError('')}>Dismiss</button></div>}
            {groupMessage && <p role="status" className="limits">{groupMessage}</p>}
            <div className="spread">
              <h2>Order history</h2>
              <div className="orders-head-actions">
                <small className="demo">
                  <i />
                  {connection}
                </small>
                <button className="secondary" onClick={()=>selectTab('help')}>Delivery help &amp; ratings</button>
              </div>
            </div>
            {orders.length === 0 ? (
              <p>No orders yet. Start a chat with Genie.</p>
            ) : (
              orders.map(order => (
                <Timeline
                  key={order.order_id}
                  order={order}
                  cancel={() => {
                    setTab('chat')
                    void send({ text: 'cancel order ' + order.order_id })
                  }}
                  reorder={() => void reorder(order.order_id)}
                  onFeedback={sentiment => void saveFeedback(order, sentiment)}
                  feedbackSaved={prefs?.taste_notes.find(n => n.dish_id === (order.items?.[0]?.name ? `${order.restaurant_id}:${order.items[0].name}` : order.restaurant_id))?.sentiment}
                  busy={busy}
                />
              ))
            )}
          </main>
        ) : tab === 'browse' ? (
          <Browse
            profile={profile}
            cart={cart}
            busy={busy}
            initialQuery={browseQuery}
            querySeq={browseQuerySeq}
            selectedRestaurant={browseRestaurant}
            onSelectRestaurant={setBrowseRestaurant}
            onAdd={card => void addCard(card)}
            onEdit={(id,quantity)=>void edit(id,quantity)}
            errorMessage={error}
            onAskGenie={prompt => {
              selectTab('chat')
              void send({ text: prompt })
            }}
            onUnauthorized={exit}
          />
        ) : (
          <Chat
            state={state}
            cart={cart}
            profile={profile}
            context={context}
            lastUsage={lastUsage}
            scrollKey={liveOrders.length}
            busy={busy}
            streaming={streaming}
            lastEventSpeech={lastEventSpeech}
            send={send}
            onAddCard={card => void addCard(card)}
            onEditCard={(id, quantity) => void edit(id, quantity)}
            onViewMenu={card => {
              setBrowseRestaurant({ id: card.restaurant_id, name: card.restaurant_name })
              selectTab('browse')
            }}
            onVisionError={msg => setError(msg)}
            onUnauthorized={exit}
            error={error}
            clearError={() => setError('')}
          >
            {state.pending && (
              <Review
                key={state.pending.id}
                pending={state.pending}
                profile={profile}
                paymentMethod={state.pending?.payment_method ?? prefs?.payment_method ?? 'cod'}
                onPaymentMethod={m => void savePaymentMethod(m)}
                busy={busy}
                send={turn => void send(turn)}
              />
            )}
            {groupMessage && <p role="status" className="limits">{groupMessage}</p>}
            {liveOrders.length > 0 && <small className="demo live-conn"><i />Order updates: {connection}</small>}
            {liveOrders.map(liveChatOrder => (
              <Timeline
                key={liveChatOrder.order_id}
                order={liveChatOrder}
                cancel={() => void send({ text: 'cancel order ' + liveChatOrder.order_id })}
                reorder={() => void reorder(liveChatOrder.order_id)}
                onFeedback={sentiment => void saveFeedback(liveChatOrder, sentiment)}
                feedbackSaved={prefs?.taste_notes.find(n => n.dish_id === (liveChatOrder.items?.[0]?.name ? `${liveChatOrder.restaurant_id}:${liveChatOrder.items[0].name}` : liveChatOrder.restaurant_id))?.sentiment}
                busy={busy}
              />
            ))}
          </Chat>
        )}
      </section>

      {mobileCart && <div className="basket-backdrop" aria-hidden="true" onClick={() => setMobileCart(false)} />}
      <div
        id="mobile-cart-drawer"
        ref={mobileDrawerRef}
        tabIndex={mobileCart ? -1 : undefined}
        className={'basket-wrap' + (mobileCart ? ' open' : '')}
        role={mobileCart ? 'dialog' : undefined}
        aria-modal={mobileCart ? 'true' : undefined}
        aria-label={mobileCart ? 'Shopping cart' : undefined}
      >
        <Basket
          groupRef={groupRef}
          groupSummary={groupSummary}
          onGroupSummary={setGroupSummary}
          onGuestAdded={handleGuestAdded}
          cart={cart}
          refresh={refresh}
          onUnauthorized={exit}
          profile={profile}
          busy={busy}
          hasPending={Boolean(state.pending)}
          edit={(id, q) => void edit(id, q)}
          explore={() => {
            setBrowseQuery('')
            setBrowseRestaurant(null)
            setTab('browse')
            setMobileCart(false)
          }}
          review={() => {
            setTab('chat')
            setMobileCart(false)
            void send({ text: 'review cart' })
          }}
          showProfile={() => {
            setProfileError('')
            setModal(true)
          }}
        />
      </div>

      {selectLocation && <Modal title="Delivery details" close={()=>setSelectLocation(false)}>
        <div className="delivery-settings stack">
          <div className="stack compact">
            <strong>Deliver to</strong>
            {!activeAddressId && <div className="address-choice selected">
              <MapPin size={18}/><span>Current address<small>{profile.address}, {profile.city}</small></span><Check size={17}/>
            </div>}
            {prefs?.saved_addresses.map(a=>{
              const Icon = a.id==='home' ? Home : a.id==='work' ? Briefcase : MapPin
              return <button type="button" key={a.id} className={'address-choice'+(a.id===activeAddressId?' selected':'')}
                aria-pressed={a.id===activeAddressId} disabled={busy}
                onClick={()=>a.id===activeAddressId ? setSelectLocation(false) : void applyPreference({address_id:a.id})}>
                <Icon size={18}/><span>{a.label}<small>{a.address}{!a.address.includes(a.city) && ', '+a.city}</small></span>
                {a.id===activeAddressId && <Check size={17}/>}
              </button>
            })}
          </div>
          <button className="link" disabled={busy} onClick={()=>{
            setSelectLocation(false);setProfileError('');setModal(true)
          }}>Edit address and profile</button>
          {prefs && prefs.saved_profiles.length>0 && <label>Household profile
            <select value={activeProfileId} disabled={busy} onChange={e=>{
              if(e.target.value) void applyPreference({profile_id:e.target.value})
            }}>
              {!activeProfileId && <option value="">Custom profile</option>}
              {prefs.saved_profiles.map(p=><option key={p.id} value={p.id}>{p.name} · {p.diet} · {rupees(p.budget)}</option>)}
            </select>
          </label>}
          <small>Household presets only tighten limits. Changing the address or profile requires a fresh order review.</small>
          {locationNotice && <p role="status" className="order-notice">{locationNotice}</p>}
          {error && <p role="alert" className="error">{error}</p>}
        </div>
      </Modal>}
      <JoinCart onUnauthorized={exit} browseOwn={query=>{
        setBrowseRestaurant(null)
        setBrowseQuery(query)
        setBrowseQuerySeq(s => s + 1)
        selectTab('browse')
      }}/>
      {connecting && <Assistants close={() => setConnecting(false)} onUnauthorized={exit} />}
      {inspecting && <Inspector close={() => setInspecting(false)} onUnauthorized={exit} />}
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

class ErrorBoundary extends Component<{ children: ReactNode }, { hasError: boolean }> {
  state = { hasError: false }
  static getDerivedStateFromError() { return { hasError: true } }
  render() {
    if (this.state.hasError) {
      return (
        <main className="loading">
          <Brand />
          <p role="alert">Something went wrong rendering this screen. Reload to continue safely — no order was placed.</p>
          <button type="button" className="primary" onClick={() => location.reload()}>Reload Genie</button>
        </main>
      )
    }
    return this.props.children
  }
}

createRoot(document.getElementById('root')!).render(<ErrorBoundary><App /></ErrorBoundary>)
