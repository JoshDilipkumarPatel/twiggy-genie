# Vercel deployment (Hobby + Neon Free)

The `deploy/vercel` branch preserves the existing Node/React application in its Dockerfile. Vercel Container Runtime is beta; production is not considered ready until the public HTTPS smoke tests pass.

- Vercel project: `twiggy-genie`; production hostname: `twiggy-genie-josh.vercel.app`.
- Neon: `twiggy-genie-db`, free plan, US East. No paid subscriptions or add-ons. Free plans have usage limits; monitor the dashboards.
- Production config: `DATABASE_URL` (pooled), `DATABASE_URL_UNPOOLED` (direct), `PUBLIC_ORIGIN`, `PORT=4317`, `TWIGGY_ON_DEMAND=1`, `TRUST_PROXY=1`, `GENIE_PROVIDER=offline`, `MCP_ALLOW_LOCAL_INSPECTOR=0`, `EVAL_TOKEN_ENABLED=1`, `PG_POOL_MAX=4`, `GENIE_MAX_CONCURRENT_CHATS=3`, `MAX_EVAL_USERS=300`, `OAUTH_CSRF_SECRET`, `GENIE_STATE_KEY`. Secret values belong only in Vercel, never in Git or logs. The offline rules provider uses no paid inference.
- Seed the official catalog privately using `TWIGGY_OFFICIAL_ZIP` and the direct Neon connection with `node src/setup.ts`. Do not commit the dataset archive or credentials. Migration/seed transactions are idempotent for the same digest. Windows DNS failed to resolve the Neon hostname although public DNS resolved it; the local (git-ignored) seed helper can fall back to HTTPS DNS for the exact host while preserving verified TLS.
- On-demand mode removes idle background intervals and PostgreSQL LISTEN connections, uses bounded SSE with periodic DB snapshots, and advances due orders through the existing transactional reads. Existing long-lived server mode remains the default locally.
- Local on-demand verification on 2026-12-27: full `npm run verify` exit 0, including the official 58-test suite, 40/40 correct request handling (34/40 strict fulfillment), 18/18 adversarial checks with zero bypasses, and proxy checks. Public HTTPS and deployment are not validated by local tests.

Release gate: official seed/readiness, production deployment, unauthenticated HTTPS UI/health/ready, isolated evaluator-account MCP tool listing and safe simulated order flow. Keep main unchanged until the hosted runtime is validated.

## Live release evidence — 2026-12-27

- Seed succeeded with verified TLS and the private official archive: 17 migrations; 120 restaurants, 3,000 dishes, 40 intents; SHA-256 `c05d33d4d9099778d618b759b38c6c995690047e83b50cb12ba56ad35ce5c68f`.
- Production URL: https://twiggy-genie-josh.vercel.app ; public `/`, `/health`, `/ready` returned HTTP 200, readiness `official`. Production release commit `aa7a5aa9adfda190833cee699b1aace2d51617d4` (group-cart snapshot fix), deployment `dpl_4FbVmKGiZdPERh9ehGgsoAXXo7Ky`.
- The first hosted browser check caught a cross-instance group-cart UI refresh timeout. The browser had handled a local guest notice but not a changed database snapshot without a notice. `web/groups.tsx` now reconciles greater cart versions, including heartbeat retry when busy. Typecheck/build passed, latest public bundle verified.
- `node scripts/remote-check.ts https://twiggy-genie-josh.vercel.app` completed exit 0 on original runtime: eight tools/schema, isolation, search, menu, safety, stale approvals, checkout, tracking, cancellation, double approval, expiration and complete delivery history.
- `node scripts/remote-browser.ts https://twiggy-genie-josh.vercel.app` exit 0 after group fix: registration, ambiguity, diet/allergy/price traps, Hinglish edits, group join and contribution, owner cart refresh, fresh review, double confirmation and invite revocation, injection and no browser errors. All orders were simulated. Manual live walkthrough also verified a refused peanut request, a ₹361 dosa preview, confirmed delivery through all five stages, browsing, personalized recommendations, Lunch Club, meal planner, spending and order-help pages, assistant connection and inspector.
- Free tier only; the live planner is `offline rules-v1`. No hosted LLM inference claim. A connection credential was pasted into the private conversation; it was not saved to Git. Rotate it separately when ready, then reverify the Vercel connection.
