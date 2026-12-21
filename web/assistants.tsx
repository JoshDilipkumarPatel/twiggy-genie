import { useState } from 'react'
import { Copy, KeyRound, Unplug } from 'lucide-react'
import { Modal } from './account.tsx'
import { api, explain } from './api.ts'

export function Assistants({ close }: { close: () => void }) {
  const [token, setToken] = useState('')
  const [working, setWorking] = useState(false)
  const [notice, setNotice] = useState('')
  async function update(disconnect: boolean) {
    setWorking(true)
    setNotice('')
    try {
      if (disconnect) {
        await api('assistants/disconnect', {})
        setToken('')
        setNotice('All external assistants disconnected.')
      } else {
        const result = await api<{token: string}>('assistants/token', {})
        setToken(result.token)
      }
    } catch (e) {
      setNotice(explain(e))
    } finally {
      setWorking(false)
    }
  }
  return <Modal title="Connect an assistant" close={close}>
    <div className="stack">
      <p>Use Streamable HTTP in a trusted MCP client. It can edit your cart, place simulated orders and track or cancel them.</p>
      <label>Server URL<input readOnly value={location.origin + '/mcp'} onFocus={e => e.target.select()}/></label>
      <p className="small">Use the token as a Bearer credential. It expires in one hour or when you log out, whichever comes first. Keep it out of chat messages.</p>
      {token ? <>
        <label>Bearer token<input readOnly type="password" autoComplete="off" value={token} onFocus={e => e.target.select()}/></label>
        <button className="primary" onClick={async () => {
          try {
            await navigator.clipboard.writeText(token)
            setNotice('Copied. You can close this window now.')
          } catch {
            setNotice('Select the token field and copy it manually.')
          }
        }}><Copy size={18}/> Copy token</button>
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
