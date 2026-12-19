ALTER TABLE "embeddings" ALTER COLUMN "embedding" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "embeddings" ADD COLUMN "embedding_any" vector;