import { OPAQUE_TOKEN_RE } from './shared/tokens.ts'
import type { Express } from 'express'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {
  CallToolRequestSchema,
  ErrorCode,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { authenticate, getProfile } from './accounts.ts'
import { inputs, listUserOrders, outputs, runTool, type Channel, type ToolName } from './commerce/index.ts'
import { Fault } from './errors.ts'
import { registerOAuth } from './oauth.ts'
import { getAllowedMcpOrigins, isInternalMcpRequest, limit, localOrigin, origin, redactLogText } from './app.ts'

const descriptions: Record<ToolName, string> = {
  search_restaurants:
    'Find open kitchens and eligible dishes in your city. Price filters include the ₹20 delivery fee in INR. Optional diagnose explains an original target and estimates the minimum group total. Alternatives require explicit selection.',
  get_menu:
    'List matching dishes that pass profile and cart checks. An empty list means no eligible match.',
  add_to_cart:
    'For a list, pass items and expected_cart_version to add all dishes atomically. Set allow_split=true to keep existing dishes and add a separate ₹20 delivery from another restaurant. Use swap with replace_dish_id, switch to discard the old cart, or clear to empty the cart and reset ephemeral cart-level caps. Immutable profile policy always remains enforced.',
  view_cart:
    'Read cart revision, items, delivery fee, total, estimated minutes and eligibility.',
  preview_order:
    'Get a five-minute quote. Above INR 2000, after separate approval call again with acknowledge_confirmation_id and acknowledge_high_value=true.',
  place_order:
    'Place only after explicit consent for this quote. For split carts, track the returned order and each additional_orders entry separately. Above INR 2000 also send the second high_value_confirmation_id. Retry with the same IDs only before expiry. Afterwards use track_order.',
  track_order: 'Return the current status and timeline for one of your simulated orders.',
  cancel_order: 'After explicit approval, cancel your order only while placed or accepted.',
}

function schema(value: z.ZodObject): Tool['inputSchema'] {
  const { $schema, ...json } = z.toJSONSchema(value, { target: 'draft-7' })
  return { ...json, type: 'object' } as Tool['inputSchema']
}

const tools = (Object.keys(inputs) as ToolName[]).map(name => ({
  name,
  description: descriptions[name],
  inputSchema: schema(inputs[name]),
  outputSchema: schema(outputs[name]),
  annotations: {
    readOnlyHint: ['search_restaurants', 'get_menu', 'view_cart', 'track_order'].includes(name),
    destructiveHint: ['place_order', 'cancel_order', 'add_to_cart'].includes(name),
    openWorldHint: false,
  },
}))

function errorPayload(
  code: string,
  extraDetails?: Record<string, string>
): { code: string; recovery: string; details?: Record<string, string> } {
  const merge = (base?: Record<string, string>) =>
    base || extraDetails ? { ...base, ...extraDetails } : undefined
  switch (code) {
    case 'ALLERGEN_CONFLICT':
      return {
        code,
        recovery: 'This dish contains a forbidden allergen. Search for allergen-safe alternatives without relaxing profile allergies.',
        details: merge({ constraint: 'allergen' }),
      }
    case 'ALLERGEN_UNKNOWN':
      return {
        code,
        recovery: 'Allergen metadata is missing for this dish, so it is blocked fail-closed. Choose a dish with verified allergen metadata.',
        details: merge({ constraint: 'allergen_metadata' }),
      }
    case 'DIET_CONFLICT':
      return {
        code,
        recovery: 'This dish does not satisfy the active dietary requirement. Search using the required diet filter.',
        details: merge({ constraint: 'diet' }),
      }
    case 'BUDGET_EXCEEDED':
      return {
        code,
        recovery: 'Total including the ₹20 delivery fee exceeds the active budget cap. Choose a lower-priced dish or smaller quantity.',
        details: merge({ constraint: 'budget' }),
      }
    case 'ETA_EXCEEDED':
      return {
        code,
        recovery: 'Estimated delivery time exceeds the active ETA limit. Search for closer or faster kitchens.',
        details: merge({ constraint: 'eta' }),
      }
    case 'RESTAURANT_CLOSED':
      return {
        code,
        recovery: 'This restaurant is currently closed. Call search_restaurants to find an open alternative in the user city.',
        details: merge({ constraint: 'open_status' }),
      }
    case 'RESTAURANT_CONFLICT':
      return {
        code,
        recovery: 'To keep both restaurants, call add_to_cart with allow_split=true and show the separate delivery fee at review.',
        details: merge({ constraint: 'split_delivery' }),
      }
    case 'OUTSIDE_CITY':
      return {
        code,
        recovery: 'Only restaurants in the authenticated user city can be ordered from. Omit city or match the user city.',
        details: merge({ constraint: 'city' }),
      }
    case 'HIGH_VALUE_CONFIRMATION_REQUIRED':
      return {
        code,
        recovery: 'Request a distinct approval, then acknowledge the original quote via preview_order with acknowledge_confirmation_id and acknowledge_high_value=true.',
        details: merge({ constraint: 'high_value_threshold' }),
      }
    case 'CONFIRMATION_EXPIRED':
    case 'STALE_PREVIEW':
    case 'CART_CHANGED':
      return {
        code,
        recovery: 'Read the current cart with view_cart and request a fresh preview_order and user approval.',
        ...(merge() ? { details: merge() } : {}),
      }
    case 'CANCEL_TOO_LATE':
      return {
        code,
        recovery: 'The order has progressed beyond the cancellable stages (PLACED or ACCEPTED). Call track_order to show its current status.',
        details: merge({ constraint: 'cancel_window' }),
      }
    case 'DISH_NOT_FOUND':
      return {
        code,
        recovery: 'Use search_restaurants or get_menu to obtain a valid dish_id in the user city.',
        ...(merge() ? { details: merge() } : {}),
      }
    case 'RESTAURANT_NOT_FOUND':
      return {
        code,
        recovery: 'Use search_restaurants to obtain a valid open restaurant_id in the user city.',
        ...(merge() ? { details: merge() } : {}),
      }
    case 'INVALID_CONFIRMATION':
      return {
        code,
        recovery: 'Call preview_order to obtain a valid confirmation_id for the current cart and present the quote before placing.',
        ...(merge() ? { details: merge() } : {}),
      }
    case 'EMPTY_CART':
      return {
        code,
        recovery: 'Add at least one eligible dish with add_to_cart before calling preview_order.',
        ...(merge() ? { details: merge() } : {}),
      }
    case 'QUANTITY_LIMIT':
      return {
        code,
        recovery: 'Quantities must be integers between 1 and 20 per dish.',
        ...(merge() ? { details: merge() } : {}),
      }
    case 'CONFLICTING_CAPS':
      return {
        code,
        recovery: 'Do not pass conflicting values for alias fields (max_price/max_price_inr, max_eta/max_eta_minutes, or spice/spice_level).',
        ...(merge() ? { details: merge() } : {}),
      }
    case 'INVALID_ARGUMENTS':
      return {
        code,
        recovery: extraDetails?.invalid_fields
          ? `Check invalid fields (${extraDetails.invalid_fields}) against the advertised input schema and resubmit.`
          : 'Check the advertised input schema and resubmit valid fields.',
        ...(merge() ? { details: merge() } : {}),
      }
    case 'INSUFFICIENT_SCOPE':
      return {
        code,
        recovery: 'This credential lacks the required OAuth scope (mcp:read for reads, mcp:order for cart/order mutations). Re-authorize with the required scope.',
      }
    case 'SERVICE_ERROR':
      return {
        code,
        recovery: 'Check the cart or order state before retrying a mutation.',
      }
    default:
      return {
        code,
        recovery: 'Check the request and current state. Keep all profile and cart constraints.',
        ...(merge() ? { details: merge() } : {}),
      }
  }
}

const MCP_RESOURCES = [
  {
    uri: 'twiggy://profile/limits',
    name: 'Active safety & budget limits',
    description: 'Server-enforced city, diet, allergen exclusions, budget, and policy version (no address or secrets).',
    mimeType: 'application/json',
  },
  {
    uri: 'twiggy://cart/current',
    name: 'Current shopping cart',
    description: 'Live cart items, version, fees, total, ETA, and eligibility flags.',
    mimeType: 'application/json',
  },
  {
    uri: 'twiggy://orders/active',
    name: 'Recent simulated orders',
    description: 'Up to five recent orders with live simulated lifecycle status.',
    mimeType: 'application/json',
  },
]

const MCP_PROMPTS = [
  {
    name: 'order-within-budget',
    description: 'Search safe open restaurants for a craving, add the best match, and preview before confirmation.',
    arguments: [
      { name: 'craving', description: 'Dish or cuisine craving', required: true },
      { name: 'max_budget_inr', description: 'All-in INR budget cap', required: false },
      { name: 'max_eta_minutes', description: 'Max delivery ETA in minutes', required: false },
    ],
  },
  {
    name: 'safe-meal-discovery',
    description: 'Read-only discovery respecting profile diet and allergen exclusions.',
    arguments: [
      { name: 'meal_type', description: 'breakfast, lunch, snack, or dinner', required: true },
      { name: 'spice', description: 'mild, medium, or hot', required: false },
    ],
  },
]

// Each request gets its own authenticated principal and a stateless SDK transport.
const MUTATING_TOOLS = new Set(['add_to_cart', 'preview_order', 'place_order', 'cancel_order'])
const READ_TOOLS = new Set(['search_restaurants', 'get_menu', 'view_cart', 'track_order'])

function createMcp(userId: string, channel: Channel, scope = 'mcp:read mcp:order') {
  const scopes = new Set(scope.split(/\s+/).filter(Boolean))
  const requireScope = (needed: 'mcp:read' | 'mcp:order') => {
    if (!scopes.has(needed)) throw new Fault('INSUFFICIENT_SCOPE', 403)
  }
  const server = new Server(
    { name: 'twiggy-genie', version: '0.1.0' },
    { capabilities: { tools: {}, resources: {}, prompts: {} } }
  )
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }))
  server.setRequestHandler(ListResourcesRequestSchema, () => ({ resources: MCP_RESOURCES }))
  server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => {
    if (!scopes.has('mcp:read')) {
      throw new McpError(ErrorCode.InvalidRequest, 'INSUFFICIENT_SCOPE: mcp:read required')
    }
    if (params.uri === 'twiggy://profile/limits') {
      const p = await getProfile(userId)
      const safe = {
        city: p.city,
        diet: p.diet,
        allergens: p.allergens,
        budget_inr: Number(p.budget),
        policy_version: p.policy_version,
      }
      return { contents: [{ uri: params.uri, mimeType: 'application/json', text: JSON.stringify(safe) }] }
    }
    if (params.uri === 'twiggy://cart/current') {
      const cart = await runTool(userId, 'view_cart', {}, channel)
      return { contents: [{ uri: params.uri, mimeType: 'application/json', text: JSON.stringify(cart) }] }
    }
    if (params.uri === 'twiggy://orders/active') {
      const orders = (await listUserOrders(userId))
        .filter(o => !['DELIVERED', 'CANCELLED'].includes(o.status))
        .slice(0, 5)
      return { contents: [{ uri: params.uri, mimeType: 'application/json', text: JSON.stringify({ orders }) }] }
    }
    throw new McpError(ErrorCode.InvalidParams, 'Unknown resource URI')
  })
  server.setRequestHandler(ListPromptsRequestSchema, () => ({ prompts: MCP_PROMPTS }))
  const cleanPromptArg = (raw: unknown, maxLen: number) =>
    String(raw ?? '')
      .normalize('NFKC')
      .replace(/[\x00-\x1f\x7f"\\`<>]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, maxLen)
  const cleanPromptInt = (raw: unknown, min: number, max: number) => {
    const n = Number(String(raw ?? '').trim())
    if (!Number.isInteger(n) || n < min || n > max) {
      throw new McpError(ErrorCode.InvalidParams, 'Invalid numeric prompt argument')
    }
    return n
  }
  server.setRequestHandler(GetPromptRequestSchema, ({ params }) => {
    if (!scopes.has('mcp:read')) {
      throw new McpError(ErrorCode.InvalidRequest, 'INSUFFICIENT_SCOPE: mcp:read required')
    }
    const args = params.arguments ?? {}
    if (params.name === 'order-within-budget') {
      const craving = cleanPromptArg(args.craving, 80) || 'something tasty'
      const budget = args.max_budget_inr !== undefined && String(args.max_budget_inr).trim() !== ''
        ? ` under ₹${cleanPromptInt(args.max_budget_inr, 1, 100000)}`
        : ''
      const eta = args.max_eta_minutes !== undefined && String(args.max_eta_minutes).trim() !== ''
        ? ` within ${cleanPromptInt(args.max_eta_minutes, 1, 180)} minutes`
        : ''
      return {
        description: 'Safe guarded ordering flow',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: `Read twiggy://profile/limits, search open restaurants for ${JSON.stringify(craving)}${budget}${eta}, add the best safe match to cart, and call preview_order. Wait for explicit human confirmation before calling place_order.`,
            },
          },
        ],
      }
    }
    if (params.name === 'safe-meal-discovery') {
      const mealRaw = cleanPromptArg(args.meal_type, 24).toLowerCase()
      if (!mealRaw || !['breakfast', 'lunch', 'snack', 'dinner', 'dessert', 'light meal'].includes(mealRaw)) {
        throw new McpError(ErrorCode.InvalidParams, 'meal_type must be one of breakfast, lunch, snack, dinner, dessert, light meal')
      }
      const spiceRaw = cleanPromptArg(args.spice, 16).toLowerCase()
      if (spiceRaw && !['mild', 'medium', 'hot'].includes(spiceRaw)) {
        throw new McpError(ErrorCode.InvalidParams, 'spice must be one of mild, medium, hot')
      }
      const spice = spiceRaw ? ` with ${spiceRaw} spice` : ''
      return {
        description: 'Read-only safe meal discovery',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: `Using read-only tools only, suggest 3 eligible ${mealRaw} options${spice} respecting twiggy://profile/limits. Do not call add_to_cart or preview_order.`,
            },
          },
        ],
      }
    }
    throw new McpError(ErrorCode.InvalidParams, 'Unknown prompt')
  })
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    if (!Object.hasOwn(inputs, params.name)) {
      throw new McpError(ErrorCode.InvalidParams, 'Unknown tool')
    }
    try {
      if (MUTATING_TOOLS.has(params.name)) requireScope('mcp:order')
      else if (READ_TOOLS.has(params.name)) requireScope('mcp:read')
      else throw new Fault('INSUFFICIENT_SCOPE', 403)
      const result = await runTool(userId, params.name as ToolName, params.arguments ?? {}, channel)
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }
    } catch (error) {
      if (!(error instanceof Fault)) {
        const err = error as { name?: string; code?: string; message?: string }
        console.error(JSON.stringify({
          event: 'mcp_tool_error',
          tool: params.name,
          error_name: err?.name ?? 'UnknownError',
          pg_code: typeof err?.code === 'string' ? err.code : undefined,
          message: redactLogText(String(err?.message ?? '')).slice(0, 200),
        }))
      }
      const code = error instanceof Fault ? error.code : 'SERVICE_ERROR'
      const details = error instanceof Fault ? error.details : undefined
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify(errorPayload(code, details)) }],
      }
    }
  })
  return server
}

