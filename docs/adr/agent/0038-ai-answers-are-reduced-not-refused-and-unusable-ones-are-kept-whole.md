# AI answers are reduced, not refused, and unusable ones are kept whole

Ticket GitHub issue #61: two Jobs failed Job facts classification on every run because their answers listed 6 languages and the check allowed 5. The answers were otherwise valid, each retry was a paid call thrown away, the log quoted only the first 200 characters of the answer (the broken field came later), and the run ending completed_with_errors kept the next Search window wide.

An answer that gives more than a rule allows is reduced to what we need instead of refused. Every rule with a maximum or a uniqueness check, and how it is handled now:

| Feature | Rule | Now |
| --- | --- | --- |
| job_facts | `languages` at most 5 | keeps 5: required first, then German (`de`), then the rest in answer order |
| job_facts | `secondaryFamilies` at most 2 | keeps the first 2 after the drop below |
| job_facts | secondary families distinct and never the primary | repeats are dropped |
| job_facts | `reasons` and `redFlags` at most 5 each | keeps the first 5 |
| job_facts | each reason and red flag at most 300 characters | cut to 300 |
| job_facts | language `phrase` at most 300 characters | cut to 300 |
| job_facts | `yearsRequired` at most 50 | read as 50 |
| ai_merge | `reason` at most 300 characters | cut to 300 |
| mail_classify | `summary` at most 400 characters | cut to 400 |

Still refused as bad_output, since their meaning cannot be recovered: text that is not JSON, a missing field, a value outside a closed choice (family, seniority, employment type, work mode, in Germany, CEFR level, required, mail kind, confidence), a language code outside 2 to 3 letters (cutting a language name would turn it into a different code), negative or fractional years. `fit_score` is no AI feature any more (ADR agent 0034), so it has no answer check.

An unusable job_facts or ai_merge answer is kept whole: in the `answer` field of the `ai.call` line and in the nullable column `ai.calls.answer`, set only for a bad_output call. It has no size ceiling of its own, since the issue asks for the whole answer: an HTTP runner keeps the whole response body and the claude runner its whole output, which it already caps before failing as too large. A runner that cannot read its own response attaches the whole raw text to its `AiError` (`answer`). A mail_classify answer is never stored or logged, as it is about the owner's mail. No cleanup of old answers yet (issue #62).

The Search window counts from the last run whose searches all succeeded: `runs.searched` is true when the Discovery poll returned without an error line, whatever the later steps (Matching, AI merge, Job facts, Notifications) added. The run keeps its status and error lines, so completed_with_errors still shows the AI failures. A failed run or one whose poll reported an error does not count. The migration marks earlier completed runs as searched; earlier runs with errors stay false, since their error lines do not say which step failed.
