CREATE TABLE jj_lazy_runs (
  id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  project_id integer NOT NULL REFERENCES jj_projects(id),
  title text DEFAULT '' NOT NULL,
  story text DEFAULT '' NOT NULL,
  config_json text DEFAULT '{}' NOT NULL,
  status text DEFAULT 'draft' NOT NULL,
  stage text DEFAULT 'outline' NOT NULL,
  progress integer DEFAULT 0 NOT NULL,
  message text DEFAULT '' NOT NULL,
  error text DEFAULT '' NOT NULL,
  current_episode integer DEFAULT 1 NOT NULL,
  total_episodes integer DEFAULT 1 NOT NULL,
  skill_ids_json text DEFAULT '[]' NOT NULL,
  cost_json text DEFAULT '{}' NOT NULL,
  compliance_json text DEFAULT '[]' NOT NULL,
  publish_json text DEFAULT '{}' NOT NULL,
  state_json text DEFAULT '{}' NOT NULL,
  final_node_id integer,
  task_id text DEFAULT '' NOT NULL,
  created_at integer NOT NULL,
  updated_at integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX jj_lazy_runs_project_idx ON jj_lazy_runs (project_id, updated_at);
