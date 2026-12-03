# Self-hosting

Chopin is an experimental collaborative document and planning server built as one Bun application, one PostgreSQL database, one exact public origin, and one GitHub App.

This guide walks operators through access policies, choosing an AI harness, registering the GitHub App, environment variables, Docker and source deployments, upgrades, shared machine session stores, and troubleshooting.

## Support boundaries

- **GitHub.com only:** GitHub Enterprise Server is not supported.
- **Root origin only:** Serve Chopin at the root of one domain (`https://chopin.example`), never under a subpath. HTTPS is required everywhere except `127.0.0.1` / `localhost`.
- **Single port:** Web UI, HTTP API, MCP (`/mcp`), and WebSockets (`/ws`, `/api/v1/agent`) share one origin and internal port (`8787`).
- **Single active writer:** Only one server process may write to a PostgreSQL database at a time (horizontal scaling is not supported). For invisible restarts, overlap two processes with `HANDOVER=wait` (see [Deploys nobody can see](zero-downtime-deploys.md)).
- **PostgreSQL 17:** Repository and browser tests run against PostgreSQL 17. Migrations are forward-only with no automated schema rollback.
- **Restart behavior:** Documents, Chat transcripts, decisions, background jobs, research staging, child documents, and active build runs all survive restarts. Hosted browser logins restore automatically from cookies. In-process Planner ownership clears at restart, except active remote Planners that reconnect inside their handover window (see [Deploys nobody can see](zero-downtime-deploys.md#a-remote-planner-and-its-machine)).

## Choose the access policy first

Every browser user signs in with GitHub. Two optional environment variables control who can enter your instance:

- `GITHUB_ALLOWED_USERS`: comma-separated GitHub usernames.
- `GITHUB_ALLOWED_ORGANIZATIONS`: comma-separated GitHub organizations whose active members are admitted.
- Matching is case-insensitive and additive (a user matching either list is admitted). Leaving **both** empty lets any GitHub user sign in.

Instance admission does not grant repository access:

- **Browser users** also need the GitHub App installed on the repository and a GitHub role there (`pull` to view; `push` or `admin` to create, edit, or invoke the Planner).
- **MCP clients (`/mcp`)** are always enabled (even with `AGENT=off`). They authenticate with a caller-supplied GitHub bearer token, pass instance admission, and check repository permissions directly without requiring a GitHub App installation.

Always restrict admission on internet-facing deployments and enforce HTTPS across the entire origin.

## Choose and trust a harness

`HARNESS` chooses where the document's Planner AI runs (selected from a fixed allowlist; unknown names fail startup):

| `HARNESS`     | Where the Planner runs                                           | Trust boundary                                                                          |
| ------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `copilot-sdk` | Inside the Chopin server via `@github/copilot-sdk` (default)     | Isolated: read-only GitHub/repo tools + document edits; no shell or host filesystem     |
| `atomic`      | Inside the Chopin server via Atomic `0.10.27` headless SDK       | **Full host access:** Planner runs shell commands and edits files as the server user    |
| `remote`      | External client or paired machine connected over `/api/v1/agent` | Code and tools run on the user's or machine's side; server holds docs and AI proxy keys |

### `copilot-sdk` (default)

Uses each document owner's GitHub App user token and Copilot subscription. `HARNESS_AUTH` accepts `direct` or `ai-gateway` on any host (`auto` is allowed only on loopback `127.0.0.1`, though `copilot-sdk` currently ignores `HARNESS_AUTH` and always uses the owner's GitHub token).

The Copilot CLI child process receives a clean minimal environment (not your server's tokens). Behind a corporate proxy, explicitly set `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` (upper or lowercase) and any custom CA vars (`NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`) on the Chopin server process so they pass through to the CLI.

### `atomic`

`HARNESS=atomic` embeds Atomic `0.10.27` directly in the server process via `createAgentSession()` (it does not spawn the `atomic` CLI or use RPC mode).

> [!WARNING]
> **Choosing `HARNESS=atomic` grants every Planner session shell and filesystem access as the server process's user, including on hosted servers.** Atomic's default coding tools, subagents, MCP servers, web access, extensions, skills, and prompt templates load beside Chopin's document tools. Only `intercom` and direct mutating calls on the Planner's own read-only turns are withheld, while background summary and research workers stay isolated. Use `copilot-sdk` if you want strict isolation.

Requirements and behavior for `HARNESS=atomic`:

- **`HARNESS_AUTH` is required:**
  - `auto` (loopback `127.0.0.1` only): loads your host Atomic login (`$ATOMIC_CODING_AGENT_DIR/auth.json` or `~/.atomic/agent/auth.json`) plus environment API keys (`ANTHROPIC_API_KEY`, AWS/GCP credentials) into memory. Refused on non-loopback binds so remote writers cannot bill your personal login.
  - `ai-gateway` (allowed on any bind): reads `AI_GATEWAY_API_KEY` and allows only `vercel-ai-gateway` models.
- **`MODEL` is required** and must be an exact `provider/model` ID from Atomic's catalog (for example `vercel-ai-gateway/anthropic/claude-sonnet-4.6` or `github-copilot/gpt-6-luna`). Invalid IDs fail fast before calling any model.
- **Operational caveats:**
  - Sessions are kept only in memory and do not resume across server restarts.
  - Provider 429 rate limits share one process-wide cooldown (up to 60 seconds or `Retry-After`) across all Atomic sessions in the server.
  - Under `auto`, in-memory OAuth token refreshes can rotate the CLI's stored refresh token (requiring a fresh CLI login later), and `!command` entries in `auth.json` execute locally.
  - Atomic does not enforce Copilot's per-session `maxAiCredits` budget; set spend limits at your model provider.
  - `@bastani/atomic` adds >200 MB of dependencies on Linux x64. Mount a persistent volume at `/var/lib/chopin` (where the Docker image sets `XDG_STATE_HOME`) to keep per-document Planner folders across container restarts.
  - Atomic 0.10 has no legacy workflows; any old `$XDG_STATE_HOME/chopin/atomic/workflows.sqlite` file is no longer read and can be deleted.
  - Before upgrading `@bastani/atomic`, run `bun test apps/server/src/harness/atomic.contract.test.ts`.

### The atomic Planner

Under `HARNESS=atomic`, a Planner session runs in one of two working directories:

1. **A verified local checkout:** passed via MCP [`invoke_planner`](local-agent-mcp.md#hand-an-instruction-to-the-planner)'s `checkout` parameter. Chopin checks that the Git `origin` matches the document's repository (ignoring case and SSH host aliases), remembers the path in memory until restart, and re-verifies it before every turn.
2. **A private per-document folder:** if no verified checkout is set, Chopin creates `$XDG_STATE_HOME/chopin/planner/<document-id>` (mode `0700`, refusing symlinks), kept across restarts.

Atomic questions (`ask_user_question` and extension dialogs) render as shared Decision cards in the document (appended at the bottom if unanchored) with no timeout until answered or cancelled. See [Full Atomic Planner](hosted-agent.md#full-atomic-planner). Other harnesses ignore `invoke_planner`'s `checkout` parameter.

### The remote Planner

`HARNESS=remote` moves AI execution completely off the Chopin server. Each document's Planner runs in a client or paired machine attached over WebSocket at `/api/v1/agent` (same origin and port as `/ws` and `/mcp`):

- The server needs no `MODEL` (if set, it is passed as a hint) and refuses `HARNESS_AUTH`, so it binds safely to public interfaces.
- Models run on the AI accounts users connect in Chopin (proxied through Chopin's credential proxy) or on the client's own credentials.
- Clients authenticate with a GitHub bearer token (or a paired machine's short-lived Planner credential) and must hold repository `push` or `admin` access, rechecked before every turn and every 5 minutes.
- A client that drops cleanly or with nothing pending holds ownership for `PLANNER_ATTACH_GRACE_MS` (default 2 minutes); a `resumable-sessions` client with open questions or active runs keeps them until it reconnects or they are explicitly ended.
- Liveness checks ping every `AGENT_CONNECTION_PING_MS` (15 s) and close silent links after `AGENT_CONNECTION_TIMEOUT_MS` (2 minutes), capped at `AGENT_CONNECTION_MAX_SILENCE_MS` (15 minutes) even if a proxy drains queued frames.
- Background summary and research workers run as isolated sessions on the attached client (set `BACKGROUND_JOBS=off` to disable them and `/research`).
- When no client is attached, `@chopin` and `invoke_planner` return `planner-not-attached` immediately without queuing messages.

See [Remote Planner](hosted-agent.md#remote-planner) and [Agent connection](agent-connection.md).

## Prerequisites

- Docker (for containerized deployment) or Bun `1.4.5` (for running from source).
- A reachable PostgreSQL 17 database with migration privileges.
- A stable HTTPS domain with TLS termination and WebSocket proxying.
- Outbound HTTPS to GitHub and your chosen model provider.
- When `AGENT` is on (default) or `CONVERSATION_PLAN=on`, a server-side classifier key (`OPENAI_API_KEY` or `JEV_API_KEY`) for [Decisions](#decisions).
- A GitHub App owned by your deployment, and at least one user with repository push/admin access.
- Active Copilot entitlements (for `copilot-sdk`) or model credentials (for `atomic`), plus verified access to GitHub's Copilot MCP `web_search` tool if using `/research`.

## Register the GitHub App

Create one GitHub App per deployment using your exact public `APP_ORIGIN`:

```text
Homepage URL: <APP_ORIGIN>
Callback URL: <APP_ORIGIN>/auth/github/callback
Setup URL:    <APP_ORIGIN>/auth/github/setup
```

Configure these App settings:

1. Enable **Expire user authorization tokens**.
2. Leave **Request user authorization (OAuth) during installation** unchecked.
3. Disable webhooks.
4. Make the App installable on **Any account**.
5. Leave Device Flow disabled unless running [local device-flow sign-in](#local-device-flow-sign-in).
6. Grant these repository permissions (explained in [Authentication](authentication.md#repository-permissions)):

```text
Contents:        Read and write
Pull requests:   Read and write
Workflows:       Read and write
Actions:         Read-only
Checks:          Read-only
Commit statuses: Read-only
Issues:          Read-only
Metadata:        Read-only (automatic)
```

If using `GITHUB_ALLOWED_ORGANIZATIONS`, also grant [Organization Members read access](authentication.md#organization-admission).

7. To let paired machines push commits and open draft PRs as the App's bot, configure `GITHUB_APP_ID` and a private key following [GitHub App identity](github-app-identity.md).

## Runtime configuration

Keep secrets in your platform's secret manager or a `0600` environment file outside Git. Never bake `.env` into Docker images. Generate `SESSION_ENCRYPTION_KEY` with `openssl rand -hex 32`.

| Variable                          | Default             | What it controls                                                                                                                                                                                              |
| --------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STORAGE_DRIVER`                  | `postgres`          | Storage backend (`postgres` is the only production value).                                                                                                                                                    |
| `DATABASE_URL`                    | required            | `postgres://` or `postgresql://` connection string (never logged).                                                                                                                                            |
| `APP_ORIGIN`                      | required            | Exact public origin with no path or trailing slash (HTTPS required except loopback).                                                                                                                          |
| `PREVIOUS_ORIGINS`                | empty               | Comma-separated old origins when migrating domains; keeps logins, paired machines, Origin checks, and old links working (see [Moving to a new origin](#moving-to-a-new-origin)).                              |
| `GITHUB_APP_SLUG`                 | required            | Lowercase slug from your GitHub App's URL.                                                                                                                                                                    |
| `GITHUB_APP_CLIENT_ID`            | required            | GitHub App OAuth Client ID (not the numeric App ID).                                                                                                                                                          |
| `GITHUB_APP_CLIENT_SECRET`        | required (hosted)   | OAuth Client Secret for user token exchange/refresh (unused under `AUTH_MODE=local`).                                                                                                                         |
| `GITHUB_APP_ID`                   | empty               | Numeric GitHub App ID for paired machines' repository-scoped tokens (requires private key below; see [GitHub App identity](github-app-identity.md)).                                                          |
| `GITHUB_APP_PRIVATE_KEY_FILE`     | empty               | Path to mode-`0600` `.pem` private key file read at startup.                                                                                                                                                  |
| `GITHUB_APP_PRIVATE_KEY`          | empty               | Inline PEM text with `\n` line breaks (do not set together with `GITHUB_APP_PRIVATE_KEY_FILE`).                                                                                                               |
| `GITHUB_ALLOWED_USERS`            | empty               | Comma-separated allowed GitHub usernames.                                                                                                                                                                     |
| `GITHUB_ALLOWED_ORGANIZATIONS`    | empty               | Comma-separated allowed GitHub organizations.                                                                                                                                                                 |
| `SESSION_ENCRYPTION_KEY`          | required            | Exactly 64 hex characters; encrypts OAuth state and derives database encryption keys for hosted logins, AI keys, and machine stores. Keep constant across releases.                                           |
| `MACHINE_STORE_URL`               | empty               | Passwordless `postgresql://` URL for an admin role on PostgreSQL 16+ for each machine and repository's Atomic sessions (see [Agent sessions database for machines](#agent-sessions-database-for-machines)).   |
| `MACHINE_STORE_PASSWORD_FILE`     | empty               | Path to the machine-store admin password file (do not combine with `MACHINE_STORE_PASSWORD`).                                                                                                                 |
| `MACHINE_STORE_PASSWORD`          | empty               | Machine-store admin password via environment variable.                                                                                                                                                        |
| `MACHINE_STORE_RETENTION_DAYS`    | never               | Days after revoking/unpairing a machine before its database and role are dropped (unset keeps them disabled).                                                                                                 |
| `MACHINE_STORE_OPEN_DATABASES`    | empty               | Comma-separated provider-managed databases left open to all roles that hold no user data (never `postgres`, `template1`, admin DB, machine DBs, or query-capture DBs).                                        |
| `AUTH_MODE`                       | `hosted`            | `hosted` or `local` (single-machine loopback device-flow login).                                                                                                                                              |
| `DEMO_PERSONAS`                   | `off`               | Set `on` with `AUTH_MODE=local` on loopback to enable demo collaborators Lily and Felix.                                                                                                                      |
| `CHOPIN_LOCAL_CREDENTIALS_DIR`    | OS default          | Local mode only: directory for plaintext fallback credentials (must lie outside the repo and cwd).                                                                                                            |
| `SERVER_HOST`                     | `127.0.0.1`         | Bind address (Docker image sets `0.0.0.0`, which `AUTH_MODE=local` refuses).                                                                                                                                  |
| `PORT`                            | `8787`              | HTTP and WebSocket listen port (keep `8787` in the provided Docker image unless also updating its healthcheck).                                                                                               |
| `MODEL`                           | `gpt-6.1-sol`       | Default Planner model (required `provider/model` under `HARNESS=atomic`; optional hint under `HARNESS=remote`; a background worker on a person's own AI accounts runs it only where those accounts offer it). |
| `HISTORY_MODEL`                   | `MODEL`             | Fast model used for one-line History session summaries. Where they run on a person's own AI accounts, only where those accounts offer it, else their default.                                                 |
| `HARNESS`                         | `copilot-sdk`       | Planner runtime: `copilot-sdk`, `atomic`, or `remote`.                                                                                                                                                        |
| `HARNESS_AUTH`                    | unset               | Auth mode for the harness (`auto` or `ai-gateway` required for `atomic`; refused for `remote`; `auto` requires loopback).                                                                                     |
| `HARNESS_EXTENSIONS`              | unset               | `HARNESS=atomic` only: path-delimited absolute extension/package paths loaded in Planner sessions (not workers).                                                                                              |
| `PLANNER_ATTACH_GRACE_MS`         | `120000`            | `HARNESS=remote`: ms a detached or empty dropped link keeps ownership (0 to 3600000).                                                                                                                         |
| `AGENT_CONNECTION_PING_MS`        | `15000`             | `HARNESS=remote`: WebSocket ping interval in ms (1000 to 600000).                                                                                                                                             |
| `AGENT_CONNECTION_TIMEOUT_MS`     | `120000`            | `HARNESS=remote`: idle/no-pong disconnect timeout in ms (1000 to 600000, > ping interval).                                                                                                                    |
| `AGENT_CONNECTION_MAX_SILENCE_MS` | `900000`            | `HARNESS=remote`: absolute silence cap in ms even while output drains (1000 to 3600000, >= timeout).                                                                                                          |
| `MAX_STORED_IMAGE_BYTES`          | `10485760`          | Max decoded size in bytes for tool-generated images (1 MiB to 256 MiB); larger images are resized down before saving.                                                                                         |
| `HANDOVER`                        | unset               | Set `wait` to boot in standby beside an active writer for zero-downtime deploys (see [Deploys nobody can see](zero-downtime-deploys.md)).                                                                     |
| `HANDOVER_TURN_WAIT_MS`           | `10000`             | Shutdown grace in ms for active Planner turns to finish (0 to 600000).                                                                                                                                        |
| `HANDOVER_UNREADY_MS`             | `300`               | Duration in ms that `/api/health/ready` returns `503 draining` before stopping the listener (0 to 60000).                                                                                                     |
| `HANDOVER_REQUEST_WAIT_MS`        | `1000`              | Grace in ms after stopping the listener for in-flight HTTP calls to finish (0 to 60000).                                                                                                                      |
| `HANDOVER_PLANNER_WINDOW_MS`      | `10000`             | Reconnect window in ms announced to remote Planners during a restart (0 to 600000).                                                                                                                           |
| `HANDOVER_HOLD_MS`                | `20000`             | Max ms a standby server queues non-asset requests before returning `503` (0 to 120000).                                                                                                                       |
| `CLIENT_DIR`                      | `apps/web/dist`     | Built web frontend folder (required for `/api/health/ready` unless `DEV_CLIENT` is set).                                                                                                                      |
| `AGENT`                           | `on`                | Set `off` to disable Planner turns and the background-job runner (MCP stays on).                                                                                                                              |
| `BACKGROUND_JOBS`                 | `on`                | Set `off` to disable background job execution.                                                                                                                                                                |
| `WEB_RESEARCH`                    | `on`                | Set `off` to disable new public web searches in `/research`.                                                                                                                                                  |
| `CHAT_ATTACHMENT_MAX_BYTES`       | `1048576`           | Max single Chat file size in bytes (1 to 16 MiB; capped at 1 MiB under `HARNESS=remote`).                                                                                                                     |
| `CHAT_ATTACHMENT_MAX_COUNT`       | `5`                 | Max files per Chat message (0 to 20; `0` disables Chat uploads).                                                                                                                                              |
| `CHAT_ATTACHMENT_MAX_TOTAL_BYTES` | `4194304`           | Max total bytes across all files in one Chat message (up to 64 MiB; capped at 1 MiB under `HARNESS=remote`).                                                                                                  |
| `TRANSCRIPTION_MODEL`             | `off`               | `off` (browser on-device speech only) or `openai/<model>` (e.g. `openai/gpt-transcribe`) to transcribe dictation server-side using `OPENAI_API_KEY`.                                                          |
| `TRANSCRIPTION_MAX_BYTES`         | `5242880`           | Max dictation audio upload size in bytes (1 to 25 MiB).                                                                                                                                                       |
| `RESEARCH_EVIDENCE_TIMEOUT_MS`    | `600000`            | Timeout in ms per public research evidence attempt (2 to 30 minutes).                                                                                                                                         |
| `COPILOT_CLI_PATH`                | automatic           | Custom path to the Copilot CLI binary (`copilot-sdk` only).                                                                                                                                                   |
| `CONVERSATION_PLAN`               | `off`               | Set `on` to enable conversation-derived Decision cards and Chat research offers (runs independently of `AGENT`).                                                                                              |
| `DECISIONS_MODEL`                 | auto from key       | Atomic `provider/id` classifier used for decisions (defaults to `typesafe/jev-latest` or `openai-decisions/gpt-6-luna` based on which API key is set).                                                        |
| `DECISIONS_TIMEOUT_MS`            | `30000`             | Per-request classifier timeout in ms (100 to 60000).                                                                                                                                                          |
| `OPENAI_API_KEY`                  | unset               | Server-only OpenAI key for decisions and optional voice transcription.                                                                                                                                        |
| `JEV_API_KEY`                     | unset               | Server-only TypeSafe Jev key for decisions.                                                                                                                                                                   |
| `CONNECTOR_VERSION`               | bundled CLI version | `chopin` CLI version recommended by `/api/connector/version` and installed by `chopin update` (defaults to `apps/connector/package.json`).                                                                    |
| `CHOPIN_SETUP_AGENTS`             | unset               | JSON array of custom setup entries shown first on the Machines page (see [Setup agents](#setup-agents)).                                                                                                      |
| `CHOPIN_BUILD_RESUME_MS`          | `600000`            | Time in ms a running build waits for its machine: after startup, to resume an interrupted build, and past a build's last heartbeat before it ends as disconnected or stopped responding (1000 to 3600000).    |

[Automatic participation](conversation-initiative.md) is active whenever the Planner is enabled (solo replies bypass the classifier; group turn-taking uses the decisions model). Document writes from the Planner and MCP are validated strictly against the Markdown/component dialect with no extra server-side visual gate.

### Decisions

Group turn-taking, reply checks, conversation-derived Decision cards, research offers, and living-build/prototype gates all ask fast typed questions through one classifier configured by `DECISIONS_MODEL`. Startup checks that the model exists in Atomic's registry and its provider key is set:

| `DECISIONS_MODEL`                           | Required env variable(s)                         |
| ------------------------------------------- | ------------------------------------------------ |
| `openai-decisions/gpt-6-luna`               | `OPENAI_API_KEY`                                 |
| `typesafe/jev-latest`                       | `JEV_API_KEY` or `TYPESAFE_API_KEY`              |
| `cloudflare-workers-ai/@cf/cloudflare/clef` | `CLOUDFLARE_API_KEY` and `CLOUDFLARE_ACCOUNT_ID` |

See Atomic's [classifier models docs](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/docs/models.md#use-classifier-models) for other supported classifiers. Keys come strictly from server environment variables (never saved Atomic logins), while `$ATOMIC_CODING_AGENT_DIR/models.json` can override provider base URLs. `CONVERSATION_INITIATIVE_MODEL` can optionally pick a separate classifier for group turn-taking.

### Setup agents

`CHOPIN_SETUP_AGENTS` adds up to 10 custom entries ahead of the built-in agents in the **Machines** page picker (visible only to signed-in users; invalid JSON fails startup). Because `chopin` runs every agent inside an NVX microVM, any custom command using `chopin connect -- <agent>` or `--planner-command` must also include `--install` / `--planner-install` commands for the guest image.

```json
[
	{
		"id": "acme",
		"name": "Acme",
		"install": ["curl -fsSL https://acme.example/install.sh | sh"],
		"command": "acme connect --server {origin} --key {key} --name {name}",
		"keyless": "acme connect --server {origin}",
		"default": true
	}
]
```

| Field     | Rules                                                                                                  |
| --------- | ------------------------------------------------------------------------------------------------------ |
| `id`      | Unique lowercase letters, digits, and dashes (up to 40 chars; cannot collide with built-in agent IDs). |
| `name`    | Label shown in the picker (up to 60 chars).                                                            |
| `install` | Up to 20 shell lines shown under **Show install steps** (or `{ linux, macos, windows }` object).       |
| `command` | Cloud setup template containing `{key}` (supports `{origin}`, `{key}`, `{name}`, or per-OS object).    |
| `keyless` | Optional Local setup template without `{key}` (omitting it hides the entry from Local setup).          |
| `default` | Optional `true` on at most one entry to preselect it by default.                                       |

## Deploy the Docker image

The `Dockerfile` builds the web frontend and production server into one container running as unprivileged user `bun`, applying pending migrations automatically on startup.

```bash
docker build --tag chopin:local .
```

To let already-open browser tabs keep fetching their old hashed JS/CSS chunks across an upgrade (kept for up to 2 prior builds / 30 days in `apps/web/kept-assets`), pass the currently running image as `PREVIOUS_IMAGE`:

```bash
docker build --build-arg PREVIOUS_IMAGE="$(docker inspect --format '{{.Image}}' chopin)" --tag chopin:next .
```

Write your config to a mode-`0600` file (for example `/etc/chopin/chopin.env`):

```dotenv
STORAGE_DRIVER=postgres
DATABASE_URL=postgresql://<user>:<password>@<database-host>:5432/<database>
APP_ORIGIN=https://chopin.example
GITHUB_APP_SLUG=<app-slug>
GITHUB_APP_CLIENT_ID=<client-id>
GITHUB_APP_CLIENT_SECRET=<client-secret>
GITHUB_ALLOWED_USERS=<comma-separated-logins>
GITHUB_ALLOWED_ORGANIZATIONS=
SESSION_ENCRYPTION_KEY=<64-hex-character-key>
AGENT=on
MODEL=gpt-6.1-sol
HARNESS=copilot-sdk
BACKGROUND_JOBS=on
WEB_RESEARCH=on
```

Start the container behind a reverse proxy (on loopback or a shared private Docker network):

```bash
docker run --detach \
  --name chopin \
  --restart unless-stopped \
  --env-file /etc/chopin/chopin.env \
  --publish 127.0.0.1:8787:8787 \
  chopin:local
```

### Reverse proxy requirements

Configure your reverse proxy (such as Caddy or Nginx) to:

- Terminate TLS for the exact `APP_ORIGIN` and serve Chopin at `/` (no subpath prefix).
- Forward original `Host` and `Origin` headers.
- Support WebSocket upgrades on `/ws` and (for `HARNESS=remote`) `/api/v1/agent`.
- Preserve `Authorization`, `Sec-WebSocket-Protocol`, and `Sec-WebSocket-Extensions` (needed for WebSocket compression, which shrinks large document loads ~6x).
- Pass Chopin response headers unchanged (especially `x-chopin-refusal: 1` so browsers distinguish Chopin refusals from temporary proxy errors).
- Redirect alternate hostnames to `APP_ORIGIN` (except paths preserved during a [domain migration](#moving-to-a-new-origin)).

## Checked-in Compose files

The repository's `compose.yaml` and `compose.local.yaml` are meant for local development and Coolify, not as a hardened standalone production stack. `bun run db:up` and `bun run docker:up` bind ports `5432` and `8787` using `compose.local.yaml`; run them only on a trusted development machine. For Coolify deployments, set `APP_ORIGIN=https://${SERVICE_FQDN_APP}` and provide all secrets as runtime variables (see [PR preview testing](preview-testing.md)).

## Deploy from source

Build the web UI, run database migrations, and start the server in order:

```bash
bun install --frozen-lockfile
bun run build
bun run migrate
exec bun apps/server/src/main.ts
```

Note that `bun run migrate` validates the full runtime environment, and `bun run start` does not build the frontend or run migrations. Run the server under a supervisor that restarts on **all** exits (not just non-zero exit codes), because some lease-loss shutdowns exit cleanly with code `0`.

## Local device-flow sign-in

`AUTH_MODE=local` lets you evaluate Chopin on your own machine without configuring a GitHub App client secret. It requires loopback `SERVER_HOST` (`127.0.0.1`) and `APP_ORIGIN`, so run it from source rather than the Docker image (which binds `0.0.0.0`):

```bash
bun install --frozen-lockfile
bun run build
AUTH_MODE=local APP_ORIGIN=http://127.0.0.1:8787 GITHUB_APP_SLUG=<app-slug> \
  GITHUB_APP_CLIENT_ID=<client-id> SESSION_ENCRYPTION_KEY=<64-hex-character-key> \
  DATABASE_URL=<database-url> bun run migrate
AUTH_MODE=local APP_ORIGIN=http://127.0.0.1:8787 GITHUB_APP_SLUG=<app-slug> \
  GITHUB_APP_CLIENT_ID=<client-id> SESSION_ENCRYPTION_KEY=<64-hex-character-key> \
  DATABASE_URL=<database-url> exec bun apps/server/src/main.ts
```

Enable Device Flow on your GitHub App (and keep expiring user tokens enabled). Tokens save to your OS keychain (or a consented local file) and restore across restarts. Logging out deletes the local token without revoking the GitHub App authorization on GitHub. See [Local device-flow sign-in](authentication.md#local-device-flow-sign-in).

## First-start smoke test

Startup validates config, PostgreSQL connectivity, migrations, the writer lease, and harness safety, while checking GitHub App permissions and model access lazily on first use. After deploying:

1. Check the startup log to confirm your admission policy (`restricted` or `unrestricted`).
2. Sign in with GitHub and confirm redirect back to `APP_ORIGIN`.
3. Install the GitHub App on a test repository and verify the repository picker lists it.
4. Create a document, open it in a second browser tab, and verify live editing and cursors.
5. Send an `@chopin` message to verify model connectivity.
6. Run `/research` with a short prompt to verify GitHub Copilot MCP `web_search` access.
7. Optionally call `list_documents` from a local coding agent over `/mcp`.

### Health endpoints

Two unauthenticated endpoints return short plain-text status words (supporting `GET` and `HEAD`):

- `GET /api/health/live`: `200 live` when running, or `200 standby` while waiting for the writer lease (`HANDOVER=wait`). Used by Docker's built-in `HEALTHCHECK`.
- `GET /api/health/ready`: `200 ready` once holding the writer lease with startup recovery complete, PostgreSQL verified, and `apps/web/dist/index.html` present; otherwise `503 standby`, `503 starting`, or `503 draining` (during shutdown's cut). Checks read in-memory state only (zero DB queries). Route live traffic only to ready instances.

## Operations

### Backups and restore

Back up the entire PostgreSQL database consistently using your provider's backup tools and test restores periodically. Always stop Chopin before restoring a database backup; startup re-verifies migration checksums, acquires a fresh writer lease, and clears old process-local sessions.

### Upgrades

**Simple stop-then-start upgrade:**

1. Back up PostgreSQL and keep the previous Docker image tag.
2. Stop the running Chopin container.
3. Start the new container (migrations apply automatically before serving).
4. Re-run the smoke checks if auth or migrations changed.

For zero-downtime upgrades using `HANDOVER=wait` and two container slots behind Caddy, see [Deploys nobody can see](zero-downtime-deploys.md).

During a graceful stop, Chopin closes WebSockets with code `1012` (service restart). Browser tabs stagger reconnection over 1 second, stay silent for 5 seconds while preserving unsent edits/drafts, and automatically reload only if a missing JS chunk (`404` under `/assets/`) matches a newer server build and the tab has no unsaved edits (building with `PREVIOUS_IMAGE` avoids even that reload). Because migrations are forward-only and checksummed, never edit an applied migration; rolling back across new migrations requires restoring a pre-upgrade backup.

### Moving to a new origin

Because hosted logins and paired machines are encrypted to `APP_ORIGIN`, migrating from `https://old.example.com` to `https://new.example.com` without forcing everyone to re-pair takes three steps:

1. Add `https://new.example.com/auth/github/callback` to your GitHub App alongside the old callback, and update the Homepage and Setup URLs to the new origin.
2. Serve the new domain while keeping the old domain proxying `/mcp`, `/api`, `/connector*`, `/auth/github/callback`, and `/auth/github/setup` to Chopin (redirecting normal browser routes to the new domain).
3. Restart Chopin with `APP_ORIGIN=https://new.example.com` and `PREVIOUS_ORIGINS=https://old.example.com`.

Credentials automatically re-encrypt under `APP_ORIGIN` on first use. Once machines have reconnected and you retire the old domain, remove `PREVIOUS_ORIGINS` (never keep a domain you no longer control in `PREVIOUS_ORIGINS`).

### Machines and their microVMs

Paired machines run every agent and Planner inside an NVX microVM (see [Agents in NVX microVMs](nvx-sandbox.md) and [Sandbox](chopin-cli.md#sandbox)):

- Machines require x86_64 Linux (KVM or MSHV) or x86_64 Windows (Windows Hypervisor Platform). macOS and Arm hosts cannot run Chopin work.
- Servers enforce connector protocol 8 and reject older connectors with `connector-update-required` (instructing users to run `chopin update`). Unsupported machine problems display on the **Machines** page (`machines.vm_problem`, migration 051).
- On first connect, a machine downloads NVX (~275 MB Linux / ~150 MB Windows, SHA-256 verified), Node.js, pinned Ubuntu packages (`git`, `curl`, and TLS libraries), and builds its agent image (for `--agent atomic`: native Atomic `0.10.27` installed via `curl`/`install.sh` plus `@bastani/atomic-acp@0.0.25`; for `--agent copilot`: `@github/copilot@1.0.114`).
- To let sandboxed agents reach internal registries or Git mirrors, pass `--sandbox-host <host>` to `chopin connect` (and re-run `chopin service install` for services).

### Machine resources

A machine's owner sets how much of it its agents share in the **Settings** of the machine's page in Chopin (**Machines**, then the machine's row), under its name, as Docker Desktop's **Settings > Resources > Advanced** sets its VM:

- **CPU limit:** 1 to every logical processor the host has, one at a time. Unsaved, it is every processor.
- **Memory limit:** 2 GiB to the host's memory, in whole GiB. Unsaved, it is the host's memory less a reserve for the machine itself (its OS, chopin, `ssh`), rounded down to a whole GiB (2 GiB at least), so a machine whose memory grows gets the new default without anyone saving. The reserve is the one [GKE keeps on a node](https://cloud.google.com/kubernetes-engine/docs/concepts/plan-node-sizes#memory_and_cpu_reservations) for its system: 25% of the first 4 GiB, 20% of the next 4 GiB, 10% of the next 8 GiB, 6% of the next 112 GiB and 2% of the rest, so a 64 GiB host's agents share 58 GiB and a 629.9 GiB host's share 610 GiB. A chopin from before this default applies half the host's memory until it is updated or another limit is saved.
- **Each Planner** and **Each build:** the size each Planner (warm spares included) and each build, prototype or investigation run boots with, chosen apart, as GitHub Codespaces offers machine types: **Auto** (the default), or Small (1 vCPU and 2 GiB), Medium (2 and 4), Large (4 and 8), X-Large (8 and 16) or 2X-Large (8 and 32). Auto is what every agent got before sizes: the most of 1, 2, 4 and 8 vCPUs the CPU limit allows, where the machine's NVX can boot a microVM with more than one (else one), and the memory limit less the 1 GiB the host spends running the agent's microVM, up to 16 GiB; its card says what that is under the limits shown. A size whose memory and that 1 GiB don't fit the memory limit can't be chosen, and its card says the limit it needs. A size with more vCPUs than the CPU limit allows, or than the machine's NVX boots, can: its card says how many it runs with.
- **Builds at once:** how many builds the machine runs side by side, 1 to 16. **Auto** (the default) runs as many as both limits hold at the size each build gets: each build's memory with the 1 GiB its microVM costs the host beside it, and its vCPUs, so builds of 8 vCPUs and 16 GiB run 10 at once under 80 CPUs and 609 GiB, and 2 under 16 CPUs and 58 GiB; at least one. Moving the slider chooses a number, which the limits never lower; checking Auto again lets it follow them. A build past that number waits for the machine and starts as soon as one finishes. A chopin from before builds at once runs one build at a time until it is updated, and the page says so.
- **Held to the limits:** a size saved before the limits were lowered, or on a host that has since shrunk, is kept, and each agent gets as much of it as the limits in force allow as it starts (the vCPUs above, and the memory limit less 1 GiB); the page says what each gets until the limits are raised again.
- **Applies to agents started from now on.** A change never stops a running agent; the connector takes it up on its next answer from Chopin, and until it does the page says which limits agents still start with. **Reset to defaults** forgets what was saved.
- **Held together, or not:** where the connector can't hold its agents to the limits together, the page says why, as the connector reports it, and offers `chopin service install` only where that fixes it: chopin isn't running as its background service, or its service was installed by an older chopin without `Delegate=yes`.

One **Save** saves the name (`POST /api/connector/machines/<id>/label`) and the limits together. Only the owner changes them (`POST /api/connector/machines/<id>/resources` with `{ "cpus"?, "memoryMib"?, "planner"?, "build"?, "builds"? }`, each size `{ "processors", "memoryMib" }` and `builds` a whole number from 1 to 16, one left out Auto, `{}` to reset); a teammate the machine is shared with sees them read-only. Chopin accepts only limits that fit the host the connector last reported, and only the named sizes whose memory, with its 1 GiB, fits the most memory that host could ever be given, whatever the limits saved beside them. A connector from before machine resources reports no host size, so its page offers no limits, only a note to run `chopin update`; one from before sizes gives every agent the Auto size, and one from before builds at once runs one build at a time, and its page says so. How the connector holds its agents to the limits is in [Machine resources](nvx-sandbox.md#machine-resources).

On the wire (`packages/protocol/connector.ts`), a connector reports its host and what it applies on every request: `chopin-connector-host-processors`, `chopin-connector-host-memory-mib`, `chopin-connector-multi-vcpu: 1` where agents can have more than one vCPU, and `chopin-connector-resources: <cpus>,<memoryMib>,<capped 0|1>,<agentProcessors>,<agentMemoryMib>[,<uncapped>]`, the last a code from `UNCAPPED_REASONS` saying why where `capped` is `0` and the two before it the Auto size, and, beside it, `chopin-connector-agent-sizes: <plannerProcessors>,<plannerMemoryMib>,<buildProcessors>,<buildMemoryMib>`, what a Planner and a build it starts now boot with, and `chopin-connector-builds: <count>`, how many builds it runs at once now (1 to 16; none from a connector from before, which runs one). Servers from before read the first header only in exactly that form, so sizes and builds at once travel in headers of their own. Only the connector's own requests count: one made with a run token, which an agent's guest can read, is never taken as a report, and a report storage can't keep is logged and tried again without failing the request. Chopin answers the connection and every `wait_for_work` with the saved limits and sizes as `resources` (a size as its vCPUs and MiB, never its name, so the connector sizes agents from the numbers alone), leaving it out while nothing is saved, which a connector reads as the defaults; a connector from before ignores it, or its `planner`, `build` and `builds`. Saving wakes the machine's waiting polls, so the limits reach it within a request's round trip. No connector protocol change was needed: protocol 8 connectors of either age keep working.

### Agent sessions database for machines

Setting `MACHINE_STORE_URL` (plus `MACHINE_STORE_PASSWORD` or `MACHINE_STORE_PASSWORD_FILE`) gives each paired machine its own isolated PostgreSQL role and database for Atomic sessions (`@bastani/atomic-storage-postgres`). Users require zero extra setup: `chopin pair` and `chopin connect` fetch the credentials automatically. If provisioning fails, pairing still succeeds and agents store sessions locally until a future connect succeeds.

How isolation is enforced on that PostgreSQL server:

- **Dedicated role and database:** Named `m_<machine-id-without-dashes>`, owned by the admin role, tagged with comment `chopin:machine-store`, with a schema `atomic` owned by the machine role and an `extensions` schema containing `pg_trgm` (for fast session search, when supported).
- **Least privilege:** Each machine role has only `LOGIN` and `CONNECT` on its own database (no superuser, `CREATEROLE`, `CREATEDB`, role memberships, or access to other databases). Existing roles or databases that do not match this exact template are refused and left untouched.
- **Cross-database isolation check:** Chopin revokes `PUBLIC` `CONNECT` on all other databases, verifies both via `has_database_privilege` and by testing actual login rejections against `postgres`, `template1`, the admin DB, and all other databases, and re-checks on every cleanup pass. If another database ever becomes open to a machine role, Chopin disables that login and names the open database on the **Machines** page.
- **Managed PostgreSQL services (`MACHINE_STORE_OPEN_DATABASES`):** If your cloud PostgreSQL provider keeps system databases (such as health or maintenance databases) open to all roles where your admin cannot revoke `PUBLIC`, list them in `MACHINE_STORE_OPEN_DATABASES`. Never list any database holding user data or query-statement logs (like a query store with statement capture enabled, since `ALTER ROLE` statements carry password verifiers).
- **Secrets and lifecycle:** Passwords are 32 random bytes sent to PostgreSQL only as SCRAM-SHA-256 verifiers, stored encrypted in `machine_databases` under `SESSION_ENCRYPTION_KEY`, and returned only to the machine over HTTPS via `POST /api/connector/machine-store`. Owners can rotate passwords with `POST /api/connector/machines/<id>/store/rotate`. Revoking or unpairing disables the role (`NOLOGIN`) and terminates active connections immediately; after `MACHINE_STORE_RETENTION_DAYS`, the database and role are dropped. Ensure the hostname in `MACHINE_STORE_URL` is reachable by paired machines with a valid TLS certificate.

#### One database per repository, one login per launch

On the same server, Chopin keeps one Atomic database per repository, so a session one machine's Planner or build wrote can be resumed by a later launch of that repository on any machine (Atomic's resume on any machine, with its worktree snapshots and subagent resume):

- **The repository's database** (`r_<digest of the repository's id>`) is made on first use, idempotently and safely when two Chopin processes race: the database, owned by the administrator and tagged `chopin:repository-store`; a `NOLOGIN` role of the same name; and its `atomic` schema owned by that role. No other role may connect to it.
- **One login per launch.** A document's Planner on one machine, a build, investigation or prototype run, and a spare Planner each get their own login role (`r_<digest>_<16 hex>`, tagged `chopin:repository-login`), asked for with the launch's own credential (its Planner credential, its run credential, or for a spare, the machine token and a repository the machine could run Planners in) at `POST /api/connector/repository-store`. A machine is given a repository's login only for a launch Chopin already lets it run there. A machine running launches of several repositories holds one login per launch, each reaching only its own repository's database. Stage children and subagents run in their parent's Atomic directory and use its login.
- **What a login can do.** It connects to its repository's database alone and acts there as the repository's role (`SET role`), so each launch's Atomic creates and upgrades the `atomic` schema to its own Atomic version under Atomic's own setup locks, as each machine's own database already worked. A launch can therefore change or drop that repository's Atomic tables, never another repository's or Chopin's own. Restore from the cluster's backups or point-in-time recovery if a repository's sessions are damaged.
- **Lifetime.** A login lets new connections in until its deadline (an hour for a run, 30 minutes for a Planner or spare), enforced by PostgreSQL's `VALID UNTIL`. The connector asks again halfway through and whenever a Planner's credential is renewed, with no limit on how long a launch runs, and gets the same role and password back; the deadline never moves back. The login is dropped, with its open sessions, when the connector says its launch ended (`POST /api/connector/repository-store/end`), when Chopin stops asking the machine to run that Planner (it comes back unchanged if Chopin asks the machine again while that Planner still runs, for a credential issued since: a request let in before the stop can't bring it back), when the machine is revoked or unpaired, or at the next sweep (every 5 minutes) once its run is over or its document archived.
- **Launches that die without saying so** (a crashed machine, a killed connector): their login refuses new connections from its deadline, at most an hour after its last renewal, and the first sweep after that drops its role and closes what is still open. For 10 minutes after Chopin starts the sweep drops nothing for its deadline alone, so a launch whose deadline passed while Chopin was away asks again first. Chopin forgets the login (its record, encrypted in `repository_logins`) once its launch ends or a week after its deadline; until then the same launch asking again gets the same role and password back. Each sweep also drops every `chopin:repository-login` role it keeps no record of. A run that moves to another machine gets a new login, and the machine it left loses its own. A machine holds at most 8 spare Planners' logins.
- **Atomic versions.** Every launch of a repository shares its database, and Atomic keeps an older Atomic from writing to a schema a newer one upgraded. Keep the Atomic that Planner and agent commands run in step across the machines that run a repository's launches.

A connector from before this asks only for its machine's own login and keeps using its machine's database. A Chopin without these databases leaves a newer connector on the machine's own database. Sessions kept in machines' own databases before stay there, unchanged, and are dropped as before, `MACHINE_STORE_RETENTION_DAYS` after their machine is revoked or unpaired. Rolling back to a release from before this needs `DELETE FROM chopin_migrations WHERE id = '060_repository_logins'` and `DROP TABLE repository_logins` first, so a later roll-forward makes the table again. That release neither renews nor drops these logins: once its launches have stopped, drop each role tagged `chopin:repository-login` or `chopin:repository-login:ending` by running `DROP OWNED BY` it in each repository database, then `REVOKE ALL ON DATABASE` its repository's database `FROM` it, then `DROP ROLE`.

### Writer lease

PostgreSQL holds one renewable `chopin:writer` lease (30-second TTL, renewed every 10 seconds). Only the lease holder serves traffic. If a process loses the lease, it drains and stops while database fencing blocks stale writes. After an ungraceful crash, wait up to 30 seconds for the old lease to expire before expecting a replacement host to take over.

## Troubleshooting

- **OAuth returns an error page:** Verify `APP_ORIGIN`, the GitHub App callback URL, and the browser URL match verbatim (no extra trailing slash or hostname mismatch).
- **No repositories appear:** Confirm the GitHub App is installed on the target repositories, the user has access, and any updated permissions are approved by the org owner.
- **Organization admission is temporarily unavailable:** Ensure the App has Organization Members read permission approved by the org and the user is an active member. GitHub outages and rate limits fail closed.
- **Second process refuses to start:** Another process holds `chopin:writer`. Never run two active writers on one database; use `HANDOVER=wait` only for overlapping deploys.
- **Startup fails with unknown-harness or auth-mode error:** Check `HARNESS` and `HARNESS_AUTH` (`auto` is allowed only on loopback `SERVER_HOST`). See [Choose and trust a harness](#choose-and-trust-a-harness).
- **UI returns 404 while API works:** `apps/web/dist` was not built (`bun run build`) or `CLIENT_DIR` points to the wrong path.
- **First Planner or research call fails:** Check the user's Copilot seat (or `HARNESS_AUTH` credentials), `MODEL`, App permissions, repository write access, and server logs.
- **Public web research fails before searching:** `/research` calls `web_search` on GitHub's Copilot MCP endpoint (`https://api.githubcopilot.com/mcp/`) using the user's GitHub App token (`ghu_`). Check the research card and server log for one of three codes:
  - `web-search-credential-rejected` (HTTP 401/403 during connect/tools),
  - `web-search-not-offered` (endpoint connected but omitted `web_search`), or
  - `web-search-unavailable` (network, 5xx, or JSON-RPC failure).

  Server logs print one sanitized line naming the phase (`connect` or `tools`), status, duration, and token prefix (`ghu_` or `gho_`, never the token):

  ```text
  chopin: web_search unavailable at connect - local:connect:mcp-client:http:401 in 180ms; credential: GitHub App user access token (ghu_); MCPClientError: ...
  ```

  Verify the user's Copilot plan and organization MCP/web-search policies. If the endpoint keeps rejecting App user tokens, set `WEB_RESEARCH=off` until resolved.
- **MCP returns 401 or 403:** `401` means an invalid or expired GitHub bearer token; `403` means the user failed instance admission or sent a mismatched `Origin` header. Repository access errors return an MCP tool error with `repository-forbidden` (see [Local agent MCP](local-agent-mcp.md)).

## Related references

- [Authentication](authentication.md)
- [GitHub App identity](github-app-identity.md)
- [Hosted agent (Planner)](hosted-agent.md)
- [Local agent MCP](local-agent-mcp.md)
- [Storage](storage.md)
- [Repository channels](channels.md)
- [exe.dev development](exe-dev.md)
