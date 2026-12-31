ALTER TABLE jj_api_settings ADD COLUMN voice_base_url text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE jj_api_settings ADD COLUMN voice_api_key text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE jj_api_settings ADD COLUMN voice_model text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE jj_api_settings ADD COLUMN voice_models_json text DEFAULT '[]' NOT NULL;
