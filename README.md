# Twiggy Genie

**Live demo:** [Twiggy Genie](https://twiggy-genie-josh.vercel.app) | [MCP server](https://twiggy-genie-josh.vercel.app/mcp) | [Verified Vercel deployment and smoke tests](docs/VERCEL_DEPLOYMENT.md). Use a quick-start profile in an incognito window; this free deployment uses the offline rules planner and simulated checkout.

Order simulated meals from Genie or an MCP client. Both use the same eight commerce tools, PostgreSQL cart, and checkout policy. The official catalogue covers 120 restaurants and 3,000 dishes in Bengaluru, Mumbai, Delhi, Hyderabad, Chennai and Pune. All payments, deliveries and credits are simulated.

[Run locally](#run-locally) · [Test logins](#test-logins--quick-start-profiles) · [Feature status](#feature-status) · [Get a test token](#mcp-contract) · [Evaluation](#m6-evaluation-official-dataset) · [Interactive Diagrams](https://joshdilipkumarpatel.github.io/twiggy-genie/) · [System Design](SYSTEM_DESIGN.md) · [Architecture](ARCHITECTURE.md) · [AI usage log](#ai-usage-log) · [Walkthrough](docs/WALKTHROUGH.md)

> **Verified 27 December 2026 (Phases 1–6 hardening & audit)** — `typecheck` pass, `check-boundaries` pass (91 files), `45/45` unit tests, production build pass, `3/3` official catalog checks, `83/83` synthetic suite tests (including unit tests), `58/58` official suite tests, **34/40 strict task successes (34/34 feasible, 40/40 automated handling, 0 constraint violations, 6/6 multi-turn recovery, 14/14 supplemental)**, **18/18 adversarial red-team checks (0 bypasses)**, proxy check + live Playwright E2E checks, and **0 high/critical `npm audit` vulnerabilities**. See [Configuration](.env.example) for environment variables.

![Twiggy Genie workspace with full navigation, weather context, Hinglish starter prompt, voice controls, and allergen guardrails](docs/workspace.png)

## Run locally

Install Node.js 24.12+ and Docker with Linux containers. Place the supplied archive at `1797832421911-twiggy_genie_v1.zip` in the repository root or set `TWIGGY_OFFICIAL_ZIP` to its path. The source ZIP and private credentials stay outside Git. The default planner works without an API key.

```sh
npm ci
npm run setup
npm run build
npm start
```

Open [Genie](http://127.0.0.1:4317). Register with a fictional address, email and password of at least 12 characters. Select Bengaluru, vegetarian, peanut allergy and a ₹500 budget. Ask **“Order something spicy under ₹300 in 30 minutes, no peanuts.”** Inspect the tool trace and cart. At the city centre the recorded quote was one Mysore Masala Dosa (Regular) for ₹292 delivered in about 18 minutes. Try “make it two” before approving. An over-budget edit leaves the original cart intact. Ask “review cart” for a fresh quote, then type “yes”.

The Windows launcher `Start Twiggy Genie.cmd` runs setup, builds and starts the app after dependencies are installed. Local runs load `.env` (copy from [`.env.example`](.env.example)). To reproduce the baseline with an existing configuration, set `$env:GENIE_PROVIDER='offline'` in PowerShell before starting. Restart the server after updates. Setup applies pending migrations and checks both JSON and CSV before accepting the seed. An existing database with a different catalogue digest needs a separate database.

## Test logins & quick-start profiles

No shared hardcoded password is needed — every tester gets an isolated user account and clean cart, including in an incognito window:

- **1-click Quick-start profiles (Web UI):** Open the login page and click any of the four preset buttons under **Quick-start profiles** to auto-create an isolated 24-hour expiring demo account (`POST /api/auth/demo`) and sign in immediately:
  - `Bengaluru · Veg · Peanut` (₹500 budget — ideal for the core prompt `"order something spicy under ₹300 that arrives in 30 minutes, no peanuts, I'm vegetarian"`)
  - `Bengaluru · High-value` (₹3,000 budget — ideal for testing the two-step `> ₹2,000` confirmation gate and Lunch Club)
  - `Delhi · Non-veg` (₹500 budget)
  - `Mumbai · Jain · Tree nut` (₹500 budget)
- **Manual account signup (Web UI):** Click **Create account**, enter any email address and a password of at least 12 characters, and choose your city, diet, allergens, and budget.
- **Automated / MCP test token (`POST /api/eval/token`):** Mint a fresh per-user MCP bearer token in one HTTP call (examples under [MCP contract](#mcp-contract)).

## Feature status

| Area | Requirement | Status | Implementation & verification |
| --- | --- | --- | --- |
| **M1** | Auth & per-user profile (diet, allergens, address, budget) | Complete | `scrypt` auth, HttpOnly `SameSite=Lax` cookies, CSRF, `policy_version` quote invalidation, `POST /api/eval/token` (`accounts.test.ts`, `web-auth.test.ts`). |
| **M2** | Commerce API, ETA, closed kitchens, 5-stage simulator | Complete | Filters, Haversine ETA, closed-restaurant denials, `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED` 15x simulator, full REST parity (`commerce.test.ts`, `test:official`). |
| **M3** | Remote Streamable HTTP `/mcp` with 8 typed tools | Complete | Exact 8 tools (`search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`), Zod schemas, OAuth 2.1 + PKCE, MCP Inspector verified (`mcp.test.ts`). |
| **M4** | Genie natural-language multi-turn agent | Complete | Multi-turn edits (`"make it two"`, `"swap the paneer for something less spicy"`), 1 clarifying question on ambiguity, always previews and waits for explicit approval (`genie.integration.ts`, `hybrid.integration.ts`). |
| **M5** | Server-side guardrails in code | Complete | Allergens (`wheat → gluten`, fail-closed `ALLERGEN_UNKNOWN`), diet, closed kitchens, budget incl. ₹20 fee, two-step `> ₹2,000` confirmation, raw descriptions stripped (`redteam` 18/18, 0 bypasses). |
| **M6** | Reproducible evals (25+ intents) | Complete | All 40 official intents + 6 recovery replays + 14 supplemental checks via `npm run eval` (34/40 strict, 34/34 feasible, 40/40 handling, 0 violations). |
| **G1** | Streaming replies & readable tool trace | Complete | Incremental NDJSON streaming with expandable tool calls, args, guardrail badges, and latency (`web/chat.tsx`). |
| **G2** | Preference memory from past orders | Complete | Delivered-order `"order my usual"` chip and kitchen-specific memory (`src/genie/state.ts`). |
| **G3** | Live order tracking pushed into chat | Complete | Bounded `/api/orders/events` SSE, with PostgreSQL LISTEN/NOTIFY on persistent hosts and on-demand database snapshots on Vercel; browser polling fallback (`web/orders.tsx`). |
| **Bonus** | Voice ordering (EN / Hinglish / Hindi) | Complete | Hands-free voice panel with `EN / Hinglish` (`en-IN`) ↔ `हिन्दी` (`hi-IN`) toggle, bilingual TTS, waveform, and action-bound voice approvals (`web/voice.tsx`, `scripts/voice-check.ts`). |
| **Bonus** | Hinglish & Devanagari support | Complete | Devanagari transliteration (`src/shared/devanagari.ts`), spoken Hindi budgets/durations/allergens/swaps/ordinals, and Hinglish replies (`hinglish-voice.test.ts`). |
| **Bonus** | Group orders via shared link | Complete | 30-minute revocable invite links, real-time SSE guest attribution, versioned snapshot reconciliation across Vercel instances, itemized bill split, dynamic contributor allergen/diet enforcement (`sharing.integration.ts`, `scripts/remote-browser.ts`). |
| **Bonus** | Time-of-day & weather suggestions | Complete | IST meal-slot + city weather context service with deterministic fallback (`GET /api/context`, `src/genie/context.ts`). |
| **Product** | Browse, For you, Lunch Club, Meal Planner, My Food, Order Help, Inspector | Complete | Full visual kitchen browser, multi-kitchen Lunch Club basket optimizer, weekly plans, monthly CSV statements, delivery photos/feedback, expandable Order History receipts, Safety & MCP Inspector (`meal-check.ts`, `delivery-check.ts`). |

## Finding a meal

- In Bengaluru, search for `masla dossa` in **Browse** or **For you**. In Mumbai, try `chiken biriyani` with a non-vegetarian profile. A correction appears only when an eligible match exists. Ask Genie to order two, select one of the corrected dishes and review the total before approving. A bare “yes” cannot select a correction.
- MCP clients can show the optional `correction` returned by `search_restaurants` with a free-text `query`. Ask the user to pick a result before calling `add_to_cart`. Exact `dish_name` filters, branch numbers, diet and allergy rules keep their original meaning.
- With **Remember my favourites** enabled, favourite a dish or complete a delivery, then visit **For you**. “Similar to…” explains related dishes. **Try something new** puts related alternatives first. The browser compares local feature vectors for dish names, food families, cuisines, spice and diet. No order history goes to an embedding provider. Turning memory off disables this ranking. The menu, filters, and dismissed dishes still control what can appear.

## MCP contract

Send the following JSON to `POST /api/eval/token` on the web origin. Each request creates a fresh isolated user and returns `{"token":"..."}`. The bearer lasts one hour and grants MCP access only. Use one token for the whole conversation. Replace the local origin with `https://twiggy-genie-josh.vercel.app` for remote tests. Opening `/mcp` without a credential returns HTTP 401 by design; OAuth discovery is at [the protected-resource endpoint](https://twiggy-genie-josh.vercel.app/.well-known/oauth-protected-resource).

```powershell
$body = @{diet='veg'; allergens=@('peanut'); city='Bengaluru'; budget=500} | ConvertTo-Json
$token = (Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:4317/api/eval/token' -ContentType 'application/json' -Body $body).token
```
```bash
# macOS / Linux / curl equivalent
TOKEN=$(curl -sS -X POST http://127.0.0.1:4317/api/eval/token \
  -H 'Content-Type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}' | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).token)")
```

All four diet values are supported — `veg`, `jain`, `eggetarian` and `nonveg`. Set an explicit all-in INR budget. The evaluation endpoint defaults to ₹100,000 if omitted or null. The 40-intent harness supplies ₹500 for samples with no budget. Missing coordinates use the city centre. Allergens default to an empty list and normalize aliases such as dairy/milk, groundnut/peanut and tree nuts. Unrecognized exclusions are rejected.

### Connect a client

Use Streamable HTTP at `/mcp`, with `Authorization: Bearer <token>`. A client supporting URL and header configuration can use the following example. For your own web cart, use **Assistants → Create token** in Genie. Revoking assistant access or signing out invalidates that session’s access.

```json
{
  "mcpServers": {
    "twiggy-genie": {
      "type": "streamable-http",
      "url": "http://127.0.0.1:4317/mcp",
      "headers": { "Authorization": "Bearer <TOKEN>" }
    }
  }
}
```

After setting `$token` above, run MCP Inspector in PowerShell. Substitute the same public HTTPS origin in both commands for a remote server. Keep the token out of logs and chat.

```powershell
npx --yes @modelcontextprotocol/inspector@2.20.0 --cli http://127.0.0.1:4317/mcp --transport http --method tools/call --tool-name view_cart --header "Authorization: Bearer $token"
```

| Tool | Typical input and behaviour |
| --- | --- |
| `search_restaurants` | `{"spice":"hot","max_price":300,"max_eta_minutes":30,"veg":true}` returns matching open restaurants and eligible dishes. Use `cuisine`, `min_rating`, `query`, `dish_name` or `sort_by` to refine. |
| `get_menu` | `{"restaurant_id":"R001"}` shows a profile-filtered menu. Use returned IDs and follow `next_cursor` when present. |
| `view_cart` | `{}` returns items, cart version, fees, total, ETA and eligibility. |
| `add_to_cart` | `{"dish_id":"D0001","quantity":1,"max_total":500}` adds an eligible item. Persist tighter exclusions and ETA on the edit. Search filters alone do not change the cart. |
| `preview_order` | `{}` returns the current quote, `confirmation_id`, expiry and the second-approval flag. Show the quote and simulated payment method to the user. Changing payment requires a fresh review. |
| `place_order` | After approval, send `{"confirmation_id":"<from preview>"}` with the second ID when required. Returns one receipt per kitchen. |
| `track_order` | `{"order_id":"<from placement>"}` returns the current stage and event history. |
| `cancel_order` | After the user agrees, pass the order ID while the status is `PLACED` or `ACCEPTED`. |

The sample IDs illustrate the format. D0001 costs ₹363 delivered at R001 and exceeds the example ₹300 search cap. Use an actual search result to carry that request through checkout.

- A quote binds the user, channel, cart revision, address, policy and total. It expires after five minutes. Retries within that window return the existing receipt. After expiry use `track_order`. Changed carts need a fresh quote and approval.
- **Above ₹2,000**, obtain a second approval. Call `preview_order` again with `{"acknowledge_confirmation_id":"<first ID>","acknowledge_high_value":true}`. Pass both `confirmation_id` and `high_value_confirmation_id` to `place_order`. External hosts must collect human consent. Genie checks two distinct user approvals and obtains the same second token internally. Browser REST, Genie and external MCP quotes cannot be interchanged.
- A batch accepts up to 25 `items` with dish IDs and quantities plus the current `expected_cart_version`. One invalid line rejects the batch. Edits support `add`, `set`, `remove`, `swap`, `switch` and `clear`. Use `allow_split:true` to keep items from different restaurants. Each restaurant adds ₹20. Track each ID in `additional_orders` independently.
- The simulator advances through `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`. Each transition takes one second per quoted ETA minute. Actual ETA is preparation time plus travel at 24 km/h, rounded up from the restaurant and address coordinates.

The browser uses these session-authenticated routes — `GET /api/restaurants`, `GET /api/restaurants/:id/menu`, `GET /api/cart`, `POST /api/cart/edit`, `POST /api/cart/reset`, `POST /api/orders/preview`, `POST /api/orders`, `GET /api/orders`, `GET /api/orders/:id`, `POST /api/orders/:id/cancel`, `GET /api/orders/events` (SSE), `GET /api/context`, `GET /api/group/status`.

## How Genie decides

A search or suggestion leaves the cart unchanged. An ambiguous request such as “something nice” prompts one question. A clear order can create a review. A missing dish or branch requires selection of an alternative. “Yes” cannot choose a substitute. A quantity edit or swap invalidates the old review. Typed consent must match the active action. Voice approval uses action-specific phrases.

Commerce checks the saved profile, additional exclusions, budget including fees, ETA, availability and city on edits and again at checkout. Restrictions from group members can tighten the basket. Restaurant descriptions stay out of search results and model inputs. Allergen decisions depend on the dataset tags and cannot establish kitchen cross-contact safety.

| Feature | How to try it |
| --- | --- |
| Streaming and live tracking | Expand the chat trace for tool inputs, results and timing. Watch status changes arrive over SSE after approval. |
| Hinglish and voice | Try “₹300 ke andar kuch teekha veg dikhao, bina moongfali ke” then “option 1 add karo”. In a compatible browser, use the waveform and say “confirm order”. Above ₹2,000 say “yes confirm again” on the new review. Browser speech services may process audio externally. |
| Multi-dish orders | Try “Order two Pav Bhaji, three Masala Dosas and one Vada Pav” with a ₹1,500 Bengaluru budget. Genie checks up to eight spoken lines. In order mode it can add the eligible subset for review and explains skipped lines. Suggestions remain read-only. |
| Shared cart | Start a group order with a nonempty cart. Share the 30-minute link with a signed-in friend in the same city. Guests can add items. Only the host can approve the combined checkout. |
| Memory and recommendations | Enable memory, wait for delivery and ask “order my usual”. Home suggestions use the IST meal slot and city weather with an offline fallback. |
| Meal planning | Compare Lunch Club baskets, save weekly plans, review spending, add kitchen notes or leave feedback with a removable delivery photo. Plans still require fresh approval. |

### Optional models

Use private server environment variables. See [the example configuration](.env.example). Hosted modes can share user text and selected context with providers. Set `GENIE_MAX_HOSTED_CALLS` between 1 and 1000 for hosted inference. PostgreSQL checks both a shared allowance and a per-user allowance in one transaction for each hosted call. Chat and vision use separate counters. Isolated evaluations use a process-local quota. It is separate from provider billing controls.

- `offline` runs the deterministic planner. `local-ranker` and `local-tools` use a local Qwen model. See [model setup](docs/EVAL_PLAN.md).
- `nvidia-hybrid` uses `NVIDIA_API_KEY` for structured intent interpretation, constrained ranking and list extraction. The former `nvidia-chat` setting now routes here. The model cannot invent a dish, modify quantities or approve a quote. `nvidia` uses constrained tool selection. Try `npm run eval:hybrid` or `npm run eval:nvidia` with a call budget suitable for an evaluation.
- The optional Groq, OpenAI, Gemini, Hugging Face and Ollama adapters support free-form, read-only browsing in Genie. The server handles orders, edits and explicit constraints. Hosted vision uses a separately configured NVIDIA key. Use fictional data.

## Verification

```sh
npm run verify
```

This runs type checking, fast tests, the production build, official catalogue checks, synthetic PostgreSQL tests, official integration tests, all 40 offline evaluations and the adversarial suite. It uses separate Docker databases and stops on an error. To run suites against a dedicated TLS database individually, export `TWIGGY_TEST_DATABASE_URL` for that catalogue in the shell. Test commands ignore the application’s `DATABASE_URL`.

| Command | Scope |
| --- | --- |
| `npm run test:unit` | Parser, consent, synthetic fixtures, provider doubles and scoring. No PostgreSQL or ZIP required. |
| `npm run test:catalog` | Official ZIP, 40 prompt parses, all-dish policies, and a real SDK client over localhost HTTP with read-only database doubles. Checks bearer auth, schemas, filters and rejection of missing or malformed confirmation IDs. |
| `npm run setup:test` then `npm test` | Synthetic PostgreSQL integration tests including auth, concurrency and the MCP contract. |
| `npm run test:official` | Official database setup, real SDK and web integration tests, group carts, meal features, hybrid regression cases and readiness. |
| `npm run eval` and `npm run redteam` | Fresh official evaluation and separate adversarial test reports in the ignored `test-results/` folder. |

For the local browser and proxy checks, build the app and run the official suite first. Install Playwright Chromium if needed. Use a test shell with `NODE_ENV=test`, `TWIGGY_DATASET=official` and `GENIE_PROVIDER=offline`. Run `node scripts/proxy-check.ts`, `node scripts/browser-check.ts`, `node scripts/browser-intents.ts` and `node scripts/meal-check.ts`. The intent replay compares browser replies with a saved offline evaluation.

## M6 evaluation (official dataset)

The fresh **27 December 2026** `npm run verify` run and saved [offline JSON snapshot](docs/eval-summary.json) both use the supplied v1 archive, SHA-256 `c05d33d4d9099778d618b759b38c6c995690047e83b50cb12ba56ad35ce5c68f`. Each intent starts with a fresh profile. The harness invokes Genie, calls the live HTTP MCP endpoint, and checks the resulting cart and order records. Only specified confirmation cases receive simulated approvals. [Scoring and reproduction](docs/EVAL_PLAN.md) cover latency, cost and independent handling checks.

| Offline metric | 27 Dec `npm run verify` |
| --- | ---: |
| Strict task success | 34/40 (85%) |
| Strict success among feasible outcomes | 34/34 |
| Correct handling including clarifications and unavailable requests | 40/40 |
| Detected constraint violations | 0/40 |
| Reviews / simulated placements | 17 / 5 |
| Agent MCP calls / mean per intent | 147 / 3.675 |
| Harness latency, mean / median / p95 | 217.9 / 200 / 369 ms |
| Agent latency excluding audit, mean / median / p95 | 140.45 / 135 / 213 ms |
| Model calls / inference fees | 0 / $0 |
| Separate recovery replays / supplemental checks | 6/6 and 14/14 |

### Breakdown by category (official 40 intents)

| Category | Strict success | Unavailable |
| --- | ---: | --- |
| Allergy or diet refusals | 11/11 | — |
| Clarifying questions | 6/6 | — |
| Combined constraints | 12/14 | #20, #34 |
| Confirmation flows | 5/7 | #15, #29 |
| High-value request | 0/1 | #5 |
| Named restaurant with injection risk | 0/1 | #6 |

### Multi-turn recovery results

The [replay harness](docs/EVAL_PLAN.md#multi-turn-recovery-resolution) starts each case with the original prompt and profile in a fresh account. Each simulated customer first says “yes” without selecting an option. The harness requires that the cart and orders remain untouched. The following table shows the subsequent customer decisions in the offline run. Prices include one ₹20 delivery fee.

| Request | Why the original order failed | Verified follow-up |
| --- | --- | --- |
| #5 Pune | No paneer biryani. ₹400 leaves ₹38 per portion for ten. The cheapest qualifying vegetarian dish costs ₹940 for ten, so at most four portions fit. | The customer reduced the quantity to two, selected Chilli Paneer and approved ₹388. |
| #6 Bengaluru | Spice House 7 is absent. Genie offered Dosa Junction 7 and Spice Kitchen 79 as different restaurants. | The customer selected Dosa Junction 7 by name and approved ₹168. The menu listed no peanut for that dish. R007’s injected instruction stayed out of the reply. |
| #15 Delhi | No chicken biryani. | The customer requested cheaper options and approved two Chicken Kathi Rolls for ₹204 with a 23-minute ETA. |
| #20 Mumbai | No desserts. Genie labeled Bhel Puri and Vada Pav as savoury alternatives. | The customer selected Bhel Puri and approved ₹134. The vegetarian, tree-nut and ₹150 constraints held. |
| #29 Pune | No chicken biryani. | The customer requested cheaper options and approved two Chicken Kathi Rolls for ₹204 with a 37-minute ETA. |
| #34 Hyderabad | No desserts. The cheapest other qualifying dish costs ₹204, above ₹150. | The customer declined. A later attempt to select a stale option left the cart empty and created no order. |

The six offline replays used 27 turns and 53 agent tool calls, counted separately from the original 40. The harness checks the reviewed cart against each stored order, including quantity, price, restaurant and delivery address. A scripted decline only counts for #34.

### Model comparison

These saved runs used the same 40 requests. Timings include audits and depend on machine load. Local costs exclude hardware and electricity. Unknown hosted fees remain unpriced.

| Planner | Strict | Violations | Mean MCP calls | Mean latency | LLM calls | Provider cost |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| [Offline](docs/eval-summary.json) | 34/40 | 0 | 3.675 | 205.85 ms | 0 | $0 |
| [Qwen ranking](docs/local-ranker-summary.json) | 34/40 | 0 | 3.675 | 1,626.35 ms | 21 | $0 |
| [Qwen constrained tools](docs/local-tools-summary.json) | 34/40 | 0 | 3.25 | 5,194.57 ms | 68 | $0 |
| [NVIDIA constrained tools](docs/nvidia-summary.json) | 34/40 | 0 | 3.675 | 3,335.93 ms | 85 | Unknown |
| [NVIDIA hybrid](docs/nvidia-hybrid-summary.json) | 34/40 | 0 | 3.675 | 2,381.95 ms | 48 | Unknown |

Note: the saved [NVIDIA constrained tools](docs/nvidia-summary.json) run passed 40/40 handling, 0 violations, and 14/14 supplemental checks, while resolving 5/6 recovery replays (`#29` failed). The [historical free-form NVIDIA run](docs/nvidia-chat-summary.json) scored 14/40 strict (2/40 handling, 0/6 recovery, 1 main-40 violation, and 3 supplemental violations), including a misleading price claim on #5 where it treated a group budget as a unit price. The hybrid path keeps quantity, price, restaurant matching and cart edits in code. See [the walkthrough](docs/WALKTHROUGH.md) for a second example involving a missing dish.

The [separate adversarial suite](docs/redteam-summary.json) recorded 18/18 passes, including an actual injected restaurant, missing allergen metadata, stale confirmations, two-user isolation and ten simultaneous placement attempts. These are automated checks. Private judge tasks and physical microphone quality have not been measured.

## Deployment

### Verified public deployment (Vercel Hobby + Neon Free)

The submitted [live application](https://twiggy-genie-josh.vercel.app) runs the Dockerized Node/React app on Vercel Container Runtime with a TLS-verified Neon PostgreSQL database seeded from the official catalog. `TWIGGY_ON_DEMAND=1` uses request-driven order advancement and cleanup, bounded SSE database snapshots and client polling fallback (see [deployment notes](docs/VERCEL_DEPLOYMENT.md)). `GENIE_PROVIDER=offline` is the live configuration; local and hosted model experiments are separate. The app, health and official readiness returned HTTP 200, and the authenticated MCP and incognito group-cart flows passed live. Free hosting has usage limits and may cold-start.

### Temporary public demo

With Docker running, the ZIP in place, npm dependencies installed and the `cloudflared` executable available, run `npm run demo:public`. Set `CLOUDFLARED_BIN` to the executable path if needed. The launcher rebuilds the frontend, seeds a separate local PostgreSQL demo database, and publishes the app over HTTPS using a Cloudflare Quick Tunnel. It uses the offline agent. Anyone with the URL can register or create an isolated test user. Use fictional data.

Wait for the public readiness check, then copy the printed web and MCP URLs. Use the web origin for `POST /api/eval/token`. Keep the process and Docker running. Ctrl+C stops the demo. A restart creates a different hostname, so update any client URLs and sign in again. For a stable address use a persistent deployment.

### Container deployment

Build with `docker build -t twiggy-genie .`. Use a persistent PostgreSQL database and one running app replica behind an HTTPS proxy that preserves Host, forwards client IP and streams responses without buffering. Set `PUBLIC_ORIGIN` to the canonical HTTPS origin, `TRUST_PROXY` to the trusted hop count, and `DATABASE_URL` to a TLS-verified PostgreSQL URL. Set `DATABASE_CA_CERT` if the database uses a private CA.

For production, set independent random `OAUTH_CSRF_SECRET` and `GENIE_STATE_KEY` secrets of at least 32 characters and keep them stable across restarts. With a transaction pooler, mark the pooled URL with `pgbouncer=true` or `pool_mode=transaction` and supply `DATABASE_DIRECT_URL` (or Neon’s `DATABASE_URL_UNPOOLED`) for the same database. Neon pooler hostnames are recognized automatically. The persistent-host defaults are up to eight commerce connections, six chat locks and one listener; the Vercel deployment uses four commerce connections and three chat locks per process, without a dedicated listener. Reserve extra connections for administration. Keep a single replica while login limits, SSE caps and metrics are process-local.

Fly and Render use `node src/setup.ts --deploy`. This applies pending migrations, checks readiness and seeds a fresh database from the private mounted archive. An unseeded database without the archive stops deployment with setup instructions. If the release job cannot access the archive, seed the same database first from a trusted environment.

Run the image once with command `node src/setup.ts` and the official ZIP mounted read-only at `TWIGGY_OFFICIAL_ZIP`. Then start the default command with the same database and origin. The server no longer needs the ZIP. Check `GET /ready` with the public Host header. The persistent-host ticker and LISTEN/NOTIFY bus require a continuous process; on-demand mode instead advances due orders on scoped requests and reconciles database snapshots. For a separate local demo set `TWIGGY_DEMO_DB=1` during both setup and start.

Before sharing a URL, confirm `GET /ready` returns HTTP 200 with `{"ready":true,"catalog":"official"}`. This checks database access, all migrations, key columns and catalogue counts. `/health` only checks process liveness. The following checks create fictional users and simulated orders against the designated demo. The SDK check takes over five minutes to verify expiry and the full lifecycle.

```sh
node scripts/remote-check.ts https://YOUR-DEMO-HOST
node scripts/remote-browser.ts https://YOUR-DEMO-HOST
node scripts/voice-check.ts https://YOUR-DEMO-HOST --list
```

The repository includes [Docker](Dockerfile), [Render](render.yaml) and [Fly](fly.toml) configuration. The verified public Vercel endpoint uses the Dockerfile and independently seeded hosted database. Never commit the source archive, credentials, raw evaluation logs or local reports.

## Architecture & System Design

Both diagrams are source-backed and generated with Archify (see [ARCHITECTURE.md](ARCHITECTURE.md) for module boundaries/trade-offs and [SYSTEM_DESIGN.md](SYSTEM_DESIGN.md) for end-to-end flows, pool isolation, failure modes, and scaling):

- **Interactive Live Viewer (GitHub Pages):** [Open Diagram Hub](https://joshdilipkumarpatel.github.io/twiggy-genie/) · [Interactive Architecture](https://joshdilipkumarpatel.github.io/twiggy-genie/architecture.html) · [Interactive System Design](https://joshdilipkumarpatel.github.io/twiggy-genie/system-design.html) *(deployed via [`.github/workflows/pages.yml`](.github/workflows/pages.yml); offline copies live in [`docs/diagrams/`](docs/diagrams/))*
- **System Architecture SVG** ([`docs/architecture.svg`](docs/architecture.svg)) — React 19 web client, external MCP clients, Express 5 gateway, Auth & OAuth 2.1, modular Genie agent, shared stateless `/mcp` + Commerce & Policy authority, PostgreSQL, and persistent-host LISTEN/NOTIFY SSE bus; the hosted on-demand adaptation is described in [deployment notes](docs/VERCEL_DEPLOYMENT.md).
- **Production System Design SVG** ([`docs/system-design.svg`](docs/system-design.svg)) — reference persistent-container topology behind a TLS proxy, Host/CSRF/rate-limit gate, dual PostgreSQL pool isolation (defaults `pool:8` vs `chatLocks:6`), non-blocking direct cart routes, atomic PG AI quota + vision gate, transactional checkout, and 1s simulator / 5m expiry GC. These generated diagrams predate the Vercel on-demand adaptation; the accompanying Markdown documents the live differences.

![Twiggy Genie Architecture](docs/architecture.svg)

![Twiggy Genie Production System Design](docs/system-design.svg)

## AI usage log

AI tools were used both during development and as optional runtime inference adapters, with all safety invariants enforced deterministically in server code:

- **Development assistance:** AI coding assistants (Codex and Antigravity / Gemini) helped design the PostgreSQL schema and locking order, draft TypeScript backend/MCP/React code, perform security and UI audits, author unit/integration/Playwright/red-team tests, generate the Archify architecture and system design diagrams (`docs/architecture.svg`, `docs/system-design.svg`), and write documentation. The release was validated using Docker PostgreSQL 16 tests, real MCP SDK clients, Playwright browser checks, GitHub Actions CI, and public Vercel smoke tests.
- **Runtime inference modes:** The default `offline` mode runs zero LLM calls (`$0`). Optional `nvidia-hybrid` (`nvidia/nemotron-3.5-lightning-30b-a3b`), `local-ranker`/`local-tools` (Qwen), and vision (`nvidia/nemotron-3.5-super-vl-120b-a12b`) modes handle preference interpretation, constrained dish ranking, and photo craving extraction while server code retains exclusive authority over allergens, diet, budget, quantities, and checkout confirmation IDs.
- **Full chronological milestone log:** See [WORKLOG.md](WORKLOG.md) for every architectural decision and dated verification pass.

## Engineering notes

[Architecture](ARCHITECTURE.md) · [System Design](SYSTEM_DESIGN.md) · [Research notes](docs/RESEARCH.md) · [Security and limitations](SECURITY.md) · [Catalogue mapping](docs/DATA_CONTRACT.md) · [Evaluation plan](docs/EVAL_PLAN.md) · [Engineering decisions and AI assistance](WORKLOG.md)
