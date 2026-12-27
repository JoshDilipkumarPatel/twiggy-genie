// Zero-Node Indian-food spelling matcher used by both server catalog discovery and browser Meals search.
// Supports exact/space-insensitive match, Indian vowel folding (ee/i, oo/u, aa/a, bh/b),
// Damerau distance 1 (words >= 4 chars), and bounded distance 2 (words >= 5 chars).

function foldPhonetic(word: string): string {
  return word
    .toLowerCase()
    .replace(/ee|ea|iy|ii/g, 'i')
    .replace(/oo|uu/g, 'u')
    .replace(/aa/g, 'a')
    .replace(/([a-z])\1+/g, '$1')
}

function damerau(a: string, b: string, maxDist: number): number {
  if (a === b) return 0
  if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1
  const la = a.length
  const lb = b.length
  const dp: number[][] = Array.from({ length: la + 1 }, () => new Array<number>(lb + 1).fill(0))
  for (let i = 0; i <= la; i++) dp[i][0] = i
  for (let j = 0; j <= lb; j++) dp[0][j] = j
  for (let i = 1; i <= la; i++) {
    let rowMin = maxDist + 1
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let val = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, dp[i - 2][j - 2] + 1)
      }
      dp[i][j] = val
      if (val < rowMin) rowMin = val
    }
    if (rowMin > maxDist) return maxDist + 1
  }
  return dp[la][lb]
}

function wordCost(input: string, target: string): number {
  if (input === target) return 0
  if (Math.min(input.length, target.length) < 4) return 99
  if (foldPhonetic(input) === foldPhonetic(target)) return 0.5
  const d1 = damerau(input, target, 1)
  if (d1 <= 1) return d1
  if (Math.min(input.length, target.length) >= 5) {
    const d2 = damerau(input, target, 2)
    if (d2 <= 2) return 1.8
  }
  return 99
}

function matchPhraseList(query: string, names: Iterable<string>, stripParen: boolean): string | undefined {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!tokens.length || tokens.length > 6 || tokens.some(t => !/^[a-z]{2,30}$/.test(t))) return
  const joinedQuery = tokens.join('')

  let best = 3
  const corrections = new Map<string, string>()

  for (const rawName of new Set(names)) {
    const cleanedDisplay = stripParen ? rawName.replace(/\s*\([^()]*\)/g, '').trim() : rawName.trim()
    const displayWords = cleanedDisplay.split(/[^a-zA-Z0-9]+/).filter(Boolean)
    const words = displayWords.map(w => w.toLowerCase())
    if (!words.length) continue

    // Space-insensitive single-word match (e.g. "ras malai" <-> "Rasmalai")
    if (tokens.length > 1) {
      for (let idx = 0; idx < words.length; idx++) {
        const word = words[idx]
        if (word === joinedQuery) {
          const key = word
          if (best > 0.4) {
            corrections.clear()
            best = 0.4
          }
          if (!corrections.has(key)) corrections.set(key, displayWords[idx] ?? word)
        }
      }
    }

    for (let i = 0; i <= words.length - tokens.length; i++) {
      const phrase = words.slice(i, i + tokens.length)
      let total = 0
      let exact = true
      let typos = 0
      for (let j = 0; j < tokens.length; j++) {
        if (phrase[j] === tokens[j]) continue
        exact = false
        const cost = wordCost(tokens[j], phrase[j])
        if (cost >= 99) {
          total = 99
          break
        }
        typos++
        total += cost
      }
      if (exact) return
      if (typos > 2 || total > 2.2 || total > best + 1e-6) continue
      const displayPhrase = displayWords.slice(i, i + tokens.length).join(' ') || phrase.join(' ')
      const key = displayPhrase.toLowerCase()
      if (total + 1e-6 < best) {
        corrections.clear()
        best = total
      }
      if (!corrections.has(key)) corrections.set(key, displayPhrase)
    }
  }
  if (corrections.size === 1) return [...corrections.values()][0]
}

// Match a contiguous phrase in one dish name. Never infer a restaurant,
// dietary filter or allergen from approximate text. Reject ambiguous spellings.
export function correctedDish(query: string, names: Iterable<string>) {
  return matchPhraseList(query, names, true)
}

// Suggest a restaurant spelling from eligible open restaurants in the user's city.
export function correctedRestaurant(query: string, names: Iterable<string>) {
  return matchPhraseList(query, names, false)
}
