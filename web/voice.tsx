import { useEffect, useRef, useState } from 'react'
import { AudioLines, Languages, Mic, PhoneOff, VolumeX } from 'lucide-react'
import { HIGH_VALUE_THRESHOLD_PAISE } from '../src/policy-constants.ts'
import { transliterateDevanagari } from '../src/shared/devanagari.ts'
import { usesHinglish } from '../src/shared/hinglish.ts'
import type { ChatState, DishCard, Trace, Turn } from './api.ts'
import './voice.css'

type VoiceLang = 'en-IN' | 'hi-IN'
const VOICE_LANG_KEY = 'twiggy.voice.lang'
function readVoiceLang(): VoiceLang {
  try { return localStorage.getItem(VOICE_LANG_KEY) === 'hi-IN' ? 'hi-IN' : 'en-IN' }
  catch { return 'en-IN' }
}
function pickVoice(lang: VoiceLang): SpeechSynthesisVoice | undefined {
  const voices = window.speechSynthesis?.getVoices?.() ?? []
  const prefix = lang === 'hi-IN' ? 'hi' : 'en'
  return voices.find(v => v.lang.toLowerCase() === lang.toLowerCase())
    ?? voices.find(v => v.lang.toLowerCase().startsWith(prefix))
}

type Recognition = {
  lang: string
  interimResults: boolean
  continuous: boolean
  start(): void
  abort(): void
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal?: boolean }> }) => void) | null
  onend: (() => void) | null
  onerror: ((event?: { error?: string }) => void) | null
}
type Browser = Window & {
  SpeechRecognition?: new () => Recognition
  webkitSpeechRecognition?: new () => Recognition
}
const Recognizer = (window as Browser).SpeechRecognition ?? (window as Browser).webkitSpeechRecognition
type Phase = 'idle' | 'listening' | 'thinking' | 'speaking' | 'error'
type Props = {
  busy: boolean
  pending: ChatState['pending']
  hasDraft: boolean
  streamingReply?: string
  streamingTrace?: Trace[]
  activeCards?: DishCard[]
  lastEventSpeech?: { id: number; text: string } | null
  onActive: (active: boolean) => void
  send: (input: Turn) => Promise<string | undefined>
}

function approvalPhrase(p: Props['pending'], hindi = false) {
  if (hindi) {
    return p?.kind === 'cancel' ? 'haan order cancel karo' : p?.kind === 'second' ? 'haan dobara confirm karo' : 'haan order place karo'
  }
  return p?.kind === 'cancel' ? 'yes cancel order' : p?.kind === 'second' ? 'yes confirm again' : 'yes place order'
}

function matchesVoiceApproval(kind: NonNullable<Props['pending']>['kind'], command: string) {
  if (kind === 'cancel') {
    return /^(?:yes(?: please)? cancel(?: the| my)? order|confirm cancel(?:lation)?(?: of(?: the| my)? order)?|haan(?: ji)? order cancel (?:karo|kar do))$/.test(command)
  }
  if (kind === 'second') {
    return /^(?:yes(?: please)? confirm again|confirm again|yes confirm(?: a)? second time|haan(?: ji)? dobara confirm(?: karo| kar do)?|dobara confirm(?: karo)?)$/.test(command)
  }
  return /^(?:yes(?: please)? (?:place|confirm)(?: the| my)? order|(?:confirm|place)(?: the| my)? order|haan(?: ji)? order (?:place|confirm)?\s*(?:karo|kar do)|order confirm (?:karo|kar do))$/.test(command)
}

function speechRupees(paise: number, hindi = false) {
  const unit = hindi ? 'rupaye' : 'rupees'
  return paise % 100 === 0 ? `${paise / 100} ${unit}` : `${(paise / 100).toFixed(2)} ${unit}`
}

function extractSkippedNote(response?: string): string | undefined {
  if (!response) return undefined
  const head = response.split(/\n(?:Review |These deliveries|Alag deliveries)/)[0]?.trim()
  if (!head || !/skipped|conflicts|exceeds|unavailable|left out/i.test(head)) return undefined
  const cleaned = head.replace(/^Added [^.]+\.\s*/i, '').trim()
  return cleaned || undefined
}

