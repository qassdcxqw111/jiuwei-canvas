CREATE TABLE jj_chat_conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL DEFAULT 'canvas',
  title TEXT NOT NULL DEFAULT '',
  pinned INTEGER NOT NULL DEFAULT 0,
  model TEXT NOT NULL DEFAULT 'canvas',
  ext_model TEXT NOT NULL DEFAULT '',
  skill_ids_json TEXT NOT NULL DEFAULT '[]',
  search_enabled INTEGER NOT NULL DEFAULT 1,
  summary TEXT NOT NULL DEFAULT '',
  summary_upto_id INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
ALTER TABLE jj_chat_messages ADD COLUMN conversation_id INTEGER;
--> statement-breakpoint
INSERT INTO jj_chat_conversations (scope, title, created_at, updated_at)
SELECT scope, '历史对话', MIN(created_at), MAX(created_at)
FROM jj_chat_messages
GROUP BY scope;
--> statement-breakpoint
UPDATE jj_chat_messages
SET conversation_id = (
  SELECT c.id FROM jj_chat_conversations c
  WHERE c.scope = jj_chat_messages.scope AND c.title = '历史对话'
  ORDER BY c.id LIMIT 1
)
WHERE conversation_id IS NULL;
