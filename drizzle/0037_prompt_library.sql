CREATE TABLE jj_prompt_library (
  id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  title text DEFAULT '' NOT NULL,
  category text DEFAULT '通用写作' NOT NULL,
  original text DEFAULT '' NOT NULL,
  optimized text DEFAULT '' NOT NULL,
  favorite integer DEFAULT 0 NOT NULL,
  created_at integer DEFAULT 0 NOT NULL,
  updated_at integer DEFAULT 0 NOT NULL
);
