import { chatLimit, chatLocks } from '../db.ts'
import { withQuotaUser } from './quota.ts'
import { Fault } from '../errors.ts'

let activeChats = 0

export async function lockUser<T>(id: string, work: () => Promise<T>): Promise<T> {
  if (activeChats >= chatLimit) throw new Fault('CHAT_BUSY', 429)
  activeChats++
  let db: import('pg').PoolClient | undefined
  let locked = false
  let broken = false
  try {
    db = await chatLocks.connect()
    locked = (await db.query('SELECT pg_try_advisory_lock(hashtextextended($1, 94732)) AS locked', [id])).rows[0].locked
    if (!locked) throw new Fault('CHAT_BUSY', 409)
    return await withQuotaUser(id, work)
  } finally {
    try {
      if (locked && db) {
        await db.query('SELECT pg_advisory_unlock(hashtextextended($1, 94732))', [id])
      }
    } catch {
      broken = true
    }
    db?.release(broken)
    activeChats--
  }
}
