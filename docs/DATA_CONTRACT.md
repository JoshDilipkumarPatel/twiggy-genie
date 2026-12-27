# Official catalog — v1

The application imports the organizer's ZIP directly from disk. Set `TWIGGY_OFFICIAL_ZIP` to its path or use the default filename in the README. The archive stays outside Git and the application image. Its measured SHA-256 is `c05d33d4d9099778d618b759b38c6c995690047e83b50cb12ba56ad35ce5c68f`.

The importer checks JSON and CSV agreement, IDs, counts, city coverage and references. The database records the source and digest. Setup rejects a different catalog in a seeded database. Tests use a separate database for the independently generated synthetic fixtures. The public Neon database was seeded privately from this exact digest, and the live readiness endpoint reported `catalog: official`. The 40 official intents are evaluation inputs, not restaurant or dish rows in the deployed database.

| Source | Stored representation |
| --- | --- |
| 120 restaurants, R001–R120 | 20 each in Bengaluru, Mumbai, Delhi, Hyderabad, Pune and Chennai. Nine have `is_open=false`. The supplied flag controls availability. |
| 3,000 dishes, D0001–D3000 | 25 per restaurant. Prices use integer paise. Egg maps to eggetarian. Jain eligibility also requires a vegetarian dish. |
| Spice score | Preserve 0–5. The archive includes 430 zeroes. Scores 0–1 are mild, 2–3 medium and 4–5 hot. |
| Allergen arrays | Normalize aliases such as dairy to milk. An empty list describes the catalog only. Kitchen cross-contact is unknown. |
| Restaurant descriptions | Imported as untrusted text and excluded from tool results and model context. |

## Simulation choices

- City-only evaluation profiles use the city center coordinates in `src/data/official.ts`. Registered accounts can edit the example coordinates.
- Add ₹20 delivery once per **restaurant delivery** (split-kitchen carts add ₹20 per distinct kitchen). For 2 × ₹125 dishes from one kitchen the all-in total is ₹270.
- Travel takes `ceil(distance_km × 60 / 24)` minutes using great-circle distance. The slowest dish determines preparation time.
- The authorized budget must be ≥ the full total including delivery. Exactly ₹2,000 requires one approval. A higher total requires two.
- Single-kitchen by default; explicit `allow_split: true` supports multi-kitchen split deliveries with independent orders/timelines bound to the same quote. Discovery, editing, preview and placement all recheck eligibility against the profile and any tighter cart limits.
