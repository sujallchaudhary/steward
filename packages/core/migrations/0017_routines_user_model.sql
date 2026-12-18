CREATE TABLE "routine_uses" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"routine_id" uuid NOT NULL,
	"fetched_at" timestamp with time zone NOT NULL,
	"outcome" text,
	"trace_id" uuid,
	"settled_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "routines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"when_to_use" text DEFAULT '' NOT NULL,
	"triggers" text[] DEFAULT '{}' NOT NULL,
	"steps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'proposed' NOT NULL,
	"origin" text DEFAULT 'detected' NOT NULL,
	"signature" text,
	"quote" text,
	"source_message_ids" integer[] DEFAULT '{}' NOT NULL,
	"source_trace_ids" text[] DEFAULT '{}' NOT NULL,
	"times_used" integer DEFAULT 0 NOT NULL,
	"last_used_at" timestamp with time zone,
	"archived_reason" text,
	"confirmed_at" timestamp with time zone,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "insights" ADD COLUMN "evidence_items" jsonb;--> statement-breakpoint
ALTER TABLE "routine_uses" ADD CONSTRAINT "routine_uses_routine_id_routines_id_fk" FOREIGN KEY ("routine_id") REFERENCES "public"."routines"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "routine_uses_open_idx" ON "routine_uses" USING btree ("settled_at");--> statement-breakpoint
CREATE INDEX "routines_status_idx" ON "routines" USING btree ("status");