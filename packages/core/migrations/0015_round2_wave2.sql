CREATE TABLE "habits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title" text NOT NULL,
	"days" text DEFAULT 'daily' NOT NULL,
	"ideal_time" text,
	"window_start" text,
	"window_end" text,
	"min_min" integer DEFAULT 30 NOT NULL,
	"max_min" integer DEFAULT 30 NOT NULL,
	"energy" text DEFAULT 'medium' NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "heartbeats" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"fingerprint" text NOT NULL,
	"outcome" text,
	"cost_usd" real DEFAULT 0 NOT NULL,
	"summary" text,
	"matter_id" uuid
);
--> statement-breakpoint
CREATE TABLE "schedule_outlook" (
	"date" date PRIMARY KEY NOT NULL,
	"blocks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"unscheduled" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"free_minutes" integer DEFAULT 0 NOT NULL,
	"planned_minutes" integer DEFAULT 0 NOT NULL,
	"input_hash" text NOT NULL,
	"computed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "watch_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"text" text NOT NULL,
	"quote" text,
	"source_message_id" bigint,
	"source" text DEFAULT 'chat' NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "profile" ALTER COLUMN "settings" SET DEFAULT '{"wakeTime":"07:30","sleepTime":"23:30","morningBriefTime":"08:00","eveningCheckoutTime":"21:30","quietHours":{"start":"22:30","end":"08:00"},"nudgeBudget":3,"weekStartsOn":1,"weeklyReviewDay":0,"weeklyReviewTime":"18:00","mutedNudgeTypes":[],"digestDay":6,"digestTime":"10:00","recallDailyCap":10,"recallRetention":0.9,"postMeetingBufferMin":10}'::jsonb;--> statement-breakpoint
ALTER TABLE "heartbeats" ADD CONSTRAINT "heartbeats_matter_id_matters_id_fk" FOREIGN KEY ("matter_id") REFERENCES "public"."matters"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "watch_items" ADD CONSTRAINT "watch_items_source_message_id_messages_id_fk" FOREIGN KEY ("source_message_id") REFERENCES "public"."messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "habits_archived_idx" ON "habits" USING btree ("archived_at");--> statement-breakpoint
CREATE INDEX "heartbeats_started_idx" ON "heartbeats" USING btree ("started_at");--> statement-breakpoint
CREATE INDEX "watch_items_active_idx" ON "watch_items" USING btree ("active");