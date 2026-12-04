# Self-hosting

Chopin runs as one Bun application, one PostgreSQL database, one exact public origin, and one GitHub App.

Use this guide to set access rules, pick an AI harness, register the GitHub App, configure environment variables, deploy with Docker or from source, run upgrades, configure machine session stores, and troubleshoot failures.

## Support boundaries

- **GitHub.com only:** GitHub Enterprise Server is not supported.
- **Root origin only:** Serve Chopin at the root of one domain (`https://chopin.example`), never under a subpath. HTTPS is required everywhere except loopback (`127.0.0.1` / `localhost`).
- **Single port:** The web app, HTTP API, MCP (`/mcp`), and WebSockets (`/ws`, `/api/v1/agent`) share one origin and internal port (`8787`).
- **Single active writer:** Only one server process may write to a PostgreSQL database at a time (horizontal scaling is not supported). For zero-downtime restarts, overlap two processes with `HANDOVER=wait` (see [Deploys nobody can see](zero-downtime-deploys.md)).
- **PostgreSQL 17:** Repository and browser tests run against PostgreSQL 17. Migrations are forward-only with no automated schema rollback.
- **Restart behavior:** Documents, Chat transcripts, Decisions, background jobs, research staging, child documents, and active builds survive restarts. Hosted browser logins restore from cookies. In-process Planner ownership clears at restart, except active remote Planners that reconnect inside their handover window (see [Deploys nobody can see](zero-downtime-deploys.md#a-remote-planner-and-its-machine)).

## Choose the access policy first

Every browser user signs in with GitHub. Always restrict admission on internet-facing deployments and enforce HTTPS across the entire origin.

Three optional environment variables control who can enter your instance:

- **`GITHUB_ALLOWED_USERS`:** Comma-separated GitHub usernames, checked first.
- **`GITHUB_ALLOWED_ORGANIZATIONS`:** Comma-separated GitHub organizations whose active members and admins are admitted. Requires the App's **Organization permissions > Members: Read-only** permission, installed and accepted on each organization.
- **`GITHUB_ALLOWED_TEAMS`:** Comma-separated GitHub teams as `org/team-slug` whose active members are admitted, without the rest of their organization. Requires the same permission on each team's organization, and `GITHUB_APP_ID` with the App's private key; each entry is bound to its team by id (see [Team admission](authentication.md#team-admission)).

Matching is case-insensitive and additive; leaving all three empty lets any GitHub user sign in. See [Instance admission](authentication.md#instance-admission) and [Organization admission](authentication.md#organization-admission) for setup and troubleshooting.

Instance admission does not grant repository access:

- **Browser users** also need the GitHub App installed on the repository and a GitHub role there (`pull` to view; `push` or `admin` to create, edit, or call the Planner).
- **MCP clients (`/mcp`)** stay enabled even with `AGENT=off`. They pass a GitHub bearer token, must pass instance admission, and check repository permissions directly without needing a GitHub App installation.

## Choose and trust a harness

`HARNESS` chooses where each document's Planner AI runs. Unknown names fail startup.

| `HARNESS`     | Where the Planner runs                                           | Trust boundary                                                                                                          |
| ------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `copilot-sdk` | Inside the Chopin server via `@github/copilot-sdk` (default)     | Isolated: read-only GitHub/repo tools and document edits; no shell or host filesystem                                   |
| `atomic`      | Inside the Chopin server via Atomic `0.10.30` headless SDK       | **No OS sandbox:** reads host files and loads extensions/MCP servers as the server user (`bash`/`edit`/`write` blocked) |
| `remote`      | External client or paired machine connected over `/api/v1/agent` | Client runs models and local tools; Chopin keeps documents, Decisions, and AI proxy keys                                |

### `copilot-sdk` (default)

Each turn runs on the GitHub App user token—and Copilot subscription—of the person who caused it (who sent the message or triggered the action), never the document's Planner owner's. See [Whose account each model call runs on](hosted-agent.md#whose-account-each-model-call-runs-on).

`HARNESS_AUTH` accepts `direct` or `ai-gateway` on any host (`auto` is allowed only on loopback `127.0.0.1`), though `copilot-sdk` currently ignores `HARNESS_AUTH` and always uses that person's GitHub token.

The Copilot CLI child process gets a clean minimal environment without server tokens. Behind a corporate proxy, set `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` (upper or lowercase) and any custom CA variables (`NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`) on the Chopin server process so they pass through to the CLI.

### `atomic`

`HARNESS=atomic` embeds Atomic `0.10.30` in the server process via `createAgentSession()` without spawning the `atomic` CLI or using RPC mode.

> [!WARNING]
> **Choosing `HARNESS=atomic` runs every Planner session as the server process's user with no OS sandbox, on hosted servers as well as local ones.** Direct writing tools (`bash`, `edit`, `write`, `kill`, `subagent`, `todo`, `intercom`) are blocked on Planner turns, even through `codemode` or project settings. However, local file reads, operator extensions (`HARNESS_EXTENSIONS`, `ATOMIC_CODING_AGENT_DIR`), operator MCP servers, and verified checkout `.atomic/settings.json` packages (`projectTrusted: true`) execute with the server user's authority. Background summary and research workers stay isolated. Use `copilot-sdk` for repository-only isolation.

Configuration and caveats for `HARNESS=atomic`:

- **`HARNESS_AUTH` is required:**
  - `auto` (loopback `127.0.0.1` only): loads your host Atomic login (`$ATOMIC_CODING_AGENT_DIR/auth.json` or `~/.atomic/agent/auth.json`) and environment API keys (`ANTHROPIC_API_KEY`, AWS/GCP credentials). Refused on non-loopback binds so remote users cannot bill your personal login.
  - `ai-gateway` (any bind): reads `AI_GATEWAY_API_KEY` and allows only `vercel-ai-gateway` models.
- **`MODEL` is required:** Must be an exact `provider/model` ID from Atomic's catalog (such as `vercel-ai-gateway/anthropic/claude-sonnet-4.6` or `github-copilot/gpt-6-luna`). Invalid IDs fail fast before calling any model.
- **Sessions and rate limits:** Sessions live only in memory and do not resume across restarts. Provider `429` rate limits share one process-wide cooldown (up to 60 seconds or `Retry-After`) across all Atomic sessions. If a provider asks to wait longer, the turn fails immediately, Chat shows the reason and retry time on each reader's clock, and **Retry** stays disabled until then.
- **Credentials and budgets:** Under `auto`, in-memory OAuth refreshes can rotate the CLI's stored refresh token (requiring a fresh CLI login later), and `!command` entries in `auth.json` run locally. Atomic does not enforce Copilot's `maxAiCredits` budget; set spend limits at your provider.
- **Disk and upgrades:** `@bastani/atomic` adds >200 MB of dependencies on Linux x64. Mount a persistent volume at `/var/lib/chopin` (the Docker image's `XDG_STATE_HOME`) to keep per-document Planner folders across restarts. Any leftover `$XDG_STATE_HOME/chopin/atomic/workflows.sqlite` file from older releases is unused and safe to delete. Before upgrading `@bastani/atomic`, run `bun test apps/server/src/harness/atomic.contract.test.ts`.

### The atomic Planner

Under `HARNESS=atomic`, each Planner session runs in one of two working directories:

1. **A verified local checkout:** Passed via MCP [`invoke_planner`](local-agent-mcp.md#hand-an-instruction-to-the-planner)'s `checkout` parameter. Chopin confirms the Git `origin` matches the document's repository (ignoring case and SSH host aliases), keeps the path in memory until restart, and re-verifies it before every turn.
2. **A private per-document folder:** If no verified checkout is set, Chopin creates `$XDG_STATE_HOME/chopin/planner/<document-id>` (mode `0700`, refusing symlinks), kept across restarts.

Atomic questions (`ask_user_question` and extension dialogs) render as shared Decision cards with no timeout until answered or cancelled (appended at the bottom if unanchored). See [Full Atomic Planner](hosted-agent.md#full-atomic-planner). Other harnesses ignore `invoke_planner`'s `checkout` parameter.

### The remote Planner

`HARNESS=remote` runs AI execution off the Chopin server. Each document's Planner runs in a client or paired machine connected over WebSocket at `/api/v1/agent` (same origin and port as `/ws` and `/mcp`):

- **Server config:** Needs no `MODEL` (if set, passed as a hint) and refuses `HARNESS_AUTH`, so it binds safely to public interfaces.
- **Model credentials:** Runs on the AI accounts users connect in Chopin (proxied through Chopin's credential proxy) or on the client's own credentials.
- **Access:** Clients connect with a GitHub bearer token or a paired machine's short-lived Planner credential and need repository `push` or `admin` access, rechecked before every turn and every 5 minutes.
- **Drops and liveness:** Clean detaches (or drops with nothing pending) keep ownership for `PLANNER_ATTACH_GRACE_MS` (default 2 minutes). `resumable-sessions` clients with open questions or unacknowledged answers keep them until reconnecting or ending. The server pings every `AGENT_CONNECTION_PING_MS` (15 s) and closes silent links after `AGENT_CONNECTION_TIMEOUT_MS` (2 minutes), capped at `AGENT_CONNECTION_MAX_SILENCE_MS` (15 minutes) even if a proxy drains queued frames.
- **Workers and unattached docs:** Background summary and research workers run as isolated sessions on the attached client (`BACKGROUND_JOBS=off` disables them and `/research`). When no client is attached, `@chopin` and `invoke_planner` wait up to 30 seconds while a paired machine starts its Planner, then return `planner-not-attached` without queuing.

See [Remote Planner](hosted-agent.md#remote-planner) and [Agent connection](agent-connection.md).

## Prerequisites

- Docker (for container deployment) or Bun `1.4.5` (for running from source).
- A reachable PostgreSQL 17 database with migration privileges.
- A stable HTTPS domain with TLS termination and WebSocket proxying.
- Outbound HTTPS to GitHub and your model provider.
- When `AGENT=on` (default) or `CONVERSATION_PLAN=on`, a server-side classifier key (`OPENAI_API_KEY` or `JEV_API_KEY`) for [Decisions](#decisions).
- A GitHub App owned by your deployment, and at least one user with repository push or admin access.
- Active Copilot seats (for `copilot-sdk`) or model credentials (for `atomic`), plus verified access to GitHub's Copilot MCP `web_search` tool if using `/research`.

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

If using `GITHUB_ALLOWED_ORGANIZATIONS` or `GITHUB_ALLOWED_TEAMS`, also grant this organization permission, install the App on each organization they name, and have an owner of each accept it; see [Organization admission](authentication.md#organization-admission):

```text
Members:         Read-only
```

7. To let paired machines push commits and open draft PRs as the App's bot, configure `GITHUB_APP_ID` and a private key following [GitHub App identity](github-app-identity.md).

## Runtime configuration

Store secrets in your platform's secret manager or a mode-`0600` environment file outside Git. Never bake `.env` into Docker images. Generate `SESSION_ENCRYPTION_KEY` with `openssl rand -hex 32`.

| Variable                             | Default             | What it controls                                                                                                                                                                                             |
| ------------------------------------ | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `STORAGE_DRIVER`                     | `postgres`          | Storage backend (`postgres` is the only production value).                                                                                                                                                   |
| `DATABASE_URL`                       | required            | `postgres://` or `postgresql://` connection string (never logged).                                                                                                                                           |
| `APP_ORIGIN`                         | required            | Exact public origin with no path or trailing slash (HTTPS required except loopback).                                                                                                                         |
| `PREVIOUS_ORIGINS`                   | empty               | Comma-separated old origins when migrating domains; keeps logins, paired machines, Origin checks, and old links working (see [Moving to a new origin](#moving-to-a-new-origin)).                             |
| `GITHUB_APP_SLUG`                    | required            | Lowercase slug from your GitHub App's URL.                                                                                                                                                                   |
| `GITHUB_APP_CLIENT_ID`               | required            | GitHub App OAuth Client ID (not the numeric App ID).                                                                                                                                                         |
| `GITHUB_APP_CLIENT_SECRET`           | required (hosted)   | OAuth Client Secret for user token exchange/refresh (unused under `AUTH_MODE=local`).                                                                                                                        |
| `GITHUB_APP_ID`                      | empty               | Numeric GitHub App ID for paired machines' repository-scoped tokens (requires private key below; see [GitHub App identity](github-app-identity.md)).                                                         |
| `GITHUB_APP_PRIVATE_KEY_FILE`        | empty               | Path to mode-`0600` `.pem` private key file read at startup.                                                                                                                                                 |
| `GITHUB_APP_PRIVATE_KEY`             | empty               | Inline PEM text with `\n` line breaks (do not combine with `GITHUB_APP_PRIVATE_KEY_FILE`).                                                                                                                   |
| `GITHUB_ALLOWED_USERS`               | empty               | Comma-separated allowed GitHub usernames, checked first (see [Instance admission](authentication.md#instance-admission)).                                                                                    |
| `GITHUB_ALLOWED_ORGANIZATIONS`       | empty               | Comma-separated allowed GitHub organizations; requires **Members: Read-only** accepted on each organization's installation (see [Organization admission](authentication.md#organization-admission)).         |
| `GITHUB_ALLOWED_TEAMS`               | empty               | Comma-separated allowed GitHub teams as `org/team-slug`; needs `GITHUB_APP_ID` and **Members: Read-only** on each team's organization (see [Team admission](authentication.md#team-admission)).              |
| `SESSION_ENCRYPTION_KEY`             | required            | Exactly 64 hex characters; encrypts OAuth state and derives database encryption keys for hosted logins, AI keys, and machine stores. Keep constant across releases.                                          |
| `MACHINE_STORE_URL`                  | empty               | Passwordless `postgresql://` URL for an admin role on PostgreSQL 16+ for each machine and repository's Atomic sessions (see [Agent sessions database for machines](#agent-sessions-database-for-machines)).  |
| `MACHINE_STORE_PASSWORD_FILE`        | empty               | Path to the machine-store admin password file (do not combine with `MACHINE_STORE_PASSWORD`).                                                                                                                |
| `MACHINE_STORE_PASSWORD`             | empty               | Machine-store admin password via environment variable.                                                                                                                                                       |
| `MACHINE_STORE_RETENTION_DAYS`       | never               | Days after revoking/unpairing a machine before its database and role are dropped (unset keeps them disabled).                                                                                                |
| `MACHINE_STORE_OPEN_DATABASES`       | empty               | Comma-separated provider-managed databases left open to all roles that hold no user data (never `postgres`, `template1`, admin DB, machine DBs, or query-capture DBs).                                       |
| `AUTH_MODE`                          | `hosted`            | `hosted` or `local` (single-machine loopback device-flow login).                                                                                                                                             |
| `DEMO_PERSONAS`                      | `off`               | Set `on` with `AUTH_MODE=local` on loopback to enable demo collaborators Lily and Felix.                                                                                                                     |
| `CHOPIN_LOCAL_CREDENTIALS_DIR`       | OS default          | Local mode only: directory for plaintext fallback credentials (must lie outside the repo and cwd).                                                                                                           |
| `SERVER_HOST`                        | `127.0.0.1`         | Bind address (Docker image sets `0.0.0.0`, which `AUTH_MODE=local` refuses).                                                                                                                                 |
| `PORT`                               | `8787`              | HTTP and WebSocket listen port (keep `8787` in the provided Docker image unless also updating its healthcheck).                                                                                              |
| `MODEL`                              | `gpt-6.1-sol`       | Default Planner model (required `provider/model` under `HARNESS=atomic`; optional hint under `HARNESS=remote`; a background worker on a person's own AI accounts uses it only when those accounts offer it). |
| `HISTORY_MODEL`                      | `MODEL`             | Fast model for one-line History session summaries. On a person's own AI accounts, used only when those accounts offer it; otherwise uses their default.                                                      |
| `HARNESS`                            | `copilot-sdk`       | Planner runtime: `copilot-sdk`, `atomic`, or `remote`.                                                                                                                                                       |
| `HARNESS_AUTH`                       | unset               | Harness auth mode (`auto` or `ai-gateway` required for `atomic`; refused for `remote`; `auto` requires loopback).                                                                                            |
| `HARNESS_EXTENSIONS`                 | unset               | `HARNESS=atomic` only: path-delimited absolute extension/package paths loaded in Planner sessions (not workers).                                                                                             |
| `PLANNER_ATTACH_GRACE_MS`            | `120000`            | `HARNESS=remote`: ms a detached or empty dropped link keeps ownership (0 to 3600000).                                                                                                                        |
| `AGENT_CONNECTION_PING_MS`           | `15000`             | `HARNESS=remote`: WebSocket ping interval in ms (1000 to 600000).                                                                                                                                            |
| `AGENT_CONNECTION_TIMEOUT_MS`        | `120000`            | `HARNESS=remote`: idle/no-pong disconnect timeout in ms (1000 to 600000, > ping interval).                                                                                                                   |
| `AGENT_CONNECTION_MAX_SILENCE_MS`    | `900000`            | `HARNESS=remote`: absolute silence cap in ms even while output drains (1000 to 3600000, >= timeout).                                                                                                         |
| `MAX_STORED_IMAGE_BYTES`             | `10485760`          | Max decoded size in bytes for tool-generated images (1 MiB to 256 MiB); larger images resize down before saving.                                                                                             |
| `HANDOVER`                           | unset               | Set `wait` to boot in standby beside an active writer for zero-downtime deploys (see [Deploys nobody can see](zero-downtime-deploys.md)).                                                                    |
| `HANDOVER_TURN_WAIT_MS`              | `10000`             | Shutdown grace in ms for active Planner turns to finish (0 to 600000).                                                                                                                                       |
| `HANDOVER_UNREADY_MS`                | `300`               | Duration in ms that `/api/health/ready` returns `503 draining` before stopping the listener (0 to 60000).                                                                                                    |
| `HANDOVER_REQUEST_WAIT_MS`           | `1000`              | Grace in ms after stopping the listener for in-flight HTTP calls to finish (0 to 60000).                                                                                                                     |
| `HANDOVER_PLANNER_WINDOW_MS`         | `10000`             | Reconnect window in ms announced to remote Planners during a restart (0 to 600000).                                                                                                                          |
| `HANDOVER_HOLD_MS`                   | `20000`             | Max ms a standby server queues non-asset requests before returning `503` (0 to 120000).                                                                                                                      |
| `CLIENT_DIR`                         | `apps/web/dist`     | Built web frontend folder (required for `/api/health/ready` unless `DEV_CLIENT` is set).                                                                                                                     |
| `AGENT`                              | `on`                | Set `off` to disable Planner turns and the background-job runner (MCP stays on).                                                                                                                             |
| `BACKGROUND_JOBS`                    | `on`                | Set `off` to disable background job execution.                                                                                                                                                               |
| `WEB_RESEARCH`                       | `on`                | Set `off` to disable new public web searches in `/research`.                                                                                                                                                 |
| `CHAT_ATTACHMENT_MAX_BYTES`          | `1048576`           | Max single Chat file size in bytes (1 to 16 MiB; capped at 1 MiB under `HARNESS=remote`).                                                                                                                    |
| `CHAT_ATTACHMENT_MAX_COUNT`          | `5`                 | Max files per Chat message (0 to 20; `0` disables Chat uploads).                                                                                                                                             |
| `CHAT_ATTACHMENT_MAX_TOTAL_BYTES`    | `4194304`           | Max total bytes across all files in one Chat message (up to 64 MiB; capped at 1 MiB under `HARNESS=remote`).                                                                                                 |
| `TRANSCRIPTION_MODEL`                | `off`               | `off` (browser on-device speech only) or `openai/<model>` (e.g., `openai/gpt-transcribe`) to transcribe dictation server-side using `OPENAI_API_KEY`.                                                        |
| `TRANSCRIPTION_MAX_BYTES`            | `5242880`           | Max dictation audio upload size in bytes (1 to 25 MiB).                                                                                                                                                      |
| `RESEARCH_EVIDENCE_TIMEOUT_MS`       | `600000`            | Timeout in ms per public research evidence attempt (2 to 30 minutes).                                                                                                                                        |
| `COPILOT_CLI_PATH`                   | automatic           | Custom path to the Copilot CLI binary (`copilot-sdk` only).                                                                                                                                                  |
| `CONVERSATION_PLAN`                  | `off`               | Set `on` to enable conversation-derived Decision cards and Chat research offers (runs independently of `AGENT`).                                                                                             |
| `DECISIONS_MODEL`                    | auto from key       | Atomic `provider/id` classifier for decisions (defaults to `typesafe/jev-latest` or `openai-decisions/gpt-6-luna` based on which API key is set).                                                            |
| `DECISIONS_TIMEOUT_MS`               | `30000`             | Per-request classifier timeout in ms (100 to 60000).                                                                                                                                                         |
| `OPENAI_API_KEY`                     | unset               | Server-only OpenAI key for decisions and optional voice transcription.                                                                                                                                       |
| `JEV_API_KEY`                        | unset               | Server-only TypeSafe Jev key for decisions.                                                                                                                                                                  |
| `CONNECTOR_VERSION`                  | bundled CLI version | `chopin` CLI version recommended by `/api/connector/version` and installed by `chopin update` (defaults to `apps/connector/package.json`).                                                                   |
| `CHOPIN_SETUP_AGENTS`                | unset               | JSON array of custom setup entries for signed-in users (see [Setup agents](#setup-agents)).                                                                                                                  |
| `CHOPIN_BUILD_RESUME_MS`             | `600000`            | Time in ms a running build waits for its machine: after startup to resume, and past its last heartbeat before ending as disconnected (1000 to 3600000).                                                      |
| `POOL_RUNS_PER_USER`                 | unset (no cap)      | Max concurrent builds and investigations one person may run from the line across the pool (1 to 100). Unset means no cap.                                                                                    |
| `POOL_PLANNERS_PER_USER`             | unset (no cap)      | Max concurrent Planners one person may run from the line across the pool (1 to 100). Additional Planners wait until one leaves.                                                                              |
| `CHOPIN_OPERATORS`                   | unset               | Comma-separated GitHub logins of people who manage the [pool](#pool-machines). Unset means no pool.                                                                                                          |
| `CHOPIN_POOL_ATTESTATION_TENANT`     | unset               | Entra tenant ID whose managed identities' tokens pair Azure VMs as [pool machines](#pool-machines). Set it with the next four, or none of them.                                                              |
| `CHOPIN_POOL_ATTESTATION_AUDIENCE`   | unset               | Audience pool VMs request from their metadata service: Azure Resource Manager's, `https://management.azure.com/`.                                                                                            |
| `CHOPIN_POOL_ATTESTATION_RESOURCES`  | unset               | Comma-separated resource-group or Flexible scale set IDs that a pool VM must be in.                                                                                                                          |
| `CHOPIN_POOL_ATTESTATION_PRINCIPALS` | unset               | Comma-separated object IDs of the user-assigned managed identities allowed to pair.                                                                                                                          |
| `CHOPIN_POOL_ATTESTATION_IDENTITIES` | unset               | Comma-separated resource IDs of those same identities.                                                                                                                                                       |
| `POOL_DEFAULT_NEEDS`                 | `os:linux`          | Comma-separated capability labels a pool launch needs when its document names none of that kind.                                                                                                             |

[Automatic participation](conversation-initiative.md) is active whenever the Planner is enabled (solo replies skip the classifier; group turn-taking uses the decisions model). Document writes from the Planner and MCP validate strictly against the Markdown/component dialect with no extra server-side visual gate.

### Decisions

Group turn-taking, reply checks, conversation-derived Decision cards, research offers, and living-build/prototype gates all use one classifier configured by `DECISIONS_MODEL`. Startup checks that the model exists in Atomic's registry and its provider key is set:

| `DECISIONS_MODEL`                           | Required env variable(s)                         |
| ------------------------------------------- | ------------------------------------------------ |
| `openai-decisions/gpt-6-luna`               | `OPENAI_API_KEY`                                 |
| `typesafe/jev-latest`                       | `JEV_API_KEY` or `TYPESAFE_API_KEY`              |
| `cloudflare-workers-ai/@cf/cloudflare/clef` | `CLOUDFLARE_API_KEY` and `CLOUDFLARE_ACCOUNT_ID` |

See Atomic's [classifier models docs](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/docs/models.md#use-classifier-models) for other supported classifiers. Keys come strictly from server environment variables (never saved Atomic logins), while `$ATOMIC_CODING_AGENT_DIR/models.json` can override provider base URLs. `CONVERSATION_INITIATIVE_MODEL` optionally picks a separate classifier for group turn-taking.

### Setup agents

`CHOPIN_SETUP_AGENTS` adds up to 10 custom entries ahead of the built-in agents in the setup Chopin sends signed-in users (invalid JSON fails startup); the **Machines** page shows no picker, since it adds no machine of anyone's own. Because `chopin` runs every agent inside an isolated session (a Linux microVM or Windows isolation session), custom commands using `chopin connect -- <agent>` or `--planner-command` must include `--install` / `--planner-install` commands for the guest image or Windows tools directory.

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

The `Dockerfile` builds the web frontend and production server into one container running as unprivileged user `bun`. Pending database migrations run automatically on startup.

```bash
docker build --tag chopin:local .
```

To let already-open browser tabs keep loading their old hashed JS/CSS chunks across an upgrade (kept for up to 2 prior builds or 30 days in `apps/web/kept-assets`), pass the running image as `PREVIOUS_IMAGE`:

```bash
docker build --build-arg PREVIOUS_IMAGE="$(docker inspect --format '{{.Image}}' chopin)" --tag chopin:next .
```

Write your config to a mode-`0600` file (such as `/etc/chopin/chopin.env`):

```dotenv
STORAGE_DRIVER=postgres
DATABASE_URL=postgresql://<user>:<password>@<database-host>:5432/<database>
APP_ORIGIN=https://chopin.example
GITHUB_APP_SLUG=<app-slug>
GITHUB_APP_CLIENT_ID=<client-id>
GITHUB_APP_CLIENT_SECRET=<client-secret>
GITHUB_ALLOWED_USERS=<comma-separated-logins>
GITHUB_ALLOWED_ORGANIZATIONS=
GITHUB_ALLOWED_TEAMS=
SESSION_ENCRYPTION_KEY=<64-hex-character-key>
AGENT=on
MODEL=gpt-6.1-sol
HARNESS=copilot-sdk
BACKGROUND_JOBS=on
WEB_RESEARCH=on
```

Start the container behind a reverse proxy on loopback or a private Docker network:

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
- Support WebSocket upgrades on `/ws`, `/ws/sidebar`, and (for `HARNESS=remote`) `/api/v1/agent`.
- Preserve `Authorization`, `Sec-WebSocket-Protocol`, and `Sec-WebSocket-Extensions` (enables WebSocket compression, shrinking large document loads ~6x).
- Pass Chopin response headers unchanged (especially `x-chopin-refusal: 1` so browsers tell Chopin refusals apart from proxy errors).
- Redirect alternate hostnames to `APP_ORIGIN` (except paths kept during a [domain migration](#moving-to-a-new-origin)).

## Checked-in Compose files

The repository's `compose.yaml` and `compose.local.yaml` are for local development and Coolify, not a hardened production stack. `bun run db:up` and `bun run docker:up` bind ports `5432` and `8787` using `compose.local.yaml`; run them only on a trusted development machine. For Coolify deployments, set `APP_ORIGIN=https://${SERVICE_FQDN_APP}` and supply all secrets as runtime variables (see [PR preview testing](preview-testing.md)).

## Deploy from source

Build the web UI, run database migrations, and start the server in order:

```bash
bun install --frozen-lockfile
bun run build
bun run migrate
exec bun apps/server/src/main.ts
```

`bun run migrate` validates the full runtime environment, and `bun run start` does not build the frontend or run migrations. Run the server under a supervisor that restarts on **all** exits (including exit code `0`), because some lease-loss shutdowns exit cleanly.

## Local device-flow sign-in

`AUTH_MODE=local` lets you evaluate Chopin on your own computer without a GitHub App client secret. It requires loopback `SERVER_HOST` (`127.0.0.1`) and `APP_ORIGIN`, so run it from source rather than the Docker image (which binds `0.0.0.0`):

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

Enable **Device Flow** on your GitHub App and keep expiring user tokens enabled. Tokens save to your OS keychain (or a consented local file) and restore across restarts. Logging out deletes the local token without revoking the GitHub App authorization on GitHub. See [Local device-flow sign-in](authentication.md#local-device-flow-sign-in).

## First-start smoke test

Startup validates config, PostgreSQL connectivity, migrations, the writer lease, and harness safety. GitHub App permissions and model access are checked lazily on first use. After deploying:

1. Check the startup log to confirm your admission policy (`restricted` or `unrestricted`).
2. Sign in with GitHub and confirm redirect back to `APP_ORIGIN`.
3. Install the GitHub App on a test repository and confirm the repository picker lists it.
4. Create a document, open it in a second tab, and verify live editing and cursors.
5. Send an `@chopin` message to verify model connectivity.
6. Run `/research` with a short prompt to verify GitHub Copilot MCP `web_search` access.
7. Optionally call `list_documents` from a local coding agent over `/mcp`.

### Health endpoints

Two unauthenticated endpoints return short plain-text status words (`GET` and `HEAD`), reading in-memory state only (zero DB queries):

- **`GET /api/health/live`:** `200 live` when running, or `200 standby` while waiting for the writer lease (`HANDOVER=wait`). Used by Docker's `HEALTHCHECK`.
- **`GET /api/health/ready`:** `200 ready` once holding the writer lease with startup recovery finished, PostgreSQL verified, and `apps/web/dist/index.html` present; otherwise `503 standby`, `503 starting`, or `503 draining`. Route live traffic only to ready instances.

## Operations

### Backups and restore

Back up PostgreSQL consistently with your provider's backup tools and test restores regularly. Always stop Chopin before restoring a backup; startup re-verifies migration checksums, claims a fresh writer lease, and clears old process-local sessions.

### Upgrades

**Simple stop-then-start upgrade:**

1. Back up PostgreSQL and keep the previous Docker image tag.
2. Stop the running Chopin container.
3. Start the new container (migrations apply automatically before serving).
4. Re-run smoke checks if auth or migrations changed.

For zero-downtime upgrades using `HANDOVER=wait` and two container slots behind Caddy, see [Deploys nobody can see](zero-downtime-deploys.md).

During a graceful stop, Chopin closes WebSockets with code `1012` (service restart). Browser tabs stagger reconnection over 1 second, stay silent for 5 seconds while preserving unsent edits, and reload only if a missing JS chunk (`404` under `/assets/`) matches a newer build and the tab has no unsaved edits (building with `PREVIOUS_IMAGE` prevents even that reload). Because migrations are forward-only and checksummed, never edit an applied migration; rolling back across new migrations requires restoring a pre-upgrade backup.

### Moving to a new origin

Because hosted logins and paired machines encrypt to `APP_ORIGIN`, migrating from `https://old.example.com` to `https://new.example.com` without forcing re-pairing takes three steps:

1. Add `https://new.example.com/auth/github/callback` to your GitHub App beside the old callback, and update the Homepage and Setup URLs to the new origin.
2. Serve the new domain while keeping the old domain proxying `/mcp`, `/api`, `/connector*`, `/auth/github/callback`, and `/auth/github/setup` to Chopin (redirecting normal browser routes to the new domain).
3. Restart Chopin with `APP_ORIGIN=https://new.example.com` and `PREVIOUS_ORIGINS=https://old.example.com`.

Credentials re-encrypt under `APP_ORIGIN` on first use. Once machines have reconnected and you retire the old domain, remove `PREVIOUS_ORIGINS` (never keep an uncontrolled domain in `PREVIOUS_ORIGINS`).

### Machines and their sessions

Paired machines isolate every agent and Planner: on Linux inside an NVX microVM, and on Windows in its own Windows isolation session. See [Isolated agent sessions](sessions/README.md), [Agents in Linux microVMs](sessions/linux.md), [Agents in Windows sessions](sessions/windows.md), and [Sandbox](chopin-cli.md#sandbox).

- **Supported hosts:** x86_64 Linux (KVM or MSHV) or Windows 11 26H2 or later. macOS and Linux on Arm cannot run Chopin work.
- **Protocol 8 enforcement:** Servers accept work only from protocol 8 connectors declaring isolated execution (`nvx` or `windows`), rejecting older connectors with `connector-update-required` (telling users to run `chopin update`). Unsupported machine problems appear on **Machines** (`machines.vm_problem`, migration 051).
- **First-connect downloads:** Linux machines download NVX (~275 MB, SHA-256 verified), Node.js, and pinned Ubuntu packages, then build the agent EROFS image (`atomic@0.10.30` + `@bastani/atomic-acp@0.0.29` for `--agent atomic`, or `@github/copilot@1.0.114` for `--agent copilot`). Windows machines install MXC and build a read-only tools directory for the agent.
- **Internal hosts:** Pass `--sandbox-host <host>` to `chopin connect` to let isolated agents reach internal registries or Git mirrors (then rerun `chopin service install` for services).

### Machine resources

A machine's owner configures its resource limits:

- **CPU limit:** `1` up to all host logical processors (default all).
- **Memory limit:** `2 GiB` up to total host RAM in whole GiB (defaults to host RAM minus a GKE-style OS reserve, minimum 2 GiB).
- **Each Planner** and **Each build:** **Auto** (up to 8 vCPUs and 16 GiB RAM, bounded by memory limit minus 1 GiB overhead) or fixed sizes: Small (1 vCPU / 2 GiB), Medium (2 / 4), Large (4 / 8), X-Large (8 / 16), or 2X-Large (8 / 32).
- **Builds at once:** **Auto** (fits as many builds as both limits allow side by side, minimum 1) or manual `1`–`16`. Excess builds wait in Chopin's single line and start in turn by person across eligible machines.

Settings save via `POST /api/connector/machines/<id>/resources` (owner only) and apply to newly started agents without interrupting running ones. When the connector cannot enforce a shared pool cap (such as a foreground terminal run instead of Linux's delegated `systemd` service), `chopin service install` gives it one.

Connectors report host capacity and active limits on every request (`chopin-connector-host-processors`, `chopin-connector-host-memory-mib`, `chopin-connector-resources`, `chopin-connector-agent-sizes`, `chopin-connector-builds`), and Chopin returns saved overrides in `wait_for_work` (for a pool machine, the limits of its size; see [Pool machines](#pool-machines)). See [Linux CPU and memory share](sessions/linux.md#its-cpu-and-memory-share) and [Windows CPU and memory share](sessions/windows.md#its-cpu-and-memory-share) for enforcement details.

### Pool machines

Pool machines are server-owned machines that pull work from the same line as every connected user machine (see [The pool](chopin-cli.md#the-pool)). Set `CHOPIN_OPERATORS` to the GitHub logins of people who manage the pool (each must have signed in to Chopin once). Operators authenticate with their browser sign-in or with `Authorization: Bearer <GitHub token>` (such as from `gh auth token`) for deploy scripts.

- **Pair a machine:** `POST /api/pool/pairing-keys` with `{ "label": "<name>", "ttlMinutes": 15 }` returns a one-time key (`chopin_pk_…`, stored by Chopin only as its digest) valid for up to 1 hour (default 15 minutes). Minting a new key for the same label replaces an unused one; pairing a live pool label replaces that machine. Pass the key to `chopin connect --pool` in `CHOPIN_POOL_KEY` (never on the command line). Pairing (`POST /api/connector/pairings` with `{ "label": "<name>", "pool": true, "key": "chopin_pk_…" }`) spends the key in one write, so only one of two machines given the same key pairs. An unknown, spent, expired, or other-label key returns `pool-key-invalid` (`403`), and any key returns `pool-disabled` (`404`) while `CHOPIN_OPERATORS` is empty. Reconnects use the issued machine token.
- **Pair an Azure VM by its managed identity:** Give the pool's VMs a user-assigned managed identity with no Azure role, and set `CHOPIN_POOL_ATTESTATION_TENANT` (the Entra tenant ID), `CHOPIN_POOL_ATTESTATION_AUDIENCE` (`https://management.azure.com/`), `CHOPIN_POOL_ATTESTATION_RESOURCES` (comma-separated resource-group IDs, `/subscriptions/<sub>/resourceGroups/<rg>`, or Flexible scale set IDs), `CHOPIN_POOL_ATTESTATION_PRINCIPALS` (the identities' object IDs) and `CHOPIN_POOL_ATTESTATION_IDENTITIES` (their resource IDs). A VM then pairs without an operator's key: `chopin connect --pool --attest https://management.azure.com/ [--attest-client-id <client ID>]` gets its identity's token from the VM's metadata service and sends it (`POST /api/connector/pairings` with `{ "pool": true, "attestation": "<token>" }`). The audience is Azure Resource Manager's because Azure names the VM (`xms_az_rid`) and the identity (`xms_mirid`) only in tokens for its own resources, never for a custom audience such as an `api://` app registration; HashiCorp Vault's Azure auth uses it for the same reason. An identity with no role can do nothing with such a token in Azure. Chopin verifies the token with `jose`: RS256 with one of the tenant's signing keys, the tenant's v1 issuer (`https://sts.windows.net/<tenant>/`), the audience, and the times (five minutes of skew). Then it checks the version (`1.0`), the tenant, that the token is one of the allowed identities' by both object ID (`oid`) and resource ID (`xms_mirid`), and that it names one virtual machine (`xms_az_rid`) in an allowed resource group or scale set (never a Uniform scale set, whose instances share one ID); it labels the machine with the VM's name. Chopin rereads the tenant's signing keys once a day, and at most once a minute for a key it hasn't seen. While it can't read them, pairing returns `unavailable` (`503`) and the machine tries again. A VM pairs this way only once: another pairing of it, at the same time or after its machine was revoked or retired, returns `attestation-in-use` (`409`), so a retired VM can't come back for work. Pair a reimaged VM with an operator's one-time key, or replace it with a new VM. Other refusals are `attestation-invalid` and `attestation-not-a-vm` (`403`; the server log says which check failed) and `attestation-disabled` (`404`). Give the pool its own resource group: anyone who can create VMs there can pair one.
- **Scaler tokens:** `POST /api/pool/scaler-tokens` with `{ "name": "<purpose>" }` returns `chopin_sc_…`, stored by Chopin only as its digest. It can read the pool's demand, drain, undrain, and retire pool machines, and fence VMs, and nothing else, until `DELETE /api/pool/scaler-tokens/<id>`.
- **Fence a VM that never paired:** Before deleting such a VM, the scaler calls `POST /api/pool/attestations/fence` with `{ "resourceId": "<its resource ID>" }` (scaler token or operator). The ID must be the VM's full ID as Azure gives it (`/subscriptions/<sub>/resourceGroups/<rg>/providers/Microsoft.Compute/virtualMachines/<name>`, any case); anything else returns `invalid-request` and fences nothing. `204` means the VM is fenced and can never pair by attestation, so it can't pair and get work before it's deleted. `409 attestation-in-use` names the live machine that paired as that VM; the scaler retires that machine first. Once that machine is retired or revoked, nothing live has the VM, so a fence returns `204` (the VM still never pairs again). A scaler whose delete of a retired VM failed can fence and delete it on its next run. If a fence and a pairing of one VM race, exactly one wins.
- **Capabilities:** Each connector sends `chopin-connector-capabilities` (`os:linux` or `os:windows`, `arch:x64`, plus each `--capability`) on every request, and Chopin routes only matching documents there.
- **Status:** `GET /api/pool/machines` reports each pool machine's connection state, `chopin` version, sandbox, draining status, capabilities, active/waiting counts, and resources (never user identities). Besides operators, a dedicated status token minted via `POST /api/pool/status-tokens` (`{ "name": "<purpose>" }` → `chopin_ps_…`) can read this endpoint and nothing else until `DELETE /api/pool/status-tokens/<id>`.
- **One VM per document (runners):** A pool machine serves one document in its life. The first launch of a document that the line places on a spare (a connected pool machine that isn't leased, spent or draining) leases it as that document's **runner**, written to storage before the machine is offered anything. From then on, the document's Planner, builds and investigations all run there, whoever starts them, each with its own requester's identity in its own sandbox; nothing of the document runs anywhere else, and the runner takes nothing of any other document. A document has at most one live runner (the database refuses a second). One state machine decides each runner's life (`apps/server/src/experiments/runner-machine.ts`), and every path feeds it events:
  - **Released:** once, for 10 minutes, nothing of its document has run or waited there and its Planner has been idle with its last turn saved (a Planner that has run no turn counts as saved), or wasn't there; or after 4 hours idle with its last turn not saved, its document told what was dropped. Released, the runner closes, its Planner's copy ends, and only then is it spent. The document's Planner takes a fresh runner on its next turn.
  - **Closing:** 24 hours after its lease, when its document needs what it hasn't (its OS changed), or when its connector drains. It starts nothing new, Planner turns included: a turn asked of its Planner is refused there, and waits for the next runner. A turn is checked against the clock and the document's needs at the moment it is asked, so a runner past its 24 hours refuses it before any poll has closed it; saving a document's needs returns only after its runner has heard them. That check and the turn's start are one step: a turn it lets through counts as running from then, so a runner that closes before the turn is sent keeps it to its end. Its Planner stops as soon as it is idle with its turn saved, or, with its turn not saved, 10 minutes after its last turn ended on an OS switch and 1 hour on its life or a drain, its document told what was dropped. It is spent once nothing of its document runs there.
  - **Start deadline:** a Planner sent to a runner that hasn't attached within 10 minutes (five times the 2 minutes a machine's Planner has before its people are told it isn't answering) closes the runner: its copy ends, the runner is spent, and the document takes a fresh VM, its Chat told it moved to a new machine. After 2 such misses in a row, the document takes no new VM until someone asks its Planner again, and its status says why.
  - **Gone:** a runner whose connection ended, that didn't come back within 2 minutes of a restart, or that an operator revoked stays its document's until every copy taken from it (its Planner's, its builds') has ended, then is spent; its document leases nothing else meanwhile. What ran there goes back in line, or is reported, once its copy ends.
  - **Spent:** in the step that spends it, Chopin revokes whatever of it anyone could still use (its Planner's credential and link, AI launches, App tokens and database login), then writes the spend to the database. A spent machine never takes work again: the scaler drains, retires and replaces it.
  - **One decider:** every request of a runner (drain, undrain, retire, a connector draining, a turn asked, a restart's adoption) is an event its state machine accepts or refuses, decided on what is so at that moment, and a drain mark it accepts is stored before it is taken as so.
  - **What a runner owes stays until done:** ending a copy, revoking its credentials, and writing its spend are kept in the runner's state until each succeeds. One that fails (the database is unreachable, say) is retried on every settle, in order, and the runner counts as spent only once the database says so; meanwhile it stays its document's live runner.
  - After a restart, a live runner is read back open, with a Planner it may still have: one that doesn't attach again within 2 minutes has its copy ended again before the runner takes its document's next turn. Whether its Planner's last turn was saved is stored with the runner: cleared before each turn starts (a turn doesn't start where it can't be), and set as its client says the turn was saved or not, on the link that ran it or on its next one after a restart. Only the turn begun last counts: what its client says of an older turn changes nothing, however late it arrives. A background job's files are stored as unsaved from its turn's start until the job itself says they are saved, and until then its Planner isn't saved either. What the Planner's client says of its own turns is still stored meanwhile, so once the last job says its files are saved, a Planner whose own last turn was saved is stored, and read back after a restart, as saved. Read back saved, it is released at the usual 10 minutes idle; not saved, it keeps its files to its save bound or 4 hours, then drops them saying so; not known (a restart came before its client said), the same, but saying Chopin couldn't confirm its files were saved. A runner whose connector says it runs its document's Planner keeps it, even before anyone asks for it again, since the database says the runner is that document's.
  - **No machine of its OS:** a document whose OS the pool has no VM of at all (none connected, paired or being made, say Windows while the scaler makes none) waits, never refused and never silently: its runner status says `waiting` with `reason: "no-machine-for-os"`, Chat says `No Windows machines are available in this pool yet`, and demand lists it as unplaceable (`no-capable-connected`). Its OS choice stays, and it runs as soon as a VM of that OS connects. This holds before a pool's first VM too: wherever pool machines pair by attestation, a scaler token is live, or a pool machine has paired, a Planner asked for waits in line while no machine is connected, so a scaler can start the pool from none. A spare counts as coming for a document only where the line would let it take that document's work.
- **Runner sizes:** One size per OS for new pool VMs, in cores at 4 GB of memory per core: Linux 2, 4, 8, 16 or 32, and Windows 4, 8, 16 or 32. Both start at 8. An operator changes them on the Machines page or with `PUT /api/pool/sizes` (`{ "linux": 16, "windows": 8 }`, either alone); a value off that OS's ladder returns `invalid-request`, and a scaler token can't set them. A pool VM reports what it is as capability labels: exactly one OS (`os:linux` or `os:windows`) and exactly one `size:<cores>` on that OS's ladder, the size it was made at. Chopin refuses a pool VM's pairing, and every connection of it, without them, with `422 pool-labels-invalid` and words naming what is missing or wrong; a pairing key isn't spent by a refused pairing. A pool VM stored before this check without them shows under `none` in the demand's counts, and nothing is placed on it. A spare takes a document only when it has the document's needs, its OS (`os:linux` unless the document names `os:windows`) and that OS's size; a runner keeps its size until it is spent, so a resize never strands its document's work. VMs already running keep their size, and spares of another size take nothing new. Every runner of a size runs its agents under the same limits, whatever VM it lands on: Chopin tells a pool machine's connector, as it connects and with each `wait_for_work` answer, the limits a host of exactly its size would default to (all of its cores, and its 4 GB per core less what the machine keeps for itself: 8 CPUs and 28 GiB for `size:8`), which the connector holds to its host. A VM of more memory than its size, as an instance mix makes when that size's own is out of capacity, gets no more. A new size reaches only the VMs your next pool deploy makes, so until then each OS's card on the Machines page says how many connected VMs were made at another size (for example, `3 VMs at 16 vCPU; new VMs are 8 vCPU after the next pool deploy`), and says nothing more where they all agree. `GET /api/connector/machines` gives those sizes per OS as `made` (`[{ "cores": 16, "machines": 3 }]`).
- **Isolation on a runner:** Every launch on a runner has its own per-launch accounts and folders, inside a VM that serves only one document's launches and is deleted after use. On Linux the launches share the VM's kernel, so a kernel escape from one launch would reach the live tokens of the same document's other launches running there at that moment, and the VM's own secrets: their per-launch GitHub App tokens are for that one repository, and their AI tokens are their requesters' own. The exposure is bounded because the VM serves only that one document, credentials exist only while that document's launches run, and spent VMs are deleted.
- **Caps:** Unset by default—everything that fits starts while room exists, and people take turns when full. Set instance defaults with `POOL_PLANNERS_PER_USER` and `POOL_RUNS_PER_USER` (applying across the pool), or override one user via `PUT /api/pool/caps/<user id>` (`{ "planners": 1, "runs": 2 }`).
- **Updates and removal:** Run `chopin service drain --wait` on a pool machine to finish active work (busy Planners stay until idle) before updating. `POST /api/pool/machines/<id>/revoke` revokes a pool machine, returning unclaimed work to the line or stopping active runs with an error.
- **Scaling:** `GET /api/pool/demand` gives an autoscaler each pool machine's state (including `leased`, `closing` and `spent`), the Azure VM it is (`resourceId`, when it paired by attestation), free room (build slots and Planner memory minus connector-held work), active work, idle time, and the documents that need a new runner and that no spare takes now (`unplaceable`, grouped by what a spare needs, with the count of documents, the oldest wait, and `no-room` or `no-capable-connected`; work waiting for room on its document's open runner isn't counted), the runner sizes (`sizes: { linux, windows }`), and per OS (`counts`: `linux`, `windows`, and `none` for a pool machine that reports no OS, which is logged as a deploy error) its runners, ready spares, spent VMs, VMs paired but not yet connected, and documents waiting for a runner. Every 10 minutes, the server logs each document that has waited longer than that for a runner. `POST /api/pool/machines/<id>/drain` marks a spare or a spent machine draining server-side across restarts (`DELETE` lifts it from a spare made at its OS's current size, which then takes work again; any other stays drained), returning unclaimed work to the line and blocking new admissions; a runner is never drained (`409 machine-leased`, decided under the line's lock, so a drain that races a lease loses), and the scaler drains it once it is spent. `POST /api/pool/machines/<id>/retire` revokes a drained machine only once idle under the line lock (`204`, `409 machine-busy`, or `503` while AI launches or database logins are still ending), and never a document's live runner or one whose spend isn't done yet (`409 machine-leased`); delete a VM only after `204`. Operators or scaler tokens may call these endpoints.

A pool machine holds no GitHub authorization or database login of its own: every launch receives its requester's (see [Guest launches](github-app-identity.md#guest-launches)). A launch on a pool machine gets those (its Planner credential, GitHub App token, MCP token, database login and AI launch) only while the machine is its document's runner, open or closing: a spare, another document's runner and a spent machine get none, and what a spent machine was given stops working. Asked for its database (`POST /api/connector/machine-store`), it gets only the server address, with no login (`{ "url": "postgresql://<host>:<port>/…", "repositoriesOnly": true }`); each launch asks for its own login to its repository's database.

After a Chopin restart, a Planner that a pool machine was running starts nowhere else until that machine reconnects and keeps it, or 2 minutes (`POOL_RECOVERY_MS`) pass and Chopin ends its old Planner credential and repository session-store login. That ensures at most one machine holds a Planner's link or session login after a crash. Because issued GitHub tokens live only in memory, a pre-crash Planner token cannot be revoked after restart, but with no link or session it cannot run a turn, expires within 1 hour, and the connector stops the old Planner on reconnect.

### Agent sessions database for machines

Setting `MACHINE_STORE_URL` (plus `MACHINE_STORE_PASSWORD` or `MACHINE_STORE_PASSWORD_FILE`) gives each paired machine its own isolated PostgreSQL role and database for Atomic sessions (`@bastani/atomic-storage-postgres`). Users do zero extra setup: `chopin pair` and `chopin connect` fetch credentials automatically. If provisioning fails, pairing still succeeds and agents fall back to local session storage until a later connect succeeds.

Isolation rules on that PostgreSQL server:

- **Dedicated role and database:** Named `m_<machine-id-without-dashes>`, owned by the admin role, commented `chopin:machine-store`, with an `atomic` schema owned by the machine role and an `extensions` schema containing `pg_trgm` (when supported).
- **Least privilege:** Each machine role gets only `LOGIN` and `CONNECT` on its own database (no superuser, `CREATEROLE`, `CREATEDB`, role memberships, or access to other databases). Existing roles or databases that do not match this exact template are refused untouched.
- **Cross-database checks:** Chopin revokes `PUBLIC` `CONNECT` on all other databases, verifies both via `has_database_privilege` and live login-rejection tests against `postgres`, `template1`, the admin DB, and every other DB, and rechecks on every cleanup sweep. If another database ever becomes reachable, Chopin disables the login and names that database on **Machines**.
- **Managed PostgreSQL (`MACHINE_STORE_OPEN_DATABASES`):** If your cloud provider leaves system/maintenance databases open to all roles where your admin cannot revoke `PUBLIC`, list them here. Never list databases holding user data or captured SQL statements (`ALTER ROLE` statements carry password verifiers).
- **Secrets and lifecycle:** 32-byte random passwords go to PostgreSQL only as SCRAM-SHA-256 verifiers, store encrypted in `machine_databases` under `SESSION_ENCRYPTION_KEY`, and return only to the machine over HTTPS via `POST /api/connector/machine-store`. Owners rotate passwords via `POST /api/connector/machines/<id>/store/rotate`. Revoking or unpairing disables the role (`NOLOGIN`) and terminates active connections immediately; after `MACHINE_STORE_RETENTION_DAYS`, the database and role drop. Make sure paired machines can reach the `MACHINE_STORE_URL` host with valid TLS.

#### One database per repository, one login per launch

On the same PostgreSQL server, Chopin also maintains one Atomic database per repository so a later Planner or build on any machine can resume earlier sessions for that repository:

- **Repository database (`r_<digest>`):** Created on first use with an `atomic` schema owned by its `NOLOGIN` role (`chopin:repository-store`). No other role can connect.
- **Per-launch login (`r_<digest>_<16 hex>`):** Each Planner, build, investigation, prototype, or spare requests its own temporary role via `POST /api/connector/repository-store` using its launch credential. It connects only to that repository's database and runs as the repository's `NOLOGIN` role (`ALTER ROLE … SET role`) so Atomic can create and upgrade the `atomic` schema under its own locks.
- **Shared tables and backups:** Because each launch acts as the repository's role, a launch can alter or drop that repository's Atomic tables (never another repository's or Chopin's own). Recover damaged repository sessions from your PostgreSQL cluster backups or point-in-time recovery.
- **Keep Atomic versions aligned:** Every launch of a repository shares one `atomic` schema, and Atomic stops an older version from writing to a schema upgraded by a newer one. Keep Atomic at the same version across machines working on the same repository.
- **Renewal and cleanup:** Logins enforce PostgreSQL `VALID UNTIL` (1 hour for runs, 30 minutes for Planners/spares; up to 8 spare logins per machine) and renew while active. They drop immediately on `POST /api/connector/repository-store/end`, Planner removal, or machine revocation; expired or orphaned roles sweep every 5 minutes (with a 10-minute post-restart grace window).
- **Rolling back past `060_repository_logins`:** Run `DELETE FROM chopin_migrations WHERE id = '060_repository_logins'` and `DROP TABLE repository_logins` first. An earlier release neither renews nor drops launch logins. Once active launches stop, drop each role commented `chopin:repository-login` or `chopin:repository-login:ending` in three steps (`DROP ROLE` alone fails while the role still holds privileges or owned objects):
  1. `DROP OWNED BY <role>` in each repository database.
  2. `REVOKE ALL ON DATABASE <repo_db> FROM <role>`.
  3. `DROP ROLE <role>`.

### Writer lease

PostgreSQL holds one renewable `chopin:writer` lease (30-second TTL, renewed every 10 seconds). Only the lease holder serves traffic. If a process loses the lease, it drains and stops while database fencing blocks stale writes. After a crash, wait up to 30 seconds for the old lease to expire before a replacement server takes over.

## Troubleshooting

- **OAuth returns an error page:** Confirm `APP_ORIGIN`, the GitHub App callback URL, and the browser URL match verbatim (no trailing slash or hostname mismatch).
- **No repositories appear:** Confirm the GitHub App is installed on the target repositories, the user has access, and an organization owner approved any updated permissions.
- **Sign-in says "GitHub organization membership is temporarily unavailable":** Confirm the App has **Organization permissions > Members: Read-only**, is installed on every organization in `GITHUB_ALLOWED_ORGANIZATIONS` and every organization a team in `GITHUB_ALLOWED_TEAMS` belongs to, and has no pending owner approval. Check the startup log's admission counts. See [Organization admission](authentication.md#organization-admission).
- **Second process refuses to start:** Another process holds `chopin:writer`. Never run two active writers on one database; use `HANDOVER=wait` only for overlapping deploys.
- **Startup fails with unknown-harness or auth-mode error:** Check `HARNESS` and `HARNESS_AUTH` (`auto` is allowed only on loopback `SERVER_HOST`). See [Choose and trust a harness](#choose-and-trust-a-harness).
- **UI returns 404 while API works:** `apps/web/dist` was not built (`bun run build`) or `CLIENT_DIR` points to the wrong folder.
- **First Planner or research call fails:** Check the user's Copilot seat (or `HARNESS_AUTH` credentials), `MODEL`, App permissions, repository write access, and server logs.
- **Public web research fails before searching:** `/research` calls `web_search` on GitHub's Copilot MCP endpoint (`https://api.githubcopilot.com/mcp/`) using the user's GitHub App token (`ghu_`). Check the research card and server log for one of three codes:
  - `web-search-credential-rejected` (HTTP 401/403 during connect/tools)
  - `web-search-not-offered` (endpoint connected but omitted `web_search`)
  - `web-search-unavailable` (network, 5xx, or JSON-RPC failure)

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
- [Isolated agent sessions](sessions/README.md)
- [exe.dev development](exe-dev.md)
