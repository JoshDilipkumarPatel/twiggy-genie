import { useState } from 'react'
import { Copy, Eye, EyeOff, KeyRound, Unplug } from 'lucide-react'
import { Modal } from './account.tsx'
import { api, explain, RequestError } from './api.ts'

export function Assistants({ close, onUnauthorized }: { close: () => void; onUnauthorized?: () => void }) {
  const [token, setToken] = useState('')
  const [reveal, setReveal] = useState(false)
  const [working, setWorking] = useState(false)
  const [notice, setNotice] = useState('')
  const mcpUrl = location.origin + '/mcp'
  async function update(disconnect: boolean) {
    setWorking(true)
    setNotice('')
    try {
      if (disconnect) {
        await api('assistants/disconnect', {})
        setToken('')
        setReveal(false)
        setNotice('All external assistants disconnected.')
      } else {
        const result = await api<{token: string}>('assistants/token', {})
        setToken(result.token)
      }
    } catch (e) {
      if (e instanceof RequestError && e.code === 'UNAUTHORIZED') onUnauthorized?.()
      else setNotice(explain(e))
    } finally {
      setWorking(false)
    }
  }
  async function copyText(value: string, success: string, fallback: string) {
    try {
      await navigator.clipboard.writeText(value)
      setNotice(success)
    } catch {
      setNotice(fallback)
    }
  }
  const clientConfig = token
    ? JSON.stringify({
        mcpServers: {
          'twiggy-genie': {
            type: 'streamable-http',
            url: mcpUrl,
            headers: { Authorization: `Bearer ${token}` },
          },
        },
      }, null, 2)
    : ''
  return <Modal title="Connect an assistant" close={close}>
    <div className="stack">
      <p>Use Streamable HTTP in a trusted MCP client. It can edit your cart, place orders and track or cancel them.</p>
      <label>Server URL<input readOnly value={mcpUrl} onFocus={e => e.target.select()}/></label>
      <p className="small">Use the token as a Bearer credential. It expires in one hour or when you log out, whichever comes first. Keep it out of chat messages.</p>
      {token ? <>
        <div className="stack compact">
          <div className="spread">
            <label htmlFor="assistant-bearer">Bearer token</label>
            <button type="button" className="link" onClick={() => setReveal(v => !v)}>
              {reveal ? <EyeOff size={15}/> : <Eye size={15}/>} {reveal ? 'Hide' : 'Show'}
            </button>
          </div>
          <input id="assistant-bearer" readOnly type={reveal ? 'text' : 'password'} autoComplete="off" value={token} onFocus={e => e.target.select()}/>
        </div>
        <button className="primary" onClick={() => void copyText(token, 'Copied token. You can close this window now.', 'Click Show above, then select and copy the token manually.')}><Copy size={18}/> Copy token</button>
        <button className="secondary" onClick={() => void copyText(clientConfig, 'Copied MCP client config JSON.', 'Clipboard unavailable — use Show and copy the token manually.')}><Copy size={18}/> Copy MCP config JSON</button>
      </> : <button className="primary" disabled={working} onClick={() => void update(false)}>
        <KeyRound size={18}/> Create token
      </button>}
      <button className="secondary" disabled={working} onClick={() => void update(true)}>
        <Unplug size={18}/> Disconnect all assistants
      </button>
      <small role="status">{notice}</small>
    </div>
  </Modal>
}
