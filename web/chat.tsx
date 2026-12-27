import { useEffect, useRef, useState, type ChangeEvent, type ReactNode } from 'react'
import { ArrowUp, Camera, Check, Copy, ChevronRight, CircleAlert, CloudRain, Flame, Languages, Leaf, ListChecks, Repeat2, ShieldAlert, Sparkles, Sun, Utensils, Volume2 } from 'lucide-react'
import { Voice } from './voice.tsx'
import { artwork, icon } from './account.tsx'
import { DishCards } from './cards.tsx'
import { usesHinglish } from '../src/shared/hinglish.ts'
import { api, explain, label, RequestError, type Cart, type ChatState, type ContextSuggestion, type DishCard, type Profile, type QuickAction, type ShieldNotice, type Trace, type Turn, type Usage, type VisionResult } from './api.ts'

export type Streaming = {
  input: string
  reply: string
  trace: Trace[]
  cards?: DishCard[]
  shield?: ShieldNotice
  usage?: Usage
}

function formatArg(value: unknown): string {
  if (Array.isArray(value)) return value.join(', ')
  return String(value)
}

function Steps({ trace, live = false }: { trace: Trace[], live?: boolean }) {
  const failed = trace.filter(step => !step.ok).length
  return <details className="trace" open={live || undefined}>
    <summary>
      <ListChecks size={16} /> {trace.length} tool {trace.length === 1 ? 'call' : 'calls'}
      {failed > 0 && ' · ' + failed + ' failed'} <ChevronRight size={16} />
    </summary>
    <ol>
      {trace.map(step => <li key={step.id}>
        {step.ok ? <Check size={16} /> : <CircleAlert size={16} />}
        <div>
          <div className="trace-head">
            <code>{step.name}</code>
            {step.badge && <span className={'trace-badge' + (step.ok ? '' : ' warn')}>{step.badge}</span>}
          </div>
          <p>{step.summary}</p>
          {step.args && Object.keys(step.args).length > 0 && <div className="trace-args">
            {Object.entries(step.args).map(([k, v]) => <span key={k}>{k}={formatArg(v)}</span>)}
          </div>}
          {step.code && <b>{label(step.code)}</b>}
        </div>
        <small>{Math.round(step.ms)} ms</small>
      </li>)}
    </ol>
  </details>
}

function playAudio(text: string) {
  if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) return
  window.speechSynthesis.cancel()
  const hindi = usesHinglish(text)
  const utter = new SpeechSynthesisUtterance(text.replaceAll('₹', hindi ? 'rupaye ' : 'rupees ').replaceAll('×', ' times '))
  const lang = hindi ? 'hi-IN' : 'en-IN'
  utter.lang = lang
  const voices = window.speechSynthesis.getVoices?.() ?? []
  const voice = voices.find(v => v.lang.toLowerCase() === lang.toLowerCase())
    ?? voices.find(v => v.lang.toLowerCase().startsWith(hindi ? 'hi' : 'en'))
  if (voice) utter.voice = voice
  window.speechSynthesis.speak(utter)
}

function FriendSearch({initial}:{initial:string}) {
  const [query,setQuery]=useState(initial)
  const [status,setStatus]=useState('')
  const link=location.origin+'/#dish='+encodeURIComponent(query.trim())
  return <div className="friend-search stack compact">
    <label>Dish to share
      <input value={query} maxLength={80} placeholder="Enter a dish name" onChange={e=>{setQuery(e.target.value);setStatus('')}}/>
    </label>
    <small>The link contains only the search above. Your friend reviews their own cart and delivery fee.</small>
    <button type="button" className="secondary" disabled={!query.trim()} onClick={async()=>{
      try {await navigator.clipboard.writeText(link);setStatus('Search link copied')}
      catch {setStatus('Copy the link below.')}
    }}><Copy size={15}/> Copy dish search link</button>
    {status && <small role="status">{status}</small>}
    {status && <input aria-label="Dish search link" readOnly value={link} onFocus={e=>e.target.select()}/>}
  </div>
}

