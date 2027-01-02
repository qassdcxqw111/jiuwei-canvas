ALTER TABLE jj_nodes ADD COLUMN locked INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE jj_nodes ADD COLUMN color TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE jj_nodes ADD COLUMN collapsed INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE jj_nodes ADD COLUMN run_hash TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE jj_nodes ADD COLUMN run_at INTEGER;
--> statement-breakpoint
ALTER TABLE jj_edges ADD COLUMN label TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE jj_edges ADD COLUMN style_json TEXT NOT NULL DEFAULT '{}';
--> statement-breakpoint
ALTER TABLE jj_batch_tasks ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE jj_batch_tasks ADD COLUMN input_hash TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE jj_batch_tasks ADD COLUMN note TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE jj_batch_tasks ADD COLUMN started_at INTEGER;
--> statement-breakpoint
ALTER TABLE jj_batch_tasks ADD COLUMN finished_at INTEGER;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS jj_canvas_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL DEFAULT '',
  data_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
