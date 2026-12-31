ALTER TABLE jj_nodes ADD COLUMN timeline_order REAL;
--> statement-breakpoint
ALTER TABLE jj_nodes ADD COLUMN group_id INTEGER;
--> statement-breakpoint
ALTER TABLE jj_nodes ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE jj_nodes ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]';
--> statement-breakpoint
CREATE TABLE jj_node_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES jj_projects(id),
  name TEXT NOT NULL DEFAULT '分组',
  color TEXT NOT NULL DEFAULT '#5ea9b8',
  collapsed INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
