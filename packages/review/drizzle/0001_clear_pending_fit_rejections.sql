-- Release of fact-based matching (spec #53): the fit scores of pending ai_fit_rejection items are cleared, so the items are closed by deleting them. Decided items stay.
DELETE FROM "review"."items" WHERE "kind" = 'ai_fit_rejection' AND "status" = 'pending';
