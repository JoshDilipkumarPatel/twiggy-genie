-- One long-lived, versioned cart per profile. Composite keys enforce one kitchen.
CREATE TABLE carts (
  user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  restaurant_id text REFERENCES restaurants,
  cart_version integer NOT NULL DEFAULT 0 CHECK (cart_version >= 0),
  max_total_paise integer CHECK (max_total_paise > 0),
  max_eta_minutes integer CHECK (max_eta_minutes > 0),
  exclude_allergens text[] NOT NULL DEFAULT '{}',
  diet text CHECK (diet IN ('jain','veg','eggetarian','nonveg')),
  UNIQUE (user_id, restaurant_id)
);

CREATE UNIQUE INDEX dish_by_restaurant ON dishes (restaurant_id, dish_id);
CREATE TABLE cart_items (
  user_id uuid NOT NULL,
  restaurant_id text NOT NULL,
  dish_id text NOT NULL,
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 20),
  PRIMARY KEY (user_id, dish_id),
  FOREIGN KEY (user_id, restaurant_id) REFERENCES carts (user_id, restaurant_id) ON DELETE CASCADE,
  FOREIGN KEY (restaurant_id, dish_id) REFERENCES dishes (restaurant_id, dish_id)
);

CREATE TABLE request_keys (
  user_id uuid REFERENCES users ON DELETE CASCADE,
  action text CHECK (action IN ('cart','cancel')),
  key text,
  request_hash text NOT NULL,
  cart_version integer,
  PRIMARY KEY (user_id, action, key)
);

-- The raw preview token is returned exactly once. Only its digest is persisted here.
CREATE TABLE previews (
  user_id uuid REFERENCES users ON DELETE CASCADE,
  confirmation_hash text,
  channel text NOT NULL CHECK (channel IN ('genie','external')),
  cart_version integer NOT NULL,
  policy_version integer NOT NULL,
  snapshot_hash text NOT NULL,
  snapshot jsonb NOT NULL,
  high_value_hash text,
  total_paise integer NOT NULL CHECK (total_paise > 0),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (user_id, confirmation_hash)
);
CREATE INDEX preview_expiry ON previews (expires_at);

CREATE TYPE order_status AS ENUM
  ('PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED','CANCELLED');

CREATE TABLE orders (
  order_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  confirmation_hash text NOT NULL,
  restaurant_id text NOT NULL REFERENCES restaurants,
  restaurant_name text NOT NULL,
  address text NOT NULL,
  city text NOT NULL,
  status order_status NOT NULL DEFAULT 'PLACED',
  fees_paise integer NOT NULL CHECK (fees_paise >= 0),
  total_paise integer NOT NULL CHECK (total_paise > 0),
  eta_minutes integer NOT NULL CHECK (eta_minutes > 0),
  placed_at timestamptz NOT NULL,
  next_transition_at timestamptz,
  UNIQUE (user_id, confirmation_hash),
  FOREIGN KEY (user_id, confirmation_hash) REFERENCES previews,
  CHECK ((status IN ('CANCELLED','DELIVERED')) = (next_transition_at IS NULL))
);
CREATE INDEX orders_by_owner ON orders (user_id, placed_at DESC);
CREATE INDEX orders_due ON orders (next_transition_at) WHERE next_transition_at IS NOT NULL;

CREATE TABLE order_items (
  order_id uuid REFERENCES orders ON DELETE CASCADE,
  dish_id text,
  name text NOT NULL,
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 20),
  price_paise integer NOT NULL CHECK (price_paise > 0),
  PRIMARY KEY (order_id, dish_id)
);

CREATE TABLE order_events (
  event_id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  order_id uuid NOT NULL REFERENCES orders ON DELETE CASCADE,
  status order_status NOT NULL,
  occurred_at timestamptz NOT NULL,
  UNIQUE (order_id, status)
);
