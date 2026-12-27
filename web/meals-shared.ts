import type { MealSettings } from '../src/meals.ts'
import type { Order } from './api.ts'
import type { Choice, Line } from './lunch.ts'

export type Section = 'discover' | 'club' | 'week' | 'insights' | 'help'
export type PlanEntry = MealSettings['plans'][number]
export type Review = {
  order_id: string
  attached?: boolean
  stars?: number | null
  portion?: string | null
  issue?: string | null
  credit_paise: number
}
export type Entry = Pick<
  Order,
  'order_id' | 'restaurant_id' | 'restaurant_name' | 'status' | 'placed_at' | 'total_paise' | 'fees_paise'
> & {
  credit: number
  stars: number | null
  portion?: string | null
  issue?: string | null
  on_time: boolean | null
  units: number
}
export type Summary = { settings: MealSettings | null; reviews: Review[]; ledger: Entry[]; week: Entry[] }

export const defaults: MealSettings = {
  version: 0,
  cuisines: [],
  avoid: [],
  spice: 'any',
  portions: 'regular',
  weekly: 1500,
  monthly: 6000,
  plans: [],
  interests: [],
}
export const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
export const today = () => new Date(Date.now() + 19800000).getUTCDay()
export const dayStamp = (date: string) => new Date(Date.parse(date) + 19800000).toISOString().slice(0, 10)
export const nonNeg = (n: number) => Math.max(0, n || 0)
export const totalCost = (rows: Entry[]) => rows.reduce((sum, e) => sum + e.total_paise - e.credit, 0)
export const blankLine = (): Line => ({ name: '', qty: 1 })
export const withKitchen = (item: Choice) => item.name + ' · ' + item.kitchen

export function toggleItem<T>(values: T[], item: T) {
  return values.includes(item) ? values.filter(v => v !== item) : [...values, item]
}
