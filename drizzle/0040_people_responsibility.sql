ALTER TYPE "public"."audit_action" ADD VALUE 'changes_requested';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'answer_sent';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'close_requested';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'stop_retry_requested';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'retry_requested';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'job_dismissed';--> statement-breakpoint
CREATE TABLE "people" (
	"id" text PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"display_name" text NOT NULL,
	"linear_user_id" text,
	"github_login" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "people_email_unique" UNIQUE("email"),
	CONSTRAINT "people_linear_user_id_unique" UNIQUE("linear_user_id")
);
--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "responsible_id" text;--> statement-breakpoint
ALTER TABLE "machines" ADD COLUMN "person_id" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_responsible_id_people_id_fk" FOREIGN KEY ("responsible_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "machines" ADD CONSTRAINT "machines_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE set null ON UPDATE no action;