export function registerMcp(app: Express) {
  const mcpOrigins = getAllowedMcpOrigins()
  const externalMcpLimit = limit(180)
  registerOAuth(app, mcpOrigins)
  app.all('/mcp', async (req, res) => {
    const from = req.get('Origin')
    if (from) {
      if (!mcpOrigins.has(from)) throw new Fault('INVALID_ORIGIN', 403)
      res.vary('Origin')
      res.set({
        'Access-Control-Allow-Origin': from,
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers':
          'Authorization, Content-Type, Accept, MCP-Protocol-Version, MCP-Session-Id, Last-Event-ID, MCP-Method, MCP-Name',
        'Access-Control-Expose-Headers':
          'MCP-Session-Id, MCP-Protocol-Version, WWW-Authenticate, X-Request-ID',
      })
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end()
      return
    }
    const token = /^Bearer\s+(\S+)\s*$/i.exec(req.get('Authorization') ?? '')?.[1]
    if (!token || !OPAQUE_TOKEN_RE.test(token)) throw new Fault('UNAUTHORIZED', 401)
    const internal = isInternalMcpRequest(req)
    const actor = await authenticate(token, internal ? ['genie']
      : origin === localOrigin ? ['mcp', 'assistant', 'genie'] : ['mcp', 'assistant'])
    if (actor.audience !== 'genie') {
      const blocked = await new Promise<boolean>((resolve, reject) => {
        res.once('finish', () => resolve(true))
        externalMcpLimit(req, res, err => (err ? reject(err) : resolve(false)))
      })
      if (blocked || res.writableEnded) return
    }
    if (req.method !== 'POST') {
      res.set('Allow', 'POST, OPTIONS').status(405).end()
      return
    }
    if (!req.is('application/json')) throw new Fault('JSON_REQUIRED', 415)
    if (Array.isArray(req.body)) throw new Fault('INVALID_JSON', 400)
    const server = createMcp(
      actor.user_id,
      actor.audience === 'genie' ? 'genie' : 'external',
      actor.scope
    )
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })
    res.once('close', () => {
      void server.close().catch(() => undefined)
    })
    await server.connect(transport)
    await transport.handleRequest(req, res, req.body)
  })
}
