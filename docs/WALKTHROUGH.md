# Twiggy Genie walkthrough

All orders are simulated. Use fictional accounts. Start with the official dataset and the default offline planner. The local Qwen and hosted NVIDIA comparisons run separately.

## Show the order flow

1. Create a vegetarian Bengaluru account with a peanut allergy and a ₹500 budget. Ask “Make it two” with an empty cart. Genie asks which dish to change.
2. Ask “Order something spicy under ₹300 in 30 minutes, no peanuts.” Open the tool trace and review the total including delivery. “Yes, but make it two” is an edit. When two exceed the cap, the original cart remains intact. Ask for a new review before confirming.
3. After approval, watch live updates. Try cancelling while the order is still placed or accepted. Cancellation needs its own approval.
4. With a fresh ₹3,000 account, say “Mujhe ek Mysore Masala Dosa from Chaat Hub 1 order kar do”. Open **Start group order**, create a link and open it in another signed-in browser profile in Bengaluru with the same budget. Add one dosa. Watch the host cart update and the earlier review disappear. Ask the host to make it six. The ₹2,078 total requires two separate approvals. Guests never receive checkout credentials.
5. Connect an MCP client with a fresh evaluation token as described in the README. Use the remote verification scripts only on a demo deployment. They register synthetic identities and create simulated orders.

## Show voice and separate deliveries

For one spoken list, try “Order two Pav Bhaji, three Masala Dosas and one Vada Pav” on a fictional Bengaluru account with ₹1,500 and no exclusions. In the tested quote, Sweet Corner 85 supplied the dosas in about 18 minutes and Urban Junction 109 supplied both other dishes in about 27 minutes. ₹836 and ₹296 included both delivery charges. The combined total was ₹1,132. Prices and ETAs depend on the menu and address. Try a peanut-excluding test profile separately to demonstrate “add the rest” and a fresh review.

With a fresh vegetarian Bengaluru profile and a ₹1,000 budget, tap the waveform and say “Could I get Pav Bhaji from Royal Darbar 61?” Wait for Genie to finish speaking. Ask “Can you also add Mysore Masala Dosa?” Genie finds another restaurant and keeps the Pav Bhaji. Check the two ETAs, delivery fees and combined total. “Create a group link” opens a private copy dialog and ends listening. A guest can choose a different restaurant and add an eligible item. The previous review will expire after an edit.

Restart voice chat and ask “Press order” to review. Say “Yes, place order” to approve the displayed total. For a high-value order, wait for the second review and say “Yes, confirm again”. Each restaurant has an independent timeline and cancel action.

## Why confirmation lives in code

A model can misinterpret a user or repeat a tool call. The commerce service binds a random preview secret to the user, channel, cart and policy versions, address and exact quote. It stores the digest, rechecks the state under database locks and enforces a five-minute expiry. Repeated placement of an already consumed preview returns the existing order. Totals above ₹2,000 require a second acknowledgement. Genie keeps the secret away from the model and checks an explicit affirmative against the active review. External MCP hosts must collect human consent themselves.

## When Genie asks or acts

A discovery request lists eligible options. An ambiguous edit gets a single clarifying question. A clear order request may edit the cart, followed by a review. An unavailable dish or restaurant requires a specific alternative selection. Bare “yes” cannot choose a substitute. The server enforces dietary, allergy, budget, availability and version checks on every mutation.

## Explain an evaluation failure

Three real failures drove concrete fixes, and one trade-off remains intentionally honest:

1. **Silent `milk`/`dairy` drop & `mealTier` dinner ranking (`30 → 34/40`):** Unifying canonical allergen codes preserved `milk` across Edit Profile saves. ETA-first ranking picked snacks or plain rice for dinner requests; ranking main courses before speed within eligible dishes raised strict success from `30/40` to `34/40`.
2. **Live `nvidia-chat` query-filter loop:** During initial live testing on `nvidia/nemotron-3.5-lightning-30b-a3b`, the model passed `query: "spicy veg"` alongside `spice: "hot"` and `diet: "veg"`, returning zero rows and looping 8 rounds. Updating the prompt rule to forbid filter words in `query`, raising the loop cap to 8 rounds, and deduplicating quote suffixes dropped Turn 1 to 2 tool calls and ~4.5s with 4 live dish cards.
3. **Constrained vs. free-form streaming (`40/40` vs `14/40` strict):** Across all 40 official intents, `nvidia-chat` recorded **0 unapproved placements** and **0 allergen/diet/budget cart mutations**, passing **10/11** allergy/diet refusals and **8/14** supplemental checks (all injections, wheat→gluten, Hinglish, weather, usual memory). However, it scored `14/40` strict (`7,345 ms` avg, `55.2%` prompt-cache hit rate) because it preferred conversational card selection over auto-carting (`7/40` reviews ready) and cited unit prices without multiplying by `qty=10` on infeasible `#5` (flagged `invalid alternative`, zero items added). That measured comparison proves why constrained tool schemas (`40/40`, `2.55s`, `0` violations) plus deterministic server policy beat pure prompting.

## Adversarial Red-Team & Interactive Voice Check

Run `npm run redteam` (`18/18 passed, 0 bypasses`) to demonstrate prompt-injection stripping, jailbreak/exfiltration blocking, wheat→gluten & `ALLERGEN_UNKNOWN` fail-closed guards, fee-inclusive budget checks, `>₹2,000` double confirmation, forged/expired/mutated tokens, cross-tenant IDOR, 10-way concurrent `place_order` idempotency, and vision-note injection blocking. Open **Inspector** in the left rail to watch live `Postgres LISTEN/NOTIFY` state, per-tool p50/p95 latency, LLM cache hit rate, and guardrail block counters.

For interactive partial multi-dish ordering, try `“Order one pav bhaji and two masala dosa”` on a vegetarian Bengaluru ₹500 account: Genie adds the eligible `Pav Bhaji` to your cart for review immediately, skips `2 × masala dosa` (exceeds budget), and displays quick-action chips (`Try 1 × masala dosa`, `Browse masala dosa`). In voice chat, approve with **`“confirm order”`** or **`“yes place order”`** (bare `“yes”` is still rejected), watch live tool badges while speaking, or tap the inline Confirm/Decline chips.

## Evidence boundaries

Use the README numbers for the exact run. Automated handling, original strict completion and follow-up recovery measure different outcomes. Neither a human review nor the private judge tasks have been scored. Temporary tunnels depend on the local machine and have no persistent hostname.
