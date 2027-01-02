CREATE TABLE "agent_tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title" text NOT NULL,
	"goal" text NOT NULL,
	"done_when" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"origin" text NOT NULL,
	"schedule_id" uuid,
	"owner_quote" text NOT NULL,
	"source_message_id" bigint,
	"now_line" text,
	"steps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"result" text,
	"quiet" boolean DEFAULT false NOT NULL,
	"error" text,
	"cost_usd" real DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "schedules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"instruction" text NOT NULL,
	"owner_quote" text NOT NULL,
	"timing" jsonb NOT NULL,
	"tz" text NOT NULL,
	"next_run_at" timestamp with time zone,
	"active" boolean DEFAULT true NOT NULL,
	"tier" text DEFAULT 'main' NOT NULL,
	"report_only_changes" boolean DEFAULT false NOT NULL,
	"baseline" text,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"paused_reason" text,
	"last_run_at" timestamp with time zone,
	"last_task_id" uuid,
	"est_monthly_usd" real,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_schedule_id_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."schedules"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_tasks_status_idx" ON "agent_tasks" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "agent_tasks_schedule_idx" ON "agent_tasks" USING btree ("schedule_id","created_at");--> statement-breakpoint
CREATE INDEX "schedules_due_idx" ON "schedules" USING btree ("active","next_run_at");