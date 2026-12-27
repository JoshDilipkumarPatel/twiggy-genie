# Engineering Decisions and Worklog

## Key Architectural Decisions
- **D01 — Single Commerce & Policy Authority:** REST, `/mcp`, and Genie all route through `src/commerce/` and `src/policy.ts`. Safety, pricing (integer paise), locking, and lifecycle rules live in server code, never prompts.
- **D02 — Stateless Streamable HTTP MCP:** Use the official `@modelcontextprotocol/sdk` (`StreamableHTTPServerTransport`), exact 8 required tool names, strict Zod input/output schemas, and `POST /api/eval/token` isolated eval identities.
- **D03 — Server-Bound Consent & High-Value Gate:** Previews are expiring, version-bound nonces hashed at rest. In Genie, `place_order` and `cancel_order` are withheld from the LLM and gated behind explicit authenticated user approvals (two distinct approvals above ₹2,000), sealed with HKDF + AES-256-GCM.
- **D04 — Honest, Reproducible Evaluation:** Run all 40 official intents end-to-end through Genie and `/mcp` on an isolated official test DB; separate narrow heuristics, automated semantic suitability, catalog feasibility, safety violations, and supplemental live guardrail checks; never mask failures or fabricate costs.
- **D05 — Local-First Isolation:** Separate Docker PostgreSQL containers for synthetic regression tests, official tests, and dev, plus TLS-verified `DATABASE_URL` support for cloud deployment. Keep official archive, secrets, logs, and screenshots out of Git.

## Milestones
### 2026-12-21 — Phase 0: Design & Threat Modeling
- Documented system architecture (`ARCHITECTURE.md`), threat model (`SECURITY.md`), data contract (`docs/DATA_CONTRACT.md`), and evaluation plan (`docs/EVAL_PLAN.md`).
- Audited MCP specification, OWASP agent security controls, and PostgreSQL transactional locking semantics (`docs/RESEARCH.md`).

### 2026-12-21 — Phase 1: Data Layer, Auth & Commerce Core
- Built deterministic synthetic regression fixtures (`fixtures/synthetic/`) and official v1 archive importer (`src/data/official.ts`) with strict JSON/CSV parity and SHA-256 digest verification (`c05d33d4d9099778d618b759b38c6c995690047e83b50cb12ba56ad35ce5c68f`).
- Implemented isolated PostgreSQL migrations (`migrations/001`–`006`), `scrypt` auth, session rotation, CSRF, canonical lock ordering (`profiles -> carts -> previews -> orders`), integer-paise arithmetic, 10x concurrent placement idempotency, and timestamp-based order lifecycle simulation.

### 2026-12-21 — Phase 2 & 3: Remote MCP Server, Genie & React Workspace
- Implemented stateless `/mcp` with official TypeScript SDK, `POST /api/eval/token`, origin/host validation, and protocol version negotiation (`2025-11-25` and `2025-03-26`).
- Implemented Genie chat server (`src/genie/`), NDJSON streaming chat, SSE live order tracking, and React 19 + Vite 8 workspace (`web/`).

### 2026-12-21 — Phase 4: UTF-8 Repair, M6 Evaluation & Discovery Separation
- Repaired UTF-8 mojibake across source, UI, and docs; added explicit `charset=utf-8` on NDJSON/SSE streams and automated UTF-8/mojibake tests (`tests/encoding.test.ts`).
- Built end-to-end 40-intent M6 evaluation (`scripts/eval.ts`, `scripts/eval-heuristics.ts`) separating narrow heuristics, automated semantic rubric, catalog feasibility audit, safety violations, and supplemental live guardrail checks.
- Fixed quantity-aware discovery for multi-unit budgets (`#8`, `#22`, `#36`), named-restaurant + dish selection, general meal-course ranking (`#14`, `#21`, `#23`, `#35` shifted from snacks/plain rice to mains), discovery-vs-order separation (`"Suggest..."` stays read-only with follow-up selection), and a React duplicate-reply render race in `web/main.tsx`.

