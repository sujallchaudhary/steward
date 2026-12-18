CREATE TABLE "mcp_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"url" text NOT NULL,
	"transport" text DEFAULT 'http' NOT NULL,
	"auth_kind" text DEFAULT 'none' NOT NULL,
	"auth_header" text,
	"secret_enc" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"allow_writes" boolean DEFAULT false NOT NULL,
	"allow_local_network" boolean DEFAULT false NOT NULL,
	"disabled_tools" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"read_tools" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"tools_cache" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"tools_refreshed_at" timestamp with time zone,
	"server_info" jsonb,
	"last_status" text DEFAULT 'untested' NOT NULL,
	"last_error" text,
	"event_subscriptions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"webhook_secret_enc" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mcp_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"connection_id" uuid NOT NULL,
	"subscription_id" text NOT NULL,
	"event_id" text NOT NULL,
	"name" text NOT NULL,
	"data" jsonb,
	"occurred_at" timestamp with time zone,
	"received_at" timestamp with time zone NOT NULL,
	"processed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "mcp_events" ADD CONSTRAINT "mcp_events_connection_id_mcp_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."mcp_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_connections_slug_uq" ON "mcp_connections" USING btree ("slug");--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_events_dedupe_uq" ON "mcp_events" USING btree ("connection_id","subscription_id","event_id");--> statement-breakpoint
CREATE INDEX "mcp_events_pending_idx" ON "mcp_events" USING btree ("processed_at");