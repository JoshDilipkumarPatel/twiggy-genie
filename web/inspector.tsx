import { useEffect, useState } from 'react'
import { Copy, RefreshCw, ShieldCheck } from 'lucide-react'
import { Modal } from './account.tsx'
import { api, explain, label, RequestError } from './api.ts'

type ObservabilitySnapshot = {
  planner:string
  realtime_mode: 'pg_listen_notify' | 'local_fallback' | 'on_demand_poll'
  sse_connections: { orders: number; group: number }
  tools: Array<{ name: string; calls: number; errors: number; p50_ms: number; p95_ms: number }>
  guardrails: Record<string, number>
  guardrail_blocks_total: number
  llm: {
    provider: string
    model: string
    calls: number
    input_tokens: number
    output_tokens: number
    cached_tokens: number
    total_ms: number
    cache_hit_rate: number
  }
  recent_events: Array<{
    at: string
    source: 'mcp' | 'genie' | 'guardrail'
    name: string
    ok: boolean
    code?: string
    ms: number
  }>
  mcp_url: string
  oauth_discovery_url: string
}

export function Inspector({ close, onUnauthorized }: { close: () => void; onUnauthorized?: () => void }) {
  const [data, setData] = useState<ObservabilitySnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')

  async function load() {
    setLoading(true)
    setError('')
    try {
      setData(await api<ObservabilitySnapshot>('observability'))
    } catch (cause) {
      if (cause instanceof RequestError && cause.code === 'UNAUTHORIZED') onUnauthorized?.()
      else setError(explain(cause))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
  }, [])

  async function copy(val: string, msg: string) {
    try {
      await navigator.clipboard.writeText(val)
      setNotice(msg)
    } catch {
      setNotice('Copy manually from the field above.')
    }
  }

  return (
    <Modal title="Safety & MCP Inspector" close={close}>
      <div className="stack inspector-body">
        <div className="spread">
          <small>Your session metrics and recent activity</small>
          <button type="button" className="mini-btn ghost" disabled={loading} onClick={() => void load()}>
            <RefreshCw size={13} /> Refresh
          </button>
        </div>
        {error && <p className="error" role="alert">{error}</p>}
        {data && (
          <>
            <strong>Ordering mode · {data.planner}</strong>
            <div className="inspector-grid">
              <div className="inspector-stat">
                <small>Realtime bus</small>
                <strong>{data.realtime_mode === 'pg_listen_notify' ? 'Postgres LISTEN/NOTIFY' : data.realtime_mode === 'on_demand_poll' ? 'On-demand database updates' : 'Local fallback'}</strong>
              </div>
              <div className="inspector-stat">
                <small>Active SSE</small>
                <strong className="tabular">{data.sse_connections.orders} orders · {data.sse_connections.group} group</strong>
              </div>
              <div className="inspector-stat">
                <small>Guardrail blocks</small>
                <strong className="tabular">{data.guardrail_blocks_total}</strong>
              </div>
              <div className="inspector-stat">
                <small>LLM cache hit</small>
                <strong className="tabular">{Math.round(data.llm.cache_hit_rate * 100)}% ({data.llm.calls} calls)</strong>
              </div>
            </div>

            <div className="inspector-section stack compact">
              <strong><ShieldCheck size={15} className="inline-icon" /> Server-enforced guardrail blocks</strong>
              {Object.keys(data.guardrails).length === 0 ? (
                <small>No blocked requests recorded since server start.</small>
              ) : (
                <div className="inspector-chips">
                  {Object.entries(data.guardrails).map(([code, count]) => (
                    <span key={code} className="trace-badge warn tabular">{label(code)}: {count}</span>
                  ))}
                </div>
              )}
            </div>

            <div className="inspector-section stack compact">
              <strong>MCP tool latency (server-side)</strong>
              {data.tools.length === 0 ? (
                <small>Send a message or browse kitchens to record tool timings.</small>
              ) : (
                <table className="inspector-table">
                  <thead>
                    <tr>
                      <th>Tool</th>
                      <th>Calls</th>
                      <th>Err</th>
                      <th>p50</th>
                      <th>p95</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.tools.map(t => (
                      <tr key={t.name}>
                        <td><code>{t.name}</code></td>
                        <td className="tabular">{t.calls}</td>
                        <td className="tabular">{t.errors}</td>
                        <td className="tabular">{t.p50_ms} ms</td>
                        <td className="tabular">{t.p95_ms} ms</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>

            <div className="inspector-section stack compact">
              <strong>Protocol endpoints (OAuth 2.1 + PKCE)</strong>
              <div className="spread">
                <code className="inspector-url">{data.mcp_url}</code>
                <button type="button" className="mini-btn ghost" onClick={() => void copy(data.mcp_url, 'Copied MCP URL.')}>
                  <Copy size={12} /> Copy
                </button>
              </div>
              <div className="spread">
                <code className="inspector-url">{data.oauth_discovery_url}</code>
                <button type="button" className="mini-btn ghost" onClick={() => void copy(data.oauth_discovery_url, 'Copied OAuth metadata URL.')}>
                  <Copy size={12} /> Copy
                </button>
              </div>
              <small>Resources: <code>twiggy://profile/limits</code>, <code>twiggy://cart/current</code>, <code>twiggy://orders/active</code></small>
            </div>

            <div className="inspector-section stack compact">
              <strong>Your recent guarded events</strong>
              {data.recent_events.length === 0 ? (
                <small>No events recorded for this session yet.</small>
              ) : (
                <ul className="inspector-log">
                  {data.recent_events.map((e, i) => (
                    <li key={`${e.at}-${i}`}>
                      <span className={'trace-badge' + (e.ok ? '' : ' warn')}>{e.ok ? 'OK' : label(e.code ?? 'blocked')}</span>
                      <code>{e.name}</code>
                      <small className="tabular">{e.ms} ms</small>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </>
        )}
        {notice && <small role="status">{notice}</small>}
      </div>
    </Modal>
  )
}
