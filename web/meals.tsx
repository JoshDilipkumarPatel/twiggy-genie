import { useEffect, useRef, useState } from 'react'
import type { MealSettings } from '../src/meals.ts'
import { api, explain, RequestError, type BrowseResult, type Cart, type Order, type Profile, type UserPreferences } from './api.ts'
import { flattenMenu, type Choice } from './lunch.ts'
import { MealDiscover } from './meals-discover.tsx'
import { MealHelp } from './meals-help.tsx'
import { MealInsights } from './meals-insights.tsx'
import { MealPlanner } from './meals-plan.tsx'
import { defaults, type Review, type Section, type Summary } from './meals-shared.ts'

type Props = {
  section: Section
  seed: string
  profile: Profile
  prefs: UserPreferences | null
  cart: Cart | null
  orders: Order[]
  busy: boolean
  errorMessage?: string
  clearError?: () => void
  onUnauthorized?: () => void
  open: (next: Section | 'chat' | 'orders', seed?: string) => void
  inspectKitchen: (id: string, name: string) => void
  saveNotes: (notes: UserPreferences['taste_notes']) => Promise<void>
  add: (input: { items: { dish_id: string; quantity: number }[]; max_total?: number; max_eta_minutes?: number }) => Promise<void>
  group: () => void
}

export function Meals(props: Props) {
  const { section, cart, profile, orders, open, seed, busy } = props
  const [summary, setSummary] = useState<Summary>()
  const [settings, setSettings] = useState(defaults)
  const [menu, setMenu] = useState<Choice[]>([])
  const [msg, setMsg] = useState('')
  const [saving, setSaving] = useState(false)
  const [retry, setRetry] = useState(0)
  const loadedRetry = useRef(-1)
  const prevStatusKey = useRef<string | null>(null)
  const planning = section === 'week' || section === 'club'
  const statusKey = orders.map(o => o.order_id + o.status).join()

  const reportError = (err: unknown) => {
    if (err instanceof RequestError && err.code === 'UNAUTHORIZED') props.onUnauthorized?.()
    else setMsg(explain(err))
  }

  useEffect(() => {
    let active = true
    Promise.all([api<Summary>('meals'), planning || section === 'discover' ? api<BrowseResult>('meals/menu') : null])
      .then(([account, catalog]) => {
        if (!active) return
        setSummary(account)
        if (loadedRetry.current !== retry) {
          loadedRetry.current = retry
          setSettings(account.settings ?? defaults)
        }
        if (catalog) setMenu(flattenMenu(catalog))
      })
      .catch(err => {
        if (active) reportError(err)
      })
    return () => {
      active = false
    }
  }, [retry, cart?.cart_version])

  useEffect(() => {
    if (prevStatusKey.current === null) {
      prevStatusKey.current = statusKey
      return
    }
    if (prevStatusKey.current === statusKey) return
    prevStatusKey.current = statusKey
    let active = true
    void api<Summary>('meals')
      .then(s => {
        if (active) setSummary(prev => prev && { ...prev, ledger: s.ledger, week: s.week, reviews: s.reviews })
      })
      .catch(err => {
        if (active) reportError(err)
      })
    return () => {
      active = false
    }
  }, [statusKey])

  useEffect(() => {
    if (!msg || !summary) return
    const timeout = window.setTimeout(() => setMsg(''), 6000)
    return () => window.clearTimeout(timeout)
  }, [msg, summary])

  async function run(task: () => Promise<void>, success = '') {
    if (saving || busy) return
    setSaving(true)
    setMsg('')
    try {
      await task()
      setMsg(success)
    } catch (cause) {
      reportError(cause)
    } finally {
      setSaving(false)
    }
  }

  function save(next: MealSettings, notice = 'Changes saved', syncDraft = true) {
    void run(async () => {
      const saved = await api<MealSettings>('meals', next, 'PUT')
      if (syncDraft) setSettings(saved)
      else setSettings(prev => ({ ...prev, version: saved.version, interests: saved.interests, plans: saved.plans }))
      setSummary(prev => prev && { ...prev, settings: saved })
    }, notice)
  }

  function feedback(id: string, patch: Partial<Review>) {
    void run(async () => {
      const result = await api<Review>('meals/feedback/' + id, patch)
      setSummary(
        prev =>
          prev && {
            ...prev,
            reviews: [{ ...prev.reviews.find(r => r.order_id === id), ...result }, ...prev.reviews.filter(r => r.order_id !== id)],
            ledger: prev.ledger.map(r =>
              r.order_id === id
                ? { ...r, credit: result.credit_paise, stars: result.stars ?? r.stars, portion: result.portion ?? r.portion, issue: result.issue ?? r.issue }
                : r
            ),
            week: prev.week.map(r =>
              r.order_id === id ? { ...r, credit: result.credit_paise, portion: result.portion ?? r.portion, issue: result.issue ?? r.issue } : r
            ),
          }
      )
    }, 'Saved to your delivery history.')
  }

  if (!summary) {
    return (
      <main className="meals">
        <p role="status">{msg || 'Checking your menus and past meals…'}</p>
        {msg && (
          <button
            className="secondary"
            onClick={() => {
              setMsg('')
              setRetry(retry + 1)
            }}
          >
            Retry
          </button>
        )}
      </main>
    )
  }

  const working = busy || saving
  const ledger = summary.ledger.filter(r => r.status === 'DELIVERED')
  const week = summary.week
  const baseSettings = summary.settings ?? defaults

  return (
    <main className="meals" aria-label="Meal workspace">
      {props.errorMessage && (
        <div className="error spread" role="alert">
          <p>{props.errorMessage}</p>
          <button className="link" onClick={props.clearError}>
            Dismiss
          </button>
        </div>
      )}
      {msg && (
        <div role="status" className="meal-tip meal-row">
          <span>{msg}</span>
          <button aria-label="Dismiss notice" onClick={() => setMsg('')}>
            ×
          </button>
        </div>
      )}
      {planning ? (
        <MealPlanner
          section={section}
          seed={seed}
          profile={profile}
          cart={cart}
          menu={menu}
          baseSettings={baseSettings}
          working={working}
          setMsg={setMsg}
          run={run}
          save={save}
          add={props.add}
          group={props.group}
        />
      ) : section === 'discover' ? (
        <MealDiscover
          profile={profile}
          prefs={props.prefs}
          cart={cart}
          orders={orders}
          menu={menu}
          settings={settings}
          setSettings={setSettings}
          reviews={summary.reviews}
          ledger={ledger}
          week={week}
          working={working}
          open={open}
          inspectKitchen={props.inspectKitchen}
          save={save}
          saveNotes={props.saveNotes}
          run={run}
          add={props.add}
        />
      ) : section === 'help' ? (
        <MealHelp
          orders={orders}
          reviews={summary.reviews}
          working={working}
          onUnauthorized={props.onUnauthorized}
          open={open}
          feedback={feedback}
        />
      ) : (
        <MealInsights
          profile={profile}
          orders={orders}
          ledger={ledger}
          week={week}
          settings={settings}
          baseSettings={baseSettings}
          setSettings={setSettings}
          working={working}
          open={open}
          save={save}
        />
      )}
    </main>
  )
}
