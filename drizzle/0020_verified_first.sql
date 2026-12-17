-- Raw discoveries stay private even after they leave a channel.
CREATE TABLE vf_candidates (
  fingerprint TEXT PRIMARY KEY, url_key TEXT NOT NULL, title TEXT NOT NULL,
  source TEXT NOT NULL, claim TEXT NOT NULL, discovered INTEGER NOT NULL,
  generation INTEGER NOT NULL DEFAULT 0, reason TEXT, retry_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX vf_by_url ON vf_candidates(url_key);
CREATE TABLE vf_members (
  channel TEXT NOT NULL, fingerprint TEXT NOT NULL REFERENCES vf_candidates,
  metadata TEXT NOT NULL, seen INTEGER NOT NULL,
  PRIMARY KEY(channel,fingerprint)
);
CREATE INDEX vf_members_key ON vf_members(fingerprint);
CREATE TABLE vf_attempts (
  id INTEGER PRIMARY KEY, fingerprint TEXT NOT NULL REFERENCES vf_candidates,
  checked INTEGER NOT NULL, policy TEXT NOT NULL, reason TEXT NOT NULL
);
CREATE INDEX vf_attempt_key ON vf_attempts(fingerprint,checked);
CREATE TABLE vf_bodies (
  id TEXT PRIMARY KEY, body TEXT NOT NULL
);
CREATE TRIGGER vf_immutable BEFORE UPDATE ON vf_bodies
BEGIN SELECT RAISE(ABORT,'immutable verified body'); END;
CREATE TABLE vf_publications (
  fingerprint TEXT PRIMARY KEY REFERENCES vf_candidates,
  id TEXT UNIQUE NOT NULL REFERENCES vf_bodies ON DELETE CASCADE,
  checked INTEGER NOT NULL, expires INTEGER NOT NULL,
  policy TEXT NOT NULL, proof TEXT NOT NULL, unread INTEGER NOT NULL
);
CREATE INDEX vf_expiry ON vf_publications(expires);
CREATE TABLE vf_exposure (
  page TEXT NOT NULL, publication TEXT NOT NULL, seen INTEGER NOT NULL,
  PRIMARY KEY(page,publication)
);
