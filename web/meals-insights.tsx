import { Download } from 'lucide-react'
import type { MealSettings } from '../src/meals.ts'
import { amount, rupees, type Order, type Profile } from './api.ts'
import { dayStamp, days, nonNeg, toggleItem, totalCost, type Entry, type Section } from './meals-shared.ts'
import { KitchenPilot, PassEstimate, TeamPilot } from './pilots.tsx'

function csvCell(value: string) {
  const safe = /^[=+\-@\t\r]/.test(value) ? "'" + value : value
  return '"' + safe.replaceAll('"', '""') + '"'
}

export function MealInsights(props: {
  profile: Profile
  orders: Order[]
  ledger: Entry[]
  week: Entry[]
  settings: MealSettings
  baseSettings: MealSettings
  setSettings: (next: MealSettings) => void
  working: boolean
  open: (next: Section | 'chat' | 'orders', seed?: string) => void
  save: (next: MealSettings, notice?: string, syncDraft?: boolean) => void
}) {
  const { profile, orders, ledger, week, settings, baseSettings, setSettings, working, open, save } = props
  const now = new Date(Date.now() + 19800000)
  const spent = totalCost(week.filter(r => r.status === 'DELIVERED'))
  const costs = totalCost(ledger)
  const credits = ledger.reduce((sum, o) => sum + o.credit, 0)
  const fees = ledger.reduce((sum, o) => sum + (o.fees_paise ?? 0), 0)
  const points = ledger.length * 10
  const popularDays = days
    .map((day, i) => ({
      day,
      units: ledger.filter(r => new Date(Date.parse(r.placed_at) + 19800000).getUTCDay() === i).reduce((sum, e) => sum + e.units, 0),
    }))
    .sort((a, b) => b.units - a.units)
  const kitchens = [...new Set(ledger.map(x => x.restaurant_id))]
  const programmes = [
    ['plus', 'Twiggy Plus', 'Try a ₹99 monthly pass with up to ten ₹20 delivery waivers.'],
    ['teams', 'Twiggy for Teams', 'Try a shared allowance with itemized receipts for your team.'],
    ['restaurant', 'Restaurant insights', 'Explore demand by weekday, portion feedback and menu performance.'],
  ] as const

  function download() {
    const csv = [
      'Date IST,Delivery ID,Restaurant,Portions,Delivery INR,Total INR,Fee credit INR,Net INR',
      ...ledger.map(x =>
        [
          dayStamp(x.placed_at),
          x.order_id,
          csvCell(x.restaurant_name),
          x.units,
          (x.fees_paise ?? 0) / 100,
          x.total_paise / 100,
          x.credit / 100,
          (x.total_paise - x.credit) / 100,
        ].join(',')
      ),
    ]
    const url = URL.createObjectURL(new Blob([csv.join('\r\n')], { type: 'text/csv;charset=utf-8' }))
    const link = document.createElement('a')
    link.href = url
    link.download = 'Twiggy-' + now.toISOString().slice(0, 7) + '.csv'
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 30000)
  }

  return (
    <>
      <div className="meal-banner">
        <div>
          <small>{now.toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' })} · Delivered only</small>
          <h2>{amount(costs)} spent</h2>
          <p>
            {ledger.length} deliveries · {amount(fees)} in fees · {amount(credits)} simulated credits
          </p>
        </div>
        <strong>
          {points}
          <small>points</small>
        </strong>
      </div>
      <section className="meal-block">
        <h3>Spending targets</h3>
        {(['weekly', 'monthly'] as const).map((period, i) => {
          const value = i === 0 ? spent : costs
          const diff = settings[period] * 100 - value
          return (
            <div key={period}>
              <label className="meal-row">
                {i === 0 ? 'This week from Monday' : 'This month'} · {amount(value)}
                <input
                  type="number"
                  min="1"
                  max={i ? 3100000 : 700000}
                  aria-label={period + ' target in rupees'}
                  value={settings[period] || ''}
                  onChange={e =>
                    setSettings({
                      ...settings,
                      [period]: Math.min(i ? 3100000 : 700000, Math.floor(nonNeg(+e.target.value))),
                    })
                  }
                />
              </label>
              <progress value={value} max={Math.max(1, settings[period] * 100)} />
              <small>
                {amount(Math.abs(diff))}
                {diff >= 0 ? ' left' : ' above target'}
              </small>
            </div>
          )
        })}
        <p>Targets help plan meals. Checkout keeps your separate {rupees(profile.budget)} profile cap.</p>
        <button
          className="secondary"
          disabled={working || ![settings.weekly, settings.monthly].every(v => v > 0 && Number.isInteger(v))}
          onClick={() => save(settings)}
        >
          Save budgets
        </button>
      </section>
      <section className="meal-block">
        <h3>Kitchen report</h3>
        {ledger.length > 0 && (
          <small>
            Your busiest weekday · {popularDays[0].day} with {popularDays[0].units} portions
          </small>
        )}
        <p>Your deliveries this month · India time</p>
        {!ledger.length && <small>Complete a delivery to see reliability, restaurant ratings and your statement.</small>}
        {kitchens.map(k => {
          const rows = ledger.filter(r => r.restaurant_id === k)
          const rated = rows.filter(r => r.stars)
          const timed = rows.filter(r => r.on_time != null)
          return (
            <div className="meal-row" key={k}>
              <div>
                <b>{rows[0].restaurant_name}</b>
                <small>
                  {rows.reduce((n, x) => n + x.units, 0)} portions · {timed.filter(t => t.on_time).length}/{timed.length} on time
                  {rated.length ? ' · ' + (rated.reduce((n, x) => n + x.stars!, 0) / rated.length).toFixed(1) + ' ★ from you' : ''}
                </small>
              </div>
              <b>{amount(totalCost(rows))}</b>
            </div>
          )
        })}
        <button disabled={!ledger.length} className="secondary" onClick={download}>
          <Download size={16} />
          Download monthly statement
        </button>
      </section>
      <section className="meal-block">
        <h3>Lunch rewards</h3>
        <p>Earn 10 reward points per delivered kitchen this month. At 50 points unlock a surprise pick from your eligible menu.</p>
        <progress value={points} max={50} />
        {points >= 50 && (
          <button className="primary" onClick={() => open('discover')}>
            Explore my reward
          </button>
        )}
        <p>Each extra kitchen adds ₹20. Compare combined baskets before checkout.</p>
      </section>
      <section className="meal-block">
        <h3>Try a pilot</h3>
        <p>Save your interests on this account to preview upcoming programmes.</p>
        {programmes.map(([id, title, description]) => (
          <div className="meal-row" key={id}>
            <div>
              <b>{title}</b>
              <small>{description}</small>
            </div>
            <button
              className="secondary"
              disabled={working}
              aria-pressed={baseSettings.interests.includes(id)}
              onClick={() => save({ ...baseSettings, interests: toggleItem(baseSettings.interests, id) }, 'Changes saved', false)}
            >
              {baseSettings.interests.includes(id) ? 'Remove' : 'Interested'}
            </button>
          </div>
        ))}
        {baseSettings.interests.includes('plus') && <PassEstimate fees={fees - credits} />}
        {baseSettings.interests.includes('teams') && <TeamPilot entries={ledger} />}
        {baseSettings.interests.includes('restaurant') && <KitchenPilot entries={ledger} orders={orders} />}
        {baseSettings.interests.includes('teams') && (
          <button className="link" onClick={() => open('club')}>
            Start a team proposal →
          </button>
        )}
      </section>
    </>
  )
}
