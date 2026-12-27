import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { configureQuotaStore, consumeHostedQuotaForUser } from '../src/genie/quota.ts'

assert.equal(process.env.NODE_ENV, 'test')
process.env.PG_POOL_MAX = '8'
process.env.GENIE_MAX_CONCURRENT_CHATS = '16'
const { tx, chatLimit, chatLocks, pool, parseDatabaseConfig, sessionDatabase } = await import('../src/db.ts')
const { lockUser } = await import('../src/genie/flow.ts')
after(async()=>{ await Promise.all([chatLocks.end(),pool.end()]) })

test('session-bound operations require a direct URL with a transaction pooler',()=>{
  const pooled = parseDatabaseConfig('postgresql://a:b@pool.test/app?pgbouncer=true')
  assert.throws(()=>sessionDatabase(pooled),/DATABASE_DIRECT_URL/)
  assert.throws(()=>sessionDatabase(pooled,'postgresql://a:b@pool.test/app?pool_mode=transaction'))
  assert.equal(sessionDatabase(pooled,'postgresql://a:b@db.test/app').host,'db.test')
})

test('slow turns leave the commerce pool available and shed excess chats', {timeout:12000}, async()=>{
  assert.equal(chatLimit,7)
  const ready=Promise.withResolvers<void>(), gate=Promise.withResolvers<void>()
  let entered=0
  const ids=Array.from({length:chatLimit},()=>randomUUID())
  const turns=ids.map(id=>lockUser(id,async()=>{
    if(++entered===chatLimit) ready.resolve()
    await gate.promise
    return (await pool.query('SELECT 1')).rowCount
  }))
  const done=Promise.all(turns)
  try {
    await Promise.race([ready.promise,done])
    assert.equal(chatLocks.totalCount,chatLimit)
    assert.equal(pool.totalCount,pool.idleCount)
    await assert.rejects(lockUser(randomUUID(),async()=>{}),{code:'CHAT_BUSY'})
    await Promise.all(Array.from({length:8},()=>pool.query('SELECT 1')))
  } finally {
    gate.resolve()
    assert.deepEqual(await done,Array(chatLimit).fill(1))
  }
  await lockUser(ids[0],async()=>{
    await assert.rejects(lockUser(ids[0],async()=>{}),{code:'CHAT_BUSY'})
  })
})

test('hosted quota checks both limits atomically and binds simultaneous users to their turns',async t=>{
  configureQuotaStore(tx)
  const env={...process.env}
  const a=randomUUID(), b=randomUUID()
  Object.assign(process.env,{TWIGGY_TEST_PG_QUOTA:'1',GENIE_MAX_HOSTED_CALLS:'2',GENIE_MAX_USER_HOSTED_CALLS:'1'})
  const cleanup=()=>pool.query("DELETE FROM hosted_quota WHERE bucket=ANY($1::text[])",[['global:chat','user:chat:'+a,'user:chat:'+b]])
  await cleanup()
  t.after(async()=>{process.env=env; await cleanup()})
  const use=()=>consumeHostedQuotaForUser('chat')
  await assert.rejects(use(),{code:'PROVIDER_ERROR'})
  await lockUser(a,use)
  await assert.rejects(lockUser(a,use),{code:'PROVIDER_ERROR'})
  await lockUser(b,use)
  await assert.rejects(lockUser(randomUUID(),use),{code:'PROVIDER_ERROR'})
  const {rows}=await pool.query("SELECT used FROM hosted_quota WHERE bucket='global:chat'")
  assert.equal(rows[0].used,2)

  // Blank optional quota env vars fall back to defaults instead of evaluating Number('') === 0.
  Object.assign(process.env, { GENIE_MAX_HOSTED_CALLS: '5', GENIE_MAX_USER_HOSTED_CALLS: '', GENIE_MAX_VISION_CALLS: '  ' })
  await lockUser(a, () => consumeHostedQuotaForUser('vision', a))
  await pool.query("DELETE FROM hosted_quota WHERE bucket=ANY($1::text[])", [['global:vision', 'user:vision:' + a]])
})
