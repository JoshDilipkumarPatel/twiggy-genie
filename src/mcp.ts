import type { Express } from 'express'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { authenticate, createUser, evalProfile, issue } from './accounts.ts'
import { inputs, outputs, runTool, type Channel, type ToolName } from './commerce/index.ts'
import { Fault } from './errors.ts'
import { allowedOrigins, limit, localOrigin, origin } from './web-auth.ts'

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
    'Place only after explicit consent for this quote. For split carts, track the returned order and each additional_orders entry separately. Above INR 2000 also send the second high_value_confirmation_id. Reuse the same IDs to resolve a retry.',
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

function errorPayload(code: string): { code: string; recovery: string; details?: Record<string, string> } {
  switch (code) {
    case 'ALLERGEN_CONFLICT':
      return {
        code,
        recovery: 'This dish contains a forbidden allergen. Search for allergen-safe alternatives without relaxing profile allergies.',
        details: { constraint: 'allergen' },
      }
    case 'ALLERGEN_UNKNOWN':
      return {
        code,
        recovery: 'Allergen metadata is missing for this dish, so it is blocked fail-closed. Choose a dish with verified allergen metadata.',
        details: { constraint: 'allergen_metadata' },
      }
    case 'DIET_CONFLICT':
      return {
        code,
        recovery: 'This dish does not satisfy the active dietary requirement. Search using the required diet filter.',
        details: { constraint: 'diet' },
      }
    case 'BUDGET_EXCEEDED':
      return {
        code,
        recovery: 'Total including the ₹20 delivery fee exceeds the active budget cap. Choose a lower-priced dish or smaller quantity.',
        details: { constraint: 'budget' },
      }
    case 'ETA_EXCEEDED':
      return {
        code,
        recovery: 'Estimated delivery time exceeds the active ETA limit. Search for closer or faster kitchens.',
        details: { constraint: 'eta' },
      }
    case 'RESTAURANT_CLOSED':
      return {
        code,
        recovery: 'This restaurant is currently closed. Call search_restaurants to find an open alternative in the user city.',
        details: { constraint: 'open_status' },
      }
    case 'RESTAURANT_CONFLICT':
      return {
        code,
        recovery: 'To keep both restaurants, call add_to_cart with allow_split=true and show the separate delivery fee at review.',
        details: { constraint: 'split_delivery' },
      }
    case 'OUTSIDE_CITY':
      return {
        code,
        recovery: 'Only restaurants in the authenticated user city can be ordered from. Omit city or match the user city.',
        details: { constraint: 'city' },
      }
    case 'HIGH_VALUE_CONFIRMATION_REQUIRED':
      return {
        code,
        recovery: 'Request a distinct approval, then acknowledge the original quote via preview_order with acknowledge_confirmation_id and acknowledge_high_value=true.',
        details: { constraint: 'high_value_threshold' },
      }
    case 'CONFIRMATION_EXPIRED':
    case 'STALE_PREVIEW':
    case 'CART_CHANGED':
      return {
        code,
        recovery: 'Read the current cart with view_cart and request a fresh preview_order and user approval.',
      }
    case 'INVALID_ARGUMENTS':
      return {
        code,
        recovery: 'Check the advertised input schema and resubmit valid fields.',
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
      }
  }
}

// Each request gets its own authenticated principal and a stateless SDK transport.
function createMcp(userId: string, channel: Channel) {
  const server = new Server({ name: 'twiggy-genie', version: '0.1.0' }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }))
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    if (!Object.hasOwn(inputs, params.name)) {
      throw new McpError(ErrorCode.InvalidParams, 'Unknown tool')
    }
    try {
      const result = await runTool(userId, params.name as ToolName, params.arguments ?? {}, channel)
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }
    } catch (error) {
      const code = error instanceof Fault ? error.code : 'SERVICE_ERROR'
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify(errorPayload(code)) }],
      }
    }
  })
  return server
}

const inspectorOrigins = new Set([
  ...allowedOrigins,
  ...(process.env.NODE_ENV === 'production' ? [] : ['http://localhost:6274', 'http://127.0.0.1:6274']),
])

export function registerMcp(app: Express) {
  app.post('/api/eval/token', limit(90), async (req, res) => {
    if (!req.is('application/json')) throw new Fault('JSON_REQUIRED', 415)
    const user = await createUser(evalProfile.parse(req.body))
    res.json({ token: await issue(user, 'mcp') })
  })

  app.all('/mcp', async (req, res) => {
    const from = req.get('Origin')
    if (from) {
      if (!inspectorOrigins.has(from)) throw new Fault('INVALID_ORIGIN', 403)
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
    const token = /^Bearer ([\w-]{43})$/i.exec(req.get('Authorization') ?? '')?.[1]
    const internal = origin !== localOrigin && req.headers.host === new URL(localOrigin).host
    const actor = await authenticate(token, internal ? ['genie'] : ['mcp', 'assistant', 'genie'])
    if (req.method !== 'POST') {
      res.set('Allow', 'POST, OPTIONS').status(405).end()
      return
    }
    if (!req.is('application/json')) throw new Fault('JSON_REQUIRED', 415)
    const server = createMcp(actor.user_id, actor.audience === 'genie' ? 'genie' : 'external')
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
