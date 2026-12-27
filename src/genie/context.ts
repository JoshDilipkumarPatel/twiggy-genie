import { runtime } from '../config.ts'
import { cities } from '../data/config.ts'
import { pool } from '../db.ts'
import { Fault } from '../errors.ts'

export type MealSlot = 'breakfast' | 'lunch' | 'snack' | 'dinner' | 'late_night'
export type WeatherCondition = 'rainy' | 'hot' | 'cool' | 'pleasant'

export type CityWeather = {
  city: string
  temp_c: number
  condition: WeatherCondition
  label: string
  source: 'live' | 'fallback'
}

export type ContextSuggestion = {
  city: string
  meal_slot: MealSlot
  meal_label: string
  weather: CityWeather
  headline: string
  prompt: string
  recommended_filters: {
    spice?: 'mild' | 'medium' | 'hot'
    meal?: 'breakfast' | 'lunch' | 'snack' | 'dinner' | 'light_meal'
    cuisine?: string
  }
}

import { boundedJson } from '../http-utils.ts'

const WEATHER_TTL_MS = 30 * 60 * 1000
const weatherCache = new Map<string, { value: CityWeather; expiresAt: number }>()
const weatherInFlight = new Map<string, Promise<CityWeather>>()

// Deterministic seasonal fallback per city (used in offline/test mode or if Open-Meteo is unreachable).
const FALLBACK_WEATHER: Record<string, { temp_c: number; condition: WeatherCondition; label: string }> = {
  bengaluru: { temp_c: 23, condition: 'rainy', label: 'Light rain' },
  mumbai: { temp_c: 29, condition: 'rainy', label: 'Coastal showers' },
  delhi: { temp_c: 19, condition: 'cool', label: 'Cool & crisp' },
  'new delhi': { temp_c: 19, condition: 'cool', label: 'Cool & crisp' },
  hyderabad: { temp_c: 27, condition: 'pleasant', label: 'Clear & pleasant' },
  chennai: { temp_c: 32, condition: 'hot', label: 'Warm & sunny' },
  pune: { temp_c: 24, condition: 'pleasant', label: 'Pleasant breeze' },
}

export function getMealSlot(date = new Date()): MealSlot {
  const hour = Number(
    new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      hourCycle: 'h23',
    }).format(date)
  )
  if (hour >= 5 && hour < 11) return 'breakfast'
  if (hour >= 11 && hour < 16) return 'lunch'
  if (hour >= 16 && hour < 19) return 'snack'
  if (hour >= 19 && hour < 24) return 'dinner'
  return 'late_night'
}

function mealLabel(slot: MealSlot): string {
  switch (slot) {
    case 'breakfast': return 'Breakfast'
    case 'lunch': return 'Lunch'
    case 'snack': return 'Evening snack'
    case 'dinner': return 'Dinner'
    case 'late_night': return 'Late-night bite'
  }
}

function classifyWmo(tempC: number, code: number): { condition: WeatherCondition; label: string } {
  if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82) || code >= 95) {
    return { condition: 'rainy', label: code >= 95 ? 'Thunderstorms' : 'Rainy' }
  }
  if (tempC >= 32) return { condition: 'hot', label: 'Warm & sunny' }
  if (tempC <= 20) return { condition: 'cool', label: 'Cool' }
  return { condition: 'pleasant', label: code <= 3 ? 'Clear & pleasant' : 'Partly cloudy' }
}

