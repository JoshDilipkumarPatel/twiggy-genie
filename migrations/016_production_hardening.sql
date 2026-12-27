-- Phase 1 production hardening: hot-path/FK indexes, OAuth client retention, and Postgres-backed quota table.
ALTER TABLE oauth_clients
  ADD COLUMN IF NOT EXISTS last_used_at timestamptz NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS oauth_clients_last_used ON oauth_clients (last_used_at);
CREATE INDEX IF NOT EXISTS oauth_clients_created ON oauth_clients (created_at);
CREATE INDEX IF NOT EXISTS oauth_codes_parent ON oauth_codes (parent_session_hash);
CREATE INDEX IF NOT EXISTS oauth_codes_user ON oauth_codes (user_id);
CREATE INDEX IF NOT EXISTS oauth_codes_client ON oauth_codes (client_id);
CREATE INDEX IF NOT EXISTS group_contributions_contributor ON group_contributions (contributor_id);
CREATE INDEX IF NOT EXISTS orders_user_due ON orders (user_id, next_transition_at) WHERE next_transition_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS group_links_expiry ON group_links (expires_at);

CREATE TABLE IF NOT EXISTS hosted_quota (
  bucket text PRIMARY KEY,
  window_start timestamptz NOT NULL DEFAULT now(),
  used integer NOT NULL DEFAULT 0 CHECK (used >= 0)
);
