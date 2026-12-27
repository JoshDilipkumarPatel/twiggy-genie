import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

// This launcher always uses the dedicated demo container and the offline planner.
delete process.env.DATABASE_URL
// The public demo must not enable hosted vision from a developer's shell.
delete process.env.NVIDIA_API_KEY
process.env.GENIE_MAX_HOSTED_CALLS = '0'
process.env.TWIGGY_WEATHER_OFFLINE = '1'
delete process.env.TWIGGY_BIND_ALL
delete process.env.PUBLIC_ORIGIN
Object.assign(process.env, {
  NODE_ENV: 'development', TWIGGY_DEMO_DB: '1', TWIGGY_DATASET: 'official',
  TRUST_PROXY: '1', GENIE_PROVIDER: 'offline',
  MCP_ALLOW_LOCAL_INSPECTOR: '0', PG_POOL_MAX: '8',
})

const bundled = join(process.env.APPDATA ?? '', 'npm/node_modules/cloudflared/bin/cloudflared.exe')
const binary = process.env.CLOUDFLARED_BIN ??
  (process.platform === 'win32' && existsSync(bundled) ? bundled : 'cloudflared')
const options = { windowsHide: true, stdio: 'inherit' } as const
execFileSync(binary, ['--version'], options)
execFileSync(process.execPath, ['src/setup.ts'], options)
execFileSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--mode', 'production'], {
  ...options, env: { ...process.env, NODE_ENV: 'production' },
})

// Own the port before starting the tunnel so it cannot expose a different service.
const server = createServer()
const starting = (_req: unknown, res: import('node:http').ServerResponse) => res.writeHead(503).end()
server.on('request', starting)
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const address = server.address()
if (!address || typeof address === 'string') throw Error('Unable to reserve the demo port')
process.env.PORT = String(address.port)

let tunnel: ChildProcess | undefined
let running: { [Symbol.asyncDispose](): Promise<void> } | undefined
let closePool: (() => Promise<void>) | undefined
let stopping = false
async function stop(code: number): Promise<never> {
  if (stopping) process.exit(code)
  stopping = true
  tunnel?.kill()
  try {
    if (running) await running[Symbol.asyncDispose]()
    else {
      server.close()
      server.closeAllConnections()
    }
  } catch { /* ignore shutdown errors */ }
  try {
    await closePool?.()
  } catch { /* ignore pool shutdown errors */ }
  process.exit(code)
}
process.once('SIGINT', () => void stop(0))
process.once('SIGTERM', () => void stop(0))
process.once('exit', () => tunnel?.kill())

try {
  const local = 'http://127.0.0.1:' + address.port
  const child = spawn(binary, ['tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', local], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  })
  tunnel = child
  let log = ''
  child.once('exit', code => {
    console.error('Public tunnel closed.', log.slice(-800))
    stop(code ?? 1)
  })
  const origin = await new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error('No public URL received within 60 seconds')), 60_000)
    child.once('error', reject)
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', chunk => {
        log = (log + chunk.toString()).slice(-4096)
        const match = log.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com(?=\s|["'])/)
        if (match) {
          clearTimeout(timeout)
          resolve(match[0])
        }
      })
    }
  })
  process.env.PUBLIC_ORIGIN = origin
  const [{ startServer }, { pool }] = await Promise.all([
    import('../src/server.ts'),
    import('../src/db.ts'),
  ])
  closePool = () => pool.end()
  server.off('request', starting)
  running = await startServer(server)
  console.log('Waiting for public DNS and HTTPS. Press Ctrl+C to stop.')
  const deadline = Date.now() + 120_000
  for (;;) {
    try {
      const response = await fetch(origin + '/ready', { redirect: 'error', signal: AbortSignal.timeout(5000) })
      if (response.ok && (await response.json()).ready === true) break
    } catch { /* Newly issued DNS names can take time to resolve. */ }
    if (Date.now() >= deadline) throw Error('Public readiness check timed out')
    await sleep(3000)
  }
  console.log('Genie is public at ' + origin + '\nMCP endpoint ' + origin + '/mcp')
  console.log('Use fictional details only. Keep this window open. Press Ctrl+C to stop.')
} catch (error) {
  console.error(error)
  stop(1)
}
