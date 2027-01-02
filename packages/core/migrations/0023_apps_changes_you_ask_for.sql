ALTER TABLE "mcp_connections" ALTER COLUMN "allow_writes" SET DEFAULT true;--> statement-breakpoint
-- Changes you ask for now run without a separate approval by default (the trust check still clears each one).
UPDATE "mcp_connections" SET "allow_writes" = true WHERE "allow_writes" = false;
