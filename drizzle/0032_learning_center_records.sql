CREATE TABLE jj_learning_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL DEFAULT '',
  input TEXT NOT NULL DEFAULT '',
  source_url TEXT NOT NULL DEFAULT '',
  sources_json TEXT NOT NULL DEFAULT '[]',
  points_json TEXT NOT NULL DEFAULT '[]',
  license_json TEXT NOT NULL DEFAULT '{}',
  usage_json TEXT NOT NULL DEFAULT '[]',
  skill_draft_json TEXT NOT NULL DEFAULT '{}',
  upgrade_json TEXT NOT NULL DEFAULT '[]',
  saved_skill_id INTEGER,
  upgrade_saved INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
