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
CREATE INDEX "conversation_summaries_kind_to_idx" ON "conversation_summaries" USING btree ("kind","to_message_id");--> statement-breakpoint
CREATE UNIQUE INDEX "conversation_summaries_day_uq" ON "conversation_summaries" USING btree ("day");--> statement-breakpoint
CREATE INDEX "conversation_summaries_search_idx" ON "conversation_summaries" USING gin ("search");