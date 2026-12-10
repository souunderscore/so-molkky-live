-- Dedicated SÖ Live D1 database. No Score database is used.
CREATE TABLE IF NOT EXISTS oauth_flows (id TEXT PRIMARY KEY, verifier TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS oauth_expiry ON oauth_flows(expires_at);
CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, encrypted TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS session_expiry ON sessions(expires_at);
