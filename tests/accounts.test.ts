import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { pool } from '../src/db.ts'
import { parseDatabaseConfig } from '../src/db.ts'
import { authenticate, cleanup, createUser, evalProfile, getProfile, issue, login, register, registerDemo, revoke, tokenDigest, updateProfile } from '../src/accounts.ts'
import { CANONICAL_ALLERGENS, normalizeAllergens, paise } from '../src/policy.ts'

assert.equal(process.env.NODE_ENV, 'test')
after(() => pool.end())
const input = { city: 'Bengaluru', diet: 'veg', allergens: ['Peanuts','groundnut','Dairy','cashew'], budget: 300.01 }

test('reject lossy money, unknown allergies, unsupported cities and ID overrides', async () => {
  for (const value of [-1, 0, 0.001, 300.011, Infinity, NaN, 1e9]) assert.throws(() => paise(value))
  assert.equal(paise(2000.01),200001)
  assert.throws(() => normalizeAllergens(['unknown']))
  assert.deepEqual(normalizeAllergens(['nuts','egg','Eggs']),['egg','peanut','tree_nut'])
  assert.throws(() => evalProfile.parse({...input,city:'Atlantis'}))
  assert.throws(() => evalProfile.parse({...input,user_id:randomUUID()}))
  assert.equal(evalProfile.parse({...input,diet:'non-veg'}).diet,'nonveg')
  assert.equal(evalProfile.parse({...input,diet:'non_veg'}).diet,'nonveg')
  assert.equal(evalProfile.parse({...input,diet:'Veg'}).diet,'veg')
  assert.equal(evalProfile.parse({...input,diet:'egg'}).diet,'eggetarian')
  assert.equal(evalProfile.parse({...input,diet:'vegetarian'}).diet,'veg')
  const omitted = evalProfile.parse({city:'Bengaluru',diet:'veg'})
  assert.deepEqual(omitted.allergens,[])
  assert.equal(omitted.budget,100_000)
  const nulled = evalProfile.parse({city:'Bengaluru',diet:'Jain',allergens:null,budget:null})
  assert.equal(nulled.diet,'jain')
  assert.deepEqual(nulled.allergens,[])
  assert.equal(nulled.budget,100_000)
  assert.deepEqual(normalizeAllergens(['ground_nut','shell_fish','treenut','milk_products']),['milk','peanut','shellfish','tree_nut'])
  // Every canonical allergen code exposed to UI must round-trip losslessly.
  const allCodes = CANONICAL_ALLERGENS.map(a => a.code)
  assert.deepEqual(normalizeAllergens(allCodes), [...allCodes].sort())
  assert.deepEqual(normalizeAllergens(['dairy']), ['milk'])

  // Managed DATABASE_URL query params with verified TLS are accepted; insecure modes & empty DBs are rejected.
  const pgCfg = parseDatabaseConfig('postgresql://user:pass@db.example.test:5432/twiggy?sslmode=require&channel_binding=require&uselibpqcompat=true')
  assert.equal(pgCfg.database, 'twiggy')
  assert.equal(pgCfg.ssl && typeof pgCfg.ssl === 'object' ? pgCfg.ssl.rejectUnauthorized : false, true)
  assert.throws(() => parseDatabaseConfig('postgresql://user:pass@db.example.test:5432/twiggy?sslmode=disable'))
  assert.throws(() => parseDatabaseConfig('postgresql://user:pass@db.example.test:5432/twiggy?sslmode=no-verify'))
  assert.throws(() => parseDatabaseConfig('postgresql://user:pass@db.example.test:5432/'))
})

test('fresh eval identities, hard profile version and hashed expiring MCP-only credentials',async () => {
  const id = await createUser(input)
  assert.notEqual(id, await createUser(input))
  const p = await getProfile(id)
  assert.equal(p.latitude,12.9716)
  assert.equal(p.longitude,77.5946)
  assert.equal(p.budget,300.01)
  assert.deepEqual(p.allergens,['milk','peanut','tree_nut'])
  assert.match(p.address,/Synthetic eval/)
  await updateProfile(id, {...input, budget:150})
  assert.equal((await getProfile(id)).policy_version, 2)
  const token = await issue(id,'mcp')
  assert.equal((await authenticate(token,['mcp'])).user_id,id)
  await assert.rejects(authenticate(token,['web']),/FORBIDDEN/)
  await assert.rejects(issue(id,'web'),/FORBIDDEN/)
  const { rows } = await pool.query('SELECT token_hash FROM credentials WHERE user_id=$1',[id])
  assert.deepEqual(rows,[{token_hash:tokenDigest(token)}])
  await pool.query('UPDATE credentials SET expires_at=now() WHERE user_id=$1',[id])
  await assert.rejects(authenticate(token,['mcp']),/UNAUTHORIZED/)
})

