# Twiggy Genie — System Design

> **Live interactive diagram:** [Open interactive system design diagram](https://joshdilipkumarpatel.github.io/twiggy-genie/system-design.html) | [All diagrams](https://joshdilipkumarpatel.github.io/twiggy-genie/)
> Offline copy: [`docs/diagrams/system-design.html`](docs/diagrams/system-design.html).

![Twiggy Genie Production System Design](docs/system-design.svg)

This document explains **how Twiggy Genie was engineered**, including the persistent-container reference topology in the generated diagrams and the currently verified [Vercel/Neon deployment](https://twiggy-genie-josh.vercel.app). See [the on-demand deployment notes](docs/VERCEL_DEPLOYMENT.md) for the live runtime configuration. For module ownership, API endpoints, and trade-offs, see [ARCHITECTURE.md](ARCHITECTURE.md). For threat analysis, see [SECURITY.md](SECURITY.md).

---

## 1. Design Goals, Constraints & Non-Goals

- **One Authority, Three Clients:** Web REST routes, Twiggy's own Genie agent, and external MCP clients (`/mcp`) all execute through the exact same `src/commerce/` and `src/policy.ts` service boundary so guardrails never drift across channels.
- **Deterministic Safety in Code:** Allergens (`wheat → gluten`, fail-closed `ALLERGEN_UNKNOWN`), diet (`veg`, `jain`, `eggetarian`, `nonveg`), closed kitchens, delivery-fee-inclusive budgets (`₹20` per kitchen), and two-step `> ₹2,000` approvals live in server transactions — never in LLM prompts or client state.
- **Low-Ops Single-Container Deployment:** Runs the Node.js 24 container plus a PostgreSQL database (no Redis, Kafka or separate vector DB); the public Vercel Container Runtime uses on-demand instances and managed Neon.
- **Explicit Non-Goals:** No real payments, no real rider GPS ingestion, no cross-kitchen allergy certification, and no global guarantee for process-local throttles or metrics across replicas yet (see [Section 8](#8-scaling-roadmap-1-replica--n-replicas)).

---

## 2. High-Level Topology

![Twiggy Genie Architecture](docs/architecture.svg)

| Layer | Responsibility | Primary Files |
| --- | --- | --- |
| **Client** | React 19 + Vite 8 SPA (Chat, Browse, For you, Lunch Club, Meal planner, My food, Order help, Order history, Assistants, Inspector), EN/Hinglish/Hindi Web Speech voice panel | `web/main.tsx`, `web/voice.tsx`, `web/meals-*.tsx`, `web/browse.tsx`, `web/groups.tsx` |
| **Edge & Gateway** | Express 5 HTTP gateway, proxy trust parsing (`TRUST_PROXY`), Host/Origin/CSRF checks, Helmet CSP, per-IP rate limiting, `/health` & `/ready` probes, body size caps (`32 KB` JSON / `4 MB` vision) | `src/server.ts`, `src/app.ts`, `src/web-auth.ts` |
| **Identity & OAuth 2.1** | OWASP `scrypt` (`N=32768`), HttpOnly SameSite=Lax sessions, 24h expiring quick-start demo accounts (`POST /api/auth/demo`), RFC 9728 discovery + S256 PKCE DCR, hashed 256-bit bearer tokens with `parent_hash` cascading revocation | `src/accounts.ts`, `src/oauth.ts`, `src/web-auth.ts` |
| **Genie Agent** | Turn orchestrator (`flow.ts`), browsing/recommendations (`browse.ts`), cart/swap actions (`cart-actions.ts`), deterministic parser (`parser.ts`), prompt shield (`shield.ts`), HKDF + AES-256-GCM sealed pending state (`state.ts`), human approval gate (`approval.ts`), and bounded provider adapters | `src/genie/*.ts`, `src/shared/*.ts` |
| **MCP Boundary** | Stateless Streamable HTTP `/mcp` with official `@modelcontextprotocol/sdk`, Zod 4 schemas, 8 tools, 3 read-only resources, 2 prompts, RFC 9728 `WWW-Authenticate` headers | `src/mcp.ts`, `src/mcp-client.ts` |
| **Commerce & Policy** | Catalog discovery, Haversine ETA, spelling correction (`src/dish-search.ts`), versioned carts, split-kitchen deliveries, group invites, preview snapshots, idempotent checkout, 5-stage order lifecycle | `src/commerce/*.ts`, `src/policy.ts`, `src/policy-constants.ts` |
| **Storage & Realtime** | PostgreSQL (18 migration files, dual pools, canonical `FOR UPDATE` locking); persistent mode: LISTEN/NOTIFY, 1s simulator, 5m GC; Vercel on-demand: transactional order catch-up on reads, request-scoped cleanup and bounded SSE snapshots | `src/db.ts`, `src/realtime.ts`, `migrations/001`–`019`, `src/metrics.ts` |

---

## 3. End-to-End Request Lifecycles

### 3.1 Web Chat Turn (`POST /api/chat`, NDJSON stream)
```mermaid
sequenceDiagram
  actor User
  participant UI as React 19 UI
  participant GW as Express 5 Gateway
  participant Lock as chatLocks Pool (max 6)
  participant Genie as Genie Agent
  participant MCP as /mcp (genie bearer)
  participant DB as PostgreSQL 16

  User->>UI: "Order spicy veg under ₹300, no peanuts"
  UI->>GW: POST /api/chat (Cookie + X-Twiggy-Request)
  GW->>Lock: Acquire advisory lock (userId)
  GW->>Genie: Load AES-256-GCM sealed state + check shield
  Genie->>MCP: search_restaurants / get_menu (read-only)
  MCP->>DB: Lock-free SQL read (city, diet, allergens)
  Genie->>MCP: add_to_cart + preview_order (server-capped)
  MCP->>DB: FOR UPDATE profiles -> carts -> previews
  Genie-->>UI: NDJSON chunks (tool traces + redacted quote)
  Lock-->>GW: Release advisory lock
  Note over User,UI: Raw confirmation_id never leaves server
  User->>UI: "yes" (or "yes confirm again" if > ₹2,000)
  UI->>GW: POST /api/chat
  Genie->>MCP: place_order (decrypts sealed confirmation_id)
  MCP->>DB: Revalidate locks + atomic INSERT orders
  DB-->>UI: notification or on-demand snapshot -> SSE /api/orders/events
```

### 3.2 Direct Commerce Routes vs. Chat Concurrency
- **Chat turns** serialize per user via PostgreSQL session advisory locks on a **dedicated `chatLocks` pool** (capped at `6` connections, always below `PG_POOL_MAX`).
- **Direct cart edit, reset, and reorder routes** (`POST /api/cart/edit`, `POST /api/cart/reset`, `POST /api/orders/:orderId/reorder`) **bypass `chatLocks`** and rely directly on PostgreSQL row locks (`FOR UPDATE`) and `expected_cart_version`. This ensures a slow LLM turn never stalls UI button clicks.

### 3.3 High-Value (`> ₹2,000`) & Split-Kitchen Checkout State Machine
1. `preview_order` binds `(user_id, channel, cart_version, contributor policy_versions, address, payment_method, snapshot_hash, total_paise, expires_at)` with a **5-minute TTL**.
2. Channel isolation (`migration 018`): `web`, `genie`, and `mcp` preview tokens cannot be interchanged.
3. For totals **`> ₹2,000`** (`200_000` paise), a second distinct confirmation (`high_value_confirmation_id`) is required after explicit user acknowledgement.
4. `place_order` executes inside `READ COMMITTED` under row locks with `UNIQUE (user_id, confirmation_hash, restaurant_id)` so multi-kitchen split carts commit all deliveries atomically (or roll back completely) and 10x concurrent retries return the exact same order ID(s).

### 3.4 External MCP + OAuth 2.1 S256 PKCE
- Unauthenticated `/mcp` requests return `401` with RFC 9728 `WWW-Authenticate` pointing to `/.well-known/oauth-protected-resource/mcp`.
- External clients can either register via DCR (`/oauth/register`) + S256 PKCE (`/oauth/authorize` → `/oauth/token`), use a member-created assistant token (`POST /api/assistants/token`), or mint an isolated eval identity (`POST /api/eval/token`, 1h token / 2h user TTL).
- All tokens are stored as SHA-256 hashes with `parent_hash` linking back to the web session so logout or `Disconnect all assistants` revokes every child grant and closes active SSE streams immediately.

---

## 4. Database Design & Locking Hierarchy

### Schema Domains (Migrations `001`–`019`)
| Domain | Migrations | Key Tables & Guarantees |
| --- | --- | --- |
| **Identity & Grants** | `001`, `004`, `008`, `012`, `015`, `019` | `users` (`demo_expires_at`), `profiles` (`policy_version`, canonical `allergens`), `credentials` (`audience`, `scope`, `parent_hash`), `oauth_clients`, `oauth_codes` |
| **Catalog** | `001`, `006` | `restaurants` (raw `description` never queried by commerce/MCP), `dishes` (`price_paise`, `jain_friendly`, `allergens`), `fixture_version` |
| **Carts & Orders** | `002`, `007`, `010`, `017`, `018` | `carts` (versioned + ephemeral caps + `kitchen_note`), `cart_items` (`customizations` JSONB), `request_keys`, `previews` (`channel`, `payment_method`), `orders` (`UNIQUE (user_id, confirmation_hash, restaurant_id)`), `order_items`, `order_events` |
| **Chat & Sharing** | `005`, `009`, `011` | `genie_chats` (sealed pending state), `group_links` (hashed 256-bit invites, auto-revoke trigger), `group_contributions`, `user_preferences` |
| **Meals & Hardening** | `013`, `014`, `016` | `meal_settings`, `meal_feedback`, `delivery_photos` (≤ 28 KB private), `hosted_quota` (atomic PG call caps), performance indexes |

### Canonical Lock Order (Deadlock Risk Reduction)
Every mutating transaction acquires row locks strictly in this order:
```
1. profiles  (sorted ascending user_id across host, guest, and all contributors)
2. carts     (FOR UPDATE)
3. previews  (FOR UPDATE)
4. orders    (FOR UPDATE / FOR UPDATE SKIP LOCKED in simulator)
+ catalog rows: FOR SHARE OF r, d during quote/validation
```
Read-only catalog/cart tools use reads without explicit row locks; in on-demand mode, order tracking and order snapshots may first advance due simulator events transactionally. Canonical locking and replay protections are tested, not proof that no possible workload can ever deadlock.

---

## 5. Pool Isolation, Quotas & Backpressure

| Resource | Bound | Purpose |
| --- | --- | --- |
| **Commerce PG Pool** | `PG_POOL_MAX = 8` default; 4 on Vercel | Transactional REST, MCP, and read queries |
| **Chat Advisory-Lock Pool** | `GENIE_MAX_CONCURRENT_CHATS = 6` default; 3 on Vercel | Prevents slow LLM turns from starving commerce pool |
| **Realtime Listener** | 1 persistent connection; none on Vercel | `LISTEN twiggy_events` (uses `DATABASE_DIRECT_URL` if pooled) |
| **Connection Budget** | 15 persistent-host app connections; 7 per Vercel process | Reserve migration/admin headroom; autoscaled instances share database limits |
| **SSE Streams** | 3 per user per channel per process | 256 KB backpressure disconnect; 15s persistent heartbeat, 3s database snapshot checks and 30s stream deadline on Vercel; revalidate sessions |
| **AI & Vision Quota** | `hosted_quota` table (atomic PG TX) | Global + per-user caps separated by chat vs. vision; `4 MB` magic-byte-checked uploads |
| **Request Bodies** | `32 KB` JSON / `4 MB` vision | Auth + CSRF enforced **before** the `4 MB` parser |
| **Background Loops** | 1s simulator / 5m expiry GC on persistent host; none on Vercel | `SKIP LOCKED` order advancement + advisory-locked batched cleanup of expired eval/demo users, tokens, previews, `request_keys`, and 7-day `hosted_quota` |

---

## 6. Defense-in-Depth Guardrail Layers

1. **Network & Edge:** HTTPS proxy (`TRUST_PROXY`), strict `PUBLIC_ORIGIN` `Host` allowlist (probes `/health`, `/ready` exempted), Helmet CSP, per-IP rate limits.
2. **Auth & CSRF:** `scrypt` (`N=32768`), HttpOnly SameSite=Lax cookies, `Origin` + `X-Twiggy-Request` verification, `Cache-Control: no-store`.
3. **Input & Prompt Shield:** Zod 4 strict schemas, Cyrillic/Greek homoglyph & zero-width normalization in `src/genie/shield.ts`, JPEG/PNG/WebP magic-byte validation in `src/genie/vision.ts`.
4. **Structural Injection Elimination:** Raw restaurant `description` columns are excluded from every commerce/MCP SQL projection, so untrusted catalog text never reaches tool responses or LLM context (`8/8` injected kitchens leak `0` bytes).
5. **Server-Side Policy Authority:** Canonical allergen mapping (`src/policy-constants.ts`), fail-closed `ALLERGEN_UNKNOWN`, fish-name fallback, dynamic multi-contributor group policy checks, integer-paise math.
6. **Sealed Checkout Authority:** HKDF + AES-256-GCM confirmation encryption, channel scoping, 5-minute DB-clock expiry, two-step `> ₹2,000` approval.
7. **Redacted Observability:** Structured error logs strip Bearer tokens, cookies, passwords, JWTs, Postgres URIs, and provider keys. `GET /api/observability` is strictly owner-scoped.

---

## 7. Failure Modes & Recovery

| Failure | Behavior | Recovery Path |
| --- | --- | --- |
| **Hosted LLM / Weather timeout or 429/502/503/504** | Bounded retry (within quota), never leaks credentials | Deterministic offline fallback for weather & constrained ranking; clear error on exhausted quota |
| **SSE stream drops or stalls** | Client detects missing snapshot in `3.5s` or silence in `22s` | Automatic fallback to 5s order polling (4s group polling); push resumes automatically on reconnect |
| **Cart changed between preview and confirm** | Server returns `STALE_PREVIEW` / `CART_CHANGED` | Client resyncs cart state and requires a fresh review + explicit approval |
| **Guest changes diet/allergens post-preview** | Contributor `policy_version` mismatch invalidates quote | `409 STALE_PREVIEW` / `ALLERGEN_CONFLICT` without exposing guest's private exclusions |
| **Duplicate / concurrent `place_order` clicks** | `UNIQUE (user_id, confirmation_hash, restaurant_id)` | Returns the original receipt within the 5-minute window; expired retries fail with `CONFIRMATION_EXPIRED` |
| **DB lock contention / stalled transaction** | `lock_timeout = 5000ms`, `statement_timeout` | Clean rollback + generic `SERVICE_ERROR` with `request_id` |
| **Render internal Postgres without TLS** | Strict TLS by default | Explicit opt-in `DATABASE_SSL_INTERNAL=off` allowed only for private `.internal`/`.flycast`/`dpg-*-a` hostnames |

---

## 8. Scaling Roadmap (1 Replica → N Replicas)

The persistent-host configs deliberately target one replica. The hosted Vercel adaptation already handles cross-instance cart snapshots and transactional order advancement without resident jobs. Moving to sustained high-volume horizontal autoscaling still requires four targeted upgrades without changing the commerce/MCP contract:

1. **Shared Abuse & Session State:** Move login throttling, IP rate limits, and SSE connection counts from process memory to Redis.
2. **External Worker & Fan-out:** For sustained traffic, consider a dedicated worker or advisory-locked leaders for simulator/GC and a shared event broker; the free deployment currently uses on-demand PostgreSQL reconciliation.
3. **Pooled PostgreSQL + Read Replicas:** Route `search_restaurants` / `get_menu` to read replicas while keeping transactional mutations on the primary via PgBouncer transaction mode (retaining `DATABASE_DIRECT_URL` for migrations, advisory locks, and `LISTEN`).
4. **Aggregated Observability:** Scrape `GET /metrics` across replicas with `METRICS_TOKEN` into Prometheus/Grafana and ship structured JSON logs to centralized tracing.

---

## 9. How This Repository Was Built & Verified

1. **Research & Contract First ([docs/RESEARCH.md](docs/RESEARCH.md), [docs/DATA_CONTRACT.md](docs/DATA_CONTRACT.md)):** Audited MCP specs, OWASP agent security controls, and the 120-restaurant / 3,000-dish official catalog.
2. **Core Monolith & Guardrails:** Built PostgreSQL migrations `001`–`019`, integer-paise commerce core, stateless `/mcp`, and modular Genie/React layers verified by `scripts/check-boundaries.ts` (91 files, zero cycles).
3. **Evaluation & Adversarial Hardening:** Built reproducible 40-intent offline/hybrid/local-Qwen evals (`scripts/eval.ts`), 6 multi-turn recovery replays, 14 supplemental checks, 18-vector red-team suite (`scripts/redteam.ts`), proxy check, and live Playwright E2E scripts.
4. **Audit & Continuous Verification:** Fixed all 14 ponytail-audit findings and Phases 1–6 hardening checks, verified by `npm run verify` and GitHub Actions CI (`.github/workflows/ci.yml`).
5. **Public release:** Vercel/Neon official catalog seed, bounded realtime mode, incognito group-cart reconciliation, live MCP and Playwright smoke tests. See [verified deployment](docs/VERCEL_DEPLOYMENT.md).
