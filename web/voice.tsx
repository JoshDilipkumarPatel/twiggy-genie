import { useEffect, useRef, useState } from 'react'
import { AudioLines, Mic, PhoneOff, Square, Volume2 } from 'lucide-react'
import type { ChatState, Turn } from './api.ts'
import './voice.css'

type Recognition = {
  lang: string
  interimResults: boolean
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
  busy:boolean, reply?:string, pending:ChatState['pending'], hasDraft:boolean,
  onActive:(active:boolean)=>void, onDraft:(words:string)=>void,
  send:(input:Turn)=>Promise<string|undefined>
}

function approvalPhrase(p:Props['pending']) {
  return p?.kind==='cancel'?'yes cancel order':p?.kind==='second'?'yes confirm again':'yes place order'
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
  const [live,setLive]=useState(false)
  const active=useRef<Recognition|null>(null)
  const generation=useRef(0)
  const current=useRef(props)
  current.current=props
  const open=phase!=='idle'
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
    setLive(false)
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

  function speak(words:string,resume:boolean) {
    if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) return stop('Read-aloud is unavailable. Your reply is in the chat.')
    const id=generation.current
    const line=new SpeechSynthesisUtterance(words.replaceAll('₹','rupees ').replaceAll('×',' times '))
    line.lang='en-IN'
    line.onend=()=>{
      if (generation.current!==id) return
      if (!resume || document.querySelector('dialog[open]')) return stop()
      window.setTimeout(()=>{if(generation.current===id) listen(true)},350)
    }
    line.onerror=()=>{if (generation.current===id) stop('Couldn’t read that aloud. Your reply is in the chat.')}
    setPhase('speaking')
    setTranscript(words)
    window.speechSynthesis.speak(line)
  }

  function listen(call:boolean) {
    if (!Recognizer || current.current.busy || document.hidden) return stop()
    silence()
    const id=generation.current
    const review=current.current.pending
    const needed=approvalPhrase(review)
    const rec=new Recognizer()
    active.current=rec
    rec.lang='en-IN'
    rec.interimResults=true
    setLive(call)
    setTranscript('')
    setPhase('listening')
    current.current.onActive(true)
    rec.onerror=()=>{if (generation.current===id) stop('Couldn’t hear you. Check microphone access or type your message.')}
    rec.onend=()=>{if (generation.current===id) stop()}
    rec.onresult=async e=>{
      if (generation.current!==id || active.current!==rec) return
      const results=Array.from(e.results)
      const words=results.map(r=>r[0]?.transcript).join(' ').trim()
      setTranscript(words)
      if (!words || results.some(r=>r.isFinal===false)) return
      active.current=null
      rec.onresult=rec.onend=rec.onerror=null
      rec.abort()
      const command=words.toLowerCase().replace(/[,.!?]/g,'').trim()
      if (!call || words.length>500) {
        stop()
        current.current.onDraft(words)
        return
      }
      if (/^(?:end call|stop listening|stop voice chat)$/.test(command)) return stop()
      // Never attach a review ID to arbitrary speech. Ambient "yes" cannot approve.
      const confirm=review && command===needed && current.current.pending?.id===review.id
      const decline=review && /^(?:no|decline|nahi|nahin)$/.test(command)
      if (review && !confirm && /^(?:yes|haan|confirm|go ahead|proceed|place the order)\b/.test(command) && !/\b(?:but|lekin|par)\b/.test(command)) {
        speak('Please say '+needed+' to approve this review, or say no.',true)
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
        speak(response+(p?' For voice approval say '+cue+'.':''),true)
      },120)
    }
    try {rec.start()} catch {stop('Voice input is unavailable. Type your message instead.')}
  }

  return <>
    {open && <section className={'voice-panel '+phase} aria-label="Voice session">
      <div className="voice-heading">
        <strong><span/>{phase==='error'?'Voice paused':phase==='speaking'?'Genie is speaking':phase==='thinking'?'Checking your request…':live?'Listening':'Dictating'}</strong>
        <button type="button" className="voice-end" aria-label="End voice session" onClick={()=>stop()}><PhoneOff size={15}/> End</button>
      </div>
      <Wave listening={phase==='listening'} speaking={phase==='speaking'}/>
      <p aria-live="polite">{transcript || (live?'Ask for food, review your cart or create a group link.':'Speak now. Check the draft before sending.')}</p>
      {live && <small>{pending?'To approve, say “'+phrase+'”.':'Voice chat sends final speech automatically.'} Say “end call” to stop.</small>}
    </section>}
    {Recognizer && <>
      <button type="button" className="icon" disabled={props.busy || (live && open)}
        aria-label={phase==='listening'&&!live?'Stop listening':'Dictate message'} aria-pressed={phase==='listening'&&!live}
        title="Dictate an editable draft" onClick={()=>phase==='listening'?stop():listen(false)}>
        {phase==='listening'&&!live?<Square size={17}/>:<Mic size={19}/>}
      </button>
      <button type="button" className="icon call-voice" disabled={props.busy || props.hasDraft}
        aria-label={live?'End voice chat':'Start voice chat'} aria-pressed={live}
        title={props.hasDraft?'Send or clear the draft first':'Voice chat · speaks replies and sends completed speech automatically'}
        onClick={()=>live?stop():listen(true)}><AudioLines size={21}/></button>
    </>}
    {props.reply && window.speechSynthesis && <button type="button" className="icon" disabled={props.busy || live || phase==='listening'}
      aria-label={phase==='speaking'?'Stop reading':'Read last reply'} aria-pressed={phase==='speaking'}
      onClick={()=>phase==='speaking'?stop():speak(props.reply!,false)}>
      {phase==='speaking'?<Square size={17}/>:<Volume2 size={19}/>}
    </button>}
  </>
}
