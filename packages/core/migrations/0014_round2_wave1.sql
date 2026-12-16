CREATE TABLE "conversation_summaries" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"from_message_id" bigint NOT NULL,
	"to_message_id" bigint NOT NULL,
	"day" date,
	"content" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"search" "tsvector" GENERATED ALWAYS AS (to_tsvector('english', "conversation_summaries"."content")) STORED
);
--> statement-breakpoint
CREATE TABLE "recall_reviews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"card_id" uuid NOT NULL,
	"rating" integer NOT NULL,
	"retrievability" real,
	"reviewed_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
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
CREATE TABLE "traces" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"channel" text DEFAULT 'dashboard' NOT NULL,
	"route" text NOT NULL,
	"model" text,
	"user_message_id" bigint,
	"assistant_message_id" bigint,
	"tools" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"cache_read_tokens" integer DEFAULT 0 NOT NULL,
	"cache_write_tokens" integer DEFAULT 0 NOT NULL,
	"cost_usd" real DEFAULT 0 NOT NULL,
	"duration_ms" integer DEFAULT 0 NOT NULL,
	"stop_reason" text,
	"retrieved" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" text,
	"feedback" text,
	"feedback_note" text,
	"feedback_at" timestamp with time zone
);
--> statement-breakpoint
DROP INDEX "recall_cards_item_uq";--> statement-breakpoint
ALTER TABLE "profile" ALTER COLUMN "settings" SET DEFAULT '{"wakeTime":"07:30","sleepTime":"23:30","morningBriefTime":"08:00","eveningCheckoutTime":"21:30","quietHours":{"start":"22:30","end":"08:00"},"nudgeBudget":3,"weekStartsOn":1,"weeklyReviewDay":0,"weeklyReviewTime":"18:00","mutedNudgeTypes":[],"digestDay":6,"digestTime":"10:00","recallDailyCap":10,"recallRetention":0.9}'::jsonb;--> statement-breakpoint
ALTER TABLE "recall_cards" ADD COLUMN "lens" text DEFAULT 'main' NOT NULL;--> statement-breakpoint
ALTER TABLE "recall_cards" ADD COLUMN "leech_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "recall_cards" ADD COLUMN "dropped_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "recall_cards" ADD COLUMN "lenses_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "recall_reviews" ADD CONSTRAINT "recall_reviews_card_id_recall_cards_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."recall_cards"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reminders" ADD CONSTRAINT "reminders_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "traces" ADD CONSTRAINT "traces_user_message_id_messages_id_fk" FOREIGN KEY ("user_message_id") REFERENCES "public"."messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "traces" ADD CONSTRAINT "traces_assistant_message_id_messages_id_fk" FOREIGN KEY ("assistant_message_id") REFERENCES "public"."messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "conversation_summaries_kind_to_idx" ON "conversation_summaries" USING btree ("kind","to_message_id");--> statement-breakpoint
CREATE UNIQUE INDEX "conversation_summaries_day_uq" ON "conversation_summaries" USING btree ("day");--> statement-breakpoint
CREATE INDEX "conversation_summaries_search_idx" ON "conversation_summaries" USING gin ("search");--> statement-breakpoint
CREATE INDEX "recall_reviews_at_idx" ON "recall_reviews" USING btree ("reviewed_at");--> statement-breakpoint
CREATE INDEX "recall_reviews_card_idx" ON "recall_reviews" USING btree ("card_id");--> statement-breakpoint
CREATE INDEX "reminders_status_fire_idx" ON "reminders" USING btree ("status","fire_at");--> statement-breakpoint
CREATE INDEX "reminders_series_idx" ON "reminders" USING btree ("series_id");--> statement-breakpoint
CREATE INDEX "traces_created_idx" ON "traces" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "traces_assistant_msg_idx" ON "traces" USING btree ("assistant_message_id");--> statement-breakpoint
CREATE INDEX "recall_cards_item_idx" ON "recall_cards" USING btree ("learning_item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "recall_cards_item_lens_uq" ON "recall_cards" USING btree ("learning_item_id","lens");