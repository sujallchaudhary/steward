CREATE TABLE "recall_cards" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"learning_item_id" uuid NOT NULL,
	"prompt" text NOT NULL,
	"answer" text NOT NULL,
	"fsrs" jsonb NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"last_review_at" timestamp with time zone,
	"last_rating" integer,
	"suspended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "schedule_pins" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"date" date NOT NULL,
	"title" text NOT NULL,
	"start_min" integer NOT NULL,
	"minutes" integer NOT NULL,
	"task_id" uuid,
	"learning_item_id" uuid,
	"keep_free" boolean DEFAULT false NOT NULL,
	"removed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "learning_items" ADD COLUMN "milestone_index" integer;--> statement-breakpoint
ALTER TABLE "learning_items" ADD COLUMN "session_goal" text;--> statement-breakpoint
ALTER TABLE "learning_items" ADD COLUMN "check_questions" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "learning_items" ADD COLUMN "recall_question" text;--> statement-breakpoint
ALTER TABLE "recall_cards" ADD CONSTRAINT "recall_cards_learning_item_id_learning_items_id_fk" FOREIGN KEY ("learning_item_id") REFERENCES "public"."learning_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedule_pins" ADD CONSTRAINT "schedule_pins_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedule_pins" ADD CONSTRAINT "schedule_pins_learning_item_id_learning_items_id_fk" FOREIGN KEY ("learning_item_id") REFERENCES "public"."learning_items"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "recall_cards_item_uq" ON "recall_cards" USING btree ("learning_item_id");--> statement-breakpoint
CREATE INDEX "recall_cards_due_idx" ON "recall_cards" USING btree ("due_at");--> statement-breakpoint
CREATE INDEX "schedule_pins_date_idx" ON "schedule_pins" USING btree ("date");