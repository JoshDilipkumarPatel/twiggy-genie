import { runtime } from './config.ts'
import { existsSync } from 'node:fs'

// Load local .env automatically outside automated test runs so tests stay deterministic.
// Existing environment variables always take precedence over values in .env.
if (!runtime.test && process.env.TWIGGY_DEMO_DB !== '1' && existsSync('.env')) {
  try {
    process.loadEnvFile('.env')
  } catch (error) {
    const code = (error as { code?: string })?.code
    console.warn(JSON.stringify({ event: 'env_file_load_failed', code: typeof code === 'string' ? code : 'PARSE_ERROR' }))
  }
}
