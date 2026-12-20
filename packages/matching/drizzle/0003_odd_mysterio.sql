CREATE TABLE "matching"."drops" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"target_id" uuid NOT NULL,
	"job_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"detail" jsonb,
	"evaluated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "drops_target_job" UNIQUE("target_id","job_id")
);
--> statement-breakpoint
ALTER TABLE "matching"."drops" ADD CONSTRAINT "drops_target_id_targets_id_fk" FOREIGN KEY ("target_id") REFERENCES "matching"."targets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "drops_user_job_idx" ON "matching"."drops" USING btree ("user_id","job_id");