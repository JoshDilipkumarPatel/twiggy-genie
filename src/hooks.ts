import type { publishRealtime, subscribeRealtime } from './realtime.ts'
import type { recordToolCall } from './metrics.ts'

// Services can run without a web server. Bind transport adapters at startup.
type Hooks = {
  publish: typeof publishRealtime
  subscribe: typeof subscribeRealtime
  record: typeof recordToolCall
}
export const hooks: Hooks = {
  publish: () => {},
  subscribe: () => () => {},
  record: () => {},
}
export function configureHooks(adapters: Hooks) {
  Object.assign(hooks, adapters)
}
