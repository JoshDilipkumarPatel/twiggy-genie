import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowUp, Check, ChevronRight, CircleAlert, Flame, Leaf, ListChecks, Utensils } from 'lucide-react'
import { Voice } from './voice.tsx'
import { artwork, icon } from './account.tsx'
import { label, type ChatState, type Trace, type Turn } from './api.ts'

function suggestedMeal() {
  const hour = Number(new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', hourCycle: 'h23',
  }).format(new Date()))
  const meal = hour >= 5 && hour < 11 ? 'breakfast' : hour >= 11 && hour < 16 ? 'lunch'
    : hour >= 19 && hour < 24 ? 'dinner' : 'snack'
  return 'Suggest a vegetarian ' + meal + ' under ₹350'
}

const examples = [
  {Icon: Flame, text: 'Something spicy under ₹300 in 30 minutes, no peanuts'},
  {Icon: Utensils, text: 'Order Mysore Masala Dosa'},
  {Icon: Leaf, text: suggestedMeal()},
]

export type Streaming = { input: string, reply: string, trace: Trace[] }

function Steps({trace}: {trace: Trace[]}) {
  const failed = trace.filter(step => !step.ok).length
  return <details className="trace">
    <summary>
      <ListChecks size={16}/> {trace.length} tool {trace.length === 1 ? 'call' : 'calls'}
      {failed > 0 && ' · ' + failed + ' failed'} <ChevronRight size={16}/>
    </summary>
    <ol>
      {trace.map(step => <li key={step.id}>
        {step.ok ? <Check size={16}/> : <CircleAlert size={16}/>}
        <div><code>{step.name}</code><p>{step.summary}</p>
          {step.code && <b>{label(step.code)}</b>}</div>
        <small>{Math.round(step.ms)} ms</small>
      </li>)}
    </ol>
  </details>
}

function Reply({ text, trace }: {text: string, trace: Trace[]}) {
  return <article className="reply">
    <img src={icon} width="36" height="36" alt="Genie"/>
    <div className="stack compact">
      {trace.length > 0 && <Steps trace={trace}/>}
      {text ? <p>{text}</p> : <p className="pulse">Checking with Genie…</p>}
    </div>
  </article>
}

export function Chat({state, busy, streaming, send, children, error, clearError}: {
  state: ChatState, busy: boolean, streaming: Streaming | null, send: (input: Turn) => Promise<string|undefined>,
  children: ReactNode, error: string, clearError: () => void
}) {
  const [voiceActive,setVoiceActive] = useState(false)
  const [draft, setDraft] = useState('')
  const log = useRef<HTMLDivElement>(null)
  const field = useRef<HTMLTextAreaElement>(null)
  const empty = !state.messages.length && !streaming
  useEffect(() => {
    const node = log.current
    if (node && !empty) node.scrollTop = node.scrollHeight
  }, [state, streaming, empty])
  function submit() {
    const text = draft.trim()
    if (!text || busy || voiceActive) return
    setDraft('')
    send({text, pending_id: state.pending?.id})
  }
  return <main id="main" className="chat">
    <div className="log" ref={log} role="log" aria-label="Conversation" tabIndex={0}>
      {empty && <section className="welcome">
        <img src={artwork} className="art" alt="" />
        <h1>What are you craving?</h1>
        <p>Give me a dish, a budget or a delivery time. You’ll review the total before ordering.</p>
        <div className="suggestions">
          {examples.map(({Icon, text}) => <button key={text} disabled={busy} onClick={() => {
            setDraft(text)
            field.current?.focus()
          }}><Icon size={18}/>{text}<ChevronRight size={16}/></button>)}
        </div>
      </section>}
      {state.messages.map(message => message.role === 'user'
        ? <p className="bubble" key={message.id}>{message.text}</p>
        : <Reply key={message.id} text={message.text} trace={message.trace}/>)}
      {streaming && <>
        <p className="bubble">{streaming.input}</p>
        <Reply text={streaming.reply} trace={streaming.trace}/>
      </>}
      {children}
    </div>
    {error && <div className="error spread" role="alert">
      <p>{error}</p><button className="link" onClick={clearError}>Dismiss</button>
    </div>}
    <form className="composer" onSubmit={event => { event.preventDefault(); submit() }}>
      <textarea readOnly={voiceActive} rows={2} value={draft} placeholder="Message Genie…" aria-label="Message Genie" maxLength={500}
        onChange={event => setDraft(event.target.value.replace(/[\r\n]+/g, ' '))}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault()
            submit()
          }
        }}/>
      <Voice busy={busy} pending={state.pending} send={send} hasDraft={!!draft} onActive={setVoiceActive} reply={state.messages.findLast(m => m.role === 'assistant')?.text}
        onDraft={words => {
          setDraft(draft => (draft + ' ' + words).trim().replace(/[\r\n]+/g, ' ').slice(0, 500))
          field.current?.focus()
        }}/>
      <button aria-label="Send message" className="primary" disabled={busy || voiceActive || !draft.trim()}><ArrowUp/></button>
    </form>
    <small className="footer">Simulated orders only · No payment or delivery</small>
  </main>
}
