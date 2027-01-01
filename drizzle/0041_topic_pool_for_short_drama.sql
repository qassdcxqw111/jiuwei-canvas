CREATE TABLE jj_topic_pool (
  id integer PRIMARY KEY AUTOINCREMENT,
  title text NOT NULL DEFAULT '',
  genre text NOT NULL DEFAULT '',
  source text NOT NULL DEFAULT '',
  source_url text NOT NULL DEFAULT '',
  heat integer NOT NULL DEFAULT 0,
  difficulty text NOT NULL DEFAULT '中',
  difficulty_note text NOT NULL DEFAULT '',
  hook text NOT NULL DEFAULT '',
  picked integer NOT NULL DEFAULT 0,
  created_at integer NOT NULL DEFAULT 0,
  updated_at integer NOT NULL DEFAULT 0
);
