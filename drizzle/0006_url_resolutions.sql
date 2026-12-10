CREATE TABLE IF NOT EXISTS url_resolutions (
  url_key TEXT PRIMARY KEY,
  canonical_url TEXT,
  source TEXT,
  status TEXT NOT NULL,
  failure_code TEXT,
  resolved_at INTEGER NOT NULL
);
