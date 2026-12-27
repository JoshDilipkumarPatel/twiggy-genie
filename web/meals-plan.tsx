import { useMemo, useState } from 'react'
import { ArrowRight, UsersRound } from 'lucide-react'
import type { MealSettings } from '../src/meals.ts'
import { artwork } from './account.tsx'
import { amount, rupees, type Cart, type Profile } from './api.ts'
import { baseDish, batch, compareLunch, type Choice, type Line, type Plan } from './lunch.ts'
import { blankLine, days, nonNeg, today, withKitchen, type PlanEntry } from './meals-shared.ts'

function quoteText(plan: Plan, lines: Line[], members: string[]) {
  return [
    'Lunch proposal',
    ...plan.items.map(
      (d, i) =>
        (members[i]?.trim() ? members[i].trim() + ' · ' : '') +
        lines[i].qty +
        ' × ' +
        withKitchen(d) +
        ' · ' +
        amount(d.price_paise * lines[i].qty)
    ),
    amount(plan.total) + ' incl. delivery · up to ' + plan.latest + ' min. Please confirm your pick before checkout.',
  ].join('\n')
}

export function MealPlanner(props: {
  section: 'club' | 'week'
  seed: string
  profile: Profile
  cart: Cart | null
  menu: Choice[]
  baseSettings: MealSettings
  working: boolean
  setMsg: (text: string) => void
  run: (task: () => Promise<void>, success?: string) => Promise<void>
  save: (next: MealSettings, notice?: string, syncDraft?: boolean) => void
  add: (input: { items: { dish_id: string; quantity: number }[]; max_total?: number; max_eta_minutes?: number }) => Promise<void>
  group: () => void
}) {
  const { section, seed, profile, cart, menu, baseSettings, working, setMsg, run, save } = props
  const [lines, setLines] = useState<Line[]>([{ name: seed, qty: 1 }])
  const [cap, setCap] = useState(Math.max(1, Math.floor(Math.min(profile.budget, cart?.max_total ?? Infinity))))
  const [eta, setEta] = useState(Math.min(40, cart?.max_eta_minutes ?? 180))
  const [variants, setVariants] = useState(false)
  const [chosen, setChosen] = useState(0)
  const [backup, setBackup] = useState<{ closed: string; keep: Choice[] }>()
  const [draft, setDraft] = useState('')
  const [name, setName] = useState(section === 'club' ? 'Friday lunch' : 'My meal')
  const [day, setDay] = useState(section === 'club' ? 5 : today())
  const [slot, setSlot] = useState<PlanEntry['slot']>('Lunch')
  const [club, setClub] = useState(section === 'club')
  const [saveAsClub, setSaveAsClub] = useState(section === 'club')
  const [allowance, setAllowance] = useState(0)
  const [members, setMembers] = useState<string[]>(['', '', '', ''])

  const names = useMemo(() => [...new Set(menu.map(d => d.name))].sort(), [menu])
  const allowanceCap = club && allowance > 0 ? allowance * lines.reduce((n, l) => n + l.qty, 0) : Infinity
  const allowed = Math.min(cap, allowanceCap, profile.budget, cart?.max_total ?? Infinity)
  const time = Math.min(eta, cart?.max_eta_minutes ?? 180)
  const plans = useMemo(
    () =>
      allowed > 0 && time > 0 && eta <= 180 && lines.every(l => l.name)
        ? compareLunch(menu, lines, Math.round(allowed * 100), time, variants, backup?.closed, backup?.keep)
        : [],
    [menu, lines, allowed, time, eta, variants, backup]
  )
  const current = plans[chosen] ?? plans[0]
  const baseline = plans[0]
  const available = lines.every(l => names.includes(l.name))

  function resetSelection() {
    setBackup(undefined)
    setChosen(0)
    setDraft('')
    setMsg('')
  }

  function usePlan(p: PlanEntry) {
    resetSelection()
    setName(p.name)
    setDay(p.day)
    setSlot(p.slot)
    setClub(p.club)
    setSaveAsClub(p.club)
    setAllowance(0)
    setCap(Math.min(p.cap, Math.max(1, Math.floor(profile.budget))))
    setEta(p.eta)
    setMembers(['', '', '', ''])
    setLines(p.lines)
    document.querySelector('.meals')?.scrollTo({ top: 0 })
    setVariants(false)
    setMsg('Repriced using today’s eligible menu. Check each kitchen before review.')
  }

  const targeted = baseSettings.plans.filter(p => section === 'week' || p.club)
  const forecast = baseSettings.plans.reduce((sum, p) => sum + p.cap, 0)
  const duplicateBase =
    variants && new Set(lines.filter(l => l.name).map(l => baseDish(l.name))).size !== lines.filter(l => l.name).length
  const currentNames = lines.map(l => l.name)
  const canReview =
    !duplicateBase && time >= 1 && allowed >= 1 && !!current && cap >= 1 && Number.isInteger(cap) && cap <= 100000 && Number.isInteger(eta)
  const invalidNumbers = (cap > 0 && !Number.isInteger(cap)) || (eta > 0 && !Number.isInteger(eta))
  const presetDishes = ['Pav Bhaji (Large)', 'Masala Dosa', 'Aloo Paratha (Combo)', 'Chole Bhature (Special)']
  const presetBases = presetDishes.map(n => baseDish(n))
  const presetEligible =
    profile.city === 'Bengaluru' &&
    profile.budget >= 850 &&
    presetBases.every(b => menu.some(d => baseDish(d.name) === b))
  const proposal = (p: Plan) => quoteText(p, lines, club ? members : [])
  const count = lines.reduce((v, i) => v + i.qty, 0)

  return (
    <>
      <div className="meal-banner">
        <div>
          <small>{profile.city} · {club ? 'Shared lunch' : 'Weekly routine'}</small>
          <h2>{club ? 'Eat together.' : 'Your week, one meal at a time.'}</h2>
          <p>{club ? 'Compare fees and arrival times for everyone’s picks.' : 'Save a weekly menu and refresh prices when you’re ready.'}</p>
        </div>
        <img alt="" src={artwork} />
      </div>
      {club && (
        <section className="meal-block">
          <h3>Who’s coming?</h3>
          <p>Optional nicknames appear only in this proposal. Invite signed-in contributors from the basket for individual checks and the final split.</p>
          <div className="meal-fields">
            {lines.map((l, i) => (
              <label key={i}>
                Pick {i + 1} · {l.qty} portions
                <input
                  maxLength={25}
                  placeholder={'Guest ' + (i + 1)}
                  value={members[i]}
                  onChange={e => {
                    setMembers(members.map((v, j) => (j === i ? e.target.value : v)))
                    setDraft('')
                  }}
                />
              </label>
            ))}
          </div>
          <small>Quotes use your current profile. A proposal alone cannot check other people’s dietary requirements.</small>
        </section>
      )}
      {targeted.length > 0 && (
        <section className="meal-block">
          <h3>Weekly plans · {rupees(forecast)} in caps</h3>
          <p>
            {forecast > baseSettings.weekly
              ? 'Above your weekly target by ' + rupees(forecast - baseSettings.weekly)
              : rupees(baseSettings.weekly - forecast) + ' left to plan'}{' '}
            · Plans require a new review each time.
          </p>
          {[...baseSettings.plans]
            .sort((a, b) => ((a.day - today() + 7) % 7) - ((b.day - today() + 7) % 7))
            .filter(p => section === 'week' || p.club)
            .map(p => (
              <div className="meal-row" key={p.name}>
                <button className="meal-link" onClick={() => usePlan(p)}>
                  {p.name} · {days[p.day]} {p.slot} · {rupees(p.cap)}
                </button>
                <button
                  disabled={working}
                  className="link"
                  onClick={() => save({ ...baseSettings, plans: baseSettings.plans.filter(item => item.name !== p.name) })}
                >
                  Delete
                </button>
              </div>
            ))}
        </section>
      )}
      <section className="meal-block">
        <div className="spread">
          <h3>Choose dishes</h3>
          <button
            className="link"
            onClick={() => {
              resetSelection()
              setLines([blankLine()])
              setMembers(['', '', '', ''])
              setVariants(false)
            }}
          >
            Reset picks
          </button>
        </div>
        {lines.map((line, i) => (
          <div className="meal-line" key={i}>
            <select
              aria-label={'Dish ' + (i + 1)}
              value={line.name}
              onChange={ev => {
                resetSelection()
                setLines(lines.map((v, j) => (j === i ? { ...v, name: ev.target.value } : v)))
              }}
            >
              <option value="">Choose a dish</option>
              {line.name && !names.includes(line.name) && <option value={line.name}>{line.name} · unavailable</option>}
              {names.map(n => (
                <option key={n} value={n} disabled={currentNames.includes(n) && n !== line.name}>
                  {n}
                </option>
              ))}
            </select>
            <select
              aria-label={'Quantity ' + (i + 1)}
              value={line.qty}
              onChange={ev => {
                resetSelection()
                setLines(lines.map((v, j) => (j === i ? { ...v, qty: Number(ev.target.value) } : v)))
              }}
            >
              {Array.from({ length: 20 }, (_, k) => (
                <option key={k} value={k + 1}>
                  × {k + 1}
                </option>
              ))}
            </select>
            <button
              aria-label={'Remove pick ' + (i + 1)}
              disabled={lines.length === 1}
              onClick={() => {
                resetSelection()
                setMembers([...members.filter((_, j) => j !== i), ''])
                setLines(lines.filter((_, j) => i !== j))
              }}
            >
              ×
            </button>
          </div>
        ))}
        <div className="meal-row">
          <button
            className="link"
            disabled={lines.length >= 4 || !lines.at(-1)?.name}
            onClick={() => {
              resetSelection()
              setLines([...lines, blankLine()])
            }}
          >
            + Add another dish
          </button>
          <small>{count} portions</small>
        </div>
        <div className="meal-fields">
          <label>
            Total budget (₹)
            <input
              type="number"
              min="1"
              max={profile.budget}
              value={cap || ''}
              onChange={e => {
                resetSelection()
                setCap(nonNeg(+e.target.value))
              }}
            />
          </label>
          <label>
            Arrive within (min)
            <input
              type="number"
              min="1"
              max="180"
              value={eta || ''}
              onChange={e => {
                resetSelection()
                setEta(nonNeg(+e.target.value))
              }}
            />
          </label>
        </div>
        {club && (
          <label>
            Team allowance per portion (₹, optional)
            <input
              type="number"
              min={1}
              max={100000}
              placeholder="Use total budget only"
              value={allowance || ''}
              onChange={e => {
                resetSelection()
                setAllowance(Math.min(100000, Math.floor(nonNeg(+e.target.value))))
              }}
            />
          </label>
        )}
        <label className="meal-check">
          <input
            type="checkbox"
            checked={variants}
            onChange={() => {
              resetSelection()
              setVariants(!variants)
            }}
          />
          Compare sizes and combos too
        </label>
        <small>
          Includes ₹20 per kitchen. Current limits up to {rupees(allowed)} and {time} min. Check portions and ingredients for each variant.
        </small>
        {invalidNumbers && (
          <small className="error" role="alert">
            Use whole rupees and whole minutes to review or save a plan.
          </small>
        )}
        {section === 'club' &&
          profile.city === 'Bengaluru' &&
          (presetEligible ? (
            <button
              className="secondary"
              onClick={() => {
                resetSelection()
                setLines(presetDishes.map(n => ({ name: n, qty: 1 })))
                setAllowance(0)
                setMembers(['', '', '', ''])
                setVariants(true)
                setCap(Math.min(1000, Math.floor(profile.budget)))
                setEta(40)
              }}
            >
              Try the four-person Bengaluru lunch
            </button>
          ) : (
            <small>Four-person Bengaluru sample needs a ₹850+ profile budget and matching eligible dishes.</small>
          ))}
      </section>
      {duplicateBase && (
        <p className="meal-alert">Two requests can resolve to the same variant. Pick exact sizes or combine the quantities.</p>
      )}
      {!duplicateBase &&
        lines.every(l => l.name) &&
        (!current ? (
          <p className="meal-alert">
            {!available
              ? 'An item is unavailable. Choose a different dish or check size options.'
              : 'No complete basket fits. Check quantity, budget, active filters and time.'}{' '}
            {backup && (
              <button className="link" onClick={resetSelection}>
                Show original kitchens
              </button>
            )}
          </p>
        ) : (
          <section className="meal-block">
            <h3>{backup ? 'Backup options' : 'Compare delivered totals'}</h3>
            <div className="meal-options">
              {plans.map((p, i) => (
                <button
                  key={i}
                  aria-pressed={current === p}
                  onClick={() => {
                    setChosen(i)
                    setDraft('')
                  }}
                >
                  {i === 0 ? 'Lowest price' : i === plans.length - 1 ? 'Closest arrivals' : 'Within 7 min'}
                  <strong>{amount(p.total)}</strong>
                  <span>{p.kitchens === 1 ? 'One delivery' : p.spread + ' min apart'}</span>
                </button>
              ))}
            </div>
            {current !== baseline && (
              <p className="meal-tip">
                {amount(current.total - baseline.total)} extra brings deliveries {baseline.spread - current.spread} minutes closer together.
              </p>
            )}
            {current.items.map((item, i) => (
              <div className="meal-row" key={i}>
                <div>
                  {club && members[i]?.trim() && <small>{members[i]}</small>}
                  <b>
                    {lines[i].qty} × {item.name}
                  </b>
                  <small>
                    {item.kitchen} ·{' '}
                    {Math.max(...current.items.filter(d => d.kitchenId === item.kitchenId).map(d => d.eta_minutes))} min delivery
                  </small>
                </div>
                <b>{amount(item.price_paise * lines[i].qty)}</b>
              </div>
            ))}
            <div className="meal-row">
              <b>
                {current.kitchens} kitchens · {amount(current.kitchens * 2000)} fees
              </b>
              <b>{amount(Math.round(current.total / count))} avg per portion</b>
            </div>
            <p>Last estimated arrival in {current.latest} min. Each kitchen ships when its slowest dish is ready.</p>
            {backup ? (
              <button className="link" onClick={resetSelection}>
                Restore all kitchens
              </button>
            ) : (
              <label>
                Find a replacement if a kitchen closes
                <select
                  value=""
                  onChange={e => {
                    if (e.target.value) {
                      setBackup({ closed: e.target.value, keep: current.items })
                      setChosen(0)
                      setDraft('')
                    }
                  }}
                >
                  <option value="">Choose a kitchen</option>
                  {[...new Set(current.items.map(i => i.kitchenId))].map(id => (
                    <option key={id} value={id}>
                      {current.items.find(i => i.kitchenId === id)?.kitchen}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <button className="secondary" onClick={() => setDraft(proposal(current))}>
              Prepare group message
            </button>
            {draft && (
              <>
                <textarea aria-label="Meal proposal" readOnly value={draft} />
                <button
                  className="link"
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(draft)
                      setMsg('Proposal copied.')
                    } catch {
                      setMsg('Select the proposal and copy it manually.')
                    }
                  }}
                >
                  Copy proposal
                </button>
              </>
            )}
            {cart?.items.length ? (
              <p className="meal-tip">This comparison covers a new cart. Finish or clear your current basket first.</p>
            ) : (
              <button
                className="primary"
                disabled={working || !cart || !canReview || batch(current, lines).some(e => e.quantity > 20)}
                onClick={() =>
                  void run(() =>
                    props.add({
                      items: batch(current, lines),
                      max_total: allowed,
                      max_eta_minutes: time,
                    })
                  )
                }
              >
                Review {amount(current.total)} in chat <ArrowRight size={16} />
              </button>
            )}
          </section>
        ))}
      {club && !!cart?.items.length && (
        <button className="secondary" disabled={working} onClick={props.group}>
          <UsersRound size={17} />
          Invite friends to the current cart
        </button>
      )}
      <section className="meal-block">
        <h3>Repeat each week</h3>
        <label>
          Plan name
          <input maxLength={45} value={name} onChange={e => setName(e.target.value)} />
        </label>
        <div className="meal-fields">
          <label>
            Day
            <select value={day} onChange={e => setDay(+e.target.value)}>
              {days.map((d, i) => (
                <option key={d} value={i}>
                  {d}
                </option>
              ))}
            </select>
          </label>
          <label>
            Meal
            <select value={slot} onChange={e => setSlot(e.target.value as PlanEntry['slot'])}>
              {['Breakfast', 'Lunch', 'Dinner'].map(t => (
                <option key={t}>{t}</option>
              ))}
            </select>
          </label>
        </div>
        <label className="meal-check">
          <input type="checkbox" checked={saveAsClub} onChange={() => setSaveAsClub(!saveAsClub)} />
          Save as a recurring group meal
        </label>
        <button
          className="secondary"
          disabled={working || !name.trim() || !canReview}
          onClick={() => {
            const others = baseSettings.plans.filter(p => p.name !== name.trim())
            if (others.length >= 21) return setMsg('Remove a saved meal to make room for this plan.')
            save(
              {
                ...baseSettings,
                plans: [
                  ...others,
                  {
                    day,
                    slot,
                    lines: current.items.map((d, i) => ({ name: d.name, qty: lines[i].qty })),
                    cap: Math.floor(allowed),
                    eta: time,
                    name: name.trim(),
                    club: saveAsClub,
                  },
                ],
              },
              'Saved for ' + days[day] + '. Open the plan each week for a fresh quote.'
            )
          }}
        >
          {baseSettings.plans.some(p => p.name === name.trim()) ? 'Update weekly plan' : 'Save weekly plan'}
        </button>
      </section>
    </>
  )
}
