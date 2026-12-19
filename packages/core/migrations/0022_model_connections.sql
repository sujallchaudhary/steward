CREATE TABLE "model_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" text NOT NULL,
	"label" text NOT NULL,
	"fields_enc" text,
	"status" text DEFAULT 'unchecked' NOT NULL,
	"error" text,
	"checked_at" timestamp with time zone,
	"models_cache" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"models_source" text DEFAULT 'catalog' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "model_connections_removed_idx" ON "model_connections" USING btree ("removed_at");