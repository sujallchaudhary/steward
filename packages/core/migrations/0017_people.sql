CREATE TABLE "people" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"aliases" text[] DEFAULT '{}' NOT NULL,
	"relationship" text,
	"notes" text,
	"emails" text[] DEFAULT '{}' NOT NULL,
	"cadence_days" integer,
	"birthday_month" integer,
	"birthday_day" integer,
	"birthday_year" integer,
	"last_contact_at" timestamp with time zone,
	"last_contact_source" text,
	"source" text DEFAULT 'chat' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "calendar_events" ADD COLUMN "attendees" jsonb;--> statement-breakpoint
CREATE INDEX "people_archived_idx" ON "people" USING btree ("archived_at");