### 2026-12-21 — Phase 5: P0–P2 Hardening, Streaming LLM Agent & Deployment Readiness
- **P0.1:** Fixed silent dairy (`milk`) allergy deletion in `web/account.tsx` by sharing canonical allergen `{ code, label }` definitions, `DELIVERY_FEE_PAISE`, and `HIGH_VALUE_THRESHOLD_PAISE` in `src/policy-constants.ts` (verified via API and Playwright Edit Profile round-trip tests).
- **P0.2:** Upgraded `src/genie/planner.ts` and `src/genie/flow.ts` with a real bounded multi-turn LLM tool-calling loop (`groq`, `openai`, `gemini`, `ollama`) exposing only the 6 non-committing MCP tools, redacting `confirmation_id`, streaming NDJSON replies incrementally, and tracking tokens/USD cost; fixed offline regex traps (`"I don't want anything spicy"`, `"rated 4.5+"`, `"no hurry"`, `"without onion"`, inclusive `"under"`/`"below"`, `"remove <dish>"`).
- **P0.3:** Eliminated the SSE `/api/orders/events` N+1 `FOR UPDATE` lock storm via read-only batched `listUserOrders()`, an in-process order event bus, 15s heartbeats, and immediate session-revocation disconnect.
- **P0.4:** Unblocked cloud deployment with managed `DATABASE_URL` query parameter + verified TLS parsing (`src/db.ts`), `TRUST_PROXY` per-client IP rate limiting + local `localhost:<port>` support (`src/web-auth.ts`), and OWASP `N=32768` `scrypt` sizing + per-email login throttling (`src/accounts.ts`).
- **P1.5–P1.7:** Separated lock-free read-only tool queries (`readContext`, `quoteReadOnly`, `trackOrderReadOnly`) from write locks, upgraded search to tokenized dish+cuisine / restaurant matching (preventing cross-field false positives like `Chicken Kathi Roll` at `Biryani Express 93`), cleared ephemeral cart caps on `operation: 'clear'`, added suggestion TTL (10 min), fixed named-restaurant + dish suggestions and multi-item swap budget checks, enriched MCP error payloads, and narrowed `MOJIBAKE_RE` so valid accented text passes.
- **P2.8–P2.10:** Hardened frontend cart resync on `CART_CHANGED`, isolated `EditProfile` errors, guarded `Modal` for StrictMode, stopped pinning terminal orders in active chat flows, added redacted structured server error logs, added migration `007_request_keys_created_at.sql` + 24h cleanup, reformatted minified modules into readable TypeScript, and reconciled all docs.

### Release verification

- Added session-bound external assistant access and disconnect controls. Tested web-to-MCP profile sharing, revocation and logout.
- Replaced cart clearing on quantity increases with one constrained edit. Added a regression for preserving the entire cart on failure.
- Added Romanized Hindi request handling, time-based meal prompts and browser speech controls. Dictation populates a draft and requires explicit sending.
- Verified the 40-intent suite and five supplemental checks. Used MCP Inspector against a temporary HTTPS endpoint and kept the official ZIP outside the public snapshot.

### Request handling and recovery

