CREATE TABLE "matching"."job_facts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"job_id" uuid NOT NULL,
	"facts" jsonb,
	"runner" text,
	"model" text,
	"classified_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"job_seen_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "job_facts_user_job" UNIQUE("user_id","job_id")
);
--> statement-breakpoint
CREATE INDEX "job_facts_unclassified_idx" ON "matching"."job_facts" USING btree ("user_id","attempts","job_seen_at") WHERE "matching"."job_facts"."facts" is null;