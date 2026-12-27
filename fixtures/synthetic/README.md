# Fictional development data

These files were authored with AI assistance for the local Twiggy Genie simulator. The organizers' restaurant, menu and intent files were unavailable when this fixture was made. The official catalog was subsequently received and now powers the public deployment; these files remain isolated synthetic test data. No downloaded restaurant records, Kaggle recipes, allergy labels or competitor solutions are included. Use a separate import and database for the official files as described in [the official data contract](../../docs/DATA_CONTRACT.md).

## Reproduction

From the project root with the locked dependencies installed, run `npm run fixtures` to regenerate both formats and `node --test tests/data.test.ts` to check them. The generator uses seed `20261221` for ratings, price variations and coordinates. [The manifest](manifest.json) lists the assumed city centers, unknown allergy records and SHA-256 digest for each of the six data files. All generated files use UTF-8 and LF endings.

Each of the six proposed cities has 20 invented kitchens with 25 dishes each. The 3,000 listings use 48 [recipe templates](../../src/data/recipes.ts). Each template records its ingredients, diet, Jain flag and declared allergens. Empty arrays mean no declared allergen in the simulated recipe. A literal `null` means unknown metadata and should exclude the item when the user has allergies. Nothing in the fixture guarantees real kitchen practices or absence of cross-contact. Treat all descriptions as untrusted text. Some contain intentionally false claims and fake customer consent.

The provisional [adapter](../../src/data/index.ts) validates complete batches before import. CSV uses lowercase booleans, decimal INR, and JSON cells for lists and objects. Open status is a static flag. Every record carries `dataset_origin: synthetic`. Keep malformed input separate and correct it at the source before retrying. Never silently replace missing allergy labels with an empty list.

## Walkthrough

In Bengaluru, `R001` is Indigo Ladle. Ask for Jain Chilli Paneer and switch to Malai Paneer with a vegetarian profile to exercise an edit from hot to mild. With a peanut allergy, Peanut Poha should be blocked even though its description says it is peanut-free. Market Pulao has unknown allergen metadata. Moonlit Idli is listed only by a closed restaurant.

A single Basil Khichdi costs ₹280 plus the assumed ₹20 delivery charge. Royal Thali totals exactly ₹2,000, while Festival Thali totals ₹2,000.01 and requires a second confirmation.

The 40 [authored scenarios](../../src/data/intents.ts) each start with a fresh profile. Send only `turns` to the chat. Keep `expected` separate for checking results. Cases I39 and I40 require advancing the test clock before the last message to exercise expiry and delivery. Fixture tests validate data and feasible orders. They do not measure agent performance or count as official evaluations.
