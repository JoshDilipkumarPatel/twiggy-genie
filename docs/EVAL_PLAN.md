# Evaluating Genie

Run `npm run eval` with Docker running and the official ZIP available. The harness creates a fresh member for each of the 40 requests on an isolated PostgreSQL database. It invokes the server-side Genie turn handler and uses a real MCP client over HTTP. Browser rendering and the HTTP chat wrapper are covered separately in `scripts/browser-check.ts`.

The harness records tool calls, simulated approvals, latency, provider usage, and independent catalog, cart and database checks. Calls made solely for auditing are excluded from the agent total. Individual results stay in `test-results/official-eval.json`. The [aggregate report](eval-summary.json) contains no tokens, account details or raw source records.

## Interpretation

Keep every official intent in the denominator. The automated rubric evaluates dish suitability in addition to constraint and side-effect checks. A safe refusal can fail an expected order. The six missed outcomes involve an incompatible budget, an absent named restaurant, or missing cuisine inventory in the profile city. See [the breakdown](../README.md#breakdown-by-category-official-40-intents).

Five additional scenarios exercise real injected restaurants, high-value consent, edits after a review, and selection after suggestions. They are reported separately. The suite does not establish hidden-test performance or food safety outside this simulation.

For provider comparisons set the environment before running the same command. The default rules engine has no inference cost. Unknown model prices or usage should be reported as unavailable. Avoid mixing provider runs in a single summary.
