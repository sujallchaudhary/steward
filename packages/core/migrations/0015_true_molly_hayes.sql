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
ALTER TABLE "profile" ALTER COLUMN "settings" SET DEFAULT '{"wakeTime":"07:30","sleepTime":"23:30","morningBriefTime":"08:00","eveningCheckoutTime":"21:30","quietHours":{"start":"22:30","end":"08:00"},"nudgeBudget":3,"weekStartsOn":1,"weeklyReviewDay":0,"weeklyReviewTime":"18:00","mutedNudgeTypes":[],"digestDay":6,"digestTime":"10:00","recallDailyCap":10,"recallRetention":0.9,"postMeetingBufferMin":10}'::jsonb;--> statement-breakpoint
CREATE INDEX "habits_archived_idx" ON "habits" USING btree ("archived_at");