// Speak the authorized quote (including any skipped-dish note) without reading punctuation.
function spokenReview(p: NonNullable<Props['pending']>, response?: string, hindi = false) {
  const skipped = extractSkippedNote(response)
  const cart = p.cart!
  const cash = (paise: number) => speechRupees(paise, hindi)
  const deliveries = cart.deliveries ?? [{
    restaurant_name: cart.restaurant_name, dish_ids: cart.items.map(i => i.dish_id),
    eta_minutes: cart.eta_minutes, total_paise: cart.total_paise,
  }]
  const count = deliveries.length
  const highValueNote = cart.total_paise > HIGH_VALUE_THRESHOLD_PAISE
    ? [hindi
        ? 'Kyunki total 2,000 rupaye se zyada hai, aapse dobara confirm karne ko kaha jayega.'
        : 'Because the total is above 2,000 rupees, you will be asked to confirm a second time.']
    : []
  if (hindi) {
    const lines = deliveries.map(d => {
      const items = cart.items.filter(i => d.dish_ids.includes(i.dish_id)).map(i => i.quantity + ' ' + i.name).join(', ')
      const subtotal = count > 1 ? ' Is delivery ka total ' + cash(d.total_paise) + ' hai.' : ''
      return d.restaurant_name + ' se ' + items + ', lagbhag ' + d.eta_minutes + ' minute mein.' + subtotal
    })
    return [
      ...(skipped ? [skipped] : []),
      count > 1 ? 'Aapki ' + count + ' alag deliveries hain.' : 'Aapki ek delivery hai.',
      ...lines,
      'Delivery ' + cash(cart.fees_paise) + ' mila kar total ' + cash(cart.total_paise) + ' hai.',
      ...highValueNote,
      'Order approve karne ke liye boliye, haan order place karo, ya nahi boliye.',
    ].join(' ')
  }
  const lines = deliveries.map(d => {
    const items = cart.items.filter(i => d.dish_ids.includes(i.dish_id)).map(i => i.quantity + ' ' + i.name)
    const names = new Intl.ListFormat('en-IN').format(items)
    const subtotal = count > 1 ? ' That delivery is ' + cash(d.total_paise) + '.' : ''
    return 'From ' + d.restaurant_name + ', ' + names + ', arriving in about ' + d.eta_minutes + ' minutes.' + subtotal
  })
  return [
    ...(skipped ? [skipped] : []),
    count > 1 ? 'You have ' + count + ' separate deliveries.' : 'You have one delivery.',
    ...lines,
    'Your total is ' + cash(cart.total_paise) + ', including ' + cash(cart.fees_paise) + ' for delivery.',
    ...highValueNote,
    'You can change a quantity or say no. To approve ' + (count > 1 ? 'these orders' : 'this order') + ', say confirm order or yes place order.',
  ].join(' ')
}

function cleanSpeech(text: string) {
  return text.replaceAll('₹', 'rupees ').replaceAll('×', ' times ').replace(/\s+/g, ' ').trim()
}

