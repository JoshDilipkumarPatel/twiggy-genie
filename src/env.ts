import { existsSync } from 'node:fs'

// Load local .env automatically outside automated test runs so tests stay deterministic.
// Existing environment variables always take precedence over values in .env.
if (process.env.NODE_ENV !== 'test' && process.env.TWIGGY_DEMO_DB !== '1' && existsSync('.env')) {
  try {
    process.loadEnvFile('.env')
  } catch {
    // Ignore unreadable or malformed local .env; downstream checks report missing config clearly.
  }
}
