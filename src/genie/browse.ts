import { randomUUID } from 'node:crypto'
import { runtime } from '../config.ts'
import { groupStatus, listUserOrders } from '../commerce/index.ts'
import type { Cart } from '../commerce/schemas.ts'
import { Fault } from '../errors.ts'
import type { CallTool } from '../mcp-client.ts'
import { getPreferences } from '../preferences.ts'
import { getContextForUser } from './context.ts'
import {
  activeProvider,
  mealTier,
  readConstraints,
  readRequest,
  runAgentLoop,
  type Emit,
  type Request,
} from './planner.ts'
import { cardsFromSuggestions, cardsFromTool, suggestionReply } from './replies.ts'
import { SUGGESTION_TTL_MS, type Conversation, type DishCard, type Suggestion } from './state.ts'
import { caps, clearSuggestions } from './suggestions.ts'

export type BrowseOutcome = {
  handled: boolean
  answer?: string
  cards?: DishCard[]
}

export async function tryFreeformBrowse(opts: {
  userId: string
  text: string
  command: string
  hybrid: boolean
  c: Conversation
  priorHistory: Array<{ role: 'user' | 'assistant'; text: string }>
  call: CallTool
  emit: Emit
}): Promise<BrowseOutcome> {
  const { userId, text, command, hybrid, c, priorHistory, call, emit } = opts
  const allowFallback = runtime.fallback
  const discovery = !hybrid && !c.recovery && !c.suggestions?.length &&
    /^(?:please )?(?:suggest|show|find|recommend|browse|list|search)\b/.test(command) &&
    !/\b(?:cart|order|weather|mausam|right now|usual|option|choice)\b/.test(command)
  let llmConfig: ReturnType<typeof activeProvider> = null
  if (discovery) {
    try {
      llmConfig = activeProvider()
    } catch (err) {
      if (err instanceof Fault && err.code === 'PROVIDER_ERROR' && allowFallback) {
        emit({ type: 'model_fallback', name: 'agent_loop' })
      } else {
        throw err
      }
    }
  }
  const browse = llmConfig ? readRequest(text) : undefined
  if (!llmConfig || browse?.mode !== 'suggest' || browse.quantity || browse.restaurant ||
      Object.keys(browse.filters).length) {
    return { handled: false }
  }

  clearSuggestions(c)
  const currentCart = await call('view_cart', {})
  const [recentOrders, ctxInfo, prefs, groupRow] = await Promise.all([
    listUserOrders(userId).catch(() => []),
    getContextForUser(userId).catch(() => undefined),
    getPreferences(userId).catch(() => undefined),
    groupStatus(userId).catch(() => ({ active: false })),
  ])
  const priorVisibleCards = [...c.state.messages].reverse().find(m => m.role === 'assistant' && m.cards?.length)?.cards
  let turnCards: DishCard[] = []
  const modelCall: CallTool = async (name, args) => {
    if (!['search_restaurants', 'get_menu', 'view_cart', 'track_order'].includes(name)) {
      throw new Fault('DISCOVERY_ONLY')
    }
    const result = await call(name, args)
    if (name === 'search_restaurants' || name === 'get_menu') {
      const extracted = cardsFromTool(name, result)
      if (extracted.length) {
        turnCards = extracted
        emit({ type: 'cards', cards: extracted })
      }
    }
    return result
  }
  try {
    const answer = await runAgentLoop({
      config: llmConfig,
      userText: text,
      history: priorHistory,
      profile: c.profile,
      cart: currentCart,
      context: {
        orders: recentOrders.slice(0, 3).map(o => ({ order_id: o.order_id, restaurant_name: o.restaurant_name, status: o.status })),
        usual: c.state.memory ? c.state.usual : null,
        mealSlot: ctxInfo?.meal_label,
        weatherSummary: ctxInfo
          ? ctxInfo.weather.source === 'live'
            ? `${ctxInfo.weather.label}, ${ctxInfo.weather.temp_c}°C in ${ctxInfo.city}`
            : `${ctxInfo.meal_label} in ${ctxInfo.city}`
          : undefined,
        visibleCards: priorVisibleCards?.map(card => ({
          index: card.index,
          dish_id: card.dish_id,
          name: card.name,
          restaurant_name: card.restaurant_name,
          price_inr: card.price_paise / 100,
          eta_minutes: card.eta_minutes,
          spice_level: card.spice_level,
        })),
        groupActive: groupRow.active,
        tasteNotes: c.state.memory ? prefs?.taste_notes.slice(-6).map(n => `${n.dish_name}: ${n.sentiment.replace('_', ' ')}`) : undefined,
      },
      call: modelCall,
      emit,
    })
    if (turnCards.length) {
      c.suggestions = turnCards.slice(0, 6).map(card => {
        const id = randomUUID()
        card.suggestion_id = id
        return {
          id,
          dish_id: card.dish_id,
          restaurant_id: card.restaurant_id,
          name: card.name,
          restaurant_name: card.restaurant_name,
          total_paise: card.total_paise,
          eta_minutes: card.eta_minutes,
          quantity: 1,
          caps: caps(browse),
        }
      })
      c.suggestions_expires_at = new Date(Date.now() + SUGGESTION_TTL_MS).toISOString()
    }
    return { handled: true, answer, cards: turnCards }
  } catch (err) {
    if (err instanceof Fault && err.code === 'PROVIDER_ERROR' && allowFallback) {
      emit({ type: 'model_fallback', name: 'agent_loop' })
      return { handled: false }
    }
    throw err
  }
}

