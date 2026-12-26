import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { ArrowRight, ChevronRight, LogOut, MapPin, Sparkles, X } from 'lucide-react'
import { CANONICAL_ALLERGENS } from '../src/policy-constants.ts'
import { api, explain, type Cities, type Profile } from './api.ts'

export const icon = new URL('./icon.svg', import.meta.url).href
export const artwork = new URL('./tiffin.svg', import.meta.url).href
export const diets: Record<string, string> = {
  veg: 'Vegetarian', jain: 'Jain', eggetarian: 'Eggetarian', nonveg: 'Non-veg'
}

export function Brand() {
  return <div className="brand"><img src={icon} width="40" height="40" alt="" />Twiggy Genie</div>
}

export function Modal({ title, close, children }: {title: string, close: () => void, children: ReactNode}) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useEffect(() => {
    if (ref.current && !ref.current.open) ref.current.showModal()
  }, [])
  return <dialog ref={ref} aria-labelledby={titleId} onClose={close}>
    <div className="spread modal-heading">
      <h2 id={titleId}>{title}</h2>
      <button type="button" className="icon" aria-label="Close" onClick={() => ref.current?.close()}><X /></button>
    </div>
    {children}
  </dialog>
}

// Simulated member addresses use a visible, editable offset from the eval origin.
function example(city: string, cities: Cities) {
  const [lat, lon] = cities[city]
  return {address: '12, Mango Lane', latitude: (lat + 0.0002).toFixed(5), longitude: (lon - 0.0002).toFixed(5)}
}

function Fields({ cities, initial }: { cities: Cities, initial?: Profile }) {
  const [city, choose] = useState(initial?.city ?? (cities.Bengaluru ? 'Bengaluru' : Object.keys(cities)[0]))
  const [changed, markChanged] = useState(false)
  const location = initial && !changed ? initial : example(city, cities)
  return <div className="stack">
    <div className="row-fields">
      <label>City
        <select name="city" value={city} onChange={event => {
          choose(event.target.value)
          markChanged(true)
        }}>
          {Object.keys(cities).map(name => <option key={name}>{name}</option>)}
        </select>
      </label>
      <label>Delivery address
        <input key={city} name="address" required minLength={3} maxLength={240} defaultValue={location.address} />
      </label>
    </div>
    <details className="location" onInvalidCapture={event => { event.currentTarget.open = true }}>
      <summary><MapPin size={16}/> Delivery coordinates <ChevronRight size={16}/></summary>
      <p className="small">Delivery estimates are calculated from this point. Changing city resets the example address.</p>
      <div className="row-fields" key={city}>
        <label>Latitude<input type="number" name="latitude" required min={-90} max={90} step="any" defaultValue={location.latitude}/></label>
        <label>Longitude<input type="number" name="longitude" required min={-180} max={180} step="any" defaultValue={location.longitude}/></label>
      </div>
    </details>
    <div className="row-fields">
      <label>Diet
        <select name="diet" defaultValue={initial?.diet ?? 'veg'}>
          {Object.entries(diets).map(([code, name]) => <option key={code} value={code}>{name}</option>)}
        </select>
      </label>
      <label>Budget in ₹
        <input type="number" name="budget" min="0.01" max="100000" required step="0.01" defaultValue={initial?.budget ?? 500} />
      </label>
    </div>
    <fieldset>
      <legend>Allergens to avoid</legend>
      <div className="checks">
        {CANONICAL_ALLERGENS.map(({ code, label: display }) => <label key={code}>
          <input type="checkbox" name="allergens" value={code} defaultChecked={initial?.allergens.includes(code)}/>
          {display}
        </label>)}
      </div>
    </fieldset>
    <label className="remember">
      <input type="checkbox" name="remember" defaultChecked={initial ? initial.remember : true}/>
      <span>Remember my favourites<small>Use delivered orders to suggest my usual.</small></span>
    </label>
  </div>
}

function profileFrom(data: FormData): Profile {
  return {
    city: String(data.get('city')), address: String(data.get('address')).trim(),
    latitude: Number(data.get('latitude')), longitude: Number(data.get('longitude')),
    diet: String(data.get('diet')), allergens: data.getAll('allergens').map(String),
    budget: Number(data.get('budget')), remember: data.has('remember'),
  }
}

const demoPresets = [
  { label: 'Bengaluru · Veg · Peanut', detail: '₹500 budget', city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 500 },
  { label: 'Bengaluru · High-value', detail: '₹3,000 budget', city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 3000 },
  { label: 'Delhi · Non-veg', detail: '₹500 · recovery', city: 'Delhi', diet: 'nonveg', allergens: [], budget: 500 },
  { label: 'Mumbai · Jain · Tree nut', detail: '₹500 budget', city: 'Mumbai', diet: 'jain', allergens: ['tree_nut'], budget: 500 },
]

