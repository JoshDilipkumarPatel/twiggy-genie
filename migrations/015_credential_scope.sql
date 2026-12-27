ALTER TABLE credentials
  ADD COLUMN scope text NOT NULL DEFAULT 'mcp:read mcp:order'
  CHECK (scope IN ('mcp:read', 'mcp:order', 'mcp:read mcp:order'));
