CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('member', 'eval')),
  email text UNIQUE,
  password_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  CHECK ((kind='member' AND email IS NOT NULL AND password_hash IS NOT NULL AND expires_at IS NULL)
    OR (kind='eval' AND email IS NULL AND password_hash IS NULL AND expires_at IS NOT NULL))
);
CREATE INDEX eval_expiry ON users (expires_at) WHERE kind='eval';

CREATE TABLE profiles (
  user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  city text NOT NULL,
  address text NOT NULL CHECK (length(address) BETWEEN 1 AND 240),
  latitude float8 NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude float8 NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  diet text NOT NULL CHECK (diet IN ('veg','jain','eggetarian','nonveg')),
  allergens text[] NOT NULL,
  budget_paise int NOT NULL CHECK (budget_paise BETWEEN 1 AND 10000000),
  policy_version int NOT NULL DEFAULT 1,
  remember boolean NOT NULL DEFAULT false
);

CREATE TABLE credentials (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  audience text NOT NULL CHECK (audience IN ('web','mcp','genie')),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX user_credentials ON credentials(user_id);
CREATE INDEX token_expiry ON credentials(expires_at);

CREATE TABLE restaurants (
  restaurant_id text PRIMARY KEY,
  name text NOT NULL,
  city text NOT NULL,
  latitude float8 NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude float8 NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  cuisines text[] NOT NULL,
  rating float8 NOT NULL CHECK (rating BETWEEN 0 AND 5),
  is_open boolean NOT NULL,
  description text NOT NULL,
  dataset_origin text NOT NULL DEFAULT 'synthetic'
);
CREATE INDEX restaurants_in_city ON restaurants(city,is_open,rating DESC);

CREATE TABLE dishes (
  dish_id text PRIMARY KEY,
  restaurant_id text NOT NULL REFERENCES restaurants,
  name text NOT NULL,
  cuisine text NOT NULL,
  diet text NOT NULL CHECK (diet IN ('veg','eggetarian','nonveg')),
  jain_friendly boolean NOT NULL CHECK (NOT jain_friendly OR diet='veg'),
  spice_level text NOT NULL CHECK (spice_level IN ('mild','medium','hot')),
  allergens text[],
  ingredients text[] NOT NULL,
  price_paise int NOT NULL CHECK (price_paise BETWEEN 1 AND 10000000),
  prep_time_minutes int NOT NULL CHECK (prep_time_minutes BETWEEN 1 AND 180),
  rating float8 NOT NULL CHECK (rating BETWEEN 0 AND 5),
  available boolean NOT NULL,
  description text NOT NULL,
  dataset_origin text NOT NULL DEFAULT 'synthetic'
);
CREATE INDEX dishes_on_menu ON dishes(restaurant_id,diet,price_paise);
CREATE TABLE fixture_version (
  origin text PRIMARY KEY CHECK (origin='synthetic'),
  digest text NOT NULL
);
