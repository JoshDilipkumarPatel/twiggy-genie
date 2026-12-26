import { Clock3, Flame, Minus, Plus, ShieldCheck, Star, Store } from 'lucide-react'
import { ALLERGEN_LABELS } from '../src/policy-constants.ts'
import { amount, label, type Cart, type DishCard } from './api.ts'

const allergenName = (code: string) => ALLERGEN_LABELS[code] ?? label(code)

function spiceFlames(level: DishCard['spice_level'], score?: number | null) {
  if (typeof score === 'number' && score >= 0) {
    return score >= 4 ? 3 : score >= 2 ? 2 : 1
  }
  return level === 'hot' ? 3 : level === 'medium' ? 2 : 1
}

function dietBadge(card: DishCard) {
  if (card.jain_friendly) return { cls: 'diet-mark jain', text: 'Jain' }
  if (card.diet === 'veg') return { cls: 'diet-mark veg', text: 'Veg' }
  if (card.diet === 'eggetarian') return { cls: 'diet-mark egg', text: 'Egg' }
  return { cls: 'diet-mark nonveg', text: 'Non-veg' }
}

export function DishCards({
  cards,
  cart,
  busy = false,
  onAdd,
  onEdit,
  onMenu,
}: {
  cards: DishCard[]
  cart?: Cart | null
  busy?: boolean
  onAdd: (card: DishCard) => void
  onEdit?: (dishId: string, quantity: number) => void
  onMenu?: (card: DishCard) => void
}) {
  if (!cards.length) return null
  const quantities = new Map((cart?.items ?? []).map(item => [item.dish_id, item.quantity]))
  return (
    <div className="card-deck" role="list" aria-label="Matching dishes">
      {cards.map(card => {
        const diet = dietBadge(card)
        const flames = spiceFlames(card.spice_level, card.spice_score)
        const feeIncluded = card.total_paise - card.price_paise
        const quantity = quantities.get(card.dish_id) ?? 0
        const description = card.name + ' from ' + card.restaurant_name
        const canIncrease = quantity < 20 && (!cart || cart.total_paise + card.price_paise <= Math.round(cart.max_total * 100))
        return (
          <article key={`${card.restaurant_id}:${card.dish_id}`} className={'dish-card' + (quantity > 0 ? ' in-cart' : '')} role="listitem">
            <div className="dish-card-top">
              <span className="card-index tabular" aria-label={`Option ${card.index}`}>#{card.index}</span>
              <span className={diet.cls} title={diet.text}>
                <span className="diet-glyph" aria-hidden="true"><i /></span>
                {diet.text}
              </span>
              <span className="dish-rating tabular"><Star size={12} fill="currentColor" /> {card.rating.toFixed(1)}</span>
            </div>
            <div className="dish-card-body">
              <strong>{card.name}</strong>
              <small className="dish-kitchen"><Store size={12} /> {card.restaurant_name}</small>
              <div className="dish-pills">
                <span className="pill">{card.cuisine}</span>
                <span className="pill spice" title={`Spice: ${card.spice_level}`}>
                  {Array.from({ length: flames }, (_, i) => <Flame key={i} size={11} />)} {card.spice_level}
                </span>
                <span className="pill"><Clock3 size={11} /> {card.eta_minutes}m</span>
              </div>
              <small className="dish-safety">
                <ShieldCheck size={12} />
                {!card.allergens
                  ? 'Allergens unknown'
                  : card.allergens.length
                    ? 'Contains ' + card.allergens.map(allergenName).join(', ')
                    : 'No listed allergens'}
              </small>
            </div>
            <div className="dish-card-foot">
              <div className="dish-price">
                <b>{amount(card.price_paise)}</b>
                {feeIncluded > 0 && <small>{amount(card.total_paise)} w/ del.</small>}
              </div>
              <div className="dish-actions">
                {onMenu && (
                  <button
                    type="button"
                    className="mini-btn ghost"
                    disabled={busy}
                    onClick={() => onMenu(card)}
                  >
                    Menu
                  </button>
                )}
                {quantity > 0 && onEdit ? (
                  <div className="browse-stepper card-stepper" role="group" aria-label={description}>
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={'Decrease ' + description}
                      onClick={() => onEdit(card.dish_id, quantity - 1)}
                    >
                      <Minus size={14} />
                    </button>
                    <output aria-label={'Quantity of ' + description}>{quantity}</output>
                    <button
                      type="button"
                      disabled={busy || !canIncrease}
                      aria-label={'Increase ' + description}
                      title={canIncrease ? 'Add one more' : quantity >= 20 ? 'Maximum of 20' : 'Over your budget'}
                      onClick={() => onEdit(card.dish_id, quantity + 1)}
                    >
                      <Plus size={14} />
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="mini-btn add"
                    disabled={busy}
                    aria-label={`Add ${card.name}`}
                    onClick={() => onAdd(card)}
                  >
                    <Plus size={13} /> Add
                  </button>
                )}
              </div>
            </div>
          </article>
        )
      })}
    </div>
  )
}