function Reply({
  text,
  trace,
  cards,
  cart,
  actions,
  shield,
  friendSearch,
  live = false,
  busy = false,
  usage,
  onAddCard,
  onEditCard,
  onViewMenu,
  onAction,
}: {
  text: string
  trace: Trace[]
  cards?: DishCard[]
  cart?: Cart | null
  actions?: QuickAction[]
  shield?: ShieldNotice
  friendSearch?: string
  live?: boolean
  busy?: boolean
  usage?: Usage
  onAddCard?: (card: DishCard) => void
  onEditCard?: (dishId: string, quantity: number) => void
  onViewMenu?: (card: DishCard) => void
  onAction?: (action: QuickAction) => void
}) {
  const canSpeak = Boolean(text && !live && typeof window !== 'undefined' && 'speechSynthesis' in window)
  return <article className="reply">
    <img src={icon} width="36" height="36" alt="Genie" />
    <div className="stack compact reply-body">
      {trace.length > 0 && <Steps trace={trace} live={live} />}
      {shield && (
        <div className="shield-callout" role="status">
          <ShieldAlert size={15} />
          <span><strong>Guardrail shield active</strong> · {shield.reason}</span>
        </div>
      )}
      {text ? <p>{text}</p> : <p className="pulse">Checking with Genie…</p>}
      {friendSearch!==undefined && <FriendSearch initial={friendSearch}/>}
      {cards && cards.length > 0 && onAddCard && (
        <DishCards cards={cards} cart={cart} busy={busy} onAdd={onAddCard} onEdit={onEditCard} onMenu={onViewMenu} />
      )}
      {actions && actions.length > 0 && onAction && (
        <div className="chat-actions" role="group" aria-label="Quick actions">
          {actions.map(action => (
            <button
              key={`${action.label}:${action.send}`}
              type="button"
              className={'chat-action-chip' + (action.kind === 'primary' ? ' primary-chip' : '')}
              disabled={busy}
              onClick={() => onAction(action)}
            >
              {action.label}
            </button>
          ))}
        </div>
      )}
      {(usage || canSpeak) && <div className="reply-meta">
        {usage && <small className="usage-pill">{usage.provider === 'offline' ? 'offline rules-v1' : usage.model} · {Math.round(usage.ms)} ms</small>}
        {canSpeak && <button type="button" className="speak-btn" aria-label="Play reply audio" title="Play reply audio" onClick={() => playAudio(text)}>
          <Volume2 size={14} /> Listen
        </button>}
      </div>}
    </div>
  </article>
}

function suggestedMeal(profile: Profile) {
  const hour = Number(new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', hourCycle: 'h23',
  }).format(new Date()))
  const meal = hour >= 5 && hour < 11 ? 'breakfast' : hour >= 11 && hour < 16 ? 'lunch'
    : hour >= 19 && hour < 24 ? 'dinner' : 'snack'
  const dietWord = profile.diet === 'jain' ? 'jain ' : profile.diet === 'veg' ? 'vegetarian ' : ''
  const cap = Math.min(Math.floor(profile.budget), 350)
  return `Suggest a ${dietWord}${meal} under ₹${cap}`
}

