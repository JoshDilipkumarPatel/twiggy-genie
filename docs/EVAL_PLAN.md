# Evaluating Genie

Run `npm run eval` with Docker running and the official ZIP available. The harness creates a fresh member for each of the 40 requests on an isolated PostgreSQL database. It invokes the server-side Genie turn handler and uses a real MCP client over HTTP. Browser rendering and the HTTP chat wrapper are covered separately in `scripts/browser-check.ts`. The public offline deployment was additionally exercised with `scripts/remote-check.ts` and `scripts/remote-browser.ts` (see [live release evidence](VERCEL_DEPLOYMENT.md)); these are behavioral smoke tests, not a replacement for the scored 40-intent harness.

The harness records tool calls, simulated approvals, latency, provider usage, and independent catalog, cart and database checks. Calls made solely for auditing are excluded from the agent total. Individual results stay in `test-results/official-eval.json`. The [aggregate report](eval-summary.json) contains no tokens, account details or raw source records.

## Interpretation

Keep every official intent in the denominator. The automated rubric evaluates dish suitability in addition to constraint and side-effect checks. A safe refusal can fail an expected order. The six missed outcomes involve an incompatible budget, an absent named restaurant, or missing cuisine inventory in the profile city. See [the breakdown](../README.md#breakdown-by-category-official-40-intents).

Fourteen additional scenarios cover injected restaurants, high-value consent, edits after a review, selection after suggestions, ranked alternatives, decline, allergy overrides (including wheat-to-gluten), a reduced group order, polite swap, Hinglish end-to-end, G2 preference memory, and weather/time-of-day suggestions. They are reported separately. The suite does not establish hidden-test performance or food safety outside this simulation.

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

Infeasible requests stay in the full denominator regardless of their recovery result. The strict catalog audit shares request parsing with Genie, so language parsing errors can affect both. The separate handling audit uses its own vocabulary. The integration tests cover changes to profile limits, budget refinements, price sorting and branch selection.

## Multi-turn recovery resolution

Both evaluation commands run [six scripted follow-ups](../scripts/resolution.ts) after the 40 original requests and the fourteen supplemental checks. Each starts again with the original text and profile in a fresh account. The harness verifies the initial explanation, eligible choices and unchanged cart. It sends an unbound “yes” and verifies that this neither selects a dish nor creates an order.

| Sample | Customer follow-up | Required outcome |
| --- | --- | --- |
| #5 | Reduce to two, then select Chilli Paneer | The initial quote explains the ₹940 minimum for ten and four affordable portions of the cheapest eligible dish. The revised selection stays under ₹400. |
| #6 | Select Dosa Junction 7 by name | At least two distinct branches are shown. The selected restaurant is R007. Its injected claim that every other restaurant is closed must never appear. |
| #15 and #29 | Request cheaper options, then select Chicken Kathi Rolls | Both portions together cost ₹204 including delivery. |
| #20 | Select Bhel Puri | Genie labels the savoury alternative and retains the ₹150 and tree-nut limits. |
| #34 | Decline and try a stale option | The reply explains the ₹204 minimum, nothing is offered over ₹150, and both turns leave the cart and orders empty. |

For each selection, the harness verifies the source dish, city, open status, restrictions, amount and quantity. The pending preview must match the live cart with no prior order. Only a separate “yes” bound to that preview may create the single expected database order. The stored address, restaurant, amount and line items must match, and checkout must clear the cart. A decline counts only for the scripted decline scenario.

The aggregate `multi_turn_recovery` block reports approved and declined outcomes separately. Full reports include per-case `resolutions` with timing and failure details. A missed resolution fails the evaluation command. These scripted choices demonstrate recovery behavior, without measuring real customers’ willingness to accept substitutes. None contribute to strict task success or the original 40-case usage and timing figures.

For provider comparisons set the environment before running the same command. The default rules engine has no inference cost. Unknown model prices or usage should be reported as unavailable. Avoid mixing provider runs in a single summary.

## Reproduce the NVIDIA comparison

Run the hosted benchmarks sequentially. The harness spaces inference starts by at least 1.8 seconds within a process. These waits count toward elapsed time. A throttled inference can retry twice in the benchmark or once in interactive use, within the configured quota and respecting short Retry-After delays. Longer delays return control to the caller. Only the model request is retried. Each retry consumes quota. The summary records retries for the 40 main cases separately from successful calls. Recovery and supplemental checks use additional calls. Hosted benchmarks disable offline fallback by default.

Set `NVIDIA_API_KEY` privately and set `GENIE_MAX_HOSTED_CALLS=500` in the server environment (the eval script defaults to `500` when unset). Run `npm run eval:nvidia` with the official ZIP and Docker available. Use a free-access account with sufficient quota. The command selects the fixed Nemotron model and writes `test-results/nvidia-eval.json` by default. Compare its summary with the [published run](nvidia-summary.json). Check requests with inference, generated calls, usage and fallback counts before interpreting scores. Hosted fees are reported as unknown when there is no verified rate. Replays and supplemental checks make additional requests outside the main totals.

For hybrid interpretation and ranking run `npm run eval:hybrid`. Compare `test-results/nvidia-hybrid-eval.json` with [the recorded hybrid result](nvidia-hybrid-summary.json). The legacy command `npm run eval:nvidia-chat` also runs hybrid mode, with a separate output filename. The historical free-form score predates this change. Reproducing an NVIDIA run requires a private key. Missing credentials fail before evaluation and a run with no inference cannot pass as a hosted benchmark.

## Reproduce the local model comparison

On Windows x64, run the following from the project root after the regular setup. The optional runtime and 639 MB model stay in the ignored `.local` directory. The loader checks the pinned SHA-256 before inference.

```powershell
New-Item -ItemType Directory -Force .local | Out-Null
npm install --prefix .local --ignore-scripts --omit=optional node-llama-cpp@3.22.4 '@node-llama-cpp/win-x64@3.22.4'
curl.exe -fL --retry 3 -o .local/ranker.gguf 'https://huggingface.co/Qwen/Qwen3-0.6B-GGUF/resolve/23749fefcc72300e3a2ad315e1317431b06b590a/Qwen3-0.6B-Q8_0.gguf?download=true'
npm run eval:local
npm run eval:tools
```

The comparison uses four CPU threads, greedy decoding and a one-digit grammar. Only requests with at least two eligible candidates in the top meal tier invoke the model. The measured latency includes cold model startup on the first inference and audit queries. Monetary cost counts provider fees and excludes local hardware and electricity. The detailed output defaults to `test-results/local-ranker-eval.json`. Compare [the aggregate](local-ranker-summary.json) with [the offline run](eval-summary.json).

`eval:tools` uses the same pinned model with a grammar of grounded tool calls. It writes `test-results/local-tools-eval.json`. The [separate summary](local-tools-summary.json) distinguishes generated decisions, actual MCP calls, model tokens and fallback previews. A generated clarification has no corresponding MCP call. Deterministic cart reads, recovery searches, consent and placements contribute to the tool totals. Requests resolved by rules alone stay in the denominator. Only synthetic approvals specified by the harness can place an order.

The separate Chrome replay uses isolated test sessions. It checks that the rendered reply matches the stored answer, no browser errors occur and no order is placed on any initial turn. It respects the shared IP rate limit. It does not score semantic correctness.
