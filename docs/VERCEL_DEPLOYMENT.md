# Vercel deployment (Hobby + Neon Free)

The `deploy/vercel` branch preserves the existing Node/React application in its Dockerfile. Vercel Container Runtime is beta; production is not considered ready until the public HTTPS smoke tests pass.

- Vercel project: `twiggy-genie`; production hostname: `twiggy-genie-josh.vercel.app`.
- Neon: `twiggy-genie-db`, free plan, US East. No paid subscriptions or add-ons. Free plans have usage limits; monitor the dashboards.
- Production config: `DATABASE_URL` (pooled), `DATABASE_URL_UNPOOLED` (direct), `PUBLIC_ORIGIN`, `PORT=4317`, `TWIGGY_ON_DEMAND=1`, `TRUST_PROXY=1`, `GENIE_PROVIDER=offline`, `MCP_ALLOW_LOCAL_INSPECTOR=0`, `EVAL_TOKEN_ENABLED=1`, `PG_POOL_MAX=4`, `GENIE_MAX_CONCURRENT_CHATS=3`, `MAX_EVAL_USERS=300`, `OAUTH_CSRF_SECRET`, `GENIE_STATE_KEY`. Secret values belong only in Vercel, never in Git or logs. The offline rules provider uses no paid inference.
- Seed the official catalog privately using `TWIGGY_OFFICIAL_ZIP` and the direct Neon connection with `node src/setup.ts`. Do not commit the dataset archive or credentials. Migration/seed transactions are idempotent for the same digest. Windows DNS failed to resolve the Neon hostname although public DNS resolved it; the local (git-ignored) seed helper can fall back to HTTPS DNS for the exact host while preserving verified TLS.
- On-demand mode removes idle background intervals and PostgreSQL LISTEN connections, uses bounded SSE with periodic DB snapshots, and advances due orders through the existing transactional reads. Existing long-lived server mode remains the default locally.
- Local on-demand verification on 2026-12-27: full `npm run verify` exit 0, including the official 58-test suite, 40/40 correct request handling (34/40 strict fulfillment), 18/18 adversarial checks with zero bypasses, and proxy checks. Public HTTPS and deployment are not validated by local tests.

Release gate: official seed/readiness, production deployment, unauthenticated HTTPS UI/health/ready, isolated evaluator-account MCP tool listing and safe simulated order flow. Keep main unchanged until the hosted runtime is validated.
