import { runtime } from './config.ts'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { catalogOrigin } from './data/config.ts'

const testing = runtime.test
// Test runs must never seed or mutate the developer's deployment database.
export const databaseUrl = testing ? process.env.TWIGGY_TEST_DATABASE_URL : process.env.DATABASE_URL
if (testing && databaseUrl && databaseUrl === process.env.DATABASE_URL) {
  throw Error('TWIGGY_TEST_DATABASE_URL must identify a dedicated test database')
}
const demo = process.env.TWIGGY_DEMO_DB === '1' && !testing && catalogOrigin === 'official'
const demoName = process.env.TWIGGY_RELEASE_DEMO === '1' ? 'twiggy-genie-release-demo-v2' : 'twiggy-genie-demo-official-v1'
const name = demo ? demoName : catalogOrigin === 'official' ? (testing ? 'twiggy-genie-test-official-v1' : 'twiggy-genie-dev-official-v1') : 'twiggy-genie-test-v1'
const label = 'twiggy.genie.local'
const passwordFile = '/var/lib/postgresql/data/twiggy-app'
const docker = (...args: string[]) => execFileSync('docker', args, {
  encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000
}).trim()

function checkContainer() {
  if (docker('inspect', '--format', '{{index .Config.Labels "twiggy.genie.local"}}', name) !== name) {
    throw Error('Unexpected Docker container. Check the Twiggy local setup.')
  }
}

// Only bootstrap touches the container administrator. The disposable application
// login stays inside this dedicated Docker instance, outside the OneDrive tree.
export async function provision() {
  if (!docker('ps', '-a', '--filter', 'name=^/' + name + '$', '--format', '{{.Names}}')) {
    execFileSync('docker', ['run', '--detach', '--name', name, '--label', label + '=' + name,
      '--publish', '127.0.0.1::5432', '--env', 'POSTGRES_PASSWORD', '--env', 'POSTGRES_DB=twiggy',
      'postgres:16'], { windowsHide: true, env: { ...process.env, POSTGRES_PASSWORD: randomBytes(32).toString('hex') } })
  }
  checkContainer()
  if (docker('inspect', '--format', '{{.State.Running}}', name) !== 'true') docker('start', name)
  for (let i = 0; i < 60; i++) {
    try {
      docker('exec', name, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'twiggy')
      break
    } catch {
      if (i === 59) throw Error('PostgreSQL did not become ready.')
      await wait(500)
    }
  }
  const sql = `
    SELECT pg_advisory_xact_lock(5642980);
    DO $setup$
    DECLARE pwd text;
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='twiggy_app') THEN
        pwd := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
        EXECUTE format('CREATE ROLE twiggy_app LOGIN PASSWORD %L', pwd);
        EXECUTE format('COPY (SELECT %L) TO %L', pwd, '${passwordFile}');
      END IF;
    END $setup$;
    GRANT CONNECT ON DATABASE twiggy TO twiggy_app;
    GRANT USAGE, CREATE ON SCHEMA public TO twiggy_app;`
  docker('exec', name, 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'twiggy', '-c', sql)
}

export function localConfig() {
  checkContainer()
  if (docker('inspect', '--format', '{{.State.Running}}', name) !== 'true') {
    throw Error('Local PostgreSQL container (' + name + ') is stopped. Run npm run setup first.')
  }
  const endpoint = docker('port', name, '5432/tcp')
  if (!/^127\.0\.0\.1:\d+$/.test(endpoint)) throw Error('Expected a loopback-only database.')
  return { host: '127.0.0.1', port: Number(endpoint.split(':')[1]), database: 'twiggy',
    user: 'twiggy_app', password: docker('exec', name, 'cat', passwordFile) }
}
