CREATE TABLE IF NOT EXISTS feed_bodies (
  url_key TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  source TEXT NOT NULL,
  paragraphs_json TEXT NOT NULL,
  images_json TEXT NOT NULL DEFAULT '[]',
  fetched_at INTEGER NOT NULL
);
