CREATE TABLE "recall_reviews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"card_id" uuid NOT NULL,
	"rating" integer NOT NULL,
	"retrievability" real,
	"reviewed_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
DROP INDEX "recall_cards_item_uq";--> statement-breakpoint
ALTER TABLE "profile" ALTER COLUMN "settings" SET DEFAULT '{"wakeTime":"07:30","sleepTime":"23:30","morningBriefTime":"08:00","eveningCheckoutTime":"21:30","quietHours":{"start":"22:30","end":"08:00"},"nudgeBudget":3,"weekStartsOn":1,"weeklyReviewDay":0,"weeklyReviewTime":"18:00","mutedNudgeTypes":[],"digestDay":6,"digestTime":"10:00","recallDailyCap":10,"recallRetention":0.9}'::jsonb;--> statement-breakpoint
ALTER TABLE "recall_cards" ADD COLUMN "lens" text DEFAULT 'main' NOT NULL;--> statement-breakpoint
ALTER TABLE "recall_cards" ADD COLUMN "leech_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "recall_cards" ADD COLUMN "dropped_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "recall_cards" ADD COLUMN "lenses_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "recall_reviews" ADD CONSTRAINT "recall_reviews_card_id_recall_cards_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."recall_cards"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "recall_reviews_at_idx" ON "recall_reviews" USING btree ("reviewed_at");--> statement-breakpoint
CREATE INDEX "recall_reviews_card_idx" ON "recall_reviews" USING btree ("card_id");--> statement-breakpoint
CREATE INDEX "recall_cards_item_idx" ON "recall_cards" USING btree ("learning_item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "recall_cards_item_lens_uq" ON "recall_cards" USING btree ("learning_item_id","lens");