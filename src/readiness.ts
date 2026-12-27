import { readdirSync } from 'node:fs'
import type { Pool, PoolClient } from 'pg'
import { catalogOrigin } from './data/config.ts'

export const requiredMigrations = readdirSync('migrations')
  .filter(file => /^\d+_.*\.sql$/.test(file)).sort()

// Resolve the live columns even when their tables are empty. A database
// with only the catalog, or a partially restored schema, cannot serve orders.
export async function databaseReady(db:Pool | PoolClient) {
  try {
    const result = await db.query(`
      SELECT 1 FROM fixture_version WHERE origin = $1
        AND (SELECT count(*) FROM restaurants) = 120
        AND (SELECT count(*) FROM dishes) = 3000
        AND NOT EXISTS (SELECT unnest($2::text[]) EXCEPT SELECT name FROM migrations)
        AND NOT EXISTS (
          SELECT c.kitchen_note,o.kitchen_note,s.preferences,f.credit_paise,p.photo
          FROM carts c, orders o, meal_settings s, meal_feedback f, delivery_photos p
          WHERE false
        )`, [catalogOrigin,requiredMigrations])
    return result.rowCount === 1
  } catch {
    return false
  }
}