export async function handleWeatherSuggestions(opts: {
  userId: string
  text: string
  cart: Cart
  c: Conversation
  call: CallTool
  emit: Emit
}): Promise<{ answer: string; cards: DishCard[] }> {
  const { userId, text, cart, c, call, emit } = opts
  clearSuggestions(c)
  const ctxInfo = await getContextForUser(userId)
  const weatherRequest = readConstraints(text)
  const requested = weatherRequest.filters
  const cap = Math.round(Math.min(cart.max_total, requested.max_price_inr ?? Infinity) * 100)
  const f = ctxInfo.recommended_filters
  let hit = await call('search_restaurants', {
    ...(f.spice ? { spice: f.spice } : {}),
    ...requested,
    max_price_inr: cap / 100,
    limit: 15,
    sort_by: 'rating',
  })
  if (!hit.restaurants.length && f.spice && !requested.spice) {
    hit = await call('search_restaurants', { ...requested, max_price_inr: cap / 100, limit: 15, sort_by: 'rating' })
  }
  const picks: Suggestion[] = []
  const seen = new Set<string>()
  const reqShape: Request = { filters: {}, mode: 'suggest', meal: f.meal }
  const ranked = hit.restaurants
    .flatMap(r => r.dishes.map(d => ({ r, d })))
    .sort((a, b) => mealTier(a.d, reqShape) - mealTier(b.d, reqShape) || b.r.rating - a.r.rating)
  for (const { r, d } of ranked) {
    if (seen.has(`${r.restaurant_id}:${d.name}`)) continue
    seen.add(`${r.restaurant_id}:${d.name}`)
    picks.push({
      id: randomUUID(),
      dish_id: d.dish_id,
      restaurant_id: r.restaurant_id,
      name: d.name,
      restaurant_name: r.name,
      total_paise: d.total_paise,
      eta_minutes: d.eta_minutes,
      quantity: 1,
      caps: caps({ filters: requested, mode: 'suggest' }),
    })
    if (picks.length >= 3) break
  }
  if (!picks.length) {
    return {
      answer: `${ctxInfo.headline}. I couldn’t find matching dishes within your current limits. Would you like to adjust your filters?`,
      cards: [],
    }
  }
  c.suggestions = picks
  c.suggestions_expires_at = new Date(Date.now() + SUGGESTION_TTL_MS).toISOString()
  const weatherLookup = new Map(ranked.map(item => [`${item.r.restaurant_id}:${item.d.dish_id}`, item]))
  const cards = cardsFromSuggestions(picks, weatherLookup)
  if (cards.length) emit({ type: 'cards', cards })
  return {
    answer: `${ctxInfo.headline} (${ctxInfo.weather.label}).\n` + suggestionReply(picks, cart.items.length > 0),
    cards,
  }
}