- Kept the strict score and added a separate catalog scan for correct handling. Regression cases check false refusals, invented alternatives and unintended orders.
- Preserved stricter limits through substitute selection and quantity edits. Tested all six unfulfillable requests across follow-up turns, including decline, stale choices and explicit approval.
- Expanded the supplemental checks from five to nine and browser replay from 25 to 40 initial requests. Added an optional local Qwen comparison with a constrained shortlist. See the [measured results](README.md#m6-evaluation-official-dataset).

### Multi-turn recovery verification

- Added optional diagnostics to the existing MCP search tool. The original target and the alternative search are separate, so a missing cuisine can be explained even when every available alternative exceeds the budget.
- Added exact branch-number disambiguation and explicit selection of different restaurants. The R007 replay checks for leaked instructions and verifies the final delivery address.
- Added fresh-account replays for the six unavailable requests. The harness distinguishes approved replacements from a decline, and verifies stored orders independently of the assistant text.

## Release verification and group ordering

- Added a constrained Qwen tool loop and tracked its generated decisions separately from commerce calls, model usage and automatic fallback reviews.
- Added expiring, revocable same-city cart links. Tested competing contributions, guest constraints, stale reviews and owner-only approval.
- Added Romanized Hindi conversation templates. The remote Chrome test caught a trailing “order kar do” being treated as part of the restaurant name. A parser fix and regression test now cover the full request.
- Verified eight MCP tools and a complete simulated lifecycle over temporary HTTPS, including wall-clock expiration. A stable deployment, physical microphone check and independent human review remain open.

## Separate deliveries and voice chat

- Added per-restaurant fees, ETAs and order IDs under a single atomic approval. A test with an out-of-city dish failed as expected. The Bengaluru walkthrough now uses Royal Darbar 61 and Chaat Hub 1.
- Added a guest restaurant selector, English follow-ups and an optional Hugging Face tool provider. Live provider performance is unmeasured.
- Added dictation and hands-free chat with a live meter, spoken replies and review-specific approval phrases. Chrome checks use a simulated microphone and synthetic recognition events.

## NVIDIA and restaurant selection

- Ran all 40 official requests with NVIDIA Nemotron. The [summary](docs/nvidia-summary.json) separates model actions from MCP calls. The strict score stayed at 34/40. The six scripted recovery conversations resolved and the nine supplemental checks passed.
- Consolidated speech controls into voice chat and tested the two-delivery flow with simulated browser speech and live NVIDIA inference.
- Preferred eligible restaurants already in the cart, added an explicit choice when the named restaurant lacks a requested dish, and enabled cross-restaurant search for guests. Split delivery tests into a separate server instance to avoid exhausting the shared test client's rate limit.

## Hardening, Real LLM Loop, Weather Context & Judge UX Polish

- Hardened `/api/eval/token` (unconstrained omitted/`null` budget while strictly enforcing explicit budgets, case-insensitive diet aliases including `egg`/`non_veg`/`non-vegetarian`, underscore allergen normalization), treated `wheat` allergies as also blocking official `gluten`-tagged dishes, and added MCP aliases (`spice_level`, `max_eta`, boolean `acknowledge_high_value`, `sort_by` restaurant ranking, cross-city `OUTSIDE_CITY` on `get_menu`, invalid field paths in `INVALID_ARGUMENTS`).
- Fixed split-cart same-kitchen `swap`, stale `group_links` cleanup on cross-restaurant `swap`, ephemeral cap reset on emptying via `remove`, DB-clock due check in `trackOrderReadOnly`, `diagnose()` exact `dish_name` parity, duplicate dish rendering in split-delivery `web/cart.tsx`, and `meal-list` parsing edge cases (`4+`, `make the`, `drop`, `la do`, shorthand fallback, `matchesBranch`, single-kitchen `same` mode, summed `QUANTITY_LIMIT`).
- Upgraded Genie: fixed parser typos (`dish`, `with`, `sweet`/`mithai`, `within my budget`, `half an hour`, allergen terminator), polite/pronoun/tier-aware `swap`, `double it`/`add one more`, Hinglish vocabulary & voice approval cues, first-class `runAgentLoop` precedence with Ollama `tool_calls` fix + context injection + sliding-window quota + optional offline fallback, incremental NDJSON streaming (`14ms` live delay), rich tool trace (`args` & guardrail badges + live auto-expand + usage pill), G2 `usual(userId, restaurantQuery?)` UI chip & greeting, G3 inline SSE transition notices & multi-order tracking, weather + IST time-of-day context (`src/genie/context.ts`, `GET /api/context`), 1-click demo profiles, `GET /api/group/status` host reload recovery, Assistants Show/Hide + MCP config JSON copy, and deployment configs (`Dockerfile` `HEALTHCHECK`, `render.yaml`, `fly.toml`, `/health` & `/ready` probe exemption, `keepAliveTimeout=65s`, Neon/managed Postgres params).
- Re-ran verification: 54/54 unit tests, 35/35 official integration tests, 40/40 handling, 34/40 strict success (34/34 feasible), 0 violations, 6/6 multi-turn recovery, 14/14 supplemental checks, proxy check, and browser check.

## Spoken lists and combined checkout

- Verified that an utterance split over two recognition results creates three distinct dish lines, two delivery estimates and one combined quote. A live NVIDIA run used the extraction tool. A separate HTTPS demo tested the offline path. Both Chrome runs simulated recognition and playback.
- Discovery leaves the cart unchanged. For an explicit list order, Genie may add a safe subset for review, explains each skipped item and still requires approval. “Add the rest” checks eligibility again.
- A parallel integration run hit database connection timeouts. Running the test files sequentially resolved them without changing the checks.

## Submission audit on 27 December 2026

- Tightened approval handling for cancellation, first approval and high-value approval. Expired checkout retries must use order tracking. Invalid tool arguments now fail before cart locks.
- Applied contributor restrictions to discovery. Preserved request limits on list follow-ups. Restricted the free-form model loop to four read-only tools and applied the same evaluation criteria across providers.
- The latest local run passed TypeScript, the production build, 35 unit tests and three official catalogue checks. The latter include all 40 prompt parses, 3,000 dishes and an official SDK client using loopback HTTP and read-side database doubles.
- Docker Desktop denied this session access to the engine. The database integration, browser, adversarial and 40-intent results above describe earlier runs. Run `npm run verify` with Docker access and check the deployed service before submitting.

## Final verification, bilingual voice, Order History & Archify architecture (27 December 2026)

- Hardened OAuth credential scopes (`migrations/015_credential_scope.sql`), dynamic group contributor privacy/locks, hybrid routing, and Meals/Lunch Club flows (`475624f`).
- Added browser-safe Devanagari transliteration (`src/shared/devanagari.ts`), spoken Hindi budgets/durations/allergens/ordinals/swaps/action-bound consent, and an `EN / Hinglish` (`en-IN`) ↔ `हिन्दी` (`hi-IN`) voice recognition & TTS toggle (`d83292a`).
- Re-ran the full 9-stage `npm run verify` with real Docker PostgreSQL 16 containers: `typecheck`, `39/39` unit tests, production build, `3/3` catalog checks, `71/71` synthetic PostgreSQL tests, `53/53` official PostgreSQL tests, `40/40` handling / `34/40` strict (`34/34` feasible, `0` violations, `6/6` recovery, `14/14` supplemental), and `18/18` red-team checks (`0` bypasses).
- Fixed an Order History CSS Grid clipping regression where `.orders-view` compressed cards with 5+ orders, upgraded expanded order receipts with itemized subtotal/delivery/total lines, verified 8-order desktop & mobile scrolling (`0` clipped cards), and confirmed `delivery-check.ts`, `meal-check.ts`, `browser-check.ts`, and `voice-check.ts` (`b7eeb60`).
- Generated a source-backed Archify system architecture diagram (`docs/architecture.svg`), added full migration `001`–`015` data model & explicit trade-offs to `ARCHITECTURE.md`, and completed the `README.md` test logins, feature status matrix, and AI usage log.

## 28-Audit Remediation (Phases 1–6, 27 December 2026)

- **Safety & Policy (Phase 1):** Added Hindi/regional allergen aliases, fish-name allergen fallback (`dishImpliesFishAllergen`) for untagged official `Fish Fry` rows, negation-aware `validateCustomizations()`, intrinsic safety error priority before `RESTAURANT_CONFLICT`, stripped `customizations` from LLM payloads, hardened `shield.ts` against Cyrillic/Greek homoglyphs & zero-width obfuscation, raised `/api/eval/token` rate limit (`120/min`), and serialized `MAX_EVAL_USERS` via `pg_advisory_xact_lock`.
- **DB, Commerce, Checkout & MCP (Phase 2):** Fixed advisory-locked `deleteBatched`, full-PK `request_keys` purge, 7-day `hosted_quota` pruning, substring cuisine & delivery-inclusive `diagnose()`, canonical `customizations` edit hashing, Express 5 scalar query handling, `paid_at = NULL` on cancellation, expanded typed consent phrases, `expected_cart_version` on post-edit reviews, RFC 9728 `/.well-known/oauth-protected-resource/mcp`, active-only `twiggy://orders/active`, and validated MCP prompt arguments.
- **Genie, Guardrails & Reliability (Phase 3):** Hardened `parser.ts` (numbers 11–20, decimal hours, price ranges, party-size exclusion, mild/medium spice ordering, polite stopwords), logged non-`Fault` errors, cleared failed `local-ranker` promises, retried NVIDIA `502`/`503`/`504`, enforced JPEG/PNG/WebP magic bytes in `vision.ts`, lowered context budget cap floor to ₹1, added `lock_timeout: 5000`, and wired `SIGINT`/`SIGTERM` shutdown + `unhandledRejection` logging.
- **Observability, Frontend & Accessibility (Phase 4):** Extended `redactLogText` (JWTs, Postgres URIs, provider keys), added throttled realtime & readiness logs, fixed Prometheus `\r` escaping & `twiggy_llm_calls_total`, fixed `0`-call offline provider clobbering, added React `ErrorBoundary`, safe SSE `JSON.parse`, single-`<h1>` heading hierarchy, `.browse-search:focus-within` focus ring, skip link, `<nav aria-label="Workspace">`, mobile cart drawer focus trap, ≥24px touch targets, and clamped Meals budget inputs.
- **CI, DevOps, Evals & Docs (Phase 5):** Hardened `.github/workflows/ci.yml` (`permissions`, `concurrency`, `timeout-minutes`), `Dockerfile`, `fly.toml`, `render.yaml`, `demo-public.ts`, `.env` parse warning, `PORT` validation, `.nvmrc`, `LICENSE`, `eval.ts` provenance + full-40 injection leak check + strict `available`/`jain_friendly` checks, and synced all documentation.
- **Regression Tests & Full Verification (Phase 6):** Added unit and official DB regression tests (`tests/discovery.test.ts`, `tests/official.integration.ts`) and verified end-to-end: `typecheck`, `check-boundaries` (84 files), `45/45` unit, `3/3` catalog, `82/82` synthetic DB, `58/58` official DB, `34/40` strict (`34/34` feasible, `40/40` handling, `0` violations, `6/6` recovery, `14/14` supplemental), `18/18` red-team, `proxy-check`, all 5 live Playwright E2E checks (`browser`, `delivery`, `meal`, `voice`, `voice --list`), and `0` high/critical `npm audit` vulnerabilities.

## Final Audit, Interactive Diagrams & GitHub Pages Publication (27 December 2026)

- **Audit remediation (`a06263c`):** Completed all 14 ponytail-audit fixes — removed `chatLocks` from direct cart edit/reset/reorder routes, preserved remaining suggestion chips on selection, published `group` SSE events on preference apply and cleared inactive share URLs, added Render internal Postgres (`dpg-*-a`) TLS opt-out support, added 24-hour expiring quick-start demo accounts (`migrations/019_demo_expiry.sql`, `POST /api/auth/demo`), fixed multi-item negation in `hasAffirmativeTerm`, fixed blank optional quota env vars, scoped observability LLM totals per user, moved UI/build-only packages to `devDependencies`, split `src/genie/flow.ts` (`browse.ts`, `cart-actions.ts`) and `web/meals.tsx` (`meals-plan.tsx`, `meals-discover.tsx`, `meals-help.tsx`, `meals-insights.tsx`, `meals-shared.ts`), and removed dead helpers.
- **Archify Diagrams & System Design (`19a97c0` + final sync):** Generated and visually verified both source-backed Archify diagrams (`docs/architecture.svg` & `docs/system-design.svg`, pinned to `a06263c`), authored `SYSTEM_DESIGN.md`, published clean interactive HTML viewers + landing hub under `docs/diagrams/` with `.github/workflows/pages.yml` for GitHub Pages hosting, and refreshed `docs/workspace.png`, `docs/RESEARCH.md`, `docs/eval-summary.json`, `docs/redteam-summary.json`, `ARCHITECTURE.md`, `SECURITY.md`, and `README.md`.
- **Final Verification:** Passed `typecheck`, `check-boundaries` (91 files), `45/45` unit tests, production Vite build, `3/3` catalog checks, `83/83` synthetic PG tests, `58/58` official PG tests, `34/40` strict eval (`34/34` feasible, `40/40` handling, `0` violations, `6/6` recovery, `14/14` supplemental), `18/18` red-team checks, `proxy-check`, fresh Playwright `browser-check`, and `0` high/critical production `npm audit` vulnerabilities.

## Verified Vercel/Neon Public Release (27 December 2026)

- Kept the official ZIP and connection credentials out of Git; seeded Neon Free over verified TLS with 18 migration files, 120 restaurants, 3,000 dishes, and the official archive digest. Resolved Windows DNS failure with a local, noncommitted, TLS-preserving hostname resolution fallback.
- Added Vercel on-demand lifecycle support (`db73167`): direct Neon session connection, no idle ticker/listener, transactional order catch-up, bounded SSE snapshots, and request-scoped expiry cleanup. The live planner remains offline (no paid LLM inference).
- Fixed a live cross-instance group refresh timeout (`aa7a5aa`): reconcile server cart versions even when the guest notice is absent. Verified an independent incognito guest added Pav Bhaji and the host cart changed from ₹112 to ₹204 without manual refresh; the old review was invalidated and the split updated to ₹102 each.
- Reconciled GitHub branches and deployed the tested main commit (`5bde309`): both histories preserved; GitHub CI and Pages passed. Full local `npm run verify` and live browser smoke exited 0; public UI, health, official readiness and MCP OAuth discovery returned 200; unauthenticated MCP returned the intended 401. The submitted URL remains [Twiggy Genie](https://twiggy-genie-josh.vercel.app). See [deployment evidence](docs/VERCEL_DEPLOYMENT.md).

## AI Assistance Disclosure

AI coding assistants helped draft the architecture, implement features, review code, write documentation and generate tests. The dated verification notes distinguish recorded benchmarks from checks on the current changes.
