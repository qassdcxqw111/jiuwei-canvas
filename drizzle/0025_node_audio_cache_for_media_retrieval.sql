CREATE TABLE jj_node_audio_cache (
  node_id INTEGER PRIMARY KEY REFERENCES jj_nodes(id),
  blob_key TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT 'audio/mpeg',
  data_base64 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
