-- Both types of delegated credential require a parent web session.
ALTER TABLE credentials DROP CONSTRAINT credentials_check,
  DROP CONSTRAINT credentials_audience_check,
  ADD CONSTRAINT credentials_audience_check CHECK (audience IN ('web','mcp','genie','assistant')),
  ADD CONSTRAINT credentials_parent_check CHECK ((audience IN ('genie','assistant')) = (parent_hash IS NOT NULL));
