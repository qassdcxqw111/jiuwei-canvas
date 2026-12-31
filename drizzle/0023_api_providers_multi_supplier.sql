CREATE TABLE jj_api_providers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  base_url TEXT NOT NULL DEFAULT '',
  api_key TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  models_json TEXT NOT NULL DEFAULT '[]',
  sort_order INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
INSERT INTO jj_api_providers (channel, name, base_url, api_key, model, models_json, sort_order, enabled)
SELECT 'chat', '现有对话配置', chat_base_url, chat_api_key, chat_model, chat_models_json, 0, 1 FROM jj_api_settings WHERE chat_base_url <> '';
--> statement-breakpoint
INSERT INTO jj_api_providers (channel, name, base_url, api_key, model, models_json, sort_order, enabled)
SELECT 'image', '现有生图配置', image_base_url, image_api_key, image_model, image_models_json, 0, 1 FROM jj_api_settings WHERE image_base_url <> '';
--> statement-breakpoint
INSERT INTO jj_api_providers (channel, name, base_url, api_key, model, models_json, sort_order, enabled)
SELECT 'video', '现有生视频配置', video_base_url, video_api_key, video_model, video_models_json, 0, 1 FROM jj_api_settings WHERE video_base_url <> '';
--> statement-breakpoint
INSERT INTO jj_api_providers (channel, name, base_url, api_key, model, models_json, sort_order, enabled)
SELECT 'voice', '现有配音配置', voice_base_url, voice_api_key, voice_model, voice_models_json, 0, 1 FROM jj_api_settings WHERE voice_base_url <> '';
--> statement-breakpoint
INSERT INTO jj_api_providers (channel, name, base_url, api_key, model, models_json, sort_order, enabled)
SELECT 'chat', '智谱（免费）', base_url, api_key, 'glm-4.7-flash', '["glm-4.7-flash"]', 10, 1 FROM jj_api_providers WHERE channel = 'video' AND base_url LIKE '%open.bigmodel.cn%' AND api_key <> '' LIMIT 1;
--> statement-breakpoint
INSERT INTO jj_api_providers (channel, name, base_url, api_key, model, models_json, sort_order, enabled)
SELECT 'image', '智谱（免费）', base_url, api_key, 'cogview-3-flash', '["cogview-3-flash"]', 10, 1 FROM jj_api_providers WHERE channel = 'video' AND base_url LIKE '%open.bigmodel.cn%' AND api_key <> '' LIMIT 1;
--> statement-breakpoint
UPDATE jj_api_providers SET name = '智谱（免费）' WHERE channel = 'video' AND base_url LIKE '%open.bigmodel.cn%';
