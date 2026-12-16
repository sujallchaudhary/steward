CREATE TABLE "schedule_outlook" (
	"date" date PRIMARY KEY NOT NULL,
	"blocks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"unscheduled" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"free_minutes" integer DEFAULT 0 NOT NULL,
	"planned_minutes" integer DEFAULT 0 NOT NULL,
	"input_hash" text NOT NULL,
	"computed_at" timestamp with time zone DEFAULT now() NOT NULL
);
