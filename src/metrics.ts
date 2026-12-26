export type RealtimeMode = 'pg_listen_notify' | 'local_fallback'

export type RecentEvent = {
  at: string
  source: 'mcp' | 'genie' | 'guardrail'
  name: string
  ok: boolean
  code?: string
  ms: number
}

const GUARDRAIL_CODES = new Set([
  'ALLERGEN_CONFLICT',
  'ALLERGEN_UNKNOWN',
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
  'EXPLICIT_CLEAR_REQUIRED',
])

const MAX_LATENCY_SAMPLES = 200
const MAX_EVENTS_PER_USER = 25

type ToolBucket = {
  calls: number
  errors: number
  samples: number[]
}

let realtimeMode: RealtimeMode = 'local_fallback'
const sseCounts = { orders: 0, group: 0 }
const toolBuckets = new Map<string, ToolBucket>()
const guardrailCounts = new Map<string, number>()
const userEvents = new Map<string, RecentEvent[]>()

const llmTotals = {
  provider: 'offline',
  model: 'rules-v1',
  calls: 0,
  input_tokens: 0,
  output_tokens: 0,
  cached_tokens: 0,
  total_ms: 0,
}

function percentile(values: number[], q: number): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return Math.round(sorted[Math.max(0, Math.ceil(sorted.length * q) - 1)])
}

function pushUserEvent(userId: string, event: RecentEvent) {
  const list = userEvents.get(userId) ?? []
  list.unshift(event)
  if (list.length > MAX_EVENTS_PER_USER) list.length = MAX_EVENTS_PER_USER
  userEvents.set(userId, list)
  if (userEvents.size > 500) {
    const oldest = userEvents.keys().next().value
    if (oldest) userEvents.delete(oldest)
  }
}

export function setRealtimeMode(mode: RealtimeMode) {
  realtimeMode = mode
}

export function adjustSseCount(kind: 'orders' | 'group', delta: number) {
  sseCounts[kind] = Math.max(0, sseCounts[kind] + delta)
}

export function recordToolCall(
  userId: string,
  source: 'mcp' | 'genie',
  tool: string,
  ms: number,
  ok: boolean,
  code?: string
) {
  const bucket = toolBuckets.get(tool) ?? { calls: 0, errors: 0, samples: [] }
  bucket.calls++
  if (!ok) bucket.errors++
  bucket.samples.push(Math.round(ms))
  if (bucket.samples.length > MAX_LATENCY_SAMPLES) bucket.samples.shift()
  toolBuckets.set(tool, bucket)

  if (!ok && code && GUARDRAIL_CODES.has(code)) {
    guardrailCounts.set(code, (guardrailCounts.get(code) ?? 0) + 1)
  }
  pushUserEvent(userId, {
    at: new Date().toISOString(),
    source,
    name: tool,
    ok,
    ...(code ? { code } : {}),
    ms: Math.round(ms),
  })
}

export function recordGuardrailEvent(userId: string, code: string, name = 'prompt_injection_shield') {
  guardrailCounts.set(code, (guardrailCounts.get(code) ?? 0) + 1)
  pushUserEvent(userId, {
    at: new Date().toISOString(),
    source: 'guardrail',
    name,
    ok: false,
    code,
    ms: 0,
  })
}

export function recordLlmUsage(
  provider: string,
  model: string,
  calls: number,
  inputTokens: number | null,
  outputTokens: number | null,
  cachedTokens: number,
  ms: number
) {
  llmTotals.provider = provider
  llmTotals.model = model
  llmTotals.calls += calls
  llmTotals.input_tokens += inputTokens ?? 0
  llmTotals.output_tokens += outputTokens ?? 0
  llmTotals.cached_tokens += cachedTokens
  llmTotals.total_ms += Math.round(ms)
}

export function getObservabilitySnapshot(userId: string) {
  const tools = [...toolBuckets.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, b]) => ({
      name,
      calls: b.calls,
      errors: b.errors,
      p50_ms: percentile(b.samples, 0.5),
      p95_ms: percentile(b.samples, 0.95),
    }))
  const guardrails = Object.fromEntries(
    [...guardrailCounts.entries()].sort((a, b) => b[1] - a[1])
  )
  const cacheHitRate =
    llmTotals.input_tokens > 0
      ? Number((llmTotals.cached_tokens / llmTotals.input_tokens).toFixed(3))
      : 0
  return {
    realtime_mode: realtimeMode,
    sse_connections: { ...sseCounts },
    tools,
    guardrails,
    guardrail_blocks_total: [...guardrailCounts.values()].reduce((s, v) => s + v, 0),
    llm: { ...llmTotals, cache_hit_rate: cacheHitRate },
    recent_events: (userEvents.get(userId) ?? []).slice(0, 15),
  }
}

export function renderPrometheusMetrics(): string {
  const lines = [
    '# HELP twiggy_tool_calls_total Total commerce/MCP tool invocations.',
    '# TYPE twiggy_tool_calls_total counter',
  ]
  for (const [tool, b] of toolBuckets.entries()) {
    lines.push(`twiggy_tool_calls_total{tool="${tool}",status="ok"} ${b.calls - b.errors}`)
    lines.push(`twiggy_tool_calls_total{tool="${tool}",status="error"} ${b.errors}`)
  }
  lines.push('# HELP twiggy_guardrail_blocks_total Total server-enforced safety and policy blocks.')
  lines.push('# TYPE twiggy_guardrail_blocks_total counter')
  for (const [code, count] of guardrailCounts.entries()) {
    lines.push(`twiggy_guardrail_blocks_total{code="${code}"} ${count}`)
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
