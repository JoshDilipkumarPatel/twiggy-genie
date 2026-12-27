import { runtime } from './config.ts'
import { cspDirectives } from './security-headers.ts'
import helmet from 'helmet'
import { opaqueToken } from './shared/tokens.ts'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { parseCookie } from 'cookie'
import express, { type Express } from 'express'
import { z } from 'zod'
import { authenticate, getProfile, issueWithParentHash, tokenDigest } from './accounts.ts'
import { pool, tx } from './db.ts'
import { Fault } from './errors.ts'
import { limit, origin } from './app.ts'

const RAW_OAUTH_MAX = Number(process.env.OAUTH_MAX_CLIENTS?.trim() || 1000)
const MAX_OAUTH_CLIENTS = Number.isFinite(RAW_OAUTH_MAX) ? Math.max(50, Math.min(100_000, Math.trunc(RAW_OAUTH_MAX))) : 1000
const CSRF_TTL_MS = 10 * 60 * 1000
const CSRF_SECRET = (() => {
  const configured = process.env.OAUTH_CSRF_SECRET?.trim()
  if (configured && configured.length >= 32) return Buffer.from(configured, 'utf8')
  if (runtime.production) {
    console.warn(JSON.stringify({ event: 'oauth_ephemeral_csrf_secret', note: 'Set OAUTH_CSRF_SECRET (>=32 chars) for restart/multi-replica safety.' }))
  }
  return randomBytes(32)
})()
const ALLOWED_SCOPES = new Set(['mcp:read', 'mcp:order'])

const registerSchema = z.object({
  client_name: z.string().trim().min(1).max(80),
  redirect_uris: z.array(z.string().trim().min(8).max(300)).min(1).max(5),
  token_endpoint_auth_method: z.literal('none').optional(),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
  scope: z.string().max(120).optional(),
})

const authorizeQuerySchema = z.object({
  client_id: z.string().trim().min(8).max(80),
  redirect_uri: z.string().trim().min(8).max(300),
  response_type: z.literal('code'),
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/),
  code_challenge_method: z.literal('S256'),
  state: z.string().max(200).optional(),
  scope: z.string().max(120).optional(),
})

const tokenBodySchema = z.object({
  grant_type: z.literal('authorization_code'),
  code: opaqueToken,
  redirect_uri: z.string().trim().min(8).max(300),
  client_id: z.string().trim().min(8).max(80),
  code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
})

function isAllowedRedirectUri(raw: string): boolean {
  try {
    const url = new URL(raw)
    if (url.hash || url.username || url.password) return false
    if (url.protocol === 'https:') return true
    if (url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]')) {
      return true
    }
    return false
  } catch {
    return false
  }
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function normalizeScope(raw?: string): string | null {
  if (raw === undefined) return 'mcp:read mcp:order'
  const parts = raw.trim().split(/\s+/).filter(Boolean)
  if (!parts.length || parts.some(s => !ALLOWED_SCOPES.has(s))) return null
  return [...ALLOWED_SCOPES].filter(s => parts.includes(s)).join(' ')
}

function signCsrf(
  sessionHash: string,
  clientId: string,
  redirectUri: string,
  challenge: string,
  scope: string,
  state = '',
  issuedAt = Date.now()
): string {
  const mac = createHmac('sha256', CSRF_SECRET)
    .update(JSON.stringify([sessionHash, clientId, redirectUri, challenge, scope, state, issuedAt]))
    .digest('base64url')
  return `${issuedAt}.${mac}`
}

