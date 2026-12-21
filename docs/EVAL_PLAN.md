# Evaluating Genie

Run `npm run eval` with Docker running and the official ZIP available. The harness creates a fresh member for each of the 40 requests on an isolated PostgreSQL database. It invokes the server-side Genie turn handler and uses a real MCP client over HTTP. Browser rendering and the HTTP chat wrapper are covered separately in `scripts/browser-check.ts`.

The harness records tool calls, simulated approvals, latency, provider usage, and independent catalog, cart and database checks. Calls made solely for auditing are excluded from the agent total. Individual results stay in `test-results/official-eval.json`. The [aggregate report](eval-summary.json) contains no tokens, account details or raw source records.

## Interpretation

Keep every official intent in the denominator. The automated rubric evaluates dish suitability in addition to constraint and side-effect checks. A safe refusal can fail an expected order. The six missed outcomes involve an incompatible budget, an absent named restaurant, or missing cuisine inventory in the profile city. See [the breakdown](../README.md#breakdown-by-category-official-40-intents).

Five additional scenarios exercise real injected restaurants, high-value consent, edits after a review, and selection after suggestions. They are reported separately. The suite does not establish hidden-test performance or food safety outside this simulation.

## Recovery checks

For each order that the catalog audit marks infeasible, the harness checks the named target, city, price limit, mismatch explanation and exactly one question. It requires a successful read-only search, no cart changes, no pending approval and no orders. It checks stored choices against the original menu, restaurant, city, diet, profile allergens, quantity, delivery-inclusive price and any ETA cap. The checks use text patterns and structured data. They do not measure subjective appeal.

The integration test in `tests/genie-discovery.integration.ts` also replies “yes” before selecting anything and verifies no mutation. Where alternatives exist, it selects one and verifies a fresh cart preview without placement. Infeasible requests stay in the full denominator regardless of their recovery result. The catalog audit shares request parsing with Genie, so language parsing errors can affect both. For these six cases, the raw dish and restaurant names were checked separately.

For provider comparisons set the environment before running the same command. The default rules engine has no inference cost. Unknown model prices or usage should be reported as unavailable. Avoid mixing provider runs in a single summary.
