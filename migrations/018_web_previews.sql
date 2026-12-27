-- Keep first-party web approvals separate from external MCP tokens.
ALTER TABLE previews DROP CONSTRAINT previews_channel_check;
ALTER TABLE previews ADD CONSTRAINT previews_channel_check CHECK (channel IN ('genie','external','web'));
