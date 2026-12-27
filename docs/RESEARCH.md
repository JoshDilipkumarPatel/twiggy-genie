# Twiggy Genie — Research & Design-to-Implementation Notes

**Status:** Completed — implemented & verified | 27 Dec 2026 *(original design research completed 21 Dec 2026)*

## What the brief required
Three independently demonstrable interfaces: a seeded commerce API, an authenticated remote MCP server at `/mcp`, and the Genie chat agent using those exact same MCP tools. Evaluation accounts are created by `POST /api/eval/token` with the exact profile contract. The core is a tool-driven, multi-turn, isolated transaction that enforces stated constraints in server code and completes only after preview and explicit confirmation. No real payments or real restaurant ordering are enabled; Twiggy uses the supplied fictional dataset and 5-stage simulator.

## Primary sources reviewed
- [Swiggy MCP consumer setup](https://mcp.swiggy.com/builders/docs/start/consumer/) and [Food order tool](https://mcp.swiggy.com/builders/docs/reference/food/place_food_order/): real discovery/cart/checkout flow separates cart display and payment/confirmation. Used as workflow inspiration, not a copied implementation; Twiggy implements its own fixed contract.
- [Shopify Cart MCP](https://shopify.dev/docs/agents/carts-and-checkout/cart-mcp) and [Checkout MCP](https://shopify.dev/docs/agents/carts-and-checkout/checkout-mcp): reversible cart preparation is distinct from checkout commitment. Separated browse, price, preview, consent, and commit.
- [Official MCP 2026-07-28 specification](https://modelcontextprotocol.io/specification/2026-07-28/basic), [tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools), [release details](https://blog.modelcontextprotocol.io/posts/2026-07-28/): used official `@modelcontextprotocol/sdk` (`StreamableHTTPServerTransport`) with protocol negotiation (`2025-11-25` and `2025-03-26`), RFC 9728 discovery, resources, and prompts.
- [MCP TypeScript SDK server documentation](https://ts.sdk.modelcontextprotocol.io/server), [Python authorization](https://py.sdk.modelcontextprotocol.io/run/authorization/): bearer credentials are verified at the HTTP boundary. Resource/audience, scope, expiry, and ownership are independent checks; tool schemas never act as authorization.
- [OWASP AI agent security](https://cheatsheetseries.owasp.org/cheatsheets/AI_Agent_Security_Cheat_Sheet.html), [prompt injection](https://genai.owasp.org/llm2026/llm012026-prompt-injection/), [MCP security](https://cheatsheetseries.owasp.org/cheatsheets/MCP_Security_Cheat_Sheet.html): retrieved content is untrusted; execution and approval checks live entirely outside LLM instructions.
- [PostgreSQL row locks](https://www.postgresql.org/docs/current/explicit-locking.html): mutating cart/confirmation changes execute inside `READ COMMITTED` transactions with canonical ascending lock order (`profiles -> carts -> previews -> orders`) and `FOR UPDATE SKIP LOCKED` for order progression.
- [OWASP password storage](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html), [session management](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html), [CSRF](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html): OWASP `scrypt` (`N=32768, r=8, p=1`), hashed 256-bit opaque bearer tokens with `parent_hash` cascading revocation, HttpOnly `SameSite=Lax` cookies, and server-verified `Origin` + `X-Twiggy-Request` CSRF checks.
- [Vercel AI SDK](https://vercel.com/docs/ai-sdk), [approval guidance](https://domains.vercel.com/kb/prompts/add-human-approval-to-agent-actions): streaming tool events and human approval are useful UX, while the real authorization boundary sits in server-side commerce transactions and HKDF + AES-256-GCM sealed preview tokens.

## Research-to-Implementation Mapping (21 Dec → 27 Dec 2026)

| Initial Design Choice (21 Dec) | Final Shipped Implementation (27 Dec) | Why It Evolved |
| --- | --- | --- |
| Next.js / React frontend | **React 19 + Vite 8** SPA served by Express 5 (`web/` → `dist/`) | Eliminates a second SSR runtime; keeps deployment to a single container and fast builds (`< 1s`). |
| Vercel AI SDK agent loop | **Hybrid server-controlled Genie** (`offline`, `nvidia-hybrid`, `local-ranker`, `local-tools`, read-only free-form adapters) | Unconstrained free-form tool calling scored only `14/40` strict with violations; keeping quantity, pricing, matching, and checkout tokens in server code achieved `34/40` strict (`34/34` feasible), `40/40` handling, and `0` violations. |
| Single bearer token auth | **OAuth 2.1 + S256 PKCE DCR** + scoped `web`/`mcp`/`genie`/`assistant` tokens + **24h expiring demo accounts** (`POST /api/auth/demo`) | Supports Claude/Cursor/Inspector flows cleanly with instant cascading logout revocation and isolated judge testing. |
| Basic SQL polling | **Persistent PostgreSQL LISTEN/NOTIFY + SSE; Vercel on-demand DB snapshot SSE** with watchdog polling fallback | Delivers live order tracking and group-cart updates with zero Redis/Kafka infrastructure cost. |
| Core ordering only | Added **split-kitchen deliveries**, **30m shared group carts**, **EN/Hinglish/Hindi voice** (with Devanagari transliteration), **Lunch Club / Meal Planner / Order Help**, **vision craving extraction**, and **18/18 red-team suite** | Implements the listed mandatory, good-to-have, and bonus features; published automated checks and live smoke tests cover specific flows, not hidden judge requirements or physical microphone accuracy. |

## Related Documentation
- [Verified Vercel deployment](VERCEL_DEPLOYMENT.md) — public runtime, free-plan limitations and live smoke results
- [README.md](../README.md) — Quick start, feature status, MCP contract & latest verified evaluation results
- [ARCHITECTURE.md](../ARCHITECTURE.md) — Module boundaries, schema & trade-offs
- [SYSTEM_DESIGN.md](../SYSTEM_DESIGN.md) — End-to-end flows, pool isolation, failure modes & scaling roadmap
- [DATA_CONTRACT.md](DATA_CONTRACT.md) — Official v1 catalog schema & simulation rules
- [EVAL_PLAN.md](EVAL_PLAN.md) — Evaluation methodology & reproduction guide
- [Interactive Diagrams](https://joshdilipkumarpatel.github.io/twiggy-genie/) — Live GitHub Pages Archify viewers (`architecture.html`, `system-design.html`)
