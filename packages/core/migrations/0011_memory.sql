CREATE TABLE "job_cursors" (
	"name" text PRIMARY KEY NOT NULL,
	"cursor" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "insights" ADD COLUMN "quote" text;--> statement-breakpoint
ALTER TABLE "insights" ADD COLUMN "source_message_ids" integer[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "insights" ADD COLUMN "evidence_count" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "insights" ADD COLUMN "superseded_by" uuid;--> statement-breakpoint
ALTER TABLE "insights" ADD COLUMN "replaces_id" uuid;--> statement-breakpoint
ALTER TABLE "insights" ADD COLUMN "retired_reason" text;--> statement-breakpoint
ALTER TABLE "insights" ADD COLUMN "expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "notes" ADD COLUMN "archived_reason" text;--> statement-breakpoint
ALTER TABLE "notes" ADD COLUMN "superseded_by" uuid;