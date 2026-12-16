CREATE TABLE "reminders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"text" text NOT NULL,
	"fire_at" timestamp with time zone NOT NULL,
	"recurrence" text,
	"series_id" uuid,
	"task_id" uuid,
	"kind" text DEFAULT 'message' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"claimed_at" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "reminders" ADD CONSTRAINT "reminders_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "reminders_status_fire_idx" ON "reminders" USING btree ("status","fire_at");--> statement-breakpoint
CREATE INDEX "reminders_series_idx" ON "reminders" USING btree ("series_id");