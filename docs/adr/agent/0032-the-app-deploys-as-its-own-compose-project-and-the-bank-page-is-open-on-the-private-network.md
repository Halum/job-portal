# The app deploys as its own compose project, and the Bank page is open on the private network

Supersedes the login rule of ADR agent 0031 ("before the app runs anywhere but the Mac, the page needs a login"). The rest of 0031 stands.

## The Bank page on the server has no login

The user chose on 2026-12-17 to run the Bank page on the server with no login, reachable only on the server's private tailnet address. The API's port is published on that one address (`BIND_ADDRESS`), never on every interface.

What this accepts:

- Any device or container that can reach that address can read the whole bank page, contact details included, with no token. Network membership is the only protection.
- The DNS rebinding risk 0031 accepted for the Mac now applies on the server too. There is still no Host header check, so a page on another site, opened in a browser on that network, could rebind its name to the address and read the bank.

`/mcp` and `/files` still need the bearer token. `GET /health` needs none and answers with a status only: 200 when the database answers, 503 when it does not or takes longer than two seconds.

## Its own compose project

`compose.prod.yaml` sets `name: job-hunter` and the image `job-hunter:latest`, because the old Job Portal runs on the same Docker host and must not be affected. Without an explicit name the project would be named after a folder. The folder, port and secret are this app's own for the same reason, and the deploy never uses `--remove-orphans`.

`BIND_ADDRESS` comes from the env file, so no address is in this public repo, and it has no default: a missing value stops the deploy.

Postgres and Redis are existing servers reached by `DATABASE_URL` and `REDIS_URL`; the file starts neither.

## The worker sits behind a profile

A plain `up` starts only the API: the first deploy is for the bank only. The worker starts with the compose profile `worker`.

## Deploys come only from main-automation

`.github/workflows/deploy-automation.yml` runs on a push to `main-automation` and on nothing else. It writes the server's `.env` from the one secret `ENV_FILE_AUTOMATION`. CI logs of a public repo are public, so on failure the workflow prints only the container state, and the reader looks at the logs on the host. Compose errors can quote an env line or the address, so the output of `config` and `up` is dropped.

## One image run through tsx

The API and the worker share one image. Packages export TypeScript source and there is no build step, so production runs the source through `tsx`, a production dependency, instead of adding a bundler.
