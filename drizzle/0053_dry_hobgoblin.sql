CREATE TABLE "job_playgrounds" (
	"stage_event_id" text PRIMARY KEY NOT NULL,
	"job_key" text NOT NULL,
	"file" text NOT NULL,
	"title" text NOT NULL,
	"html" text NOT NULL,
	"event_id" text NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "job_playgrounds_job_idx" ON "job_playgrounds" USING btree ("job_key");