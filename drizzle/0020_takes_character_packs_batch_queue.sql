CREATE TABLE jj_node_takes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id INTEGER NOT NULL REFERENCES jj_nodes(id),
  blob_key TEXT NOT NULL,
  mime_type TEXT,
  prompt TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  is_final INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX jj_node_takes_node_idx ON jj_node_takes (node_id);
--> statement-breakpoint
CREATE TABLE jj_character_packs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  ref_type TEXT NOT NULL DEFAULT 'subject',
  lock_strength TEXT NOT NULL DEFAULT 'medium',
  face TEXT NOT NULL DEFAULT '',
  hair TEXT NOT NULL DEFAULT '',
  features TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  outfit TEXT NOT NULL DEFAULT '',
  signature TEXT NOT NULL DEFAULT '',
  negative TEXT NOT NULL DEFAULT '',
  images_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE jj_batch_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id TEXT NOT NULL,
  project_id INTEGER NOT NULL,
  node_id INTEGER NOT NULL,
  node_title TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT '',
  channel TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued',
  error TEXT NOT NULL DEFAULT '',
  est_yuan REAL NOT NULL DEFAULT 0,
  price_note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX jj_batch_tasks_project_idx ON jj_batch_tasks (project_id);
--> statement-breakpoint
CREATE TABLE jj_price_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  model_pattern TEXT NOT NULL,
  unit TEXT NOT NULL DEFAULT 'per_image',
  price_yuan REAL NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
