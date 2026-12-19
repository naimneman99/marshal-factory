CREATE TABLE "digests" (
	"id" text PRIMARY KEY NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"facts" jsonb NOT NULL,
	"narrative" jsonb,
	"seen_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX "digests_at_idx" ON "digests" USING btree ("at");