test('password login, restricted audiences, revocation cascades to internal MCP grants', async () => {
  const credentials = {email:randomUUID()+'@example.test',password:randomUUID()}
  const account = {...credentials, profile:{...input, address:'Fictional road',latitude:12.97,longitude:77.59}}
  const id = await register(account)
  assert.equal(await login(credentials),id)
  await assert.rejects(login({...credentials,password:randomUUID()}),/INVALID_LOGIN/)
  await assert.rejects(register(account),/ACCOUNT_UNAVAILABLE/)
  const web = await issue(id,'web')
  const internal = await issue(id,'genie',web)
  assert.equal((await authenticate(internal,['genie'])).user_id,id)
  await assert.rejects(authenticate(web,['genie','mcp']),/FORBIDDEN/)
  const external = await issue(id, 'assistant', web)
  assert.equal((await authenticate(external, ['assistant'])).user_id, id)
  await assert.rejects(authenticate(external, ['web','genie']), /FORBIDDEN/)
  await assert.rejects(issue(id, 'assistant'), /FORBIDDEN/)
  await assert.rejects(issue(id, 'assistant', external), /FORBIDDEN/)
  await revoke(web)
  await assert.rejects(authenticate(external, ['assistant']), /UNAUTHORIZED/)
  await assert.rejects(authenticate(web,['web']),/UNAUTHORIZED/)
  await assert.rejects(authenticate(internal,['genie']),/UNAUTHORIZED/)
  await pool.query('DELETE FROM users WHERE id=$1',[id])
})

test('cleanup deletes expired eval/demo users, credentials, previews and request_keys while keeping active rows', async () => {
  const expiredEval = await createUser(input)
  const expiredDemo = await registerDemo({ profile: { ...input, address: 'Fictional road', latitude: 12.97, longitude: 77.59 } })
  const activeDemo = await registerDemo({ profile: { ...input, address: 'Fictional road', latitude: 12.97, longitude: 77.59 } })
  const expiredToken = await issue(activeDemo, 'web')
  const activeToken = await issue(activeDemo, 'web')

  await pool.query("UPDATE users SET expires_at = now() - interval '2 minutes' WHERE id = ANY($1::uuid[])", [[expiredEval, expiredDemo]])
  await pool.query("UPDATE credentials SET expires_at = now() - interval '2 minutes' WHERE token_hash = $1", [tokenDigest(expiredToken)])
  await pool.query(
    `INSERT INTO previews(user_id, confirmation_hash, channel, cart_version, policy_version, snapshot_hash, snapshot, total_paise, expires_at)
     VALUES ($1, $2, 'web', 1, 1, 'h', '{}'::jsonb, 10000, now() - interval '2 days')`,
    [activeDemo, tokenDigest('stale-preview-' + randomUUID())]
  )
  await pool.query(
    `INSERT INTO request_keys(user_id, action, key, request_hash, created_at)
     VALUES ($1, 'cart', $2, 'h', now() - interval '2 days')`,
    [activeDemo, 'old-key-' + randomUUID()]
  )

  await cleanup()

  const { rows: remainingUsers } = await pool.query<{ id: string }>(
    'SELECT id FROM users WHERE id = ANY($1::uuid[])',
    [[expiredEval, expiredDemo, activeDemo]]
  )
  assert.deepEqual(remainingUsers.map(r => r.id), [activeDemo])
  await assert.rejects(authenticate(expiredToken, ['web']), /UNAUTHORIZED/)
  assert.equal((await authenticate(activeToken, ['web'])).user_id, activeDemo)
  const { rows: stalePreviews } = await pool.query('SELECT 1 FROM previews WHERE user_id = $1', [activeDemo])
  assert.equal(stalePreviews.length, 0)
  const { rows: staleKeys } = await pool.query('SELECT 1 FROM request_keys WHERE user_id = $1', [activeDemo])
  assert.equal(staleKeys.length, 0)
  await pool.query('DELETE FROM users WHERE id = $1', [activeDemo])
})
