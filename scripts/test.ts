import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'

const unit = process.argv.includes('--unit')
const independent = new Set([
  'data', 'encoding', 'eval-heuristics', 'hinglish-voice', 'local-tools', 'meal-list', 'nvidia',
  'provider', 'recovery', 'safety', 'discovery',
].map(name => name + '.test.ts'))
const tests = readdirSync('tests').filter(f => unit ? independent.has(f) : f.endsWith('.test.ts')).map(f => 'tests/' + f)
// Some test modules import the pool through shared validators. Use an inert
// local endpoint for this subset so no developer DB or Docker is contacted.
const env = { ...process.env, NODE_ENV: 'test', TWIGGY_DATASET: 'synthetic' }
if (unit) Object.assign(env, { TWIGGY_TEST_DATABASE_URL: 'postgresql://unit:unused@127.0.0.1:1/unit' })
if (!tests.length) throw Error('No test files found')
const run = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...tests], {
  env, stdio: 'inherit', windowsHide: true
})
process.exitCode = run.status ?? 1
