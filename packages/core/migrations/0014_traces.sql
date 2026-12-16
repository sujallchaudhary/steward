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
ALTER TABLE "traces" ADD CONSTRAINT "traces_user_message_id_messages_id_fk" FOREIGN KEY ("user_message_id") REFERENCES "public"."messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "traces" ADD CONSTRAINT "traces_assistant_message_id_messages_id_fk" FOREIGN KEY ("assistant_message_id") REFERENCES "public"."messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "traces_created_idx" ON "traces" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "traces_assistant_msg_idx" ON "traces" USING btree ("assistant_message_id");