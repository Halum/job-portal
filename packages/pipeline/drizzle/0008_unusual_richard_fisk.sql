ALTER TABLE "pipeline"."runs" ADD COLUMN "searched" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- A run completed without errors searched without errors too. Older runs with errors stay unknown, so false.
UPDATE "pipeline"."runs" SET "searched" = true WHERE "status" = 'completed';
