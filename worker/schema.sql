-- Dedicated SÖ Live D1 database. No Score database is used.
CREATE TABLE IF NOT EXISTS oauth_flows (id TEXT PRIMARY KEY, verifier TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS oauth_expiry ON oauth_flows(expires_at);
CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, encrypted TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS session_expiry ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS reservation_requests (
  channel_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  title TEXT NOT NULL,
  start_at TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','created','deleted')),
  video_id TEXT,
  result_json TEXT,
  saved_at INTEGER NOT NULL,
  PRIMARY KEY(channel_id,request_id)
);
CREATE INDEX IF NOT EXISTS reservation_identity ON reservation_requests(channel_id,title,start_at,state);
CREATE UNIQUE INDEX IF NOT EXISTS reservation_one_pending ON reservation_requests(channel_id) WHERE state='pending';

-- Single-use, session-bound MCP change previews. No YouTube writes until apply.
CREATE TABLE IF NOT EXISTS mcp_plans (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, channel_id TEXT NOT NULL,
  plan TEXT NOT NULL, expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mcp_plan_expiry ON mcp_plans(expires_at);

-- Explicit, revocable read-only delegation to the owner-private mobile Site.
CREATE TABLE IF NOT EXISTS site_bridge_links (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, linked_at INTEGER NOT NULL
);