export function Access({cities, enter, notice}: { cities: Cities, enter: (p: Profile) => void, notice: string }) {
  const [signup, setSignup] = useState(false)
  const [error, setError] = useState(notice)
  const [busy, setBusy] = useState(false)
  const hasGroupInvite = location.hash.startsWith('#group=')
  const title = signup ? 'Create account' : 'Log in'
  async function launchDemo(preset: (typeof demoPresets)[number]) {
    if (busy || !cities[preset.city]) return
    setBusy(true)
    setError('')
    try {
      const [lat, lon] = cities[preset.city]
      const suffix = crypto.randomUUID().slice(0, 8)
      const password = 'Demo-' + crypto.randomUUID()
      const profile = await api<Profile>('auth/register', {
        email: `demo-${suffix}@example.test`,
        password,
        profile: {
          city: preset.city,
          address: '12, Mango Lane (fictional)',
          latitude: Number((lat + 0.0002).toFixed(5)),
          longitude: Number((lon - 0.0002).toFixed(5)),
          diet: preset.diet,
          allergens: preset.allergens,
          budget: preset.budget,
          remember: true,
        },
      })
      enter(profile)
    } catch (cause) {
      setError(explain(cause))
    } finally {
      setBusy(false)
    }
  }
  async function submit(data: FormData) {
    if (busy) return
    setBusy(true)
    setError('')
    const credentials = {email: String(data.get('email')).trim(), password: data.get('password')}
    try {
      const profile = signup
        ? await api<Profile>('auth/register', {...credentials, profile: profileFrom(data)})
        : await api<Profile>('auth/login', credentials)
      enter(profile)
    } catch (cause) {
      setError(explain(cause))
    } finally {
      setBusy(false)
    }
  }
  return <main className="access" id="main">
    <section className="poster">
      <Brand/>
      <div className="pitch">
        <h1>What’s cooking?<br/>You decide.</h1>
        <img className="art" src={artwork} alt="A cheerful tiffin with a South Indian spread"/>
        <p>Tell Genie what you fancy, how much to spend and what to leave out. Review every order before it goes in.</p>
      </div>
      <div className="strip" aria-hidden="true"/>
    </section>
    <section className="access-body">
      <form className="account stack" onSubmit={event => {
        event.preventDefault()
        void submit(new FormData(event.currentTarget))
      }}>
        <div className="stack compact">
          <h2>{signup ? 'Your first order starts here.' : 'Welcome back.'}</h2>
          <p>{signup ? 'Got an account?' : 'New to Twiggy?'}{' '}
            <button className="link" type="button" disabled={busy} onClick={() => {
              setError('')
              setSignup(!signup)
            }}>{signup ? 'Log in' : 'Create account'}</button>
          </p>
        </div>
        {location.hash.startsWith('#dish=') && <p className="invite-banner" role="status">Sign in to check a shared dish against your own profile. Nothing will be added automatically.</p>}
        {hasGroupInvite && <p className="invite-banner" role="status">Sign in or pick a quick-start profile in the host’s city to join this group order.</p>}
        <label>Email
          <input name="email" type="email" autoComplete="username" required maxLength={254} placeholder="name@example.test"/>
        </label>
        <label>Password
          <input name="password" type="password" minLength={12} maxLength={128} required
            placeholder="At least 12 characters" autoComplete={signup ? 'new-password' : 'current-password'}/>
        </label>
        {signup && <Fields cities={cities}/>}
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary" disabled={busy}>{busy ? 'One moment…' : title} <ArrowRight size={20}/></button>
        {!signup && <div className="demo-presets stack compact">
          <small><Sparkles size={14}/> Quick-start profiles</small>
          <div className="preset-grid">
            {demoPresets.filter(p => Boolean(cities[p.city])).map(preset => (
              <button key={preset.label} type="button" className="preset-chip" disabled={busy} onClick={() => void launchDemo(preset)}>
                <strong>{preset.label}</strong>
                <small>{preset.detail}</small>
              </button>
            ))}
          </div>
        </div>}
        <small>Your diet, allergen, and budget rules are enforced on every order.</small>
      </form>
    </section>
  </main>
}

export function EditProfile({ cities, profile, close, save, logout, busy, error }: {
  cities: Cities, profile: Profile, close: () => void, save: (p: Profile) => void, logout: () => void, busy: boolean, error: string
}) {
  return <Modal title="Your profile" close={close}>
    <form className="stack" onSubmit={event => {
      event.preventDefault()
      save(profileFrom(new FormData(event.currentTarget)))
    }}>
      <p className="small">Your diet, allergens and budget apply to every order. Saving changes requires a fresh review.</p>
      <Fields cities={cities} initial={profile}/>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="spread">
        <button type="button" className="secondary" disabled={busy} onClick={logout}><LogOut size={16}/> Log out</button>
        <button className="primary" disabled={busy}>Save profile</button>
      </div>
    </form>
  </Modal>
}
