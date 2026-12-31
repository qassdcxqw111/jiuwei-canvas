CREATE TABLE `jj_projects` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_opened_at` integer NOT NULL,
	`deleted_at` integer
);
--> statement-breakpoint
CREATE TABLE `jj_nodes` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`project_id` integer NOT NULL REFERENCES `jj_projects`(`id`),
	`kind` text NOT NULL,
	`x` real DEFAULT 0 NOT NULL,
	`y` real DEFAULT 0 NOT NULL,
	`w` real DEFAULT 300 NOT NULL,
	`h` real DEFAULT 200 NOT NULL,
	`z` integer DEFAULT 0 NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`prompt` text DEFAULT '' NOT NULL,
	`content` text DEFAULT '' NOT NULL,
	`blob_key` text,
	`mime_type` text,
	`status` text DEFAULT 'idle' NOT NULL,
	`status_note` text DEFAULT '' NOT NULL,
	`settings_json` text DEFAULT '{}' NOT NULL,
	`gen_seconds` real,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `jj_edges` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`project_id` integer NOT NULL REFERENCES `jj_projects`(`id`),
	`from_node_id` integer NOT NULL,
	`to_node_id` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `jj_chat_messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`role` text NOT NULL,
	`text` text NOT NULL,
	`created_at` integer NOT NULL
);
