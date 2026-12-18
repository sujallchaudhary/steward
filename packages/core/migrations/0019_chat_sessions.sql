CREATE TABLE "chat_sessions" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"after_message_id" bigint NOT NULL,
	"started_via" text DEFAULT 'dashboard' NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL
);
