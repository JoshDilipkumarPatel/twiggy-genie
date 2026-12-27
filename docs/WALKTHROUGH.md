# Twiggy Genie walkthrough

All orders are simulated. Use fictional accounts. Open [the live app](https://twiggy-genie-josh.vercel.app) in incognito and select a quick-start profile; it uses the seeded official dataset and offline planner. The local Qwen and hosted NVIDIA comparisons run separately.

## Show the order flow

1. Create a vegetarian Bengaluru account with a peanut allergy and a ₹500 budget. Ask “Make it two” with an empty cart. Genie asks which dish to change.
2. Ask “Order something spicy under ₹300 in 30 minutes, no peanuts.” Open the tool trace and review the total including delivery. “Yes, but make it two” is an edit. When two exceed the cap, the original cart remains intact. Ask for a new review before confirming.
3. After approval, watch live updates. Try cancelling while the order is still placed or accepted. Cancellation needs its own approval.
4. With a fresh ₹3,000 account, say “Mujhe ek Mysore Masala Dosa from Chaat Hub 1 order kar do”. Open **Start group order**, create a link and open it in another signed-in browser profile in Bengaluru with the same budget. Add one dosa. Watch the host cart update and the earlier review disappear. Ask the host to make it six. The ₹2,078 total requires two separate approvals. Guests never receive checkout credentials.
5. Connect a compatible Streamable HTTP MCP client to [the public MCP endpoint](https://twiggy-genie-josh.vercel.app/mcp) with OAuth or a fresh evaluation token as described in the [README](../README.md#mcp-contract). A bare browser GET returns HTTP 401 by design. Use the remote verification scripts only on a demo deployment. They register synthetic identities and create simulated orders.

## Show voice and separate deliveries

For one spoken list, try “Order two Pav Bhaji, three Masala Dosas and one Vada Pav” on a fictional Bengaluru account with ₹1,500 and no exclusions. In the tested quote, Sweet Corner 85 supplied the dosas in about 18 minutes and Urban Junction 109 supplied both other dishes in about 27 minutes. ₹836 and ₹296 included both delivery charges. The combined total was ₹1,132. Prices and ETAs depend on the menu and address. Repeat with a peanut exclusion. On an explicit order, the review lists the eligible lines and explains why Genie skipped Vada Pav. On a suggestion request, no items are added.

With a fresh vegetarian Bengaluru profile and a ₹1,000 budget, tap the waveform and say “Could I get Pav Bhaji from Royal Darbar 61?” Wait for Genie to finish speaking. Ask “Can you also add Mysore Masala Dosa?” Genie finds another restaurant and keeps the Pav Bhaji. Check the two ETAs, delivery fees and combined total. “Create a group link” opens a private copy dialog and ends listening. A guest can choose a different restaurant and add an eligible item. The previous review will expire after an edit.

Restart voice chat and ask “Press order” to review. Say “Yes, place order” to approve the displayed total. For a high-value order, wait for the second review and say “Yes, confirm again”. Each restaurant has an independent timeline and cancel action.

## Why confirmation lives in code

A model can misinterpret a user or repeat a tool call. The commerce service binds a random preview secret to the user, channel, cart and policy versions, address and exact quote. It stores the digest, rechecks the state under database locks and enforces a five-minute expiry. A retry before expiry returns the existing order. After expiry the caller must use order tracking. Totals above ₹2,000 require a second acknowledgement. Genie keeps the secret away from the model and checks an explicit affirmative against the active review. External MCP hosts must collect human consent themselves.

## When Genie asks or acts

A discovery request lists eligible options. An ambiguous edit gets a single clarifying question. A clear order request may edit the cart, followed by a review. An unavailable dish or restaurant requires a specific alternative selection. Bare “yes” cannot choose a substitute. The server enforces dietary, allergy, budget, availability and version checks on every mutation.

## Explain an evaluation failure

Use sample #15. A non-vegetarian Delhi customer asks for “chicken biryani for two”. There is no eligible chicken biryani in Delhi. An early search could match “chicken” in a dish and “biryani” in the restaurant name. A previous free-form provider also substituted a single chicken dish without a selection.

The planner now checks dish tokens against the actual dish and keeps the requested quantity in server code. The hybrid model can rank eligible options. It cannot change the quantity, invent a dish, or approve checkout. Genie offers alternatives and waits. “Yes” alone cannot select an alternative. Pick one, check that the review contains two portions, then approve.

The original request still counts as a strict failure. The saved offline and hybrid runs each scored **34/40 strict**, **34/34 feasible** and **40/40 handling**. The [historical free-form run](nvidia-chat-summary.json) scored 14/40 strict. Sample #5 exposed another failure in that run when the model treated ₹400 as the price limit for each of ten portions. With a ₹20 delivery fee, the actual limit per portion is (₹400 − ₹20) ÷ 10 = ₹38. The server computes that amount.

## Adversarial Red-Team & Interactive Voice Check

Run `npm run redteam` (`18/18 passed, 0 bypasses`) to demonstrate prompt-injection stripping, jailbreak/exfiltration blocking, wheat→gluten & `ALLERGEN_UNKNOWN` fail-closed guards, fee-inclusive budget checks, `>₹2,000` double confirmation, forged/expired/mutated tokens, cross-tenant IDOR, 10-way concurrent `place_order` idempotency, and vision-note injection blocking. Open **Inspector** in the left rail (and click **Refresh** after actions) to inspect live realtime mode (on-demand database updates on Vercel; LISTEN/NOTIFY on persistent hosts), per-tool p50/p95 latency, LLM cache hit rate, and guardrail block counters.

For interactive partial multi-dish ordering, try `“Order one pav bhaji and two masala dosa”` on a vegetarian Bengaluru ₹500 account: Genie adds the eligible `Pav Bhaji` to your cart for review immediately, skips `2 × masala dosa` (exceeds budget), and displays quick-action chips (`Try 1 × masala dosa`, `Browse masala dosa`). In voice chat, approve with **`“confirm order”`** or **`“yes place order”`** (bare `“yes”` is still rejected), watch live tool badges while speaking, or tap the inline Confirm/Decline chips.

## Evidence boundaries

Use the README numbers for the exact run. Automated handling, original strict completion and follow-up recovery measure different outcomes. Neither a human review nor the private judge tasks have been scored. The submitted Vercel/Neon URL is independent of the laptop; the temporary tunnel launcher is a separate local development option. The live browser and MCP smoke evidence is recorded in [deployment notes](VERCEL_DEPLOYMENT.md). Physical microphone quality and hidden judge cases remain unmeasured.
