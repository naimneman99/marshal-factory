CREATE TABLE "push_deliveries" (
	"event_id" text NOT NULL,
	"subscription_id" text NOT NULL,
	"job_id" text NOT NULL,
	"state" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"sent_at" timestamp with time zone,
	CONSTRAINT "push_deliveries_event_id_subscription_id_pk" PRIMARY KEY("event_id","subscription_id"),
	CONSTRAINT "push_deliveries_state_check" CHECK ("push_deliveries"."state" in ('sending', 'sent'))
);
--> statement-breakpoint
CREATE TABLE "push_subscriptions" (
	"id" text PRIMARY KEY NOT NULL,
	"person_id" text NOT NULL,
	"endpoint" text NOT NULL,
	"keys" jsonb NOT NULL,
	"user_agent" text,
	"device" text NOT NULL,
	"scope" text DEFAULT 'mine' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"last_success_at" timestamp with time zone,
	"failed_count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "push_subscriptions_endpoint_unique" UNIQUE("endpoint"),
	CONSTRAINT "push_subscriptions_scope_check" CHECK ("push_subscriptions"."scope" in ('mine', 'all'))
);
--> statement-breakpoint
ALTER TABLE "slack_messages" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "slack_messages" CASCADE;--> statement-breakpoint
-- A Slack test intent has no kind to cast to, and nothing left to send it.
DELETE FROM "intents" WHERE "kind" = 'slack_test';--> statement-breakpoint
ALTER TABLE "intents" ALTER COLUMN "kind" SET DATA TYPE text;--> statement-breakpoint
DROP TYPE "public"."intent_kind";--> statement-breakpoint
CREATE TYPE "public"."intent_kind" AS ENUM('claim', 'stop', 'answer', 'merged', 'recheck_conflicts', 'open_t3', 'approve_merge', 'request_changes', 'close_job', 'onboard_repo', 'rebuild_repo_image', 'repo_push', 'retry_stop', 'retry_job', 'push_test');--> statement-breakpoint
ALTER TABLE "intents" ALTER COLUMN "kind" SET DATA TYPE "public"."intent_kind" USING "kind"::"public"."intent_kind";--> statement-breakpoint
-- The settings move from one factory-wide row to one per person; the old row belongs to no one.
DELETE FROM "notification_settings";--> statement-breakpoint
ALTER TABLE "notification_settings" DROP COLUMN "id";--> statement-breakpoint
ALTER TABLE "notification_settings" DROP COLUMN "updated_by";--> statement-breakpoint
ALTER TABLE "notification_settings" ADD COLUMN "person_id" text PRIMARY KEY NOT NULL;--> statement-breakpoint
ALTER TABLE "push_deliveries" ADD CONSTRAINT "push_deliveries_subscription_id_push_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."push_subscriptions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "push_deliveries_created_idx" ON "push_deliveries" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "push_subscriptions_person_idx" ON "push_subscriptions" USING btree ("person_id");--> statement-breakpoint
ALTER TABLE "notification_settings" ADD CONSTRAINT "notification_settings_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE cascade ON UPDATE no action;