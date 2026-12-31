ALTER TABLE `jj_api_settings` ADD COLUMN `chat_models_json` text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
ALTER TABLE `jj_api_settings` ADD COLUMN `image_models_json` text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
ALTER TABLE `jj_api_settings` ADD COLUMN `video_models_json` text DEFAULT '[]' NOT NULL;
