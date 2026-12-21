ALTER TABLE credentials ADD COLUMN parent_hash text REFERENCES credentials(token_hash) ON DELETE CASCADE;
ALTER TABLE credentials ADD CHECK ((audience='genie') = (parent_hash IS NOT NULL));
CREATE INDEX credential_parent ON credentials(parent_hash);
