import { spawnSync } from 'node:child_process'
import { loadOfficial } from '../src/data/official.ts'

// Always use the isolated Docker databases. Never reuse a deployment URL,
// private provider configuration, or a single database across both catalogs.
const npm = process.env.npm_execpath
if (!npm) throw Error('Run this check via npm run verify')
const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV:'test', GENIE_PROVIDER:'offline', TWIGGY_WEATHER_OFFLINE:'1' }
for (const key of ['PUBLIC_ORIGIN','TRUST_PROXY','TWIGGY_BIND_ALL','DATABASE_URL','TWIGGY_TEST_DATABASE_URL',
  'TWIGGY_EVAL_OUTPUT','NVIDIA_API_KEY','TWIGGY_DATASET','TWIGGY_DEMO_DB']) delete env[key]
for (const task of ['typecheck','check:boundaries','test:unit','build','test:catalog','setup:test','test','test:official','eval','redteam','test:proxy']) {
  if (task === 'setup:test') {
    const data = loadOfficial()
    console.log('Validated official dataset', data.digest)
  }
  const result = spawnSync(process.execPath, [npm,'run',task], {
    stdio:'inherit', windowsHide:true, env:task === 'build' ? {...env,NODE_ENV:'production'} : env
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    console.error('Verification stopped at npm run ' + task + '.')
    if (task === 'setup:test') {
      console.error('Check that docker info works in this terminal with Linux containers, then rerun npm run verify.')
    }
    process.exit(result.status ?? 1)
  }
}