export async function getCityWeather(city: string, lat: number, lon: number): Promise<CityWeather> {
  const key = city.toLowerCase()
  const cached = weatherCache.get(key)
  if (cached && cached.expiresAt > Date.now()) return cached.value

  const existing = weatherInFlight.get(key)
  if (existing) return existing

  const fallbackMeta = FALLBACK_WEATHER[key] ?? { temp_c: 26, condition: 'pleasant' as const, label: 'Pleasant' }
  const fallback: CityWeather = { city, ...fallbackMeta, source: 'fallback' }

  if (runtime.offlineWeather) {
    weatherCache.set(key, { value: fallback, expiresAt: Date.now() + WEATHER_TTL_MS })
    return fallback
  }

  const task = (async () => {
    try {
      const url = new URL('https://api.open-meteo.com/v1/forecast')
      url.searchParams.set('latitude', lat.toFixed(4))
      url.searchParams.set('longitude', lon.toFixed(4))
      url.searchParams.set('current', 'temperature_2m,weather_code')
      const response = await fetch(url, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(2500),
        headers: { Accept: 'application/json' },
      })
      if (!response.ok) throw new Error('weather_http_' + response.status)
      const data = (await boundedJson(response, 16_384)) as {
        current?: { temperature_2m?: unknown; weather_code?: unknown }
      }
      const temp = Number(data.current?.temperature_2m)
      const code = Number(data.current?.weather_code)
      if (!Number.isFinite(temp) || !Number.isFinite(code)) throw new Error('weather_payload')
      const classified = classifyWmo(temp, code)
      const value: CityWeather = {
        city,
        temp_c: Math.round(temp),
        condition: classified.condition,
        label: classified.label,
        source: 'live',
      }
      if (weatherCache.size > 32) {
        for (const [k, v] of weatherCache) if (v.expiresAt <= Date.now()) weatherCache.delete(k)
      }
      weatherCache.set(key, { value, expiresAt: Date.now() + WEATHER_TTL_MS })
      return value
    } catch {
      const stale = cached?.value ?? fallback
      weatherCache.set(key, { value: stale, expiresAt: Date.now() + 5 * 60 * 1000 })
      return stale
    } finally {
      weatherInFlight.delete(key)
    }
  })()
  weatherInFlight.set(key, task)
  return task
}

export function buildContextSuggestion(
  profile: { city: string; diet: string; budget_inr: number },
  weather: CityWeather,
  mealSlot: MealSlot
): ContextSuggestion {
  const dietWord =
    profile.diet === 'jain' ? 'jain ' : profile.diet === 'veg' ? 'vegetarian ' : profile.diet === 'eggetarian' ? 'eggetarian ' : ''
  const cap = Math.max(1, Math.min(Math.floor(profile.budget_inr), 400))
  const label = mealLabel(mealSlot)

  const mealForFilter =
    mealSlot === 'late_night' ? 'dinner' : mealSlot === 'lunch' && weather.condition === 'hot' ? 'light_meal' : mealSlot

  const spice: 'mild' | 'hot' | undefined =
    weather.condition === 'rainy' || weather.condition === 'cool'
      ? 'hot'
      : weather.condition === 'hot'
        ? 'mild'
        : undefined

  const moodWord =
    weather.condition === 'rainy'
      ? 'Rainy'
      : weather.condition === 'hot'
        ? 'Warm'
        : weather.condition === 'cool'
          ? 'Cool'
          : 'Pleasant'

  const dishHint =
    weather.condition === 'rainy'
      ? 'hot comfort food'
      : weather.condition === 'hot'
        ? 'light cooling meal'
        : weather.condition === 'cool'
          ? 'warm hearty meal'
          : mealSlot === 'breakfast'
            ? 'breakfast'
            : mealSlot === 'snack'
              ? 'evening snack'
              : mealSlot === 'lunch'
                ? 'lunch'
                : 'dinner'

  const headline = weather.source === 'live'
    ? `${moodWord} ${mealSlot.replaceAll('_', ' ')} in ${profile.city} (${weather.temp_c}°C)`
    : `${label} in ${profile.city}`
  const prompt = `Suggest a ${dietWord}${spice === 'hot' ? 'spicy ' : spice === 'mild' ? 'light ' : ''}${mealForFilter === 'light_meal' ? 'light lunch' : mealForFilter} under ₹${cap}`

  return {
    city: profile.city,
    meal_slot: mealSlot,
    meal_label: label,
    weather,
    headline: `${headline} — try a ${dishHint}`,
    prompt,
    recommended_filters: {
      ...(spice ? { spice } : {}),
      meal: mealForFilter,
    },
  }
}

export async function getContextForUser(userId: string): Promise<ContextSuggestion> {
  const { rows: [profile] } = await pool.query<{
    city: string
    latitude: number
    longitude: number
    diet: string
    budget_paise: number
  }>('SELECT city, latitude, longitude, diet, budget_paise FROM profiles WHERE user_id = $1', [userId])
  if (!profile) throw new Fault('UNAUTHORIZED', 401)
  const [centerLat, centerLon] = cities[profile.city] ?? [profile.latitude, profile.longitude]
  const weather = await getCityWeather(profile.city, centerLat, centerLon)
  return buildContextSuggestion(
    { city: profile.city, diet: profile.diet, budget_inr: Number(profile.budget_paise) / 100 },
    weather,
    getMealSlot()
  )
}
