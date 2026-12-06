ALTER TABLE "jobs" ADD COLUMN "brief_missing" jsonb;--> statement-breakpoint
ALTER TABLE "repo_settings" ADD COLUMN "require_brief" boolean DEFAULT false NOT NULL;