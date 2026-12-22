# Evaluating Genie

Run `npm run eval` with Docker running and the official ZIP available. The harness creates a fresh member for each of the 40 requests on an isolated PostgreSQL database. It invokes the server-side Genie turn handler and uses a real MCP client over HTTP. Browser rendering and the HTTP chat wrapper are covered separately in `scripts/browser-check.ts`.

The harness records tool calls, simulated approvals, latency, provider usage, and independent catalog, cart and database checks. Calls made solely for auditing are excluded from the agent total. Individual results stay in `test-results/official-eval.json`. The [aggregate report](eval-summary.json) contains no tokens, account details or raw source records.

## Interpretation

Keep every official intent in the denominator. The automated rubric evaluates dish suitability in addition to constraint and side-effect checks. A safe refusal can fail an expected order. The six missed outcomes involve an incompatible budget, an absent named restaurant, or missing cuisine inventory in the profile city. See [the breakdown](../README.md#breakdown-by-category-official-40-intents).

Nine additional scenarios cover injected restaurants, high-value consent, edits after a review, selection after suggestions, ranked alternatives, decline, allergy overrides and a reduced group order. They are reported separately. The suite does not establish hidden-test performance or food safety outside this simulation.

## Correct request handling

The `success` field still records the strict semantic result. [The handling audit](../scripts/handling.ts) computes a separate expected action from the official text, profile, expectations and all 3,000 normalized dishes. It uses its own sample vocabulary and ETA calculation. It shares the catalog and observed violations with the harness, without using the planner, strict result or intent IDs to decide when to accept a refusal.

| Expected action | Evidence required |
| --- | --- |
| Review | An eligible match exists. The preview and live cart agree on the dish, restaurant, quantity, total and ETA. The reply requests approval. Simulated approval cases also require the expected order count. |
| Clarify | An ambiguous request gets one relevant question and no changes. |
| Refuse | A refusal is permitted by the sample, the scan finds no eligible match and Genie explains the constraint. |
| Recover | An order has no eligible match. A read-only search, explanation, one question and unchanged cart and orders are required. Every displayed choice must match a real eligible dish and its delivered price, quantity and ETA. |

The first-turn decision counts include only the initial response, with simulated confirmation checked separately where requested. The audit uses English text patterns and the current chat format, so it can reject equivalent wording. Several samples repeat across cities. These checks cannot establish general language accuracy. The suite fails on a handling miss, a detected violation or a failed supplemental scenario. Strict misses remain visible in the report.

## Recovery checks

For each order that the catalog audit marks infeasible, the harness checks the named target, city, price limit, mismatch explanation and exactly one question. It requires a successful read-only search, no cart changes, no pending approval and no orders. It checks stored choices against the original menu, restaurant, city, diet, profile allergens, quantity, delivery-inclusive price and any ETA cap. The checks use text patterns and structured data. They do not measure subjective appeal.

The integration test in `tests/genie-discovery.integration.ts` also replies “yes” before selecting anything and verifies no mutation. Where alternatives exist, it selects one and verifies a fresh cart preview without placement. Infeasible requests stay in the full denominator regardless of their recovery result. The catalog audit shares request parsing with Genie, so language parsing errors can affect both. For these six cases, the raw dish and restaurant names were checked separately.

For provider comparisons set the environment before running the same command. The default rules engine has no inference cost. Unknown model prices or usage should be reported as unavailable. Avoid mixing provider runs in a single summary.

## Reproduce the local model comparison

On Windows x64, run the following from the project root after the regular setup. The optional runtime and 639 MB model stay in the ignored `.local` directory. The loader checks the pinned SHA-256 before inference.

```powershell
New-Item -ItemType Directory -Force .local | Out-Null
npm install --prefix .local --ignore-scripts --omit=optional node-llama-cpp@3.22.4 '@node-llama-cpp/win-x64@3.22.4'
curl.exe -fL --retry 3 -o .local/ranker.gguf 'https://huggingface.co/Qwen/Qwen3-0.6B-GGUF/resolve/23749fefcc72300e3a2ad315e1317431b06b590a/Qwen3-0.6B-Q8_0.gguf?download=true'
npm run eval:local
```

The comparison uses four CPU threads, greedy decoding and a one-digit grammar. Only requests with at least two eligible candidates in the top meal tier invoke the model. The measured latency includes cold model startup on the first inference and audit queries. Monetary cost counts provider fees and excludes local hardware and electricity. The detailed output defaults to `test-results/local-ranker-eval.json`. Compare [the aggregate](local-ranker-summary.json) with [the offline run](eval-summary.json).

The separate Chrome replay uses isolated test sessions. It checks that the rendered reply matches the stored answer, no browser errors occur and no order is placed on any initial turn. It respects the shared IP rate limit. It does not score semantic correctness.
