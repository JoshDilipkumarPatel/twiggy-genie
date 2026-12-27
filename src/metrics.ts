export type RealtimeMode = 'pg_listen_notify' | 'local_fallback' | 'on_demand_poll'

export type RecentEvent = {
  at: string
  source: 'mcp' | 'genie' | 'web' | 'guardrail'
  name: string
  ok: boolean
  code?: string
  ms: number
}

const GUARDRAIL_CODES = new Set([
  'ALLERGEN_CONFLICT',
  'ALLERGEN_UNKNOWN',
  'UNKNOWN_ALLERGEN',
  'DIET_CONFLICT',
  'BUDGET_EXCEEDED',
  'ETA_EXCEEDED',
  'RESTAURANT_CLOSED',
  'HIGH_VALUE_CONFIRMATION_REQUIRED',
  'OUTSIDE_CITY',
  'STALE_PREVIEW',
  'CONFIRMATION_EXPIRED',
  'INVALID_CONFIRMATION',
  'PROMPT_INJECTION_BLOCKED',
  'DISCOVERY_ONLY',
  'GROUP_LIMITS',
])

const MAX_LATENCY_SAMPLES = 200
const MAX_EVENTS_PER_USER = 25

type ToolBucket = {
  calls: number
  errors: number
  samples: number[]
}

type LlmTotals = {
  provider: string
  model: string
  calls: number
  input_tokens: number
  output_tokens: number
  cached_tokens: number
  total_ms: number
}

const emptyLlmTotals = (): LlmTotals => ({
  provider: 'offline',
  model: 'rules-v1',
  calls: 0,
  input_tokens: 0,
  output_tokens: 0,
  cached_tokens: 0,
  total_ms: 0,
})

let realtimeMode: RealtimeMode = 'local_fallback'
const sseCounts = { orders: 0, group: 0 }
const userSseCounts = new Map<string, { orders: number; group: number }>()
const toolBuckets = new Map<string, ToolBucket>()
const guardrailCounts = new Map<string, number>()
const userEvents = new Map<string, RecentEvent[]>()
const userToolBuckets = new Map<string, Map<string, ToolBucket>>()
const userGuardrailCounts = new Map<string, Map<string, number>>()
const userLlmTotals = new Map<string, LlmTotals>()
const llmCallsByProvider = new Map<string, number>()

const llmTotals: LlmTotals = emptyLlmTotals()

function percentile(values: number[], q: number): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return Math.round(sorted[Math.max(0, Math.ceil(sorted.length * q) - 1)])
}

function pushUserEvent(userId: string, event: RecentEvent) {
  const list = userEvents.get(userId) ?? []
  list.unshift(event)
  if (list.length > MAX_EVENTS_PER_USER) list.length = MAX_EVENTS_PER_USER
  userEvents.delete(userId)
  userEvents.set(userId, list)
  if (userEvents.size > 500) {
    const oldest = userEvents.keys().next().value
    if (oldest) {
      userEvents.delete(oldest)
      userToolBuckets.delete(oldest)
      userGuardrailCounts.delete(oldest)
      userLlmTotals.delete(oldest)
    }
  }
}

export function setRealtimeMode(mode: RealtimeMode) {
  realtimeMode = mode
}

export function adjustSseCount(kind: 'orders' | 'group', delta: number, userId?: string) {
  sseCounts[kind] = Math.max(0, sseCounts[kind] + delta)
  if (userId) {
    const current = userSseCounts.get(userId) ?? { orders: 0, group: 0 }
    current[kind] = Math.max(0, current[kind] + delta)
    if (current.orders === 0 && current.group === 0) userSseCounts.delete(userId)
    else userSseCounts.set(userId, current)
  }
}

export function recordToolCall(
  userId: string,
  source: 'mcp' | 'genie' | 'web',
  tool: string,
  ms: number,
  ok: boolean,
  code?: string
) {
  const rounded = Math.round(ms)
  const bucket = toolBuckets.get(tool) ?? { calls: 0, errors: 0, samples: [] }
  bucket.calls++
  if (!ok) bucket.errors++
  bucket.samples.push(rounded)
  if (bucket.samples.length > MAX_LATENCY_SAMPLES) bucket.samples.shift()
  toolBuckets.set(tool, bucket)

  const uTools = userToolBuckets.get(userId) ?? new Map<string, ToolBucket>()
  const uBucket = uTools.get(tool) ?? { calls: 0, errors: 0, samples: [] }
  uBucket.calls++
  if (!ok) uBucket.errors++
  uBucket.samples.push(rounded)
  if (uBucket.samples.length > 50) uBucket.samples.shift()
  uTools.set(tool, uBucket)
  userToolBuckets.set(userId, uTools)

  if (!ok && code && GUARDRAIL_CODES.has(code)) {
    guardrailCounts.set(code, (guardrailCounts.get(code) ?? 0) + 1)
    const uGuard = userGuardrailCounts.get(userId) ?? new Map<string, number>()
    uGuard.set(code, (uGuard.get(code) ?? 0) + 1)
    userGuardrailCounts.set(userId, uGuard)
  }
  pushUserEvent(userId, {
    at: new Date().toISOString(),
    source,
    name: tool,
    ok,
    ...(code ? { code } : {}),
    ms: rounded,
  })
}

export function recordGuardrailEvent(userId: string, code: string, name = 'prompt_injection_shield') {
  guardrailCounts.set(code, (guardrailCounts.get(code) ?? 0) + 1)
  const uGuard = userGuardrailCounts.get(userId) ?? new Map<string, number>()
  uGuard.set(code, (uGuard.get(code) ?? 0) + 1)
  userGuardrailCounts.set(userId, uGuard)
  pushUserEvent(userId, {
    at: new Date().toISOString(),
    source: 'guardrail',
    name,
    ok: false,
    code,
    ms: 0,
  })
}

