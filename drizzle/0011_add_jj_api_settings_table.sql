CREATE TABLE `jj_api_settings` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`chat_base_url` text DEFAULT '' NOT NULL,
	`chat_api_key` text DEFAULT '' NOT NULL,
	`chat_model` text DEFAULT '' NOT NULL,
	`image_base_url` text DEFAULT '' NOT NULL,
	`image_api_key` text DEFAULT '' NOT NULL,
	`image_model` text DEFAULT '' NOT NULL,
	`video_base_url` text DEFAULT '' NOT NULL,
	`video_api_key` text DEFAULT '' NOT NULL,
	`video_model` text DEFAULT '' NOT NULL,
	`updated_at` integer DEFAULT 0 NOT NULL
);
