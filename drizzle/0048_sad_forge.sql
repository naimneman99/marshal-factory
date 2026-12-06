CREATE TABLE "spend_slices" (
	"session_id" text NOT NULL,
	"agent_id" text DEFAULT '' NOT NULL,
	"stage" text NOT NULL,
	"model" text NOT NULL,
	"effort" text NOT NULL,
	"turns" integer DEFAULT 0 NOT NULL,
	"input_tokens" double precision DEFAULT 0 NOT NULL,
	"output_tokens" double precision DEFAULT 0 NOT NULL,
	"cache_read_tokens" double precision DEFAULT 0 NOT NULL,
	"cache_write_tokens" double precision DEFAULT 0 NOT NULL,
	"cache_write_1h_tokens" double precision DEFAULT 0 NOT NULL,
	CONSTRAINT "spend_slices_session_id_agent_id_stage_model_effort_pk" PRIMARY KEY("session_id","agent_id","stage","model","effort")
);
--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "effort" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "cache_write_1h_tokens" double precision DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "cache_write_1h_tokens" double precision DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "spend_slices_session_idx" ON "spend_slices" USING btree ("session_id");