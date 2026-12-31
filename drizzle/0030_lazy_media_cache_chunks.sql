CREATE TABLE jj_lazy_media_cache (
  node_id integer NOT NULL,
  offset integer NOT NULL,
  data_base64 text NOT NULL,
  mime_type text NOT NULL DEFAULT '',
  updated_at integer NOT NULL DEFAULT 0,
  PRIMARY KEY (node_id, offset)
);
