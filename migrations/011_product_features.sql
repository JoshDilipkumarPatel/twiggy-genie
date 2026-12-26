CREATE TABLE IF NOT EXISTS group_contributions (
  owner_id uuid NOT NULL REFERENCES carts(user_id) ON DELETE CASCADE,
  contributor_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  contributor_label text NOT NULL,
  dish_id text NOT NULL,
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 20),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, contributor_id, dish_id)
);
CREATE INDEX IF NOT EXISTS group_contributions_owner ON group_contributions (owner_id);

CREATE TABLE IF NOT EXISTS user_preferences (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  saved_profiles jsonb NOT NULL DEFAULT '[]'::jsonb,
  saved_addresses jsonb NOT NULL DEFAULT '[]'::jsonb,
  payment_method text NOT NULL DEFAULT 'cod'
    CHECK (payment_method IN ('cod', 'upi_on_delivery', 'simulated_wallet')),
  taste_notes jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);