function addLlmUsage(
  target: LlmTotals,
  provider: string,
  model: string,
  calls: number,
  inputTokens: number | null,
  outputTokens: number | null,
  cachedTokens: number,
  ms: number
) {
  if (calls > 0 || target.calls === 0) {
    target.provider = provider
    target.model = model
  }
  target.calls += calls
  target.input_tokens += inputTokens ?? 0
  target.output_tokens += outputTokens ?? 0
  target.cached_tokens += cachedTokens
  target.total_ms += Math.round(ms)
}

export function recordLlmUsage(
  provider: string,
  model: string,
  calls: number,
  inputTokens: number | null,
  outputTokens: number | null,
  cachedTokens: number,
  ms: number,
  userId?: string
) {
  if (calls > 0) {
    llmCallsByProvider.set(provider, (llmCallsByProvider.get(provider) ?? 0) + calls)
  }
  addLlmUsage(llmTotals, provider, model, calls, inputTokens, outputTokens, cachedTokens, ms)
  if (userId) {
    const uTotals = userLlmTotals.get(userId) ?? emptyLlmTotals()
    addLlmUsage(uTotals, provider, model, calls, inputTokens, outputTokens, cachedTokens, ms)
    userLlmTotals.delete(userId)
    userLlmTotals.set(userId, uTotals)
    if (userLlmTotals.size > 500) {
      const oldest = userLlmTotals.keys().next().value
      if (oldest) userLlmTotals.delete(oldest)
    }
  }
}

export function getObservabilitySnapshot(userId: string) {
  const uTools = userToolBuckets.get(userId) ?? new Map<string, ToolBucket>()
  const uGuards = userGuardrailCounts.get(userId) ?? new Map<string, number>()
  const uSse = userSseCounts.get(userId) ?? { orders: 0, group: 0 }
  const uLlm = userLlmTotals.get(userId) ?? emptyLlmTotals()
  const tools = [...uTools.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, b]) => ({
      name,
      calls: b.calls,
      errors: b.errors,
      p50_ms: percentile(b.samples, 0.5),
      p95_ms: percentile(b.samples, 0.95),
    }))
  const guardrails = Object.fromEntries(
    [...uGuards.entries()].sort((a, b) => b[1] - a[1])
  )
  const cacheHitRate =
    uLlm.input_tokens > 0
      ? Number((uLlm.cached_tokens / uLlm.input_tokens).toFixed(3))
      : 0
  return {
    realtime_mode: realtimeMode,
    sse_connections: { ...uSse },
    tools,
    guardrails,
    guardrail_blocks_total: [...uGuards.values()].reduce((s, v) => s + v, 0),
    llm: { ...uLlm, cache_hit_rate: cacheHitRate },
    recent_events: (userEvents.get(userId) ?? []).slice(0, 15),
  }
}

function escLabel(val: string): string {
  return val.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\r', '\\r').replaceAll('\n', '\\n')
}

export function renderPrometheusMetrics(): string {
  const lines = [
    '# HELP twiggy_tool_calls_total Total commerce/MCP tool invocations.',
    '# TYPE twiggy_tool_calls_total counter',
  ]
  for (const [tool, b] of toolBuckets.entries()) {
    lines.push(`twiggy_tool_calls_total{tool="${escLabel(tool)}",status="ok"} ${b.calls - b.errors}`)
    lines.push(`twiggy_tool_calls_total{tool="${escLabel(tool)}",status="error"} ${b.errors}`)
  }
  lines.push('# HELP twiggy_guardrail_blocks_total Total server-enforced safety and policy blocks.')
  lines.push('# TYPE twiggy_guardrail_blocks_total counter')
  for (const [code, count] of guardrailCounts.entries()) {
    lines.push(`twiggy_guardrail_blocks_total{code="${escLabel(code)}"} ${count}`)
  }
  lines.push('# HELP twiggy_llm_calls_total Aggregate LLM inference calls observed.')
  lines.push('# TYPE twiggy_llm_calls_total counter')
  if (llmCallsByProvider.size === 0) {
    lines.push(`twiggy_llm_calls_total{provider="${escLabel(llmTotals.provider)}"} 0`)
  } else {
    for (const [provider, calls] of llmCallsByProvider.entries()) {
      lines.push(`twiggy_llm_calls_total{provider="${escLabel(provider)}"} ${calls}`)
    }
  }
  lines.push('# HELP twiggy_llm_tokens_total Aggregate LLM tokens observed.')
  lines.push('# TYPE twiggy_llm_tokens_total counter')
  lines.push(`twiggy_llm_tokens_total{type="input"} ${llmTotals.input_tokens}`)
  lines.push(`twiggy_llm_tokens_total{type="output"} ${llmTotals.output_tokens}`)
  lines.push(`twiggy_llm_tokens_total{type="cached"} ${llmTotals.cached_tokens}`)
  lines.push('# HELP twiggy_sse_connections Active SSE streams.')
  lines.push('# TYPE twiggy_sse_connections gauge')
  lines.push(`twiggy_sse_connections{stream="orders"} ${sseCounts.orders}`)
  lines.push(`twiggy_sse_connections{stream="group"} ${sseCounts.group}`)
  lines.push('# HELP twiggy_realtime_pg_active 1 if PostgreSQL LISTEN/NOTIFY listener is connected.')
  lines.push('# TYPE twiggy_realtime_pg_active gauge')
  lines.push(`twiggy_realtime_pg_active ${realtimeMode === 'pg_listen_notify' ? 1 : 0}`)
  return lines.join('\n') + '\n'
}
