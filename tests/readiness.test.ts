import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { pool } from '../src/db.ts'
import { databaseReady } from '../src/readiness.ts'

assert.equal(process.env.NODE_ENV,'test')
after(()=>pool.end())

test('readiness rejects a populated catalog with missing migrations or incomplete meal tables',async()=>{
  const client=await pool.connect()
  try {
    assert.equal(await databaseReady(client),true)
    await client.query('BEGIN')
    await client.query("CREATE TEMP TABLE migrations AS SELECT * FROM public.migrations WHERE name<'013'")
    assert.equal(await databaseReady(client),false)
    await client.query('DROP TABLE pg_temp.migrations')
    await client.query('SAVEPOINT quota_probe')
    await client.query('CREATE TEMP TABLE hosted_quota (bucket text)')
    assert.equal(await databaseReady(client),false)
    await client.query('ROLLBACK TO SAVEPOINT quota_probe')
    await client.query('CREATE TEMP TABLE delivery_photos (order_id uuid)')
    assert.equal(await databaseReady(client),false)
  }finally{
    await client.query('ROLLBACK')
    client.release()
  }
})
