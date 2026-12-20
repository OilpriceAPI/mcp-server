CREATE TABLE IF NOT EXISTS mcp_demo_cache (
  cache_key TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mcp_demo_cache_expires_idx ON mcp_demo_cache (expires_at);
