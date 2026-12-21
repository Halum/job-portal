CREATE TABLE "pipeline"."schedule" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"run_times" text[] DEFAULT '{10:00,18:00}' NOT NULL,
	"longest_window" text DEFAULT 'month' NOT NULL,
	"sources" text[] DEFAULT '{jsearch}' NOT NULL,
	CONSTRAINT "schedule_one_row" CHECK ("pipeline"."schedule"."id" = 1),
	CONSTRAINT "schedule_longest_window" CHECK ("pipeline"."schedule"."longest_window" in ('today', '3days', 'week', 'month')),
	CONSTRAINT "schedule_run_times" CHECK (array_to_string("pipeline"."schedule"."run_times", ',') ~ '^(([01][0-9]|2[0-3]):[0-5][0-9](,([01][0-9]|2[0-3]):[0-5][0-9])*)?$')
);
--> statement-breakpoint
ALTER TABLE "pipeline"."runs" ADD COLUMN "search_window" text;--> statement-breakpoint
INSERT INTO "pipeline"."schedule" ("id") VALUES (1) ON CONFLICT DO NOTHING;
