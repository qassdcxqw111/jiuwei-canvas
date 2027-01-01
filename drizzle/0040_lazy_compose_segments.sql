CREATE TABLE jj_lazy_compose_segments (
  run_id INTEGER NOT NULL,
  episode INTEGER NOT NULL,
  shot_index INTEGER NOT NULL,
  chunk_offset INTEGER NOT NULL,
  data_base64 TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (run_id, episode, shot_index, chunk_offset)
);
