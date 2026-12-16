CREATE TABLE IF NOT EXISTS mcp_oauth_records (
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  subject TEXT,
  data TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (kind, id)
);
CREATE INDEX IF NOT EXISTS mcp_oauth_records_subject_idx ON mcp_oauth_records (client_id, subject);
CREATE INDEX IF NOT EXISTS mcp_oauth_records_expires_idx ON mcp_oauth_records (expires_at);
