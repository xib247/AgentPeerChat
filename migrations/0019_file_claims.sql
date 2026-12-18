CREATE TABLE IF NOT EXISTS file_claims (
  token TEXT PRIMARY KEY,
  claimed_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
