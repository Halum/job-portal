# Logging

Both processes write one JSON object per line to stdout. Docker keeps the lines in json-file logs (10 files of 20 MB per service, set on the `x-app` anchor in `compose.prod.yaml`). The design is ADR agent 0035.

## Every line

- `level`: debug, info, warn, error or fatal, as a string.
- `time`: ISO 8601.
- `name`: the process, `api` or `worker` (`smoke` and `boards` for the scripts).
- `event`: a stable name from the list below. Count and filter by it, never by `msg`, which may change.
- `msg`: a short human message.
- `err`: on failures, the error from `serializeError` (type, message, stack frames, and `code`, `constraint`, `table`, `column`, `errorClass`, `status`, `cause` when known).

Context fields come from `withLogContext` and appear on every line written inside it, by any module:

- `runId`, `source`, `userId`: one Pipeline run.
- `step`: the run step (discovery, matching, ai_merge, job_facts, notifications).
- `jobId` around each Job facts call, `jobId` and `otherJobId` around each AI merge check.
- `job`: the worker's own checks, by their scheduler id (`mail`, `gone-cold`). Their events are spelled `mail.*` and `gone_cold.*`.
- `requestId`: one API request.

## Events

| event | level | fields |
| --- | --- | --- |
| `run.start` | info | `searchWindow` (the Search window the run asks its Source for) |
| `step.start` | info | `step` |
| `step.end` | info, error when the step threw | `step`, `ok`, `durationMs`, the step's counts (discovery `fetched`, `newPostings`, `newJobs`, `errorCount`. Matching `candidates`, `scored`, `tagged`. ai_merge `asked`, `calls`, `items`, `costUsd`, `errorCount`. job_facts `classified`, `candidates`, `scored`, `tagged`, `rejections`, `calls`, `costUsd`, `errorCount`. Notifications `digestSent`, `alertsSent`, `unsent`), or `err` |
| `run.end` | info, warn with errors, error when failed | `status`, every run count, `aiCostUsd`, `errorCount`, `errors` (the run row's error lines), `durationMs` |
| `run.skipped` | warn | `source`: a run for that source was already active |
| `run.stale` | warn | `stale`: runs failed as lost on worker start |
| `source.request` | info, warn when not 200 | `api`, `keyPosition`, `publisher`, `status`, `failure`, `jobsReturned`, `durationMs` (never the key or the query text). Only the JSearch, LinkedIn and Indeed APIs write it. Bundesagentur, bambase and the ATS boards write no line per request: their failures show as `errors` on `run.end` |
| `discovery.posting_failed` | warn | `sourceId`, `sourcePostingId`, `err`: one Posting could not be stored |
| `ai.call` | info, warn on error | one line per attempt: `runner` (the primary, or `openrouter` for the backup that answered after a runner-wide failure, ADR agent 0036), `feature`, `model`, `inputTokens`, `outputTokens`, `costUsd`, `durationMs`, `outcome` (ok or error), `errorClass` (from `AI_ERROR_CLASSES`), `answer` (the whole unusable answer of a bad_output call, also kept in `ai.calls.answer`, job_facts and ai_merge only: a mail_classify answer is about the owner's mail, ADR agent 0038) |
| `notify.send` | info | `digestSent`, `alertsSent`, `unsent` (outcomes), `failing`, `checked` (how many failure types the run reported and checked, its inputs) |
| `notify.send_failed` | warn | `attempt`, `reason` for a webhook try, or `err` when a status line could not be stored (never the webhook address) |
| `mail.poll` | info | `status`, `seen`, `applied`, `noted`, `review`, `unmatched`, `ignored`, `aiCalls`, `durationMs` |
| `gone_cold.check` | info | `moved` |
| `gone_cold.moved` | info | `moved`, `days` |
| `gone_cold.error` | error | `err`, `jobId` when known: a line not built or not sent |
| `mail.read_failed` | warn | `err`: one Gmail read failed, retried next poll |
| `mail.given_up` | warn | `messageId`: Gmail never served this mail |
| `mail.window_stuck` | warn | the Gmail window cannot be walked further |
| `mail.lease_lost` | warn | another worker holds the poll |
| `mail.auth_error` | error | Gmail refused the token |
| `mail.alert_failed` | warn | `err`: the gmail_token failure could not be opened or closed |
| `mail.error` | warn | `reason`: the poll failed and retries next time |
| `mail.ai_failing` | error | `errorClass`: classification stopped, the runner is failing |
| `feature.skipped` | info | `feature` (mail, notifications): not configured |
| `redis.error` | error | `err`: the rate limit Redis connection |
| `migrate.applied` | info | `module` |
| `boards.imported`, `boards.marked` | info | the board scripts' counts |
| `schedule.applied` | info | `schedulers`: the Source schedulers (`<source>@<HH:MM>`) after the worker changed them to match the Run schedule row |
| `schedule.source_skipped` | warn | `sources`: Source ids in the Run schedule row this worker has not configured (logged when the list changes) |
| `schedule.reload_failed` | error | `err`: the Run schedule row could not be reread or applied, and the old schedulers stay |
| `job.failed` | error | `job`, `err`: a scheduled tick that threw (the database down before the run row, a mail poll crash) |
| `worker.error` | error | `err`: BullMQ or Redis trouble; while Redis is down the worker retries every few seconds at most and reconnects by itself, and each failed attempt gives several lines (two connections, both reported through the Worker) |
| `mcp.tool` | info, warn when the result is an error, error when it threw | `tool`, `isError`, `durationMs` (never the arguments or the result) |
| `tool.error` | error | `tool` when known, `err`: a tool failed outside its expected refusals |
| `board.verify_failed` | warn | `err`: add_board could not fetch the board |
| `http.request` | info, warn for 401, error for 5xx, debug for /health | `requestId`, `method`, `route` (`/bank`, `/health`, `/files`, `/files/:id`, `/mcp`, `other`), `status`, `durationMs`, `bytes` for files, `remoteAddress` for /bank, `aborted` when the client left before the answer. Successful MCP calls are logged per tool instead |
| `http.error` | error | `err`: a request crashed (answered 500) |
| `health.db_down` | warn | `err`: the database did not answer /health |
| `process.ready` | info | the process started |
| `process.shutdown` | info | `signal` |
| `process.start_failed` | fatal, error for a board script usage error | `err`, then exit 1 |
| `process.crash` | fatal | `err` of an uncaught exception or unhandled rejection, then exit 1 |

`source.request` and `ai.call` repeat the `request_log` table and the AI calls table on purpose: the dashboard reads logs only, the tables back the MCP tools. Removing either one breaks the other reader.

## What never reaches a line

- Keys, tokens, the webhook address, database and Redis URLs and the seed email: pino redacts fields such as `apiKey`, `authorization` and `webhookUrl`, and every finished line is scrubbed of the configured secret values of at least 8 characters (`secretValues` in `packages/config`).
- The owner's data in database errors: a failed query keeps its SQL, never its parameters, and a Postgres error drops `detail`. Run rows use the same rule through `errorMessage`.
- Search criteria (the JSearch query text), MCP tool arguments and results, uploaded file names, mail content and the answer of a `mail_classify` call.

## Loki labels

Only `service` (from `name`), `level` and at most `source` become labels. Alloy's docker discovery adds the container and compose service. Everything else (`runId`, `jobId`, `targetId`, `requestId`, `tool`, `model`, `keyPosition`, `status`) stays a JSON field, read with `| json`. A label per run or Job would make one stream each.

## Questions and queries

Why did a run fail:

```logql
{service="worker"} | json | event="run.end" | status!="completed"
```

Then take its `runId` and read the whole run in order. The failing step has `event="step.end"` and `ok="false"` with `err`, and `job.failed` covers a tick that never got a run row.

```logql
{service="worker"} | json | runId="<id>"
```

What did a run cost: `aiCostUsd` on its `run.end` line. Over time:

```logql
sum by (feature) (sum_over_time({service="worker"} | json | event="ai.call" | unwrap costUsd [1d]))
```

Which Job failed to classify: the `ai.call` lines with `feature="job_facts"` and `outcome="error"` carry `jobId` and `errorClass`.

```logql
{service="worker"} | json | event="ai.call" | feature="job_facts" | outcome="error"
```

Did the backup answer: `ai.call` lines with `runner="openrouter"` while the primary is another runner. The primary's failure stays an error line `... failed (<class>) on <runner> for ...` on `run.end` and opens its failure type `ai:<runner>:<class>`.

```logql
{service="worker"} | json | event="ai.call" | runner="openrouter"
```

Which API key slot is refused: `source.request` lines with `status` 429, 401 or 403, by `api` and `keyPosition`.

## Levels

`LOG_LEVEL` stays `info` in production. `debug` adds the /health lines.
