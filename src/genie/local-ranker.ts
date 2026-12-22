import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { Fault } from '../errors.ts'
import type { Candidate } from './recovery.ts'
import type { Emit } from './planner.ts'

// Optional CPU-only inference. The model may reorder a safe shortlist. It
// cannot generate dish IDs, edit constraints or invoke a checkout operation.
export const rankerName = 'Qwen3-0.6B-Q8_0'
const expected = '9465e63a22add5354d9bb4b99e90117043c7124007664907259bd16d043bb031'
async function initialize() {
  const directory = join(process.cwd(), '.local')
  const modelPath = join(directory, 'ranker.gguf')
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(modelPath)) hash.update(chunk)
  if (hash.digest('hex') !== expected) throw Error('Unexpected GGUF checksum')
  const modulePath = join(directory, 'node_modules/node-llama-cpp/dist/index.js')
  const { getLlama, LlamaCompletion } = await import(pathToFileURL(modulePath).href)
  const llama = await getLlama({ gpu: false, build: 'never' })
  const model = await llama.loadModel({ modelPath })
  const context = await model.createContext({ contextSize: 1024, threads: 4 })
  const sequence = context.getSequence()
  const completion = new LlamaCompletion({ contextSequence: sequence })
  return { llama, sequence, completion }
}

let engine: ReturnType<typeof initialize> | undefined
let queue = Promise.resolve()
export async function localRank(text: string, shortlist: Candidate[], emit: Emit) {
  if (shortlist.length < 2) return
  const choices = shortlist.slice(0, 5)
  const lines = choices.map(({ d }, i) =>
    `${i + 1}. ${d.name}, ${d.cuisine}, INR ${d.total_inr}, ${d.eta_minutes} min, ${d.rating}/5`)
  const prompt = [
    'Pick the best eligible dish for the customer. Prefer the requested meal and cuisine, then price, speed and rating.',
    'Customer request ' + JSON.stringify(text.slice(0, 180)), ...lines,
    'Answer only with the number of the best option. Best option number ',
  ].join('\n')
  // One sequence per process. Clear it between users, even after a failed generation.
  const run = queue.then(async () => {
    const start = performance.now()
    const { llama, sequence, completion } = await (engine ??= initialize())
    await sequence.clearHistory()
    const meter = sequence.tokenMeter.getState()
    const grammar = await llama.createGrammar({ grammar: 'root ::= [1-' + choices.length + ']' })
    const raw = await completion.generateCompletion(prompt, { grammar, maxTokens: 1, temperature: 0, seed: 1 })
    const selected = Number(raw) - 1
    if (!Number.isInteger(selected) || !choices[selected]) throw new Fault('PROVIDER_ERROR')
    shortlist.unshift(...shortlist.splice(selected, 1))
    const used = sequence.tokenMeter.diff(meter)
    emit({ type: 'usage', provider: 'local-ranker', model: rankerName, llm_calls: 1,
      input_tokens: used.usedInputTokens, output_tokens: used.usedOutputTokens, cached_tokens: 0,
      cost_usd: 0, ms: Math.round(performance.now() - start), reranked: selected !== 0 })
  })
  queue = run.catch(() => {})
  await run
}

export async function closeRanker() {
  if (engine) {
    const current = await engine
    await current.llama.dispose()
    engine = undefined
  }
}