// The meter reads a short local sample and never records or uploads it.
// When autoBargeIn is enabled (opt-in, default off), sustained speech interrupts TTS.
function Wave({
  listening,
  speaking,
  autoBargeIn,
  onBargeIn,
}: {
  listening: boolean
  speaking: boolean
  autoBargeIn: boolean
  onBargeIn: () => void
}) {
  const wave = useRef<HTMLDivElement>(null)
  const bargeRef = useRef(onBargeIn)
  bargeRef.current = onBargeIn
  const monitor = listening || (speaking && autoBargeIn)
  useEffect(() => {
    if (!monitor || !navigator.mediaDevices?.getUserMedia || !window.AudioContext) return
    let done = false, frame = 0, loudFrames = 0
    let stream: MediaStream | undefined, context: AudioContext | undefined
    const close = () => {
      stream?.getTracks().forEach(t => t.stop())
      if (context && context.state !== 'closed') void context.close()
      cancelAnimationFrame(frame)
    }
    async function measure() {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (done) return close()
      context = new AudioContext()
      void context.resume().catch(() => {})
      const analyser = context.createAnalyser()
      analyser.fftSize = 512
      context.createMediaStreamSource(stream).connect(analyser)
      const samples = new Uint8Array(analyser.frequencyBinCount)
      const render = () => {
        if (!wave.current || done) return
        analyser.getByteFrequencyData(samples)
        let energy = 0
        Array.from(wave.current.children).forEach((bar, i) => {
          const strength = samples[1 + Math.abs(36 - i)] / 255
          energy += strength
          if (bar instanceof HTMLElement && listening) bar.style.height = (3 + strength * 31) + 'px'
        })
        if (speaking && autoBargeIn && energy / 73 > 0.34) {
          loudFrames++
          if (loudFrames >= 8) {
            loudFrames = 0
            bargeRef.current()
            return
          }
        } else {
          loudFrames = 0
        }
        frame = requestAnimationFrame(render)
      }
      render()
    }
    void measure().catch(close)
    return () => { done = true; close() }
  }, [monitor, listening, speaking, autoBargeIn])
  return <div key={String(listening)} ref={wave} aria-hidden="true" className={'voice-wave' + (speaking ? ' talking' : '')}>
    {Array.from({ length: 73 }, (_, i) => <i key={i} style={{ animationDelay: -(i % 11) * .091 + 's' }} />)}
  </div>
}

