import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'

const tests = readdirSync('tests').filter(f => f.endsWith('.test.ts')).map(f => 'tests/' + f)
if (!tests.length) throw Error('No test files found')
const run = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...tests], {
  env: { ...process.env, NODE_ENV: 'test' }, stdio: 'inherit', windowsHide: true
})
process.exitCode = run.status ?? 1
