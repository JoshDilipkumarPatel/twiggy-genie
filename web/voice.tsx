import { useEffect, useRef, useState } from 'react'
import { AudioLines, PhoneOff } from 'lucide-react'
import { HIGH_VALUE_THRESHOLD_PAISE } from '../src/policy-constants.ts'
import type { ChatState, Turn } from './api.ts'
import './voice.css'

type Recognition = {
  lang: string
  interimResults: boolean
  continuous: boolean
  start(): void
  abort(): void
  onresult: ((event: { results: ArrayLike<ArrayLike<{transcript:string}> & {isFinal?:boolean}> }) => void) | null
  onend: (() => void) | null
  onerror: (() => void) | null
}
type Browser = Window & {
  SpeechRecognition?: new () => Recognition
  webkitSpeechRecognition?: new () => Recognition
}
const Recognizer = (window as Browser).SpeechRecognition ?? (window as Browser).webkitSpeechRecognition
type Phase = 'idle'|'listening'|'thinking'|'speaking'|'error'
type Props = {
  busy:boolean, pending:ChatState['pending'], hasDraft:boolean,
  onActive:(active:boolean)=>void,
  send:(input:Turn)=>Promise<string|undefined>
}

function approvalPhrase(p:Props['pending']) {
  return p?.kind==='cancel'?'yes cancel order':p?.kind==='second'?'yes confirm again':'yes place order'
}

function speechRupees(paise: number) {
  return paise % 100 === 0 ? `${paise / 100} rupees` : `${(paise / 100).toFixed(2)} rupees`
}

// Speak the authorized quote without reading punctuation or the text-chat consent cue.
function spokenReview(p: NonNullable<Props['pending']>) {
  const cart = p.cart!
  const cash = (paise: number) => speechRupees(paise)
  const deliveries = cart.deliveries ?? [{
    restaurant_name: cart.restaurant_name, dish_ids: cart.items.map(i => i.dish_id),
    eta_minutes: cart.eta_minutes, total_paise: cart.total_paise,
  }]
  const count = deliveries.length
  const lines = deliveries.map(d => {
    const items = cart.items.filter(i => d.dish_ids.includes(i.dish_id)).map(i => i.quantity + ' ' + i.name)
    const names = new Intl.ListFormat('en-IN').format(items)
    const subtotal = count > 1 ? ' That delivery is ' + cash(d.total_paise) + '.' : ''
    return 'From ' + d.restaurant_name + ', ' + names + ', arriving in about ' + d.eta_minutes + ' minutes.' + subtotal
  })
  const highValueNote = cart.total_paise > HIGH_VALUE_THRESHOLD_PAISE
    ? ['Because the total is above 2,000 rupees, you will be asked to confirm a second time.']
    : []
  return [
    count > 1 ? 'You have ' + count + ' separate deliveries.' : 'You have one delivery.',
    ...lines,
    'Your total is ' + cash(cart.total_paise) + ', including ' + cash(cart.fees_paise) + ' for delivery.',
    ...highValueNote,
    'You can change a quantity or say no. To approve ' + (count > 1 ? 'these simulated orders' : 'this simulated order') + ', say yes place order.',
  ].join(' ')
}

// The meter reads a short local sample and never records or uploads it.
function Wave({listening,speaking}:{listening:boolean,speaking:boolean}) {
  const wave = useRef<HTMLDivElement>(null)
  useEffect(()=>{
    if (!listening || !navigator.mediaDevices?.getUserMedia || !window.AudioContext) return
    let done=false, frame=0
    let stream:MediaStream|undefined, context:AudioContext|undefined
    const close = ()=>{
      stream?.getTracks().forEach(t=>t.stop())
      if (context && context.state!=='closed') void context.close()
      cancelAnimationFrame(frame)
    }
    async function measure() {
      stream = await navigator.mediaDevices.getUserMedia({audio:true})
      if (done) return close()
      context = new AudioContext()
      const analyser=context.createAnalyser()
      analyser.fftSize=512
      context.createMediaStreamSource(stream).connect(analyser)
      const samples=new Uint8Array(analyser.frequencyBinCount)
      const render=()=>{
        if (!wave.current || done) return
        analyser.getByteFrequencyData(samples)
        Array.from(wave.current.children).forEach((bar,i)=>{
          const strength=samples[1+Math.abs(36-i)]/255
          if (bar instanceof HTMLElement) bar.style.height=(3+strength*31)+'px'
        })
        frame=requestAnimationFrame(render)
      }
      render()
    }
    void measure().catch(close)
    return ()=>{done=true;close()}
  },[listening])
  return <div key={String(listening)} ref={wave} aria-hidden="true" className={'voice-wave'+(speaking?' talking':'')}>
    {Array.from({length:73},(_,i)=><i key={i} style={{animationDelay:-(i%11)*.091+'s'}}/>)}
  </div>
}

