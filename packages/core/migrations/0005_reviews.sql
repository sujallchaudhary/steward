CREATE TABLE "weekly_plans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"week_start" date NOT NULL,
	"priorities" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"accepted" boolean DEFAULT false NOT NULL,
	"review_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "weekly_plans_week_start_unique" UNIQUE("week_start")
);
--> statement-breakpoint
ALTER TABLE "profile" ALTER COLUMN "settings" SET DEFAULT '{"wakeTime":"07:30","sleepTime":"23:30","morningBriefTime":"08:00","eveningCheckoutTime":"21:30","quietHours":{"start":"22:30","end":"08:00"},"nudgeBudget":3,"weekStartsOn":1,"weeklyReviewDay":0,"weeklyReviewTime":"18:00","mutedNudgeTypes":[]}'::jsonb;--> statement-breakpoint
ALTER TABLE "insights" ADD COLUMN "evidence" text;--> statement-breakpoint
ALTER TABLE "insights" ADD COLUMN "review_id" uuid;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "source" text DEFAULT 'chat' NOT NULL;--> statement-breakpoint
ALTER TABLE "modes" ADD COLUMN "task_id" uuid;--> statement-breakpoint
ALTER TABLE "modes" ADD COLUMN "goal_id" uuid;--> statement-breakpoint
ALTER TABLE "modes" ADD COLUMN "learning_item_id" uuid;--> statement-breakpoint
ALTER TABLE "weekly_plans" ADD CONSTRAINT "weekly_plans_review_id_reviews_id_fk" FOREIGN KEY ("review_id") REFERENCES "public"."reviews"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "modes" ADD CONSTRAINT "modes_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "modes" ADD CONSTRAINT "modes_goal_id_goals_id_fk" FOREIGN KEY ("goal_id") REFERENCES "public"."goals"("id") ON DELETE set null ON UPDATE no action;