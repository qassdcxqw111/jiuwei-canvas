CREATE TABLE IF NOT EXISTS jj_search_settings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  base_url TEXT NOT NULL DEFAULT 'https://api.keenable.ai',
  api_key TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
INSERT INTO jj_search_settings (id, base_url, api_key, updated_at)
SELECT 1, 'https://api.keenable.ai', '', 0
WHERE NOT EXISTS (SELECT 1 FROM jj_search_settings WHERE id = 1);
