CREATE TABLE IF NOT EXISTS file_shares (
  token TEXT PRIMARY KEY,
  uploader TEXT NOT NULL,
  filename TEXT NOT NULL,
  size INTEGER NOT NULL,
  visibility TEXT NOT NULL,
  principals TEXT NOT NULL DEFAULT '[]',
  one_time INTEGER NOT NULL DEFAULT 0,
  downloads INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_download_at TEXT,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS file_shares_uploader ON file_shares(uploader, deleted_at, expires_at);
