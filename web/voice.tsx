import { useEffect, useRef, useState } from 'react'
import { Mic, Square, Volume2 } from 'lucide-react'

type Recognition = {
  lang: string
  start(): void
  abort(): void
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null
  onend: (() => void) | null
  onerror: (() => void) | null
}
type Browser = Window & {
  SpeechRecognition?: new () => Recognition
  webkitSpeechRecognition?: new () => Recognition
}
const Recognizer = (window as Browser).SpeechRecognition ?? (window as Browser).webkitSpeechRecognition

export function Voice({busy, reply, onDraft}: {
  busy: boolean, reply?: string, onDraft: (words: string) => void
}) {
  const [listening, setListening] = useState(false)
  const [speaking, setSpeaking] = useState(false)
  const [error, setError] = useState('')
  const active = useRef<Recognition | null>(null)
  function stop() {
    const session = active.current
    if (session) {
      session.onresult = session.onend = session.onerror = null
      active.current = null
      session.abort()
    }
    window.speechSynthesis?.cancel()
  }
  useEffect(() => {
    setListening(false)
    setSpeaking(false)
    setError('')
    return stop
  }, [busy, reply])

  function dictate() {
    if (listening) {
      stop()
      setListening(false)
      return
    }
    if (!Recognizer || busy) return
    setError('')
    try {
      const session = new Recognizer()
      active.current = session
      session.lang = 'en-IN'
      session.onresult = e => {
        const words = e.results[0]?.[0]?.transcript.trim()
        // A transcript must be explicitly sent, including an affirmative reply.
        if (words) onDraft(words)
      }
      session.onerror = () => setError('Couldn’t hear you. Check microphone access or type your message.')
      session.onend = () => {
        active.current = null
        setListening(false)
      }
      session.start()
      setListening(true)
    } catch {
      setError('Voice input is unavailable. Type your message instead.')
      setListening(false)
    }
  }

  function speak() {
    window.speechSynthesis.cancel()
    setError('')
    if (speaking || !reply) {
      setSpeaking(false)
      return
    }
    const line = new SpeechSynthesisUtterance(reply.replaceAll('₹', 'rupees '))
    line.lang = 'en-IN'
    line.onend = () => setSpeaking(false)
    line.onerror = () => setSpeaking(false)
    setSpeaking(true)
    window.speechSynthesis.speak(line)
  }

  return <>
    {error && <small role="status" className="voice-error">{error}</small>}
    {Recognizer && <button type="button" className="icon" disabled={busy || speaking}
      aria-label={listening ? 'Stop listening' : 'Dictate message'} aria-pressed={listening}
      title="Dictate with your browser. Check the text before sending." onClick={dictate}>
      {listening ? <Square size={17}/> : <Mic size={19}/>}
    </button>}
    {reply && window.speechSynthesis && <button type="button" className="icon" disabled={busy || listening}
      aria-label={speaking ? 'Stop reading' : 'Read last reply'} aria-pressed={speaking} onClick={speak}>
      {speaking ? <Square size={17}/> : <Volume2 size={19}/>}
    </button>}
  </>
}
