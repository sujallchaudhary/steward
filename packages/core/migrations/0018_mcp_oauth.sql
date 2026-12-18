ALTER TABLE "mcp_connections" ADD COLUMN "oauth_enc" text;--> statement-breakpoint
ALTER TABLE "mcp_connections" ADD COLUMN "oauth_client_id" text;--> statement-breakpoint
ALTER TABLE "mcp_connections" ADD COLUMN "oauth_scope" text;--> statement-breakpoint
ALTER TABLE "mcp_connections" ADD COLUMN "oauth_signed_in_at" timestamp with time zone;