export function Voice(props:Props) {
  const [phase,setPhase]=useState<Phase>('idle')
  const [transcript,setTranscript]=useState('')
  const active=useRef<Recognition|null>(null)
  const generation=useRef(0)
  const current=useRef(props)
  current.current=props
  const open=phase!=='idle'
  const live=open && phase!=='error'
  const pending=props.pending
  const phrase=approvalPhrase(pending)

  function silence() {
    generation.current++
    const rec=active.current
    active.current=null
    if (rec) {
      rec.onresult=rec.onend=rec.onerror=null
      rec.abort()
    }
    window.speechSynthesis?.cancel()
  }
  function stop(error?:string) {
    silence()
    setPhase(error?'error':'idle')
    setTranscript(error ?? '')
    current.current.onActive(false)
  }
  useEffect(()=>{
    const hide=()=>{if (document.hidden) stop()}
    const escape=(e:KeyboardEvent)=>{if (e.key==='Escape') stop()}
    document.addEventListener('visibilitychange',hide)
    window.addEventListener('keydown',escape)
    return ()=>{
      document.removeEventListener('visibilitychange',hide)
      window.removeEventListener('keydown',escape)
      silence()
    }
  },[])
  useEffect(()=>{
    if (props.busy && (phase==='listening'||phase==='speaking')) stop()
  },[props.busy,phase])

  function speak(words:string) {
    if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) return stop('Read-aloud is unavailable. Your reply is in the chat.')
    const id=generation.current
    const line=new SpeechSynthesisUtterance(words.replaceAll('₹','rupees ').replaceAll('×',' times '))
    line.lang='en-IN'
    line.onend=()=>{
      if (generation.current!==id) return
      if (document.querySelector('dialog[open]')) return stop()
      window.setTimeout(()=>{if(generation.current===id) listen()},350)
    }
    line.onerror=()=>{if (generation.current===id) stop('Couldn’t read that aloud. Your reply is in the chat.')}
    setPhase('speaking')
    setTranscript(words)
    window.speechSynthesis.speak(line)
  }

  function listen() {
    if (!Recognizer || current.current.busy || document.hidden) return stop()
    silence()
    const id=generation.current
    const review=current.current.pending
    const needed=approvalPhrase(review)
    const rec=new Recognizer()
    active.current=rec
    rec.lang='en-IN'
    rec.interimResults=true
    rec.continuous=true
    setTranscript('')
    setPhase('listening')
    current.current.onActive(true)
    rec.onerror=()=>{if (generation.current===id) stop('Couldn’t hear you. Check microphone access or type your message.')}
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
      // Continuous recognition can finalize a phrase during a pause between dishes.
      finalWords = words
      timer = window.setTimeout(() => void submit(words), 1100)
    }
    async function submit(words: string) {
      if (generation.current !== id || active.current !== rec) return
      finalWords = ''
      active.current=null
      rec.onresult=rec.onend=rec.onerror=null
      rec.abort()
      const command=words.toLowerCase().replace(/[,.!?]/g,'').trim()
      if (words.length>500) return stop('That request was too long. Try a shorter message.')
      if (/^(?:end call|stop listening|stop voice chat)$/.test(command)) return stop()
      // Never attach a review ID to arbitrary speech. Ambient "yes" cannot approve.
      const confirm=review && command===needed && current.current.pending?.id===review.id
      const decline=review && /^(?:no|decline|nahi|nahin)$/.test(command)
      if (review && !confirm && /^(?:yes|haan|confirm|go ahead|proceed|place the order)\b/.test(command) && !/\b(?:but|lekin|par)\b/.test(command)) {
        speak('Please say '+needed+' to approve this review, or say no.')
        return
      }
      setPhase('thinking')
      const response=await current.current.send(confirm || decline
        ? {action:confirm?'confirm':'decline',pending_id:review.id}
        : {text:words})
      if (generation.current!==id) return
      if (!response) return stop()
      // Let React commit the new review before choosing the next prompt.
      window.setTimeout(()=>{
        if (generation.current!==id) return
        const p=current.current.pending
        const cue=approvalPhrase(p)
        if (p?.kind==='place' && p.cart && p.id!==review?.id) speak(spokenReview(p))
        else speak(response+(p?' For voice approval say '+cue+'.':''))
      },120)
    }
    try {rec.start()} catch {stop('Voice input is unavailable. Type your message instead.')}
  }

  return <>
    {open && <section className={'voice-panel '+phase} aria-label="Voice session">
      <div className="voice-heading">
        <strong><span/>{phase==='error'?'Voice paused':phase==='speaking'?'Genie is speaking':phase==='thinking'?'Checking your request…':'Listening'}</strong>
        <button type="button" className="voice-end" aria-label="End voice session" onClick={()=>stop()}><PhoneOff size={15}/> End</button>
      </div>
      <Wave listening={phase==='listening'} speaking={phase==='speaking'}/>
      <p aria-live="polite">{transcript || 'Ask for food, review your cart or create a group link.'}</p>
      {live && <small>{pending?'To approve, say “'+phrase+'”.':'Voice chat sends final speech automatically.'} Say “end call” to stop.</small>}
    </section>}
    {Recognizer && <button type="button" className="icon call-voice" disabled={props.busy || props.hasDraft}
        aria-label={live?'End voice chat':'Start voice chat'} aria-pressed={live}
        title={props.hasDraft?'Send or clear the draft first':'Voice chat · speaks replies and sends completed speech automatically'}
        onClick={()=>live?stop():listen()}><AudioLines size={21}/></button>}
  </>
}
