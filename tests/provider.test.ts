import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Cart, Preview } from '../src/commerce/schemas.ts'
import {
  activeProvider,
  AGENT_TOOL_NAMES,
  estimateCostUsd,
  plan,
  readRequest,
  resetHostedCallsForTest,
  runAgentLoop,
} from '../src/genie/planner.ts'

test('Hugging Face uses a fixed inference endpoint, requires a call cap and leaves cost unknown', t=>{
  const previous={...process.env}
  t.after(()=>{process.env=previous})
  process.env.GENIE_PROVIDER='huggingface'
  process.env.GENIE_MODEL='org/test'
  process.env.GENIE_BASE_URL='https://example.invalid'
  process.env.HF_TOKEN='test-only'
  process.env.GENIE_MAX_HOSTED_CALLS='0'
  assert.throws(()=>activeProvider())
  process.env.GENIE_MAX_HOSTED_CALLS='4'
  assert.equal(activeProvider()?.endpoint,'https://router.huggingface.co/v1/chat/completions')
  assert.equal(activeProvider()?.apiKey,'test-only')
  assert.equal(estimateCostUsd('huggingface','org/test',100,50),null)
})

test('offline planner parses inclusive bounds, ratings, negated spice, and benign phrases safely', async () => {
  const events: any[] = []
  const req = await plan('chicken biryani under 500, no peanuts', e => events.push(e))
  assert.equal(req.filters.max_price_inr, 500)
  assert.deepEqual(req.filters.exclude_allergens, ['peanut'])
  assert.equal(events[0].cost_usd, 0)
  assert.equal(events[0].llm_calls, 0)

  const mild = readRequest("I don't want anything spicy, rated 4.5+, no hurry, free delivery")
  assert.equal(mild.filters.spice, 'mild')
  assert.equal(mild.filters.min_rating, 4.5)

  const jain = readRequest('vegetarian dinner without onion under ₹300')
  assert.equal(jain.filters.diet, 'jain')
  assert.equal(jain.filters.max_price_inr, 300)
  assert.equal(jain.meal, 'dinner')

  assert.equal(readRequest('dish less than 300').filters.max_price_inr, 299.99)
})

test('hosted tool-calling loop exposes only 6 non-committing tools, redacts confirmation_id, blocks place_order, and tracks usage/cost', async t => {
  resetHostedCallsForTest()
  process.env.GENIE_PROVIDER = 'groq'
  process.env.GENIE_MODEL = 'llama-3.3-70b-versatile'
  process.env.GROQ_API_KEY = 'mock-only'
  process.env.GENIE_MAX_HOSTED_CALLS = '4'

  let round = 0
  const observedToolBodies: any[] = []
  t.mock.method(globalThis, 'fetch', async (url: unknown, init: RequestInit) => {
    assert.equal(url, 'https://api.groq.com/openai/v1/chat/completions')
    const body = JSON.parse(String(init.body))
    observedToolBodies.push(body)
    const advertised: string[] = body.tools.map((x: any) => x.function.name)
    assert.ok(!advertised.includes('place_order'))
    assert.ok(!advertised.includes('cancel_order'))
    assert.deepEqual(advertised, [...AGENT_TOOL_NAMES])
    assert.doesNotMatch(JSON.stringify(body), /SECRET_CONFIRM_TOKEN_12345678901234567890123/)

    round++
    if (round === 1) {
      // Model attempts both preview_order AND a forbidden place_order call.
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  { id: 'call_1', type: 'function', function: { name: 'preview_order', arguments: '{}' } },
                  { id: 'call_2', type: 'function', function: { name: 'place_order', arguments: '{"confirmation_id":"forged"}' } },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 200, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 50 } },
        })
      )
    }
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'Review 1 × Mysore Masala Dosa for ₹292.00. Confirm to place.',
            },
          },
        ],
        usage: { prompt_tokens: 300, completion_tokens: 20 },
      })
    )
  })

  const emptyCart: Cart = {
    cart_version: 1,
    restaurant_id: 'R001',
    restaurant_name: 'Chaat Hub 1',
    items: [],
    subtotal_paise: 27200,
    fees_paise: 2000,
    total_paise: 29200,
    total_inr: 292,
    eta_minutes: 18,
    eligible: true,
    issues: [],
    max_total: 500,
    max_eta_minutes: null,
  }
  const fakePreview: Preview = {
    cart: emptyCart,
    confirmation_id: 'SECRET_CONFIRM_TOKEN_12345678901234567890123',
    expires_at: new Date(Date.now() + 300_000).toISOString(),
    requires_second_confirmation: false,
  }

  const invokedTools: string[] = []
  let capturedPreview = null as Preview | null
  const events: any[] = []

  const answer = await runAgentLoop({
    config: {
      provider: 'groq',
      model: 'llama-3.3-70b-versatile',
      endpoint: 'https://api.groq.com/openai/v1/chat/completions',
      apiKey: 'mock-only',
    },
    userText: 'review my cart',
    history: [],
    profile: { city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget_inr: 500 },
    cart: emptyCart,
    call: (async (name: string) => {
      invokedTools.push(name)
      if (name === 'preview_order') return fakePreview
      throw Error('Unexpected tool: ' + name)
    }) as any,
    onPreview: p => {
      capturedPreview = p
    },
    emit: e => events.push(e),
  })

  assert.match(answer, /Confirm to place/)
  assert.deepEqual(invokedTools, ['preview_order'])
  assert.equal(capturedPreview?.confirmation_id, fakePreview.confirmation_id)
  // Tool message sent back to model on round 2 must include TOOL_NOT_ALLOWED for place_order and NO confirmation_id.
  const round2Messages = JSON.stringify(observedToolBodies[1].messages)
  assert.match(round2Messages, /TOOL_NOT_ALLOWED/)
  assert.doesNotMatch(round2Messages, /SECRET_CONFIRM_TOKEN/)

  const usage = events.find(e => e.type === 'usage')
  assert.equal(usage.llm_calls, 2)
  assert.equal(usage.input_tokens, 500)
  assert.equal(usage.output_tokens, 60)
  assert.equal(usage.cached_tokens, 50)
  assert.equal(usage.cost_usd, estimateCostUsd('groq', 'llama-3.3-70b-versatile', 500, 60))
  assert.equal(estimateCostUsd('groq', 'unknown-custom-model', 500, 60), null)

  process.env.GENIE_PROVIDER = 'offline'
  delete process.env.GENIE_MODEL
  delete process.env.GROQ_API_KEY
  delete process.env.GENIE_MAX_HOSTED_CALLS
})
