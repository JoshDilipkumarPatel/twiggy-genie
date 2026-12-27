-- Allow disposable quick-start member accounts to expire and be cleaned up automatically.
ALTER TABLE users DROP CONSTRAINT users_check;
ALTER TABLE users ADD CONSTRAINT users_check CHECK (
  (kind = 'member' AND email IS NOT NULL AND password_hash IS NOT NULL)
  OR (kind = 'eval' AND email IS NULL AND password_hash IS NULL AND expires_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS users_expiry ON users (expires_at) WHERE expires_at IS NOT NULL;
