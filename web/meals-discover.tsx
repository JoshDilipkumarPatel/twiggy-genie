import { useMemo, useState } from 'react'
import { ChevronRight, Heart } from 'lucide-react'
import { correctedDish } from '../src/dish-search.ts'
import type { MealSettings } from '../src/meals.ts'
import { artwork } from './account.tsx'
import { allergenName, amount, rupees, type Cart, type Order, type Profile, type UserPreferences } from './api.ts'
import { baseDish, type Choice } from './lunch.ts'
import { days, today, toggleItem, totalCost, type Entry, type Review, type Section } from './meals-shared.ts'
import { relatedDishes, type Signal } from './similarity.ts'

export function MealDiscover(props: {
  profile: Profile
  prefs: UserPreferences | null
  cart: Cart | null
  orders: Order[]
  menu: Choice[]
  settings: MealSettings
  setSettings: (next: MealSettings) => void
  reviews: Review[]
  ledger: Entry[]
  week: Entry[]
  working: boolean
  open: (next: Section | 'chat' | 'orders', seed?: string) => void
  inspectKitchen: (id: string, name: string) => void
  save: (next: MealSettings, notice?: string, syncDraft?: boolean) => void
  saveNotes: (notes: UserPreferences['taste_notes']) => Promise<void>
  run: (task: () => Promise<void>, success?: string) => Promise<void>
  add: (input: { items: { dish_id: string; quantity: number }[]; max_total?: number; max_eta_minutes?: number }) => Promise<void>
}) {
  const { profile, prefs, cart, orders, menu, settings, setSettings, reviews, ledger, week, working, open, save, run } = props
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState('Personalized')
  const [skip, setSkip] = useState<string[]>([])
  const [avoid, setAvoid] = useState('')
  const [filter, setFilter] = useState('')

  const delivered = useMemo(() => orders.filter(o => o.status === 'DELIVERED'), [orders])
  const spent = totalCost(week.filter(r => r.status === 'DELIVERED'))
  const scheduled = [...settings.plans].sort((a, b) => ((a.day - today() + 7) % 7) - ((b.day - today() + 7) % 7))

  const discoveryContext = useMemo(() => {
    const likes = profile.remember ? prefs?.taste_notes ?? [] : []
    const liked = likes.filter(n => n.sentiment === 'liked')
    const past = profile.remember ? delivered : []
    const signals: Signal[] = []
    const sizeSignals = new Map<string, string>()
    for (const order of past) {
      const review = reviews.find(r => r.order_id === order.order_id)
      const portion = review?.portion
      const weight =
        review?.issue === 'wrong' || review?.issue === 'missing' || (review?.stars ?? 3) < 3
          ? 0
          : (review?.stars ?? 3) >= 4
            ? 1.25
            : 1
      for (const item of order.items ?? []) signals.push({ name: item.name, kitchen: order.restaurant_id, weight })
      if (portion && !sizeSignals.has(order.restaurant_id)) sizeSignals.set(order.restaurant_id, portion)
    }
    for (const n of likes) {
      const kitchen = n.dish_id.split(':')[0]
      if (n.sentiment === 'liked') signals.push({ name: n.dish_name, kitchen, weight: 1.4 })
      else signals.push({ name: n.dish_name, kitchen, weight: 0 })
    }
    const visible = menu.filter(
      d => !settings.avoid.some(w => d.name.toLowerCase().includes(w.toLowerCase())) && !skip.includes(d.dish_id)
    )
    const related = relatedDishes(visible, signals, profile.remember, menu)
    return { likes, liked, past, sizeSignals, visible, related }
  }, [menu, settings.avoid, skip, profile.remember, delivered, prefs?.taste_notes, reviews])

  const { likes, liked, past, sizeSignals, visible, related } = discoveryContext
  const matches = (d: Choice) => liked.some(n => n.dish_id === d.kitchenId + ':' + d.name)

  function reason(d: Choice) {
    const tags = []
    const similar = related.get(d.dish_id)
    if (similar) tags.push('Similar to ' + similar.from)
    if (profile.remember && settings.portions !== 'regular' && d.name.toLowerCase().includes(settings.portions))
      tags.push('Preferred size')
    const hint = sizeSignals.get(d.kitchenId)
    if (hint === 'small' && /large|combo/i.test(d.name)) tags.push('You wanted more here')
    if (hint === 'leftovers' && /small|regular/i.test(d.name)) tags.push('You had leftovers here')
    if (matches(d)) tags.push('You liked it')
    if (settings.cuisines.includes(d.cuisine)) tags.push(d.cuisine + ' favourite')
    if (settings.spice === d.spice_level) tags.push('Your spice level')
    if (past.some(o => o.restaurant_id === d.kitchenId)) tags.push('Familiar kitchen')
    if (d.total_paise <= Math.max(0, settings.weekly * 100 - spent) / 5) tags.push('Fits ⅕ of weekly balance')
    return tags
  }

  const seen = Array.from(new Set(menu.map(i => i.cuisine))).sort()
  const available = visible.filter(d => !filter || filter === d.cuisine)
  const exact = available.filter(d => (d.name + ' ' + d.cuisine + ' ' + d.kitchen).toLowerCase().includes(query.trim().toLowerCase()))
  const correction = exact.length ? undefined : correctedDish(query, available.map(d => d.name))
  const list = correction ? available.filter(d => d.name.toLowerCase().includes(correction.toLowerCase())) : exact

  function rank(d: Choice) {
    const spicy = likes.some(
      n =>
        n.dish_id === d.kitchenId + ':' + d.name &&
        ((n.sentiment === 'too_spicy' && d.spice_level === 'hot') || (n.sentiment === 'too_mild' && d.spice_level === 'mild'))
    )
    return reason(d).length + (matches(d) ? 2 : 0) + (d.rating - 4) - Number(spicy) * 3 + 3 * (related.get(d.dish_id)?.score ?? 0)
  }

  const weights = new Map(list.map(d => [d.dish_id, rank(d)]))
  list.sort((a, b) =>
    sort === 'Cost'
      ? a.total_paise - b.total_paise
      : sort === 'Fastest'
        ? a.eta_minutes - b.eta_minutes
        : sort === 'Try something new'
          ? (related.get(b.dish_id)?.score ?? 0) - (related.get(a.dish_id)?.score ?? 0) ||
            Number(past.some(o => o.restaurant_id === a.kitchenId)) - Number(past.some(o => o.restaurant_id === b.kitchenId))
          : weights.get(b.dish_id)! - weights.get(a.dish_id)! || a.eta_minutes - b.eta_minutes
  )

  const selected: Choice[] = []
  for (const dish of list) {
    if (!query && (selected.some(d => baseDish(d.name) === baseDish(dish.name)) || selected.filter(d => d.kitchen === dish.kitchen).length >= 2))
      continue
    selected.push(dish)
    if (selected.length === 6) break
  }

  const surprise =
    profile.remember && ledger.length >= 5 && list.length
      ? list[Math.floor((Date.now() + 19800000) / 86400000) % list.length]
      : undefined

  return (
    <>
      {surprise && (
        <button
          className="meal-tip"
          onClick={() => {
            setQuery(surprise.name)
            setFilter('')
          }}
        >
          Unlocked pick · {surprise.name} from {surprise.kitchen} · {amount(surprise.total_paise)}
        </button>
      )}
      <div className="meal-banner">
        <div>
          <small>
            {profile.city} · {profile.diet} · {rupees(profile.budget)} limit
          </small>
          <h2>Find your next favourite</h2>
          <p>{profile.remember ? 'Explore dishes related to your favourites and recent deliveries.' : 'Choose a flavour to explore today.'}</p>
        </div>
        <img src={artwork} alt="" />
      </div>
      {scheduled[0] && (
        <button className="meal-tip spread" onClick={() => open('week')}>
          {days[scheduled[0].day]} · {scheduled[0].name} · {rupees(scheduled[0].cap)} <ChevronRight size={16} />
        </button>
      )}
      <details className="meal-block">
        <summary>
          My taste profile · {settings.spice === 'any' ? 'Any spice' : settings.spice} · {settings.portions} portions
        </summary>
        <p>Use these preferences for this feed. Edit allergies and diet in My profile.</p>
        <div className="meal-pills">
          {seen.map(c => (
            <button
              aria-pressed={settings.cuisines.includes(c)}
              key={c}
              onClick={() => setSettings({ ...settings, cuisines: toggleItem(settings.cuisines, c) })}
            >
              {c}
            </button>
          ))}
        </div>
        <div className="meal-fields">
          <label>
            Preferred spice
            <select
              value={settings.spice}
              onChange={e => setSettings({ ...settings, spice: e.target.value as MealSettings['spice'] })}
            >
              {['any', 'mild', 'medium', 'hot'].map(s => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </label>
          <label>
            Portion preference
            <select
              value={settings.portions}
              onChange={e => setSettings({ ...settings, portions: e.target.value as MealSettings['portions'] })}
            >
              {['regular', 'small', 'large'].map(s => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </label>
        </div>
        <label>
          Hide by dish name
          <input placeholder="e.g. mushroom" maxLength={40} value={avoid} onChange={e => setAvoid(e.target.value)} />
        </label>
        <div className="meal-pills">
          <button
            disabled={!avoid.trim() || settings.avoid.length === 12}
            onClick={() => {
              setSettings({ ...settings, avoid: [...new Set([...settings.avoid, avoid.trim()])] })
              setAvoid('')
            }}
          >
            Hide word
          </button>
          {settings.avoid.map(a => (
            <button key={a} onClick={() => setSettings({ ...settings, avoid: settings.avoid.filter(x => x !== a) })}>
              {a} ×
            </button>
          ))}
        </div>
        <button className="primary" disabled={working} onClick={() => save(settings)}>
          Save taste profile
        </button>
        {!!likes.length && (
          <button className="link" disabled={working} onClick={() => void run(() => props.saveNotes([]), 'Dish feedback cleared')}>
            Clear all dish feedback
          </button>
        )}
      </details>
      <div className="meal-fields">
        <input
          type="search"
          aria-label="Search picks"
          value={query}
          placeholder="Search dishes or kitchens"
          onChange={e => setQuery(e.target.value)}
        />
        <select aria-label="Order picks by" value={sort} onChange={e => setSort(e.target.value)}>
          {['Personalized', 'Cost', 'Fastest', 'Try something new'].map(s => (
            <option key={s}>{s}</option>
          ))}
        </select>
      </div>
      <div className="meal-pills">
        {['', ...seen].map(c => (
          <button key={c} aria-pressed={filter === c} onClick={() => setFilter(c)}>
            {c || 'All cuisines'}
          </button>
        ))}
      </div>
      {skip.length > 0 && (
        <button className="link" onClick={() => setSkip([])}>
          Restore dismissed dishes
        </button>
      )}
      {correction && (
        <p className="meal-tip" role="status">
          Showing matches for {correction}.
        </p>
      )}
      {!selected.length && <p>Nothing matches these filters. Try another dish or clear your search.</p>}
      <div className="meal-deck">
        {selected.map(d => {
          const isFav = matches(d)
          const reasons = reason(d)
          const restaurant = ledger.filter(e => e.restaurant_id === d.kitchenId)
          return (
            <section className="meal-block dish-tile" key={d.dish_id}>
              <div className="spread">
                <small>
                  {d.cuisine} · ★ {d.rating}
                </small>
                <button title="Dismiss" aria-label={'Dismiss ' + d.name} onClick={() => setSkip([...skip, d.dish_id])}>
                  ×
                </button>
              </div>
              <h3>{d.name}</h3>
              <button className="meal-link" onClick={() => props.inspectKitchen(d.kitchenId, d.kitchen)}>
                {d.kitchen} →
              </button>
              <p>
                {d.spice_level} · {d.diet} · {d.eta_minutes} min
              </p>
              <small>
                {d.allergens === null
                  ? 'Unknown allergens'
                  : d.allergens.length
                    ? 'Contains ' + d.allergens.map(allergenName).join(', ')
                    : 'No listed allergens'}
              </small>
              <small>{reasons.slice(0, 2).join(' · ') || 'Eligible near your address'}</small>
              {profile.remember && restaurant.length > 0 && <small>{restaurant.length} past deliveries this month</small>}
              <div className="meal-row">
                <b>{amount(d.total_paise)} delivered alone</b>
                {profile.remember && prefs && (
                  <button
                    aria-label={'Favourite ' + d.name}
                    aria-pressed={isFav}
                    disabled={working}
                    onClick={() => {
                      const id = d.kitchenId + ':' + d.name
                      const next = likes.filter(n => n.dish_id !== id)
                      if (!isFav) next.push({ dish_id: id, dish_name: d.name, sentiment: 'liked' })
                      void run(() => props.saveNotes(next.slice(-20)), isFav ? 'Removed from favourites' : 'Favourite saved')
                    }}
                  >
                    <Heart size={19} fill={isFav ? 'currentColor' : 'none'} />
                  </button>
                )}
              </div>
              <div className="meal-row">
                <button className="secondary" onClick={() => open('week', d.name)}>
                  Plan
                </button>
                <button
                  className="primary"
                  disabled={!cart || working}
                  onClick={() => void run(() => props.add({ items: [{ dish_id: d.dish_id, quantity: 1 }] }))}
                >
                  Add &amp; review
                </button>
              </div>
            </section>
          )
        })}
      </div>
      <p>Menu labels cannot rule out cross contact. Your cart shows the combined cost.</p>
    </>
  )
}
