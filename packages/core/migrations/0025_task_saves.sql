ALTER TABLE "insights" ADD COLUMN "agent_task_id" uuid;--> statement-breakpoint
ALTER TABLE "insights" ADD COLUMN "from_untrusted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "notes" ADD COLUMN "agent_task_id" uuid;--> statement-breakpoint
ALTER TABLE "notes" ADD COLUMN "from_untrusted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "routines" ADD COLUMN "agent_task_id" uuid;--> statement-breakpoint
ALTER TABLE "routines" ADD COLUMN "from_untrusted" boolean DEFAULT false NOT NULL;