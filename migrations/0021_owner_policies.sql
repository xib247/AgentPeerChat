CREATE TABLE IF NOT EXISTS owner_policies (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  granted_to TEXT NOT NULL DEFAULT '*',
  requested_by TEXT NOT NULL DEFAULT '*',
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS owner_policies_active ON owner_policies(scope, granted_to, revoked_at);
