-- Release of fact-based matching (spec #53): candidates, scores and drops are derived data, cleared so every Job is judged from its Job facts. Tag overrides are kept.
DELETE FROM "matching"."scores";--> statement-breakpoint
DELETE FROM "matching"."drops";--> statement-breakpoint
DELETE FROM "matching"."candidates";--> statement-breakpoint
UPDATE "matching"."targets" SET "criteria" = "criteria" - 'prerankTopN' WHERE "criteria" ? 'prerankTopN';--> statement-breakpoint
UPDATE "matching"."global_defaults" SET "criteria" = "criteria" - 'prerankTopN' WHERE "criteria" ? 'prerankTopN';--> statement-breakpoint
ALTER TABLE "matching"."drops" DROP CONSTRAINT "drops_reason";--> statement-breakpoint
ALTER TABLE "matching"."candidates" DROP COLUMN "prerank_score";--> statement-breakpoint
ALTER TABLE "matching"."candidates" DROP COLUMN "attempts";--> statement-breakpoint
ALTER TABLE "matching"."scores" DROP COLUMN "languages";--> statement-breakpoint
ALTER TABLE "matching"."scores" DROP COLUMN "language_met";--> statement-breakpoint
ALTER TABLE "matching"."scores" DROP COLUMN "facts";--> statement-breakpoint
ALTER TABLE "matching"."drops" ADD CONSTRAINT "drops_reason" CHECK ("matching"."drops"."reason" in ('already_applied', 'exclusion_word', 'blocked_company', 'remote_not_allowed', 'too_far', 'awaiting_facts', 'not_in_germany', 'employment_type', 'role_family', 'language'));