import { runtime } from './config.ts'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { deepStrictEqual, equal } from 'node:assert/strict'
import { paise } from './policy.ts'

if (process.argv.includes('--test')) process.env.NODE_ENV = 'test'
await import('./env.ts')
const { databaseUrl, provision } = await import('./local-db.ts')
if (!runtime.production && !databaseUrl) await provision()
const { createMigrationClient, pool } = await import('./db.ts')
const { requiredMigrations, databaseReady } = await import('./readiness.ts')
const hash = (text: string) => createHash('sha256').update(text.replaceAll('\r\n','\n')).digest('hex')

async function migrate() {
  const client = createMigrationClient()
  await client.connect()
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock(5642981)')
    await client.query('CREATE TABLE IF NOT EXISTS migrations(name text PRIMARY KEY, digest text NOT NULL)')
    for (const file of requiredMigrations) {
      const sql = readFileSync('migrations/' + file, 'utf8')
      const { rows } = await client.query('SELECT digest FROM migrations WHERE name=$1', [file])
      if (rows.length) {
        equal(rows[0].digest, hash(sql), 'Changed applied migration ' + file)
        continue
      }
      await client.query(sql)
      await client.query('INSERT INTO migrations VALUES ($1,$2)', [file, hash(sql)])
      console.log('Applied', file)
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    await client.end().catch(() => undefined)
  }
}

async function seed() {
  const {catalogOrigin}=await import('./data/config.ts')
  const data = catalogOrigin==='official' ? (await import('./data/official.ts')).loadOfficial() : await (async()=>{
    const {loadFixtures}=await import('./data/index.ts')
    const f=loadFixtures('json')
    deepStrictEqual(loadFixtures('csv'),f,'JSON and CSV disagree')
    return {digest:hash(JSON.stringify(f)),intents:f.intents,
      restaurants:f.restaurants.map(r=>({...r,open_hours:null,price_band:null})),
      dishes:f.dishes.map(({price_inr,...rest})=>({...rest,price_paise:paise(price_inr),spice_score:null}))}
  })()
  const {digest,restaurants,dishes,intents}=data
  const client = createMigrationClient()
  await client.connect()
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock(5642981)')
    const current=await client.query('SELECT origin,digest FROM fixture_version')
    if(current.rowCount){
      deepStrictEqual(current.rows,[{origin:catalogOrigin,digest}],'Catalog changed: use a separate isolated database')
    }else{
      await client.query('INSERT INTO restaurants SELECT * FROM jsonb_populate_recordset(NULL::restaurants,$1::jsonb)',[JSON.stringify(restaurants)])
      await client.query('INSERT INTO dishes SELECT * FROM jsonb_populate_recordset(NULL::dishes,$1::jsonb)',[JSON.stringify(dishes)])
      await client.query('INSERT INTO fixture_version VALUES ($1,$2)',[catalogOrigin,digest])
    }
    deepStrictEqual((await client.query('SELECT * FROM restaurants ORDER BY restaurant_id')).rows,restaurants)
    deepStrictEqual((await client.query('SELECT * FROM dishes ORDER BY dish_id')).rows,dishes)
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    await client.end().catch(() => undefined)
  }
  console.log({database:runtime.test?'test':'dev',origin:catalogOrigin,digest,
    restaurants:restaurants.length,dishes:dishes.length,intents:intents.length})
}

try {
  await migrate()
  if (process.argv.includes('--deploy')) {
    if (!await databaseReady(pool)) {
      if (!process.env.TWIGGY_OFFICIAL_ZIP) throw Error('Empty or incomplete database. Mount the official ZIP and set TWIGGY_OFFICIAL_ZIP, or run a one-time seed job with node src/setup.ts before deploying.')
      await seed()
      if (!await databaseReady(pool)) throw Error('Catalog seed failed the readiness check')
    }
  } else if (!process.argv.includes('--migrate-only')) await seed()
} finally {
  await pool.end()
}