function verifyCsrf(
  actual: string,
  sessionHash: string,
  clientId: string,
  redirectUri: string,
  challenge: string,
  scope: string,
  state = ''
): boolean {
  const dot = actual.indexOf('.')
  if (dot <= 0) return false
  const issuedAt = Number(actual.slice(0, dot))
  const now = Date.now()
  if (!Number.isSafeInteger(issuedAt) || issuedAt > now + 5_000 || now - issuedAt > CSRF_TTL_MS) return false
  const expected = signCsrf(sessionHash, clientId, redirectUri, challenge, scope, state, issuedAt)
  const a = Buffer.from(actual)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

const CONSENT_CSS = `body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f8f5ef;color:#262923;font-family:system-ui,-apple-system,sans-serif;padding:24px}
main{max-width:460px;width:100%;background:#fffdf8;border:1px solid #e2dcd0;border-radius:16px;padding:28px;box-shadow:0 10px 26px rgba(41,45,37,.07)}
h1{margin:0 0 8px;font-size:22px}
p{margin:0 0 14px;line-height:1.5;color:#55584e;font-size:14px}
.box{background:#e9eddf;border:1px solid #cdd8c2;border-radius:10px;padding:12px 14px;margin:14px 0;font-size:13.5px;color:#2f432b}
.row{display:flex;gap:10px;margin-top:18px}
button,a.btn{flex:1;padding:11px 16px;border-radius:10px;font-weight:600;font-size:14px;text-align:center;text-decoration:none;border:0;cursor:pointer}
.primary{background:#c44b27;color:#fff}
.secondary{background:#f3ede2;color:#262923;border:1px solid #e2dcd0}`
const CONSENT_STYLE_HASH = createHash('sha256').update(CONSENT_CSS).digest('base64')

function consentHtml(body: string): string {
  return `<!doctype html>
<html lang="en-IN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Authorize MCP Client · Twiggy Genie</title>
<style>${CONSENT_CSS}</style>
</head>
<body><main>${body}</main></body>
</html>`
}

function setConsentCsp(res: express.Response, formOrigin?: string) {
  const directives = {
    ...cspDirectives,
    formAction: formOrigin ? ["'self'", formOrigin] : ["'self'"],
    styleSrc: ["'self'", "'sha256-" + CONSENT_STYLE_HASH + "'"]
  }
  helmet.contentSecurityPolicy({ useDefaults:false, directives })(res.req, res, error => {
    if (error) throw error
  })
}

export function registerOAuth(app: Express, corsOrigins: Set<string> = new Set()) {
  const applyOAuthCors = (req: express.Request, res: express.Response, methods: string) => {
    const from = req.get('Origin')
    if (from) {
      if (!corsOrigins.has(from)) throw new Fault('INVALID_ORIGIN', 403)
      res.vary('Origin')
      res.set({
        'Access-Control-Allow-Origin': from,
        'Access-Control-Allow-Methods': methods,
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, Accept',
      })
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end()
      return true
    }
    return false
  }

  for (const [path, methods] of [
    ['/.well-known/oauth-protected-resource', 'GET, OPTIONS'],
    ['/.well-known/oauth-protected-resource/mcp', 'GET, OPTIONS'],
    ['/.well-known/oauth-authorization-server', 'GET, OPTIONS'],
    ['/oauth/register', 'POST, OPTIONS'],
    ['/oauth/token', 'POST, OPTIONS'],
  ] as const) {
    app.options(path, (req, res) => {
      applyOAuthCors(req, res, methods)
    })
  }

  const protectedResourceMetadata = (req: express.Request, res: express.Response) => {
    if (applyOAuthCors(req, res, 'GET, OPTIONS')) return
    res.json({
      resource: origin + '/mcp',
      authorization_servers: [origin],
      bearer_methods_supported: ['header'],
      scopes_supported: [...ALLOWED_SCOPES],
    })
  }
  app.get('/.well-known/oauth-protected-resource', protectedResourceMetadata)
  app.get('/.well-known/oauth-protected-resource/mcp', protectedResourceMetadata)

  app.get('/.well-known/oauth-authorization-server', (req, res) => {
    if (applyOAuthCors(req, res, 'GET, OPTIONS')) return
    res.json({
      issuer: origin,
      authorization_endpoint: origin + '/oauth/authorize',
      token_endpoint: origin + '/oauth/token',
      registration_endpoint: origin + '/oauth/register',
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [...ALLOWED_SCOPES],
    })
  })

  app.post('/oauth/register', (req, res, next) => {
    if (applyOAuthCors(req, res, 'POST, OPTIONS')) return
    next()
  }, limit(10), async (req, res) => {
    if (!req.is('application/json')) throw new Fault('JSON_REQUIRED', 415)
    const parsed = registerSchema.parse(req.body)
    if (!parsed.redirect_uris.every(isAllowedRedirectUri)) {
      res.status(400).json({ error: 'invalid_redirect_uri' })
      return
    }
    const clientId = await tx(async db => {
      await db.query('SELECT pg_advisory_xact_lock(7894125)')
      const { rows: [stats] } = await db.query<{ total: number }>('SELECT count(*)::int AS total FROM oauth_clients')
      if ((stats?.total ?? 0) >= MAX_OAUTH_CLIENTS) {
        await db.query(
          `DELETE FROM oauth_clients
            WHERE client_id IN (
              SELECT c.client_id FROM oauth_clients c
               WHERE c.last_used_at < now() - interval '1 hour'
                 AND NOT EXISTS (SELECT 1 FROM oauth_codes oc WHERE oc.client_id = c.client_id AND oc.expires_at > now())
               ORDER BY c.last_used_at ASC
               LIMIT 10
            )`
        )
        const { rows: [after] } = await db.query<{ total: number }>('SELECT count(*)::int AS total FROM oauth_clients')
        if ((after?.total ?? 0) >= MAX_OAUTH_CLIENTS) return null
      }
      const id = 'twg_' + randomBytes(16).toString('base64url')
      await db.query(
        'INSERT INTO oauth_clients(client_id, client_name, redirect_uris) VALUES ($1, $2, $3)',
        [id, parsed.client_name, parsed.redirect_uris]
      )
      return id
    })
    if (!clientId) {
      res.status(503).json({ error: 'client_registry_full' })
      return
    }
    res.status(201).json({
      client_id: clientId,
      client_name: parsed.client_name,
      redirect_uris: parsed.redirect_uris,
      token_endpoint_auth_method: 'none',
    })
  })

  app.get('/oauth/authorize', limit(40), async (req, res) => {
    const parsed = authorizeQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      setConsentCsp(res)
      res.status(400).send(consentHtml('<h1>Invalid request</h1><p>Check client_id, redirect_uri, response_type=code, and S256 code_challenge.</p>'))
      return
    }
    const q = parsed.data
    const { rows: [client] } = await pool.query<{ client_id: string; client_name: string; redirect_uris: string[] }>(
      'SELECT client_id, client_name, redirect_uris FROM oauth_clients WHERE client_id = $1',
      [q.client_id]
    )
    if (!client || !client.redirect_uris.includes(q.redirect_uri)) {
      setConsentCsp(res)
      res.status(400).send(consentHtml('<h1>Unknown client or redirect URI</h1><p>Register this client before starting authorization.</p>'))
      return
    }
    const session = parseCookie(req.headers.cookie ?? '').twiggy_session
    let userId: string
    try {
      const actor = await authenticate(session, ['web'])
      userId = actor.user_id
    } catch {
      setConsentCsp(res)
      res.status(401).send(
        consentHtml(
          `<h1>Sign in required</h1><p>Sign in to Twiggy Genie first, then retry authorizing <strong>${escapeHtml(client.client_name)}</strong>.</p><div class="row"><a class="btn primary" href="/">Open Twiggy Genie</a></div>`
        )
      )
      return
    }
    const profile = await getProfile(userId)
    const scope = normalizeScope(q.scope)
    if (!scope) {
      setConsentCsp(res)
      res.status(400).send(consentHtml('<h1>Invalid scope</h1><p>Supported scopes are <code>mcp:read</code> and <code>mcp:order</code>.</p>'))
      return
    }
    const redirectOrigin = new URL(q.redirect_uri).origin
    const csrf = signCsrf(tokenDigest(session!), q.client_id, q.redirect_uri, q.code_challenge, scope, q.state ?? '')
    setConsentCsp(res, redirectOrigin)
    res.set('Content-Type', 'text/html; charset=utf-8').send(
      consentHtml(`
        <h1>Connect ${escapeHtml(client.client_name)}</h1>
        <p>This MCP assistant requests access to browse menus, manage your cart, and place orders using your server-enforced profile guardrails.</p>
        <div class="box">
          <strong>Redirect target:</strong> ${escapeHtml(redirectOrigin)}<br/>
          <strong>Protected profile (${escapeHtml(String(profile.city))})</strong><br/>
          Diet: ${escapeHtml(String(profile.diet))} · Budget: ₹${escapeHtml(String(profile.budget))}<br/>
          Allergens: ${escapeHtml((profile.allergens as string[]).join(', ') || 'None listed')}<br/>
          Scopes: ${escapeHtml(scope)}
        </div>
        <p>Orders above ₹2,000 still require two confirmations. You can revoke access anytime from Assistants → Disconnect all assistants.</p>
        <form method="POST" action="/oauth/authorize">
          <input type="hidden" name="csrf" value="${escapeHtml(csrf)}" />
          <input type="hidden" name="client_id" value="${escapeHtml(q.client_id)}" />
          <input type="hidden" name="redirect_uri" value="${escapeHtml(q.redirect_uri)}" />
          <input type="hidden" name="code_challenge" value="${escapeHtml(q.code_challenge)}" />
          <input type="hidden" name="scope" value="${escapeHtml(scope)}" />
          <input type="hidden" name="state" value="${escapeHtml(q.state ?? '')}" />
          <div class="row">
            <button type="submit" name="decision" value="deny" class="secondary">Deny</button>
            <button type="submit" name="decision" value="approve" class="primary">Approve access</button>
          </div>
        </form>
      `)
    )
  })

  app.post('/oauth/authorize', limit(30), express.urlencoded({ extended: false, limit: '8kb' }), async (req, res) => {
    const body = z.object({
      csrf: z.string().min(10).max(120),
      client_id: z.string().trim().min(8).max(80),
      redirect_uri: z.string().trim().min(8).max(300),
      code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/),
      scope: z.string().max(120).optional(),
      state: z.string().max(200).optional(),
      decision: z.enum(['approve', 'deny']),
    }).safeParse(req.body)
    if (!body.success) {
      res.status(400).json({ error: 'invalid_request' })
      return
    }
    const f = body.data
    const scope = normalizeScope(f.scope)
    if (!scope) {
      res.status(400).json({ error: 'invalid_scope' })
      return
    }
    const session = parseCookie(req.headers.cookie ?? '').twiggy_session
    const actor = await authenticate(session, ['web'])
    if (!verifyCsrf(f.csrf, tokenDigest(session!), f.client_id, f.redirect_uri, f.code_challenge, scope, f.state ?? '')) {
      res.status(403).json({ error: 'invalid_csrf' })
      return
    }
    const { rows: [client] } = await pool.query<{ redirect_uris: string[] }>(
      'SELECT redirect_uris FROM oauth_clients WHERE client_id = $1',
      [f.client_id]
    )
    if (!client || !client.redirect_uris.includes(f.redirect_uri)) {
      res.status(400).json({ error: 'invalid_redirect_uri' })
      return
    }
    const target = new URL(f.redirect_uri)
    if (f.state) target.searchParams.set('state', f.state)
    if (f.decision === 'deny') {
      target.searchParams.set('error', 'access_denied')
      res.redirect(302, target.toString())
      return
    }
    const code = randomBytes(32).toString('base64url')
    await pool.query(
      `INSERT INTO oauth_codes(code_hash, user_id, parent_session_hash, client_id, redirect_uri, code_challenge, scope, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp() + interval '5 minutes')`,
      [tokenDigest(code), actor.user_id, tokenDigest(session!), f.client_id, f.redirect_uri, f.code_challenge, scope]
    )
    target.searchParams.set('code', code)
    res.redirect(302, target.toString())
  })

  app.post('/oauth/token', (req, res, next) => {
    if (applyOAuthCors(req, res, 'POST, OPTIONS')) return
    next()
  }, limit(30), express.urlencoded({ extended: false, limit: '8kb' }), async (req, res) => {
    const parsed = tokenBodySchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'invalid_request' })
      return
    }
    const input = parsed.data
    const computedChallenge = createHash('sha256').update(input.code_verifier).digest('base64url')
    const grant = await tx(async db => {
      const { rows: [row] } = await db.query<{
        user_id: string
        parent_session_hash: string
        client_id: string
        redirect_uri: string
        code_challenge: string
        scope: string
      }>(
        `UPDATE oauth_codes
            SET used_at = clock_timestamp()
          WHERE code_hash = $1
            AND client_id = $2
            AND redirect_uri = $3
            AND used_at IS NULL
            AND expires_at > clock_timestamp()
          RETURNING user_id, parent_session_hash, client_id, redirect_uri, code_challenge, scope`,
        [tokenDigest(input.code), input.client_id, input.redirect_uri]
      )
      if (!row) return null
      const a = Buffer.from(computedChallenge)
      const b = Buffer.from(row.code_challenge)
      if (a.length !== b.length || !timingSafeEqual(a, b)) return null
      return row
    })
    if (!grant) {
      res.status(400).json({ error: 'invalid_grant' })
      return
    }
    await pool.query('UPDATE oauth_clients SET last_used_at = clock_timestamp() WHERE client_id = $1', [grant.client_id]).catch(() => undefined)
    let accessToken: string
    try {
      accessToken = await issueWithParentHash(grant.user_id, 'assistant', grant.parent_session_hash, grant.scope)
    } catch (err) {
      if (err instanceof Fault && err.status === 403) {
        res.status(400).json({ error: 'invalid_grant' })
        return
      }
      throw err
    }
    res.set('Cache-Control', 'no-store').json({
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: 3600,
      scope: grant.scope,
    })
  })
}
