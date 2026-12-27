import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { MOJIBAKE_RE } from '../scripts/eval-heuristics.ts'

const mojibake = MOJIBAKE_RE
const decoder = new TextDecoder('utf-8', { fatal: true })

function collectFiles() {
  const files: string[] = []
  for (const root of ['README.md', 'ARCHITECTURE.md', 'SECURITY.md', 'WORKLOG.md', 'PROBLEM_STATEMENT.md', 'index.html']) {
    if (existsSync(root)) files.push(root)
  }
  const walk = (dir: string) => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/\.(ts|tsx|js|jsx|md|sql|html|css|svg)$/i.test(entry.name)) files.push(path)
    }
  }
  for (const dir of ['src', 'web', 'scripts', 'tests', 'docs', 'migrations']) walk(dir)
  return files
}

test('authored source and docs are valid UTF-8 with no mojibake', () => {
  const files = collectFiles()
  assert.ok(files.length > 20, 'Expected authored files to inspect')
  for (const file of files) {
    const text = decoder.decode(readFileSync(file))
    assert.doesNotMatch(text, mojibake, `Mojibake detected in ${file}`)
  }
})

test('key UI, Genie, and docs files preserve expected UTF-8 punctuation and currency symbols', () => {
  const flow = readFileSync('src/genie/replies.ts', 'utf8')
  assert.ok(flow.includes('₹'), 'src/genie/replies.ts should format INR with ₹')
  assert.ok(flow.includes(' × '), 'src/genie/replies.ts should format quantities with ×')
  assert.ok(flow.includes(' • '), 'src/genie/replies.ts should format summaries with •')

  const main = readFileSync('web/main.tsx', 'utf8')
  assert.ok(main.includes('What’s on the menu?'), 'web/main.tsx should contain clean UTF-8 apostrophe')
  assert.ok(main.includes('…'), 'web/main.tsx should contain clean UTF-8 ellipsis')

  const contract = readFileSync('docs/DATA_CONTRACT.md', 'utf8')
  assert.ok(contract.includes('—'), 'docs/DATA_CONTRACT.md should contain clean UTF-8 em dash')
  assert.ok(contract.includes('–'), 'docs/DATA_CONTRACT.md should contain clean UTF-8 en dash')
  assert.ok(contract.includes('×'), 'docs/DATA_CONTRACT.md should contain clean UTF-8 multiplication sign')
  assert.ok(contract.includes('≥'), 'docs/DATA_CONTRACT.md should contain clean UTF-8 >= symbol')
})
