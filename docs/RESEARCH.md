# Twiggy Genie — research notes
Status: design only | 21 Dec 2026

## What the brief actually requires
Three independently demonstrable interfaces: seeded commerce API, authenticated remote MCP at /mcp, and Genie chat using those same MCP tools. Evaluation accounts must be created by POST /api/eval/token with the exact profile contract. The core is not a chatbot recommendation demo: a tool-driven, multi-turn, isolated transaction must satisfy the stated constraints and finish only after a preview/confirmation. No real payments or real restaurant ordering are required; use the supplied fictional dataset and simulator.

## Primary sources reviewed
- [Swiggy MCP consumer setup](https://mcp.swiggy.com/builders/docs/start/consumer/) and [Food order tool](https://mcp.swiggy.com/builders/docs/reference/food/place_food_order/): real discovery/cart/checkout flow separates cart display and payment/confirmation. Use as workflow inspiration, not a copied implementation; Twiggy has its own fixed contract.
- [Shopify Cart MCP](https://shopify.dev/docs/agents/carts-and-checkout/cart-mcp) and [Checkout MCP](https://shopify.dev/docs/agents/carts-and-checkout/checkout-mcp): reversible cart preparation is distinct from checkout commitment. Separate browse, price, preview, consent and commit.
- [Official MCP 2026-07-28 specification](https://modelcontextprotocol.io/specification/2026-07-28/basic), [tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools), [release details](https://blog.modelcontextprotocol.io/posts/2026-07-28/): use official SDK; negotiate the actual protocol version with Inspector and evaluator, not custom JSON pretending to be MCP. New protocol has stateless transport, metadata and header requirements; test legacy negotiated clients too.
- [MCP TypeScript SDK server documentation](https://ts.sdk.modelcontextprotocol.io/server), [Python authorization](https://py.sdk.modelcontextprotocol.io/run/authorization/): Bearer credentials are verified at HTTP boundary. Resource/audience, expiry, scopes and ownership are independent checks. MCP tool schemas are not authorization.
- [OWASP AI agent security](https://cheatsheetseries.owasp.org/cheatsheets/AI_Agent_Security_Cheat_Sheet.html), [prompt injection](https://genai.owasp.org/llm2026/llm012026-prompt-injection/), [MCP security](https://cheatsheetseries.owasp.org/cheatsheets/MCP_Security_Cheat_Sheet.html): retrieved content is untrusted; execution and approval checks must not depend on an LLM obeying prompt instructions.
- [PostgreSQL row locks](https://www.postgresql.org/docs/current/explicit-locking.html): serialize cart/confirmation changes in transactions; verify concurrency using real integration tests.
- [OWASP password storage](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html), [session management](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html), [CSRF](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html): prefer established auth/session components, hashed secrets, secure cookies and server-verified origin/CSRF protections.
- [Vercel AI SDK](https://vercel.com/docs/ai-sdk), [approval guidance](https://domains.vercel.com/kb/prompts/add-human-approval-to-agent-actions): streaming tool events and human approval are useful; framework approval alone is not the commerce authorization boundary.

## Outcome
Recommend a typed modular monolith using Next.js/React, Node/TypeScript, PostgreSQL, official MCP SDK, and Vercel AI SDK (or documented provider equivalent). No separate vector database, multi-agent swarm, payment service, or distributed queues for this scope. Search and ranking 3,000 dishes deterministically in SQL. Start with contract and data audit; confirm official dataset/schema and expected intents first.

## Open inputs
The supplied catalog has been imported. See [the data contract](DATA_CONTRACT.md) and [evaluation method](EVAL_PLAN.md) for the implemented assumptions and results.
