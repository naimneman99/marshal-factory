CREATE TABLE "backlog_issues" (
	"id" text PRIMARY KEY NOT NULL,
	"source" text NOT NULL,
	"external_id" text NOT NULL,
	"key" text NOT NULL,
	"title" text NOT NULL,
	"url" text NOT NULL,
	"repo" text NOT NULL,
	"state" text NOT NULL,
	"assignee" jsonb,
	"blockers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"responsible_id" text,
	"kind_at" timestamp with time zone,
	"seen_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "usage_limit" jsonb;--> statement-breakpoint
ALTER TABLE "repo_settings" ADD COLUMN "queue_when_unblocked" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "backlog_issues" ADD CONSTRAINT "backlog_issues_responsible_id_people_id_fk" FOREIGN KEY ("responsible_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "backlog_issues_repo_idx" ON "backlog_issues" USING btree ("repo");