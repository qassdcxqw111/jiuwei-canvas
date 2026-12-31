ALTER TABLE jj_upgrade_requests ADD COLUMN version_before TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE jj_upgrade_requests ADD COLUMN version_after TEXT NOT NULL DEFAULT '';
