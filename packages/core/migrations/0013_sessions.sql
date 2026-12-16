ALTER TABLE "learning_items" ADD COLUMN "milestone_index" integer;--> statement-breakpoint
ALTER TABLE "learning_items" ADD COLUMN "session_goal" text;--> statement-breakpoint
ALTER TABLE "learning_items" ADD COLUMN "check_questions" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "learning_items" ADD COLUMN "recall_question" text;