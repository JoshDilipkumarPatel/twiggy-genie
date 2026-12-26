CREATE TABLE meal_settings (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  version integer NOT NULL DEFAULT 1,
  preferences jsonb NOT NULL
);
CREATE TABLE meal_feedback (
  order_id uuid PRIMARY KEY REFERENCES orders(order_id) ON DELETE CASCADE,
  portion text CHECK (portion IN ('small','enough','leftovers')),
  stars integer CHECK (stars BETWEEN 1 AND 5),
  issue text CHECK (issue IN ('late','missing','wrong')),
  credit_paise integer NOT NULL DEFAULT 0 CHECK (credit_paise >= 0)
);
ALTER TABLE carts ADD COLUMN kitchen_note text;
ALTER TABLE orders ADD COLUMN kitchen_note text;
