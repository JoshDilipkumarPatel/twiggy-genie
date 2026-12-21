ALTER TABLE request_keys
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS request_keys_created_at_idx ON request_keys (created_at);
