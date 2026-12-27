import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, Clock3, Flame, MessageCircle, Minus, Plus, Search, ShieldCheck, Star } from 'lucide-react'
import { diets } from './account.tsx'
import { allergenName, amount, api, explain, RequestError, rupees, type BrowseResult, type Cart, type DishCard, type Profile, type RestaurantMenu } from './api.ts'

const CUISINES = ['All', 'South Indian', 'North Indian', 'Biryani', 'Chinese', 'Seafood', 'Street Food', 'Healthy', 'Desserts']
const SPICES = [
  { value: '', label: 'Any spice' },
  { value: 'mild', label: 'Mild' },
  { value: 'medium', label: 'Medium' },
  { value: 'hot', label: 'Spicy' },
]

export function Browse({
  profile,
  cart,
  busy,
  initialQuery = '',
  querySeq = 0,
  selectedRestaurant = null,
  onSelectRestaurant,
  onAdd,
  onEdit,
  errorMessage,
  onAskGenie,
  onUnauthorized,
}: {
  profile: Profile
  cart: Cart
  busy: boolean
  initialQuery?: string
  querySeq?: number
  selectedRestaurant?: { id: string; name: string } | null
  onSelectRestaurant?: (restaurant: { id: string; name: string } | null) => void
  onAdd: (card: DishCard) => void
  onEdit: (dishId: string, quantity: number) => void
  errorMessage: string
  onAskGenie: (prompt: string) => void
  onUnauthorized: () => void
}) {
  const [query, setQuery] = useState(initialQuery)
  const [cuisine, setCuisine] = useState('All')
  const [spice, setSpice] = useState('')
  const [maxEta, setMaxEta] = useState('')
  const [sortBy, setSortBy] = useState<'eta' | 'price' | 'rating'>('eta')
  const [data, setData] = useState<BrowseResult | null>(null)
  const [menu, setMenu] = useState<RestaurantMenu | null>(null)
  const [loadingMenu, setLoadingMenu] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const menuSeq = useRef(0)

  useEffect(() => {
    setQuery(initialQuery)
  }, [initialQuery, querySeq])

  useEffect(() => {
    const seq = ++menuSeq.current
    if (!selectedRestaurant) {
      setMenu(null)
      setLoadingMore(false)
      return
    }
    let active = true
    setLoadingMenu(true)
    setLoadingMore(false)
    setError('')
    const params = new URLSearchParams({ limit: '25' })
    if (spice) params.set('spice', spice)
    if (maxEta) params.set('max_eta_minutes', maxEta)
    void api<RestaurantMenu>(`restaurants/${encodeURIComponent(selectedRestaurant.id)}/menu?${params.toString()}`)
      .then(result => {
        if (active && seq === menuSeq.current) setMenu(result)
      })
      .catch(err => {
        if (!active || seq !== menuSeq.current) return
        if (err instanceof RequestError && err.code === 'UNAUTHORIZED') onUnauthorized()
        else setError(explain(err))
      })
      .finally(() => {
        if (active && seq === menuSeq.current) setLoadingMenu(false)
      })
    return () => { active = false; menuSeq.current++ }
  }, [selectedRestaurant?.id, spice, maxEta, profile.city, profile.latitude, profile.longitude, profile.diet, profile.budget, profile.allergens.join(','), cart.max_total, cart.max_eta_minutes, cart.active_diet, (cart.active_allergens ?? []).join(',')])

  async function loadMoreMenu() {
    if (!selectedRestaurant || menu?.next_cursor == null || loadingMore) return
    const seq = menuSeq.current
    setLoadingMore(true)
    setError('')
    try {
      const params = new URLSearchParams({ limit: '25', cursor: String(menu.next_cursor) })
      if (spice) params.set('spice', spice)
      if (maxEta) params.set('max_eta_minutes', maxEta)
      const next = await api<RestaurantMenu>(`restaurants/${encodeURIComponent(selectedRestaurant.id)}/menu?${params.toString()}`)
      if (seq !== menuSeq.current) return
      setMenu(prev => prev ? { ...next, dishes: [...prev.dishes, ...next.dishes] } : next)
    } catch (err) {
      if (seq !== menuSeq.current) return
      if (err instanceof RequestError && err.code === 'UNAUTHORIZED') onUnauthorized()
      else setError(explain(err))
    } finally {
      if (seq === menuSeq.current) setLoadingMore(false)
    }
  }

  useEffect(() => {
    if (selectedRestaurant) return
    let active = true
    setLoading(true)
    const timer = window.setTimeout(async () => {
      setError('')
      try {
        const params = new URLSearchParams({ limit: '25', sort_by: sortBy })
        if (query.trim()) params.set('query', query.trim())
        if (cuisine !== 'All') params.set('cuisine', cuisine)
        if (spice) params.set('spice', spice)
        if (maxEta) params.set('max_eta_minutes', maxEta)
        const result = await api<BrowseResult>('restaurants?' + params.toString())
        if (active) setData(result)
      } catch (err) {
        if (!active) return
        if (err instanceof RequestError && err.code === 'UNAUTHORIZED') onUnauthorized()
        else setError(explain(err))
      } finally {
        if (active) setLoading(false)
      }
    }, 180)
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [selectedRestaurant?.id, query, cuisine, spice, maxEta, sortBy, profile.city, profile.latitude, profile.longitude, profile.diet, profile.budget, profile.allergens.join(','), cart.max_total, cart.max_eta_minutes, cart.active_diet, (cart.active_allergens ?? []).join(',')])

  const quantities = new Map(cart.items.map(item=>[item.dish_id,item.quantity]))
  const activeAllergens = cart.active_allergens ?? profile.allergens
  const activeDiet = cart.active_diet ?? profile.diet

  if (selectedRestaurant) {
    const heading = menu?.name ?? selectedRestaurant.name
    return (
      <main className="browse-view" aria-label={`Menu for ${heading}`}>
        <div className="spread browse-head full-menu-head">
          <div className="stack compact">
            <button type="button" className="link back-kitchens" onClick={() => onSelectRestaurant?.(null)}>
              <ArrowLeft size={15} /> All kitchens
            </button>
            <h2>{heading}</h2>
            <small>
              <ShieldCheck size={14} className="inline-icon" /> Filtered for {diets[activeDiet] ?? activeDiet}
              {activeAllergens.length ? ` · avoids ${activeAllergens.map(allergenName).join(', ')}` : ''}
              {` · max ${rupees(cart.max_total)} in ${profile.city}`}
              {menu ? ` · ${menu.dishes.length}${menu.next_cursor !== null ? '+' : ''} eligible dishes` : ''}
            </small>
          </div>
          <button
            type="button"
            className="secondary"
            onClick={() => onAskGenie(`Suggest something from ${heading}`)}
          >
            <MessageCircle size={15} /> Ask Genie
          </button>
        </div>

        {(spice || maxEta) && (
          <div className="meal-row">
            <small>Filters active: {[spice && `spice ${spice}`, maxEta && `under ${maxEta} min`].filter(Boolean).join(' · ')}</small>
            <button type="button" className="link" onClick={() => { setSpice(''); setMaxEta('') }}>Clear filters</button>
          </div>
        )}
        {errorMessage && <p className="error" role="alert">{errorMessage}</p>}
        {error && <p className="error" role="alert">{error}</p>}
        {loadingMenu && !menu && <p className="pulse">Loading full menu…</p>}
        {menu && !menu.dishes.length && (
          <div className="browse-empty">
            <strong>No eligible dishes at this restaurant under your current limits.</strong>
            <small>Your diet, allergen, and budget rules remain enforced.</small>
          </div>
        )}
        {menu && menu.dishes.length > 0 && (
          <section className="kitchen-card full-menu-card">
            <ul className="kitchen-dishes">
              {menu.dishes.map((d, i) => {
                const quantity = quantities.get(d.dish_id) ?? 0
                const description = d.name + ' from ' + heading
                const canIncrease = quantity < 20 && cart.total_paise + d.price_paise <= Math.round(cart.max_total * 100)
                const card: DishCard = {
                  dish_id: d.dish_id,
                  restaurant_id: menu.restaurant_id,
                  name: d.name,
                  restaurant_name: heading,
                  cuisine: d.cuisine,
                  diet: d.diet,
                  jain_friendly: d.jain_friendly,
                  spice_level: d.spice_level,
                  spice_score: d.spice_score ?? null,
                  allergens: d.allergens,
                  rating: d.rating,
                  price_paise: d.price_paise,
                  total_paise: d.total_paise,
                  eta_minutes: d.eta_minutes,
                  index: i + 1,
                }
                return (
                  <li key={d.dish_id}>
                    <div>
                      <span className="dish-title">{d.name}</span>
                      <small>
                        {d.cuisine} · <Flame size={11} className="inline-icon" /> {d.spice_level} · {amount(d.price_paise)} · <Clock3 size={11} className="inline-icon" /> {d.eta_minutes}m
                        {d.jain_friendly ? ' · Jain' : ''}
                      </small>
                    </div>
                    {quantity ? <div className="browse-stepper" role="group" aria-label={description}>
                      <button type="button" disabled={busy} aria-label={'Decrease ' + description}
                        onClick={() => onEdit(d.dish_id, quantity - 1)}><Minus size={15} /></button>
                      <output aria-label={'Quantity of ' + description}>{quantity}</output>
                      <button type="button" disabled={busy || !canIncrease} aria-label={'Increase ' + description}
                        title={canIncrease ? 'Add one more' : quantity >= 20 ? 'Maximum of 20' : 'Over your budget'}
                        onClick={() => onEdit(d.dish_id, quantity + 1)}><Plus size={15} /></button>
                    </div> : <button
                      type="button"
                      className="mini-btn add"
                      disabled={busy}
                      aria-label={`Add ${d.name} from ${heading}`}
                      onClick={() => onAdd(card)}
                    >
                      <Plus size={13} /> Add
                    </button>}
                  </li>
                )
              })}
            </ul>
            {menu.next_cursor !== null && (
              <button type="button" className="secondary" disabled={loadingMore} onClick={() => void loadMoreMenu()}>
                {loadingMore ? 'Loading more…' : 'Load more dishes'}
              </button>
            )}
          </section>
        )}
      </main>
    )
  }

  return (
    <main className="browse-view" aria-label="Browse restaurants">
      <div className="spread browse-head">
        <div>
          <h2>Browse open kitchens</h2>
          <small>
            <ShieldCheck size={14} className="inline-icon" /> Filtered for {diets[activeDiet] ?? activeDiet}
            {activeAllergens.length ? ` · avoids ${activeAllergens.map(allergenName).join(', ')}` : ''}
            {` · max ${rupees(cart.max_total)} in ${profile.city}`}
          </small>
        </div>
      </div>

      <div className="browse-controls">
        <label className="browse-search">
          <Search size={16} aria-hidden="true" />
          <input
            type="search"
            aria-label="Search dish or restaurant"
            value={query}
            placeholder="Search dish or restaurant…"
            maxLength={80}
            onChange={e => setQuery(e.target.value)}
          />
        </label>
        <select aria-label="Spice filter" value={spice} onChange={e => setSpice(e.target.value)}>
          {SPICES.map(s => <option key={s.value} value={s.value}>{s.label}</option>)}
        </select>
        <select aria-label="Delivery time filter" value={maxEta} onChange={e => setMaxEta(e.target.value)}>
          <option value="">Any ETA</option>
          <option value="25">Under 25 min</option>
          <option value="30">Under 30 min</option>
          <option value="45">Under 45 min</option>
        </select>
        <select aria-label="Sort kitchens" value={sortBy} onChange={e => setSortBy(e.target.value as 'eta' | 'price' | 'rating')}>
          <option value="eta">Fastest ETA</option>
          <option value="price">Lowest price</option>
          <option value="rating">Top rated</option>
        </select>
      </div>

      <div className="cuisine-chips" role="group" aria-label="Cuisine filter">
        {CUISINES.map(c => (
          <button
            key={c}
            type="button"
            aria-pressed={cuisine === c}
            className={'cuisine-chip' + (cuisine === c ? ' active' : '')}
            onClick={() => setCuisine(c)}
          >
            {c}
          </button>
        ))}
      </div>

      {errorMessage && <p className="error" role="alert">{errorMessage}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {loading && !data && (
        <div className="kitchen-grid" aria-busy="true" aria-label="Loading eligible kitchens">
          {Array.from({ length: 6 }, (_, i) => (
            <div key={i} className="kitchen-card skeleton" aria-hidden="true">
              <div className="skel-line w-60" />
              <div className="skel-line w-40" />
              <div className="skel-block" />
              <div className="skel-block" />
            </div>
          ))}
        </div>
      )}
      {data?.correction && !loading && <p className="meal-tip" role="status">
        Showing matches for <strong>{data.correction}</strong>. Choose a dish to add it.
      </p>}
      {data?.restaurant_correction && !data.correction && !loading && (
        <p className="meal-tip" role="status">
          Did you mean restaurant <strong>{data.restaurant_correction}</strong>?
        </p>
      )}
      {data && !data.restaurants.length && (
        <div className="browse-empty">
          <strong>No open dishes match those filters.</strong>
          <small>Try loosening spice, cuisine, or delivery time — your diet and allergen rules remain enforced.</small>
        </div>
      )}

      <div className="kitchen-grid">
        {data?.restaurants.map(r => (
          <section key={r.restaurant_id} className="kitchen-card">
            <header className="spread">
              <div>
                <strong>{r.name}</strong>
                <small>{r.cuisines.join(' · ')} · {r.distance_km.toFixed(1)} km</small>
              </div>
              <div className="kitchen-meta">
                <span className="dish-rating"><Star size={12} fill="currentColor" /> {r.rating.toFixed(1)}</span>
                <span className="pill"><Clock3 size={11} /> {r.eta_minutes}m</span>
              </div>
            </header>
            <ul className="kitchen-dishes">
              {r.dishes.slice(0, 4).map((d, i) => {
                const quantity = quantities.get(d.dish_id) ?? 0
                const description = d.name+' from '+r.name
                const canIncrease = quantity < 20 && cart.total_paise+d.price_paise <= Math.round(cart.max_total*100)
                const card: DishCard = {
                  dish_id: d.dish_id,
                  restaurant_id: r.restaurant_id,
                  name: d.name,
                  restaurant_name: r.name,
                  cuisine: d.cuisine,
                  diet: d.diet,
                  jain_friendly: d.jain_friendly,
                  spice_level: d.spice_level,
                  spice_score: d.spice_score ?? null,
                  allergens: d.allergens,
                  rating: d.rating,
                  price_paise: d.price_paise,
                  total_paise: d.total_paise,
                  eta_minutes: d.eta_minutes,
                  index: i + 1,
                }
                return (
                  <li key={d.dish_id}>
                    <div>
                      <span className="dish-title">{d.name}</span>
                      <small>
                        <Flame size={11} className="inline-icon" /> {d.spice_level} · {amount(d.price_paise)}
                        {d.jain_friendly ? ' · Jain' : ''}
                      </small>
                    </div>
                    {quantity ? <div className="browse-stepper" role="group" aria-label={description}>
                      <button type="button" disabled={busy} aria-label={'Decrease '+description}
                        onClick={()=>onEdit(d.dish_id,quantity-1)}><Minus size={15}/></button>
                      <output aria-label={'Quantity of '+description}>{quantity}</output>
                      <button type="button" disabled={busy || !canIncrease} aria-label={'Increase '+description}
                        title={canIncrease?'Add one more':quantity>=20?'Maximum of 20':'Over your budget'}
                        onClick={()=>onEdit(d.dish_id,quantity+1)}><Plus size={15}/></button>
                    </div> : <button
                      type="button"
                      className="mini-btn add"
                      disabled={busy}
                      aria-label={`Add ${d.name} from ${r.name}`}
                      onClick={() => onAdd(card)}
                    >
                      <Plus size={13} /> Add
                    </button>}
                  </li>
                )
              })}
            </ul>
            <div className="kitchen-card-actions spread">
              <button
                type="button"
                className="link ask-kitchen"
                onClick={() => onSelectRestaurant?.({ id: r.restaurant_id, name: r.name })}
              >
                Full menu
              </button>
              <button
                type="button"
                className="link ask-kitchen"
                onClick={() => onAskGenie(`Suggest something from ${r.name}`)}
              >
                <MessageCircle size={14} /> Ask Genie about {r.name}
              </button>
            </div>
          </section>
        ))}
      </div>
    </main>
  )
}
