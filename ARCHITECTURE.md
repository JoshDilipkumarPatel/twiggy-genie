# Twiggy Genie — Architecture and Implementation

> **Live interactive diagram:** [Open interactive architecture diagram](https://joshdilipkumarpatel.github.io/twiggy-genie/architecture.html) | [All diagrams](https://joshdilipkumarpatel.github.io/twiggy-genie/)

The official catalog, browser, proxy and MCP flows have been exercised locally and the public [Vercel application](https://twiggy-genie-josh.vercel.app) passed live HTTPS readiness, authenticated MCP and browser smoke tests, including an incognito guest contributing to the host cart. The local Qwen and historical NVIDIA benchmarks used real inference separately; the public release runs the offline planner. Other hosted provider checks use mock responses. See [deployment evidence](docs/VERCEL_DEPLOYMENT.md).

## 1. Objective and Priorities
Twiggy Genie is a simulated food-ordering platform built on one shared commerce and policy authority powering both an authenticated remote MCP server (`/mcp`) and Twiggy's own web chat agent (Genie). Safety, tenant isolation, and deterministic checkout authorization live in server code, never in prompts or client state. No real payments, credit cards, or restaurant deliveries are enabled.

## 2. Implemented Technology Stack
- **Backend & Web:** TypeScript end-to-end on Node.js 24+, Express 5 serving REST Commerce, Account, Preference, Vision & Observability APIs (`/api/auth/demo`, `/api/restaurants`, `/api/restaurants/:id/menu`, `/api/cart`, `/api/cart/edit`, `/api/orders`, `/api/orders/preview`, `/api/orders/:id`, `/api/orders/:id/cancel`, `/api/context`, `/api/preferences`, `/api/vision/craving`, `/api/group/*`, `/api/assistants/*`, `/api/observability`), Prometheus telemetry (`GET /metrics`), OAuth 2.1 + S256 PKCE endpoints (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, `/oauth/register`, `/oauth/authorize`, `/oauth/token`), Streamable HTTP MCP (`/mcp`), NDJSON streaming chat (`/api/chat`), and authenticated SSE streams (`/api/orders/events`, `/api/group/events`), plus a React 19 + Vite 8 frontend with self-hosted `Manrope` WOFF2 (`web/` -> `dist/`).
- **MCP Transport:** Official `@modelcontextprotocol/sdk` (`StreamableHTTPServerTransport` in stateless JSON-response mode) with Zod 4 strict schemas for all 8 required tools, protocol negotiation (`2025-11-25` and `2025-03-26`), RFC 9728 `WWW-Authenticate` discovery headers, safe read-only MCP Resources (`twiggy://profile/limits`, `twiggy://cart/current`, `twiggy://orders/active`), and MCP Prompts (`order-within-budget`, `safe-meal-discovery`).
- **Database & Realtime Bus:** PostgreSQL 16 locally in isolated Docker containers, TLS-verified Neon PostgreSQL in the public deployment, with 18 migration files numbered through `019` (`019_demo_expiry.sql` for automatic 24-hour quick-start demo expiry) and a hybrid **PostgreSQL `LISTEN/NOTIFY`** realtime bus (`src/realtime.ts`, channel `twiggy_events`, `INSTANCE_ID` self-echo skip, automatic reconnect, local fallback) fanning out order lifecycle and group-cart SSE events on persistent hosts. Vercel uses `TWIGGY_ON_DEMAND=1`: bounded 30-second SSE connections reconcile PostgreSQL snapshots every 3 seconds, with no resident LISTEN connection.
- **Agent layer** — `offline` runs the deterministic rules. `nvidia-hybrid` (also selected by the legacy `nvidia-chat` name) calls Nemotron for preference interpretation, ranking eligible dishes and list extraction. The `nvidia` and `local-tools` modes choose from server-generated options. `local-ranker` ranks candidates. Optional free-form providers support read-only browsing. Chat streams NDJSON. Order events use SSE.
- **Observability & CI:** `src/metrics.ts` tracks per-tool p50/p95 latency ring buffers, guardrail block counters, per-user LLM token/cache hit totals, and active SSE gauges, exposed via `GET /metrics` and owner-scoped `GET /api/observability` (rendered in the **Safety & MCP Inspector** modal). `.github/workflows/ci.yml` runs typecheck, build, and synthetic tests against Docker Postgres on Node 24.
- **Context & Bonus Features:** Cached weather + IST time-of-day context service (`src/genie/context.ts`, `GET /api/context` via Open-Meteo with deterministic offline fallback), G2 delivered-history preference memory (`usual(userId, restaurantQuery?)`), inline G3 SSE order stage notices, Hinglish command/reply templates, group ordering with `GET /api/group/status`, and hands-free browser voice chat with natural/Hinglish approval cues.
- **Auth & Sessions:** OWASP-sized `scrypt` (`N=32768, r=8, p=1`, backwards-compatible with legacy `N=131072` hashes), per-email failure throttling + per-IP rate limiting (with `TRUST_PROXY` support), HttpOnly SameSite=Lax session cookies, CSRF origin + `X-Twiggy-Request` verification, and hashed 256-bit opaque bearer tokens with `parent_hash` cascading revocation.

## 3. System Architecture

![Twiggy Genie Architecture](docs/architecture.svg)

*Source-backed architecture diagram generated with Archify ([SVG](docs/architecture.svg) · [Interactive Viewer](https://joshdilipkumarpatel.github.io/twiggy-genie/architecture.html) · [Offline HTML](docs/diagrams/architecture.html)). React 19 web traffic enters through the Express 5 gateway (`HTTPS + Cookie / NDJSON`), while both the Genie Guarded Agent (`flow`, `browse`, `cart-actions`, scoped internal genie bearer token) and external MCP clients (`Claude`, `Cursor`, `MCP Inspector`, and `POST /api/eval/token`) pass through the exact same stateless `/mcp` and `Commerce & Policy` authority. Optional AI & Weather APIs stay read-only and quota-capped; order lifecycle updates and group-cart changes push back over SSE. This generated diagram shows the persistent-host reference; Vercel uses on-demand database snapshots rather than a standing PostgreSQL LISTEN connection.*

### Production System Design & Runtime Boundaries

![Twiggy Genie Production System Design](docs/system-design.svg)

*Source-backed production system design diagram generated with Archify ([SVG](docs/system-design.svg) · [Interactive Viewer](https://joshdilipkumarpatel.github.io/twiggy-genie/system-design.html) · [Offline HTML](docs/diagrams/system-design.html)). See [SYSTEM_DESIGN.md](SYSTEM_DESIGN.md) for full request lifecycles, lock hierarchy, failure modes, and the horizontal scaling roadmap.*

<details>
<summary>Mermaid source diagram</summary>

```mermaid
flowchart LR
  B[React / Vite web app] -->|HttpOnly session + CSRF| API[Express /api]
  B <-->|NDJSON chat / SSE orders| API
  X[External MCP client / Inspector] -->|Bearer token| M[Stateless MCP /mcp]
  J[Eval harness] --> E[POST /api/eval/token]
  E --> DB[(PostgreSQL)]
  API --> G[Genie guarded flow]
  G --> P[LLM tool-calling loop or offline rules-v1]
  P -->|Validated suggestions| G
  G -->|Scoped internal genie bearer| M
  M --> C[Shared commerce + policy engine]
  API -->|Cart edits & order reads| C
  C --> DB
  S[Order lifecycle simulator] --> DB
  S -->|LISTEN/NOTIFY or on-demand DB snapshots| R[Realtime updates]
  R -->|Owner-scoped SSE| API
  O[OAuth 2.1 + PKCE] --> DB
  X -.->|RFC 9728 discovery + S256| O
  API --> OBS[Metrics /metrics & Inspector]
```

</details>
- Genie calls the exact same `/mcp` boundary as external clients using a short-lived `genie`-scoped bearer token tied via `parent_hash` to the user's web session.
- Genie reserves `place_order` and `cancel_order` for the authenticated approval handler. In the free-form browsing route the application allows only search, menu, cart reads and tracking. Constrained selectors may choose a server-validated edit or preview. The MCP client permits up to 20 calls per turn, including the edit and review after up to eight exact and eight fallback searches.
- `preview_order` redacts `confirmation_id` and `high_value_confirmation_id` before returning tool output to the LLM; raw confirmation tokens stay encrypted in server-side AES-256-GCM state bound to `(userId, session)` via HKDF.

## 4. Data Model and Locking
- **Identity (`migrations/001_identity_and_catalog.sql`, `004_genie_scope.sql`, `008_assistant_grants.sql`, `015_credential_scope.sql`, `019_demo_expiry.sql`):** `users` (including `demo_expires_at` for 24-hour expiring quick-start demo accounts), `profiles` (with `policy_version`, `budget_paise`, `diet`, canonical `allergens`, `city`, `address`, coordinates, `remember`), and `credentials` (hashed tokens, `audience` in `web | mcp | genie | assistant`, `scope` in `mcp:read | mcp:order | mcp:read mcp:order`, `parent_hash`, `expires_at`, `revoked_at`).
- **Catalog (`001`, `006_official_metadata.sql`):** `restaurants`, `dishes`, `fixture_version` (origin + SHA-256 archive digest). Raw restaurant descriptions are stored only for audit and are never projected by commerce/MCP queries.
- **Commerce & Split Deliveries (`002_commerce.sql`, `007_request_keys_created_at.sql`, `010_deliveries.sql`):** `carts`, `cart_items` (multi-restaurant split deliveries keeping dish-to-kitchen integrity), `request_keys` (with `created_at` and 24-hour purge in `cleanup()`), `previews`, `orders` (`UNIQUE (user_id, confirmation_hash, restaurant_id)` for atomic split-cart idempotency), `order_items`, `order_events`.
- **Chat (`005_chat.sql`):** `genie_chats` holding recent messages (including optional `cards`, `shield`, and `actions` quick-reply chips), AES-256-GCM sealed pending review / suggestion state (with 10-minute suggestion TTL and `policy_version` invalidation), and `last_order`.
- **Group Links, Attribution & Preferences (`009_group_links.sql`, `011_product_features.sql`):** `group_links` (hashed 256-bit invite tokens with automatic `end_cart_share` trigger on cart reset), `group_contributions` (tracking who added each line for itemized bill splits summing to `cart.total_paise`), and `user_preferences` (household presets, saved addresses, COD/UPI payment choice, taste notes).
- **OAuth 2.1 + PKCE (`012_oauth_pkce.sql`):** `oauth_clients` (strict https/loopback DCR registrations) and `oauth_codes` (single-use atomic S256 PKCE codes bound to user/session/redirect URI, issuing scoped `assistant` tokens that cascade-revoke on logout).
- **Meals, Kitchen Notes & Delivery Feedback (`013_meals.sql`, `014_delivery_photos.sql`):** `meal_settings` (versioned taste profile, weekly/monthly budgets, saved recurring plans), `meal_feedback` (stars, portion sizing, delivery issue reports, fee credits), `kitchen_note` columns on `carts` and `orders`, and `delivery_photos` (capped ≤ 28 KB owner-removable private thumbnails).
- **Read-Only vs. Mutating Locking:**
  - Read-only tools (`search_restaurants`, `get_menu`, `view_cart`, `track_order`) use lock-free read queries (`readContext`, `quoteReadOnly`, `trackOrderReadOnly`) and batched order reads (`listUserOrders`), avoiding `FOR UPDATE` contention and lazy cart inserts.
  - Mutating and commit tools (`add_to_cart`, `preview_order`, `place_order`, `cancel_order`, `resetCart`) run inside `READ COMMITTED` transactions acquiring locks in canonical order: `profiles -> carts -> previews -> orders`, with `FOR SHARE OF r, d` on catalog rows during cart/checkout quoting.

## 5. Commerce, Policy & Ephemeral Cart Caps
- **Shared Constants (`src/policy-constants.ts`):** Centralizes `DELIVERY_FEE_PAISE` (`2_000` = ₹20), `HIGH_VALUE_THRESHOLD_PAISE` (`200_000` = ₹2,000), and all 11 canonical allergen `{ code, label }` definitions shared between backend validation (`src/policy.ts`) and React UI (`web/account.tsx`, `web/cart.tsx`), ensuring lossless round-trip profile saves (including `'dairy'` -> `'milk'`).
- **Immutable Profile Policy vs. Ephemeral Cart Caps:**
  - **Immutable profile invariants** (`profile.diet`, `profile.allergens`, `profile.budget_paise`, `profile.city`) are enforced server-side on every discovery, cart edit, preview, and placement call and can never be loosened by any model or tool argument. Missing allergen metadata fails closed (`ALLERGEN_UNKNOWN`).
  - **Ephemeral cart-level request caps** (`carts.max_total_paise`, `max_eta_minutes`, `diet`, `exclude_allergens`) narrow a working cart during a flow (e.g., `"under ₹300"`), persist across `add`/`swap` edits on that cart, and are cleared on `add_to_cart({ operation: 'clear' })`, first-party cart reset, or committed order. Quantity edits preserve all limits and roll back if the new total is too high.
- **Discovery & Search:** SQL filters by `city`, `is_open`, `available`, and coarse price cap; in-memory `discover()` applies tokenized matching (all tokens matching dish+cuisine metadata OR all tokens matching `restaurant_name`, preventing cross-field false positives like matching a dish word against an unrelated restaurant name), computes `ETA = prep_time_minutes + ceil(Haversine_km * 60 / 24)`, and ranks deterministically by ETA, rating, all-in total, and `dish_id`.

### Separate deliveries

Migration 010 preserves cart ownership and the dish-to-restaurant foreign key. For multiple kitchens, the primary restaurant fields identify the first delivery in ID order and `deliveries` maps each kitchen to its dish IDs. Each delivery has its own maximum item ETA and a ₹20 fee. All fees count against the combined budget and high-value threshold. The service revalidates the quote under locks before inserting the order, items and initial event for each kitchen in one transaction. Any failed check rolls back the entire checkout. Each resulting ID has its own simulator and cancellation window.

## 6. MCP Contract (`/mcp` and `/api/eval/token`)
- `POST /api/eval/token`: Creates a fresh isolated `eval` user (explicit `budget` is strictly enforced; omitted/`null` `budget` defaults to `₹100,000` so unbudgeted multi-item or >₹2,000 tests are not blocked; `allergens` defaults to `[]`; accepts case-insensitive diet aliases including `egg`/`non_veg`/`non-vegetarian` and underscore allergen aliases) and returns `{ token }` usable as `Authorization: Bearer <token>` at `/mcp` (1-hour TTL, no web member access).
- Members can mint an external `assistant` grant at `POST /api/assistants/token`. Its parent web session must still be live for the same owner. Logout cascades revocation. `POST /api/assistants/disconnect` revokes all assistant grants for that member. Web cookies and assistant tokens cannot substitute for each other.
- Exact 8 tools: `search_restaurants` (supports `veg: boolean`, `spice`/`spice_level`, `max_eta`/`max_eta_minutes`, `max_price`/`max_price_inr`, and `sort_by: 'price' | 'rating' | 'eta'` sorting restaurants while keeping dish matches above name-only matches), `get_menu` (returns `OUTSIDE_CITY` for valid cross-city IDs), `add_to_cart` (supports atomic batch `items` with `expected_cart_version`, split-cart safe `swap`, and ephemeral cap reset on emptying via `remove` or `clear`), `view_cart` (includes `active_diet` and `active_allergens`), `preview_order` (accepts boolean `acknowledge_high_value`), `place_order`, `track_order` (DB-clock due check), `cancel_order`.
- Structured MCP error payloads return `{ code, recovery, details? }` with invalid field paths on `INVALID_ARGUMENTS` and actionable recovery text without leaking tokens or PII. Wheat allergies fail closed against official `gluten`-tagged dishes.

## 7. Checkout State Machine & Consent
```mermaid
stateDiagram-v2
  [*] --> Cart
  Cart --> Preview: validated snapshot
  Preview --> Cart: edit / expired / policy change
  Preview --> AwaitingConsent: show exact cart total and ETA
  AwaitingConsent --> Cart: decline / edit
  AwaitingConsent --> ExtraConsent: total > ₹2,000
  ExtraConsent --> Cart: decline
  AwaitingConsent --> Placed: valid user confirm + server revalidation
  ExtraConsent --> Placed: distinct second confirm + server revalidation
  Placed --> Accepted
  Accepted --> Preparing
  Preparing --> OutForDelivery
  OutForDelivery --> Delivered
  Placed --> Cancelled
  Accepted --> Cancelled
```
- Previews bind `(user_id, channel, cart_version, policy_version, snapshot_hash, total_paise, expires_at)`. `place_order` revalidates under row locks using the DB clock, inserts one order per kitchen via `UNIQUE (user_id, confirmation_hash, restaurant_id)`, and returns the original IDs on retries within the five-minute window. Expired retries fail with `CONFIRMATION_EXPIRED`. A typed cancellation cannot authorize a purchase, and a typed purchase cannot authorize a cancellation.
- Above ₹2,000 (`HIGH_VALUE_THRESHOLD_PAISE`), Genie requires two distinct authenticated user confirmation events (`kind: 'place'` -> `kind: 'second'`); external MCP clients must call `preview_order` with `acknowledge_confirmation_id` and `acknowledge_high_value: true` to obtain a distinct `high_value_confirmation_id`.
- Order simulation advances due orders via `FOR UPDATE SKIP LOCKED` with monotonic `UNIQUE (order_id, status)` events, pushes immediately over an in-process event bus to `/api/orders/events` SSE clients (with 15s heartbeat events and immediate close on session revocation), and catches up lazily if delayed.

## 8. Genie Agent & Web UX

### Unavailable orders and alternatives

In the default planner, a failed match with an empty cart starts a ten-minute recovery window. The server seals the parsed request and cart version alongside any suggestions, using the existing session key. A profile or cart change invalidates the choices. A decline or “start over” clears them. A refinement refreshes the window and carries forward quantity, the stricter diet, budget, delivery limit and combined exclusions.

Genie first looks for the requested dish or exact numbered branch. After a miss, it sends a second read-only `search_restaurants` call. The optional `diagnose` field describes the original target, quantity and total limit. The outer query searches for alternatives. The server examines all city rows before pagination to distinguish missing restaurants, missing dishes, closures, dietary exclusions, other filters and price limits. Restaurant descriptions stay outside the query.

The lowest price uses open, available dishes that pass the diet, allergen, ETA, spice and rating checks. If none match the target, the estimate covers the city and is labeled accordingly. For unit price P, quantity Q, fee F and cap C, the minimum total is `P × Q + F`. The affordable quantity is `floor((C − F) / P)`, bounded to 0–20. Only the aggregate estimate can exceed the budget. The result list still requires the entire quantity to fit the cap. “Cheaper” sorts by price before the per-restaurant result limit and breaks ties by ETA.

An alternative can share the main ingredient, a restaurant name word or an exact branch number. Genie lists one choice per similar restaurant. A missing dessert category can trigger an explicitly labeled offer of other dishes. A refinement can tighten the request budget. Raising a saved cap requires a new request or profile edit. Explicit selection triggers a fresh menu check, a versioned cart edit and a new preview. Saying “yes” to a list cannot place an order.

The optional `local-ranker` uses the same path with a CPU model choosing one position among up to five eligible dishes in the best meal tier. Explicit sorting takes priority. A grammar limits the response to a valid digit. The inference queue clears history between calls, and the model receives no checkout tools or confirmation tokens. Hosted tool loops follow the separate provider path.

- **Discovery vs. Ordering:** Suggestion prompts (`"Suggest a vegetarian dinner under ₹400"`, `"Show me Jain options"`, `"Suggest idli from Chaat Hub 1"`) execute read-only MCP calls only, never mutate empty or pre-existing carts, and store sealed 10-minute suggestions for explicit follow-up selection (`"add option 1"` -> live `get_menu` + `add_to_cart` + `preview_order`).
- **Multi-Turn & Streaming:** Supports quantity edits (`"make it two"`), swaps (`"yes, but swap the dosa for something less spicy"` with multi-item budget validation), removals (`"remove the dosa"`), meal-course ranking (preferring substantial mains over snacks/plain side rice for dinner/lunch), incremental NDJSON text streaming + live tool traces, and local error isolation + cart resync on `CART_CHANGED`.

### Runtime and module boundaries

[The HTTP server](src/server.ts) mounts the evaluation identity endpoint, MCP, authenticated account routes, commerce, group, preferences, meals and Genie routers. Image uploads authenticate and pass browser origin and CSRF checks before the 4 MB parser. Other JSON requests use 32 KB. The browser uses HttpOnly SameSite=Lax cookies for OAuth navigation. The commerce layer has no Express, authentication or Genie imports. [Event and metrics hooks](src/hooks.ts) are bound at startup. The [boundary check](scripts/check-boundaries.ts) checks static dependency cycles and direct route dependencies in CI.

[Genie](src/genie/flow.ts) coordinates the turn, delegating to dedicated modules for [browsing and recommendations](src/genie/browse.ts), [cart and swap actions](src/genie/cart-actions.ts), [parsing](src/genie/parser.ts), [prompt checks](src/genie/shield.ts), [providers](src/genie/providers.ts), [suggestions](src/genie/suggestions.ts), [approval](src/genie/approval.ts) and [formatting](src/genie/replies.ts). Weather and vision use the same bounded HTTP response reader. Browser-safe language functions live under `src/shared`. On the frontend, the Meals workspace is split across `web/meals.tsx`, `web/meals-plan.tsx`, `web/meals-discover.tsx`, `web/meals-help.tsx`, `web/meals-insights.tsx`, and `web/meals-shared.ts`.

Migration 018 separates web API, Genie and external MCP previews, and migration 019 adds 24-hour expiry for quick-start demo accounts (`POST /api/auth/demo`). The stored snapshot includes the simulated payment method. Changing payment invalidates the approval. Above ₹2,000, every channel must obtain and present the second token. Genie acknowledges the quote only after a second user response. Kitchen notes update through the versioned cart service. The simulator and late-delivery credit calculation share one schedule. Reorders require versioned agreement to another delivery fee. Guest adds outside group policy return a general error.

The connection budget is the commerce pool plus a separate bounded session-lock pool (`chatLocks`) and one listener. Direct cart edit, reset, and reorder routes bypass `chatLocks` and rely directly on PostgreSQL row locks so slow chat turns never stall UI cart edits. The chat limit is capped below the commerce pool size. With 8 commerce connections and 6 concurrent chats, allow at least 15 application connections plus migration and administration headroom per running instance. Transaction pooling requires a session-capable `DATABASE_DIRECT_URL` for advisory locks, migrations and LISTEN. Deploy one application replica. Login throttling, IP limits, stream caps, caches, local inference queues and metrics are process-local. Scaling out requires shared abuse controls and aggregated monitoring.

### Spelling and related dishes

For a free-text search with no exact hit, [the spelling matcher](src/dish-search.ts) compares contiguous words inside one dish name. It compares common spelling variants, spacing and adjacent transpositions. Words with at least five letters can also match within two edits. Equal-scoring different corrections are discarded. The matcher sees eligible names only. Exact dish filters, allergy codes and branch numbers retain their meaning. Menu searches can return a correction. A restaurant spelling suggestion is separate from the requested kitchen. MCP surfaces the optional correction. Genie presents selectable suggestions tied to the original quantity and caps. Selection rechecks the menu before editing, and placement still requires a fresh preview.

[For you](web/similarity.ts) computes sparse, normalized content vectors in the browser and compares them with cosine similarity. A favourite or highly rated delivery has more weight than an ordinary delivery. Poor ratings and reports of missing or wrong dishes do not provide positive examples. Variants of the same dish do not count as new. Only the account's visible eligible menu can supply examples or recommendations. Memory off skips similarity. These are hand-designed features, so unfamiliar combinations without shared terms or food families may have no related picks.

At 3,000 menu rows a city-scoped scan avoids synchronizing another index with changing eligibility. PostgreSQL remains the source of truth for expiry timestamps, JSONB settings, transactional checkout, and order events. The simulator emits delivery stages and has no rider GPS ingestion.

### Local tool selection and mixed-language chat

With `GENIE_PROVIDER=local-tools`, Genie parses the request and supplies a grammar of eligible function calls to Qwen3-0.6B. The model can search, inspect a menu, select a grounded item, request a review or ask for clarification. After each step the server constructs the next choices from actual results. Profile constraints, quantities, caps and versions are server inputs. If the model fails or declines to request a review after an edit, the application requests one and counts the fallback. Approval and cancellation stay outside inference. The grammar never includes a checkout credential.

With `GENIE_PROVIDER=nvidia`, the same decision loop offers Nemotron native function schemas with enumerated arguments. The server accepts exactly one matching name and argument combination from the current choices. Calls use a fixed HTTPS endpoint, a timeout and PostgreSQL quotas per user and provider category. The other hosted providers use the separate general tool loop.

When a customer adds a dish without naming a restaurant, Genie first looks for an eligible match at a restaurant already in the cart. A different restaurant adds a delivery fee to the projected total. A specific restaurant request that cannot be filled prompts a choice before switching. Guests can filter eligible group choices by dish and restaurant. A cart edit invalidates the previous review.

Romanized Hindi commands use anchored patterns for quantity, selection and tracking. Consent checks the full original normalized utterance. Common replies use Hinglish templates. Unsupported forms and some recovery explanations remain English.

### Shared carts

The signed-in host creates a 30-minute link for a nonempty eligible cart. A random 256-bit invite travels in a URL fragment. The browser sends it in the body of same-origin requests to `/api/group/view` and `/api/group/add`. PostgreSQL stores its digest. Same-city signed-in guests can see item names, quantities, total and menu choices. Neither addresses nor confirmation IDs are returned. Group actions are web-only and preserve the eight-tool MCP contract.

The service locks the host, guest, and all existing contributors' profiles in strict ascending `user_id` order before locking the host cart and revalidating the invite. At checkout, `lockCart` re-locks every contributor profile in the same ascending order and `checkout.ts` binds every contributor's `policy_version` into the preview snapshot, so a post-preview allergy or diet change by any guest immediately invalidates the quote (`STALE_PREVIEW` / `ALLERGEN_CONFLICT`, 409) without exposing the guest's private exclusions on the host cart summary. A contribution uses the host cart version and the commerce engine. Each contributor's live diet, allergen exclusions, and total budget apply dynamically while their items remain in the cart (without persisting private guest exclusions onto the host's carts row) and release automatically if those items are removed, switched, or reset. Each edit invalidates earlier reviews. Only the owner can check out. New links replace older links. Reset, explicit kitchen replacement and checkout revoke access. Adding a new restaurant keeps the group active. Active host group views subscribe to `/api/group/events` SSE with a 22-second silent-stream watchdog and 4-second polling fallback. Persistent hosts use PostgreSQL LISTEN/NOTIFY; on Vercel a bounded stream reconciles database snapshots. The host refreshes when the server cart version advances even without a local guest notice, invalidating the old review. Guest invite modals poll `/api/group/view` every 4 seconds. This was verified with a separate incognito guest on the live deployment.

### Voice and group actions

The chat composer has one voice control. The voice panel uses browser speech recognition, a local Web Audio analyser and speech synthesis. Partial transcripts never call commerce tools. Voice chat sends final transcripts, stops recognition while speaking and checks the current pending ID and action-specific approval phrase. The same server consent checks apply to voice and typed orders. The signed-in workspace handles the group-link command directly. Its URL stays in the share dialog and never enters conversation history or provider messages.

## 9. Deployment & Operational Boundaries

- The stable [public deployment](https://twiggy-genie-josh.vercel.app) uses Vercel Container Runtime and Neon Free with `GENIE_PROVIDER=offline`, `TWIGGY_ON_DEMAND=1`, four commerce-pool and three advisory-lock-pool connections per process. On-demand mode skips the continuous simulator, cleanup interval, and LISTEN socket; due stages advance transactionally on order reads, expired records are reclaimed on scoped requests at most every five minutes per process, and SSE reconciles from the database. See [live deployment evidence](docs/VERCEL_DEPLOYMENT.md).

- `/health` measures liveness. `/ready` checks the configured catalogue origin, 120 restaurants, 3,000 dishes, every migration filename and key meal and order columns. Setup verifies migration digests and the actual seeded rows. Migrations 013–019 cover kitchen notes, meal settings, delivery feedback, photos, OAuth credential scopes, production hardening (indexes, `oauth_clients.last_used_at`, Postgres `hosted_quota`), per-item `customizations` JSONB, atomic `orders` payment snapshots (`payment_method`, `payment_status`, `paid_at`, `delivered_wall_at`), channel-scoped `web` previews with payment-method snapshot binding, and 24-hour expiring quick-start demo accounts (`demo_expires_at`).
- Test runs use dedicated Docker databases by default. A shell-provided `TWIGGY_TEST_DATABASE_URL` can target a separate database for one catalogue. The public demo skips private environment files and disables hosted model calls.
- If the browser receives no initial SSE snapshot in 3.5 seconds, loses the stream, or sees 22 seconds of silence, it polls orders every five seconds. An incoming snapshot restores push mode. History lengths prevent an older response from rolling back the timeline.
- The production container sets `TWIGGY_BIND_ALL=1` to listen on all interfaces behind a trusted proxy (`keepAliveTimeout=65s`, `headersTimeout=66s`, `requestTimeout=30s`). `GET`/`HEAD` on `/health` and `/ready` bypass the external `Host` allowlist for container/PaaS probes while `/api/*`, `/mcp`, and `/` stay strictly `PUBLIC_ORIGIN` bound. Ready-to-deploy configs are provided in `render.yaml`, `fly.toml`, and `Dockerfile` (`HEALTHCHECK`).
- Local development allows `127.0.0.1:<port>`, `localhost:<port>`, and `[::1]:<port>`. Local MCP Inspector origins (`localhost:6274`, `127.0.0.1:6274`) remain allowed unless `MCP_ALLOW_LOCAL_INSPECTOR=0`.
- Managed PostgreSQL `DATABASE_URL` supports standard query parameters (`sslmode=require|verify-full`, `sslrootcert`, `sslnegotiation`, `uselibpqcompat`, `target_session_attrs`, `pool_mode`, `channel_binding`, `options`, `pgbouncer`) while rejecting insecure SSL modes (`disable`, `allow`, `prefer`, `no-verify`) and enforcing verified TLS (`DATABASE_CA_CERT` / `PGSSLROOTCERT` supported; private internal `.internal`/`.flycast` and Render `dpg-*-a` hosts may opt out explicitly via `DATABASE_SSL_INTERNAL=off`).
- Unhandled server errors emit redacted JSON logs (`request_id`, `method`, `path`, `error_name`, `pg_code`, sanitized message/stack) while returning generic `{ error: 'SERVICE_ERROR', request_id }`.

## Spoken lists

Genie removes shared limits before separating quantities and dish names. A brief pause can split speech into several browser results. The voice panel waits 1.1 seconds after the last final result and discards unfinished transcripts. In NVIDIA mode the server asks for structured dish names and quantities and checks them against the transcript. The model cannot supply checkout credentials, prices or permissions. A local parser handles known spellings when inference is unavailable.

Genie checks each dish through MCP and compares eligible combinations of up to eight lines. It prefers fewer additional deliveries within the budget, then lower cost and shorter ETA. A single versioned cart edit rechecks the entire basket. On explicit orders Genie can add the eligible subset for review and reports skipped lines. Browsing a list leaves the cart unchanged. “Order these” rechecks the saved list with its original filters and cart version. A saved offer expires after ten minutes. A cart or profile change invalidates the offer. Spoken totals and delivery times come from the server quote.

## 10. Architectural Trade-offs

| Area | Chosen Approach | Alternative Considered | Rationale & Trade-off |
| --- | --- | --- | --- |
| **Agent Safety Boundary** | Hybrid server-controlled loop (`nvidia-hybrid` / `offline`): LLM interprets preferences, ranks eligible options, and parses spoken lists while server code owns allergens, diet, budget, quantities, and checkout tokens. | Unconstrained free-form LLM tool loop (`nvidia-chat`). | Unconstrained free-form calls scored only 14/40 strict (35%) and misread group budgets as unit prices. Server-bounded execution raises strict success to 34/40 (34/34 feasible) with 0 violations and 18/18 red-team passes, trading open-ended chit-chat freedom for deterministic safety. |
| **MCP Transport & Auth** | Stateless Streamable HTTP `/mcp` with 256-bit opaque DB-hashed bearer tokens (`parent_hash` cascading logout revocation) + OAuth 2.1 S256 PKCE. | Stateful SSE sessions or stateless JWTs. | Stateless HTTP avoids sticky load-balancer state and lets any MCP client reconnect cleanly. Opaque hashed tokens cost one indexed DB lookup per request, but enable instant revocation on logout or `Disconnect all assistants` (impossible with long-lived JWTs). |
| **Concurrency & Consistency** | `READ COMMITTED` transactions with canonical ascending lock order (`profiles → carts → previews → orders`), integer-paise arithmetic, and lock-free read-only discovery/tracking queries. | Eventual consistency or optimistic-only updates. | Reduces deadlock risk through canonical lock ordering and demonstrated one order under 10x parallel retries, at the cost of serializing concurrent writes to the same cart. |
| **Realtime & Simulation** | Persistent host: PostgreSQL LISTEN/NOTIFY and 1-second SKIP LOCKED simulator. Vercel: request-driven order progression plus 3-second DB snapshot SSE and client fallback. | External Redis/Kafka broker + separate worker fleet. | Avoids a separate broker or worker on the free deployment. Trade-off: bounded connections reconnect, cross-instance updates may take seconds, and process-local telemetry is not globally aggregated. Persistent-host notifications send compact user-scoped invalidations. |
| **Allergens & Untrusted Catalog Data** | Fail-closed `ALLERGEN_UNKNOWN` on `NULL` metadata, `wheat → gluten` canonical mapping, and stripping raw restaurant `description` columns from every SQL query. | Best-effort keyword scanning or passing descriptions to the LLM with prompt warnings. | Eliminates indirect prompt injections structurally (8/8 injected kitchens leak 0 bytes) and never gambles on missing allergen metadata, trading slightly lower recall on incomplete third-party rows for strict consumer safety. |
| **Bilingual Voice & Chat** | Browser Web Speech API (`en-IN` / `hi-IN`) + deterministic Devanagari transliteration (`src/shared/devanagari.ts`) + action-bound spoken confirmation phrases. | Paid server-side ASR/TTS audio streaming pipeline. | Zero per-minute speech API billing and sub-second voice interactivity in Chrome/Edge with no raw audio stored on the server. Trade-off: speech recognition accuracy depends on the client browser's speech engine rather than a custom Whisper model. |
