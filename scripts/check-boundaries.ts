import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { posix } from 'node:path'

// Check static module declarations, including type-only cycles. The production
// build separately verifies that browser entries work without Node polyfills.
const graph = new Map<string, string[]>()
for (const root of ['src', 'web']) {
  for (const relative of readdirSync(root, { recursive: true })) {
    if (typeof relative !== 'string' || !/\.tsx?$/.test(relative)) continue
    const file = root + '/' + relative.replaceAll('\\', '/')
    const source = readFileSync(file, 'utf8')
    const imports = source.matchAll(/^(?:import|export)\s+(?:(?:type\s+)?(?:\{[^}]*\}|[\w* ,]+)\s+from\s+)?['"]([^'"]+)['"]/gm)
    const local: string[] = []
    for (const [statement, path] of imports) {
      const dest = path.startsWith('.') ? posix.join(posix.dirname(file), path) : path
      if (path.startsWith('.')) local.push(dest)
      if (file.startsWith('src/commerce/')) {
        assert.doesNotMatch(dest, /^(?:express$|src\/(?:routes\/|genie\/|(?:app|web-auth|accounts|metrics|realtime)\.ts$))/, file + ' imports ' + dest)
      }
      if (root === 'web' && !statement.startsWith('import type ')) {
        assert.ok(!dest.startsWith('node:') && (!dest.startsWith('src/') ||
          /^src\/(?:policy-constants|dish-search|shared\/(?:hinglish|devanagari))\.ts$/.test(dest)), file + ' imports ' + dest)
      }
    }
    if (/^src\/(?:routes\/|genie\/(?:routes|flow)\.ts$|mcp\.ts$)/.test(file)) {
      assert.doesNotMatch(source, /\b(?:pool|db)\.query\b/, file + ' uses SQL directly')
    }
    graph.set(file, local)
  }
}
const visited = new Set<string>()
function walk(file: string, chain: string[]) {
  assert.ok(!chain.includes(file), [...chain, file].join(' -> '))
  if (visited.has(file)) return
  visited.add(file)
  for (const dependency of graph.get(file) ?? []) walk(dependency, [...chain, file])
}
for (const file of graph.keys()) walk(file, [])
console.log('Static dependencies and route boundaries passed across', graph.size, 'source files.')