async function downscaleImage(file: File): Promise<{ base64: string; mime: 'image/jpeg' | 'image/png' | 'image/webp' }> {
  const rawUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error('Failed to read image'))
    reader.readAsDataURL(file)
  })
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image()
    el.onload = () => resolve(el)
    el.onerror = () => reject(new Error('Invalid image'))
    el.src = rawUrl
  })
  const maxSide = 1024
  const scale = Math.min(1, maxSide / Math.max(img.width, img.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(img.width * scale))
  canvas.height = Math.max(1, Math.round(img.height * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) return { base64: rawUrl.split(',')[1] ?? '', mime: (file.type as 'image/jpeg' | 'image/png' | 'image/webp') || 'image/jpeg' }
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
  const dataUrl = canvas.toDataURL('image/jpeg', 0.82)
  return { base64: dataUrl.split(',')[1] ?? '', mime: 'image/jpeg' }
}

export function Chat({
  state,
  cart,
  profile,
  context,
  lastUsage,
  scrollKey = 0,
  busy,
  streaming,
  lastEventSpeech,
  send,
  onAddCard,
  onEditCard,
  onViewMenu,
  onVisionError,
  onUnauthorized,
  children,
  error,
  clearError,
}: {
  state: ChatState
  cart?: Cart | null
  profile: Profile
  context?: ContextSuggestion | null
  lastUsage?: Usage
  scrollKey?: number
  busy: boolean
  streaming: Streaming | null
  lastEventSpeech?: { id: number; text: string } | null
  send: (input: Turn) => Promise<string | undefined>
  onAddCard: (card: DishCard) => void
  onEditCard?: (dishId: string, quantity: number) => void
  onViewMenu: (card: DishCard) => void
  onVisionError: (msg: string) => void
  onUnauthorized?: () => void
  children: ReactNode
  error: string
  clearError: () => void
}) {
  const [voiceActive, setVoiceActive] = useState(false)
  const [draft, setDraft] = useState('')
  const [scanning, setScanning] = useState(false)
  const log = useRef<HTMLDivElement>(null)
  const pinnedRef = useRef(true)
  const field = useRef<HTMLTextAreaElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const mountedRef = useRef(true)
  const empty = !state.messages.length && !streaming

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    const node = log.current
    if (node && !empty && pinnedRef.current) node.scrollTop = node.scrollHeight
  }, [state, streaming, empty, scrollKey])

  // Keep the latest update visible on rotation, unless the reader scrolled back.
  useEffect(() => {
    const node = log.current
    if (!node || empty) return
    pinnedRef.current = true
    const onScroll = () => {
      pinnedRef.current = node.scrollHeight - node.clientHeight - node.scrollTop < 48
    }
    const observer = new ResizeObserver(() => {
      if (pinnedRef.current) node.scrollTop = node.scrollHeight
    })
    observer.observe(node)
    node.addEventListener('scroll', onScroll)
    return () => {
      observer.disconnect()
      node.removeEventListener('scroll', onScroll)
    }
  }, [empty])

  function submit() {
    const text = draft.trim()
    if (!text || busy || voiceActive || scanning) return
    setDraft('')
    send({ text, pending_id: state.pending?.id })
  }

  async function handleImagePick(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file || busy || scanning) return
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      onVisionError('Upload a JPEG, PNG, or WebP photo of a dish or handwritten food list.')
      return
    }
    if (file.size > 10_000_000) {
      onVisionError('That image is too large. Choose a photo under 10 MB.')
      return
    }
    setScanning(true)
    clearError()
    try {
      const { base64, mime } = await downscaleImage(file)
      const result = await api<VisionResult>('vision/craving', {
        image_base64: base64,
        mime_type: mime,
        ...(draft.trim() ? { note: draft.trim().slice(0, 240) } : {}),
      })
      if (!mountedRef.current) return
      setDraft('')
      void send({ text: result.prompt })
    } catch (cause) {
      if (!mountedRef.current) return
      if (cause instanceof RequestError && cause.code === 'UNAUTHORIZED') onUnauthorized?.()
      else if (cause instanceof RequestError) onVisionError(explain(cause))
      else onVisionError('Could not read that image. Upload a valid JPEG, PNG, or WebP photo.')
    } finally {
      if (mountedRef.current) setScanning(false)
    }
  }

  const usualChip = state.usual
    ? {
        Icon: Repeat2,
        text: `Order my usual (${state.usual.quantity > 1 ? state.usual.quantity + ' × ' : ''}${state.usual.dish_name} from ${state.usual.restaurant_name})`,
        value: 'order my usual',
      }
    : null
  const examples = [
    {
      Icon: context?.weather.condition === 'rainy' ? CloudRain : context?.weather.condition === 'hot' ? Sun : Leaf,
      text: context?.prompt ?? suggestedMeal(profile), value: context?.prompt ?? suggestedMeal(profile),
    },
    { Icon: Flame, text: 'Something spicy under ₹300 in 30 minutes, no peanuts', value: 'Something spicy under ₹300 in 30 minutes, no peanuts' },
    { Icon: Languages, text: '₹300 ke andar kuch teekha veg dikhao, bina moongfali ke', value: '₹300 ke andar kuch teekha veg dikhao, bina moongfali ke' },
    usualChip ?? { Icon: Utensils, text: 'Order Mysore Masala Dosa', value: 'Order Mysore Masala Dosa' },
  ]
  const lastAssistantIdx = (() => {
    for (let i = state.messages.length - 1; i >= 0; i--) {
      if (state.messages[i].role === 'assistant') return i
    }
    return -1
  })()
  const activeCards = streaming?.cards?.length
    ? streaming.cards
    : [...state.messages].reverse().find(m => m.role === 'assistant' && m.cards?.length)?.cards

  return <main id="main" className="chat">
    <div className="log" ref={log} role="log" aria-label="Conversation" tabIndex={0}>
      {empty && <section className="welcome">
        <img src={artwork} className="art" alt="" />
        {context && <span className="context-pill">
          <Sparkles size={14} /> {context.weather.source === 'live'
            ? `${context.weather.temp_c}°C · ${context.weather.label} · ${context.meal_label} in ${context.city}`
            : `${context.meal_label} in ${context.city} · ${context.weather.label} (typical)`}
        </span>}
        <h2>What are you craving?</h2>
        <p>Give me a dish, a budget or a delivery time. You’ll review the total before ordering.</p>
        <div className="suggestions">
          {examples.map(({ Icon, text, value }) => <button key={text} disabled={busy} onClick={() => {
            setDraft(value)
            field.current?.focus()
          }}><Icon size={18} />{text}<ChevronRight size={16} /></button>)}
        </div>
      </section>}
      {state.messages.map((message, idx) => message.role === 'user'
        ? <p className="bubble" key={message.id}>{message.text}</p>
        : <Reply
          key={message.id}
          text={message.text}
          trace={message.trace}
          cards={message.cards}
          cart={cart}
          actions={!streaming && idx === lastAssistantIdx ? message.actions : undefined}
          shield={message.shield}
          friendSearch={message.friendSearch}
          busy={busy}
          usage={idx === lastAssistantIdx ? lastUsage : undefined}
          onAddCard={onAddCard}
          onEditCard={onEditCard}
          onViewMenu={onViewMenu}
          onAction={action => void send({ text: action.send })}
        />)}
      {streaming && <>
        <p className="bubble">{streaming.input}</p>
        <Reply
          text={streaming.reply}
          trace={streaming.trace}
          cards={streaming.cards}
          cart={cart}
          shield={streaming.shield}
          live
          busy={busy}
          usage={streaming.usage}
          onAddCard={onAddCard}
          onEditCard={onEditCard}
          onViewMenu={onViewMenu}
        />
      </>}
      {children}
    </div>
    {error && <div className="error spread" role="alert">
      <p>{error}</p><button className="link" onClick={clearError}>Dismiss</button>
    </div>}
    {!empty && state.usual && !state.pending && !busy && (
      <div className="usual-bar">
        <button type="button" className="usual-chip" onClick={() => void send({ text: 'order my usual' })}>
          <Repeat2 size={15} /> Your usual: {state.usual.quantity > 1 ? state.usual.quantity + ' × ' : ''}{state.usual.dish_name} from {state.usual.restaurant_name}
        </button>
      </div>
    )}
    <form className="composer" onSubmit={event => { event.preventDefault(); submit() }}>
      <input
        ref={fileRef}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        hidden
        onChange={e => void handleImagePick(e)}
      />
      <textarea
        ref={field}
        readOnly={voiceActive || scanning}
        rows={2}
        value={draft}
        placeholder={scanning ? 'Reading your photo…' : 'Message Genie…'}
        aria-label="Message Genie"
        maxLength={500}
        onChange={event => setDraft(event.target.value.replace(/[\r\n]+/g, ' '))}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault()
            submit()
          }
        }}
      />
      <button
        type="button"
        className="icon"
        disabled={busy || voiceActive || scanning}
        aria-label="Upload dish photo or list"
        title="Upload a food photo or handwritten list"
        onClick={() => fileRef.current?.click()}
      >
        <Camera size={20} />
      </button>
      <Voice
        busy={busy}
        pending={state.pending}
        send={send}
        hasDraft={!!draft}
        streamingReply={streaming?.reply}
        streamingTrace={streaming?.trace}
        activeCards={activeCards}
        lastEventSpeech={lastEventSpeech}
        onActive={setVoiceActive}
      />
      <button aria-label="Send message" className="primary" disabled={busy || voiceActive || scanning || !draft.trim()}><ArrowUp /></button>
    </form>
    <small className="footer">Protected by server-side diet, allergen &amp; budget guardrails</small>
  </main>
}
