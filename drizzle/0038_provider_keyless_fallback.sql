ALTER TABLE jj_api_providers ADD COLUMN keyless integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE jj_api_providers ADD COLUMN fallback_only integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE jj_api_providers SET keyless = 1, fallback_only = 1 WHERE channel = 'chat' AND base_url = 'https://ai-gateway.kilo.ai/api/v1' AND (name LIKE '%免Key%' OR note LIKE '%免Key%');