export function Voice(props: Props) {
  const [phase, setPhase] = useState<Phase>('idle')
  const [transcript, setTranscript] = useState('')
  const [autoBargeIn, setAutoBargeIn] = useState(false)
  const [voiceLang, setVoiceLang] = useState<VoiceLang>(readVoiceLang)
  const voiceLangRef = useRef<VoiceLang>(voiceLang)
  voiceLangRef.current = voiceLang
  const active = useRef<Recognition | null>(null)
  const generation = useRef(0)
  const noSpeechRetries = useRef(0)
  const ttsKeepalive = useRef<number | undefined>(undefined)
  const ttsWatchdog = useRef<number | undefined>(undefined)
  const spokenCursor = useRef(0)
  const spokenQueue = useRef<string[]>([])
  const queueSpeaking = useRef(false)
  const lastEventId = useRef<number | null>(null)
  const current = useRef(props)
  current.current = props
  const phaseRef = useRef<Phase>(phase)
  phaseRef.current = phase
  const open = phase !== 'idle'
  const live = open && phase !== 'error'
  const pending = props.pending
  const hindiUi = voiceLang === 'hi-IN'
  const phrase = approvalPhrase(pending, hindiUi)

  function toggleVoiceLang() {
    const next: VoiceLang = voiceLangRef.current === 'hi-IN' ? 'en-IN' : 'hi-IN'
    voiceLangRef.current = next
    setVoiceLang(next)
    try { localStorage.setItem(VOICE_LANG_KEY, next) } catch { /* ignore */ }
    if (phaseRef.current === 'listening') listen()
  }

  function clearTtsTimers() {
    window.clearInterval(ttsKeepalive.current)
    window.clearTimeout(ttsWatchdog.current)
    ttsKeepalive.current = undefined
    ttsWatchdog.current = undefined
  }
  function silence() {
    generation.current++
    spokenCursor.current = 0
    spokenQueue.current = []
    queueSpeaking.current = false
    clearTtsTimers()
    const rec = active.current
    active.current = null
    if (rec) {
      rec.onresult = rec.onend = rec.onerror = null
      rec.abort()
    }
    window.speechSynthesis?.cancel()
  }
  function stop(error?: string) {
    silence()
    setPhase(error ? 'error' : 'idle')
    setTranscript(error ?? '')
    current.current.onActive(false)
  }
  useEffect(() => {
    const hide = () => { if (document.hidden && phaseRef.current !== 'idle') stop() }
    const keydown = (e: KeyboardEvent) => {
      if (phaseRef.current === 'idle') return
      if (e.key === 'Escape') stop()
      if (e.key === ' ' && phaseRef.current === 'speaking') {
        const tag = (e.target as HTMLElement | null)?.tagName
        if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'BUTTON' && tag !== 'SELECT') {
          e.preventDefault()
          spokenQueue.current = []
          queueSpeaking.current = false
          listen()
        }
      }
    }
    document.addEventListener('visibilitychange', hide)
    window.addEventListener('keydown', keydown)
    return () => {
      document.removeEventListener('visibilitychange', hide)
      window.removeEventListener('keydown', keydown)
      silence()
    }
  }, [])

  // Acknowledge canvas actions (like tapping + Add or live guest additions) briefly during an active call.
  useEffect(() => {
    const evt = props.lastEventSpeech
    if (!evt || evt.id === lastEventId.current) return
    lastEventId.current = evt.id
    if (phase === 'listening' || phase === 'idle') {
      if (phase === 'listening') speak(evt.text)
    }
  }, [props.lastEventSpeech?.id, phase])

  // Sentence-buffered incremental TTS while NVIDIA NIM tokens stream live.
  useEffect(() => {
    if (phase !== 'thinking' || !props.streamingReply || !window.speechSynthesis) return
    if (current.current.pending?.kind === 'place' || /^(?:These deliveries|Alag deliveries|Review )/.test(props.streamingReply)) return
    const unseen = props.streamingReply.slice(spokenCursor.current)
    const boundary = /([.!?]\s+)/.exec(unseen)
    if (!boundary || boundary.index < 12) return
    const end = boundary.index + boundary[0].length
    const sentence = unseen.slice(0, end).trim()
    spokenCursor.current += end
    if (!sentence) return
    spokenQueue.current.push(sentence)
    if (!queueSpeaking.current) drainQueue()
  }, [phase, props.streamingReply])

  function finishSpeaking(id: number) {
    if (generation.current !== id) return
    clearTtsTimers()
    if (document.querySelector('dialog[open]')) return stop()
    window.setTimeout(() => { if (generation.current === id) listen() }, 350)
  }

  function drainQueue(onComplete?: () => void) {
    if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) return
    const next = spokenQueue.current.shift()
    if (!next) {
      queueSpeaking.current = false
      clearTtsTimers()
      onComplete?.()
      return
    }
    queueSpeaking.current = true
    const id = generation.current
    const line = new SpeechSynthesisUtterance(cleanSpeech(next))
    const lang: VoiceLang = voiceLangRef.current === 'hi-IN' || usesHinglish(next) ? 'hi-IN' : 'en-IN'
    line.lang = lang
    const voice = pickVoice(lang)
    if (voice) line.voice = voice
    line.onend = () => {
      if (generation.current !== id) return
      drainQueue(onComplete)
    }
    line.onerror = () => {
      if (generation.current !== id) return
      queueSpeaking.current = false
      spokenQueue.current = []
      clearTtsTimers()
      onComplete?.()
    }
    if (!ttsKeepalive.current) {
      ttsKeepalive.current = window.setInterval(() => {
        if (window.speechSynthesis?.speaking && !window.speechSynthesis.paused) {
          window.speechSynthesis.pause()
          window.speechSynthesis.resume()
        }
      }, 10000)
    }
    window.speechSynthesis.speak(line)
  }

  function speak(words: string, hindi = false) {
    if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) return stop('Read-aloud is unavailable. Your reply is in the chat.')
    const rec = active.current
    active.current = null
    if (rec) {
      rec.onresult = rec.onend = rec.onerror = null
      rec.abort()
    }
    clearTtsTimers()
    spokenQueue.current = []
    queueSpeaking.current = false
    window.speechSynthesis.cancel()
    const id = generation.current
    const finish = () => finishSpeaking(id)
    const line = new SpeechSynthesisUtterance(cleanSpeech(words))
    const lang: VoiceLang = hindi || voiceLangRef.current === 'hi-IN' || usesHinglish(words) ? 'hi-IN' : 'en-IN'
    line.lang = lang
    const voice = pickVoice(lang)
    if (voice) line.voice = voice
    line.onend = finish
    line.onerror = () => {
      if (generation.current !== id) return
      clearTtsTimers()
      stop('Couldn’t read that aloud. Your reply is in the chat.')
    }
    setPhase('speaking')
    setTranscript(words)
    window.speechSynthesis.speak(line)
    // Chrome workaround: keep long utterances alive past ~15s and avoid indefinite hangs.
    ttsKeepalive.current = window.setInterval(() => {
      if (window.speechSynthesis?.speaking && !window.speechSynthesis.paused) {
        window.speechSynthesis.pause()
        window.speechSynthesis.resume()
      }
    }, 10000)
    ttsWatchdog.current = window.setTimeout(finish, 30000)
  }

  function quickSend(text: string) {
    if (current.current.busy) return
    silence()
    const id = generation.current
    setPhase('thinking')
    setTranscript(text)
    void (async () => {
      const response = await current.current.send({ text })
      if (generation.current !== id) return
      if (!response) return stop()
      window.setTimeout(() => {
        if (generation.current !== id) return
        const p = current.current.pending
        const useHindi = voiceLangRef.current === 'hi-IN' || usesHinglish(text) || usesHinglish(response)
        const cue = approvalPhrase(p, useHindi)
        if (p?.kind === 'place' && p.cart) speak(spokenReview(p, response, useHindi), useHindi)
        else speak(response + (p ? (useHindi ? ' Approve karne ke liye boliye ' + cue + '.' : ' For voice approval say ' + cue + '.') : ''), useHindi)
      }, 120)
    })()
  }

  function listen(resetRetries = true) {
    if (!Recognizer || current.current.busy || document.hidden) return stop()
    if (resetRetries) noSpeechRetries.current = 0
    silence()
    const id = generation.current
    const review = current.current.pending
    const rec = new Recognizer()
    active.current = rec
    rec.lang = voiceLangRef.current
    rec.interimResults = true
    rec.continuous = true
    setTranscript('')
    setPhase('listening')
    current.current.onActive(true)
    rec.onerror = (event?: { error?: string }) => {
      if (generation.current !== id) return
      if (event?.error === 'no-speech' && noSpeechRetries.current < 3) {
        noSpeechRetries.current++
        rec.onresult = rec.onend = rec.onerror = null
        active.current = null
        window.setTimeout(() => { if (generation.current === id) listen(false) }, 250)
        return
      }
      stop('Couldn’t hear you. Check microphone access or type your message.')
    }
    let timer: number | undefined
    let finalWords = ''
    rec.onend = () => {
      if (generation.current !== id) return
      window.clearTimeout(timer)
      if (finalWords) void submit(finalWords)
      else stop()
    }
    rec.onresult = e => {
      if (generation.current !== id || active.current !== rec) return
      const results = Array.from(e.results)
      const words = results.map(r => r[0]?.transcript).join(' ').trim()
      window.clearTimeout(timer)
      setTranscript(words)
      finalWords = ''
      if (!words || results.some(r => r.isFinal === false)) return
      noSpeechRetries.current = 0
      // Continuous recognition can finalize a phrase during a pause between dishes.
      finalWords = words
      timer = window.setTimeout(() => void submit(words), 1100)
    }
    async function submit(words: string) {
      if (generation.current !== id || active.current !== rec) return
      finalWords = ''
      active.current = null
      rec.onresult = rec.onend = rec.onerror = null
      rec.abort()
      const command = transliterateDevanagari(words).toLowerCase().replace(/[,.!?]/g, '').trim()
      const hindi = voiceLangRef.current === 'hi-IN' || usesHinglish(words)
      const needed = approvalPhrase(review, hindi)
      if (words.length > 500) return stop(hindi ? 'Message bahut lamba tha. Chhota boliye.' : 'That request was too long. Try a shorter message.')
      if (/^(?:end call|stop listening|stop voice chat|call band karo|band karo|voice band karo|sunna band karo|ruko)$/.test(command)) return stop()
      // Never attach a review ID to arbitrary speech. Ambient "yes"/"haan" cannot approve.
      const samePending = Boolean(review && current.current.pending?.id === review.id)
      const confirm = samePending && review ? matchesVoiceApproval(review.kind, command) : false
      const decline = samePending && /^(?:no|decline|nahi|nahin|mat karo|rehne do|chhodo)$/.test(command)
      if (samePending && !confirm && /^(?:yes|haan|confirm|go ahead|proceed|place the order)\b/.test(command) && !/\b(?:but|lekin|par)\b/.test(command)) {
        if (hindi) {
          speak('Order approve karne ke liye boliye, ' + needed + ', ya nahi boliye.', true)
        } else {
          speak((review?.kind === 'place' ? 'Please say confirm order or yes place order' : 'Please say ' + needed) + ' to approve this review, or say no.')
        }
        return
      }
      spokenCursor.current = 0
      spokenQueue.current = []
      queueSpeaking.current = false
      setPhase('thinking')
      const response = await current.current.send(confirm || decline
        ? { action: confirm ? 'confirm' : 'decline', pending_id: review!.id }
        : { text: words })
      if (generation.current !== id) return
      if (!response) return stop()
      // Let React commit the new review before choosing the next prompt.
      window.setTimeout(() => {
        if (generation.current !== id) return
        const p = current.current.pending
        const useHindi = voiceLangRef.current === 'hi-IN' || usesHinglish(words) || usesHinglish(response)
        const cue = approvalPhrase(p, useHindi)
        if (p?.kind === 'place' && p.cart && p.id !== review?.id) {
          speak(spokenReview(p, response, useHindi), useHindi)
        } else if (spokenCursor.current > 0) {
          const tail = response.slice(spokenCursor.current).trim()
          const extra = tail + (p ? (tail ? ' ' : '') + (useHindi ? 'Approve karne ke liye boliye ' + cue + '.' : 'For voice approval say ' + cue + '.') : '')
          if (queueSpeaking.current) {
            if (extra) spokenQueue.current.push(extra)
            setPhase('speaking')
            setTranscript(response)
            const done = () => finishSpeaking(id)
            ttsWatchdog.current = window.setTimeout(done, 30000)
            const poll = () => {
              if (generation.current !== id) return
              if (!queueSpeaking.current && !spokenQueue.current.length) done()
              else window.setTimeout(poll, 120)
            }
            poll()
          } else if (extra) {
            speak(extra, useHindi)
          } else {
            listen()
          }
        } else {
          speak(response + (p ? (useHindi ? ' Approve karne ke liye boliye ' + cue + '.' : ' For voice approval say ' + cue + '.') : ''), useHindi)
        }
      }, 120)
    }
    try { rec.start() } catch { stop('Voice input is unavailable. Type your message instead.') }
  }

  return <>
    {open && <section className={'voice-panel ' + phase} aria-label="Voice session">
      <div className="voice-heading">
        <strong><span />{phase === 'error' ? 'Voice paused' : phase === 'speaking' ? 'Genie is speaking' : phase === 'thinking' ? 'Checking your request…' : 'Listening'}</strong>
        <div className="voice-actions">
          <button
            type="button"
            className={'voice-chip' + (hindiUi ? ' active' : '')}
            aria-pressed={hindiUi}
            title="Switch voice recognition between English/Hinglish and Hindi"
            onClick={toggleVoiceLang}
          >
            <Languages size={13} /> {hindiUi ? 'हिन्दी' : 'EN / Hinglish'}
          </button>
          <button
            type="button"
            className={'voice-chip' + (autoBargeIn ? ' active' : '')}
            aria-pressed={autoBargeIn}
            title="Automatically interrupt Genie when you start speaking"
            onClick={() => setAutoBargeIn(v => !v)}
          >
            <Mic size={13} /> Auto barge-in
          </button>
          {phase === 'speaking' && (
            <button
              type="button"
              className="voice-end"
              onClick={() => listen()}
            >
              <VolumeX size={15} /> Stop speaking
            </button>
          )}
          <button type="button" className="voice-end" aria-label="End voice session" onClick={() => stop()}><PhoneOff size={15} /> End</button>
        </div>
      </div>
      <Wave
        listening={phase === 'listening'}
        speaking={phase === 'speaking'}
        autoBargeIn={autoBargeIn}
        onBargeIn={() => listen()}
      />
      <p aria-live="polite">{transcript || 'Ask for food, review your cart or create a group link.'}</p>
      {live && phase === 'thinking' && props.streamingTrace && props.streamingTrace.length > 0 && (
        <div className="voice-trace" aria-label="Live actions">
          {props.streamingTrace.slice(-4).map(step => (
            <span key={step.id} className={'trace-badge' + (step.ok ? '' : ' warn')}>
              {step.ok ? '✓' : '!'} {step.name.replaceAll('_', ' ')}
            </span>
          ))}
        </div>
      )}
      {live && pending && phase !== 'thinking' && (
        <div className="voice-quick">
          <button
            type="button"
            className="voice-chip active"
            disabled={props.busy}
            onClick={() => {
              silence()
              const id = generation.current
              setPhase('thinking')
              void current.current.send({ action: 'confirm', pending_id: pending.id }).then(response => {
                if (generation.current !== id) return
                if (!response) return stop()
                window.setTimeout(() => {
                  if (generation.current !== id) return
                  const next = current.current.pending
                  const useHindi = voiceLangRef.current === 'hi-IN' || usesHinglish(response)
                  const cue = approvalPhrase(next, useHindi)
                  speak(response + (next ? (useHindi ? ' Approve karne ke liye boliye ' + cue + '.' : ' For voice approval say ' + cue + '.') : ''), useHindi)
                }, 120)
              })
            }}
          >
            {pending.kind === 'cancel' ? 'Confirm cancel' : pending.kind === 'second' ? 'Confirm again' : 'Confirm order'}
          </button>
          <button
            type="button"
            className="voice-chip"
            disabled={props.busy}
            onClick={() => {
              silence()
              const id = generation.current
              setPhase('thinking')
              void current.current.send({ action: 'decline', pending_id: pending.id }).then(response => {
                if (generation.current !== id) return
                if (response) speak(response)
                else stop()
              })
            }}
          >
            Decline
          </button>
        </div>
      )}
      {live && props.activeCards && props.activeCards.length > 0 && !pending && phase === 'listening' && (
        <div className="voice-quick">
          {props.activeCards.slice(0, 2).map(card => (
            <button key={card.dish_id} type="button" className="voice-chip" onClick={() => quickSend(`add option ${card.index}`)}>
              Add #{card.index}
            </button>
          ))}
          <button type="button" className="voice-chip" onClick={() => quickSend('review cart')}>Review cart</button>
        </div>
      )}
      {live && <small>{pending
        ? (hindiUi
            ? 'Approve karne ke liye boliye “' + phrase + '” ya “nahi”.'
            : pending.kind === 'place' ? 'To approve, say “confirm order” or “yes place order”.' : 'To approve, say “' + phrase + '”.')
        : (hindiUi ? 'Hindi/Hinglish voice automatically bhejta hai.' : 'Voice chat sends final speech automatically.')} {hindiUi ? 'Band karne ke liye “call band karo” boliye.' : 'Say “end call” to stop.'}</small>}
    </section>}
    {Recognizer ? <button type="button" className="icon call-voice" disabled={props.busy || props.hasDraft}
      aria-label={live ? 'End voice chat' : 'Start voice chat'} aria-pressed={live}
      title={props.hasDraft ? 'Send or clear the draft first' : 'Voice chat · speaks replies and sends completed speech automatically'}
      onClick={() => live ? stop() : listen()}><AudioLines size={21} /></button>
      : <button type="button" className="icon call-voice" disabled aria-label="Voice chat unavailable"
        title="Voice input requires Chrome or Edge over HTTPS"><AudioLines size={21} /></button>}
  </>
}
