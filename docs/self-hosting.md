# Self-hosting

Chopin runs as one Bun application, one PostgreSQL 17 database, one public HTTPS origin, and one GitHub App.

## Support boundaries

- **GitHub.com only:** GitHub Enterprise Server is not supported.
- **Root origin only:** Serve Chopin at the root of one domain (`https://chopin.example`), never under a subpath. HTTPS is required everywhere except loopback (`127.0.0.1` / `localhost`).
- **Single port:** Web UI, HTTP API, MCP (`/mcp`), and WebSockets (`/ws`, `/ws/sidebar`, `/api/v1/agent`) share one origin and internal port (`8787`).
- **Single active writer:** Only one server process writes to PostgreSQL at a time. Overlap two slots with `HANDOVER=wait` for zero-downtime deploys (see [Deploys nobody can see](zero-downtime-deploys.md)).
- **PostgreSQL 17:** Migrations are forward-only with checksum verification (`chopin_migrations`).
- **Restart behavior:** Documents, Chat, Decisions, background jobs, research, child documents, active builds, and hosted logins survive restarts. Remote Planner links reconnect inside `HANDOVER_PLANNER_WINDOW_MS`.

## Choose the access policy first

Every browser user signs in with GitHub. Always restrict admission on internet-facing deployments.

Three additive, case-insensitive environment variables control admission (leaving all three empty admits any GitHub user):

- **`GITHUB_ALLOWED_USERS`:** Comma-separated GitHub logins, checked first.
- **`GITHUB_ALLOWED_ORGANIZATIONS`:** Comma-separated organizations whose active members are admitted. Requires **Organization permissions > Members: Read-only** accepted on each organization.
- **`GITHUB_ALLOWED_TEAMS`:** Comma-separated teams as `org/team-slug`. Requires `GITHUB_APP_ID`, the App private key, and **Members: Read-only** on each team's organization; each entry binds to its team by ID (see [Team admission](authentication.md#team-admission)).

Admission does not grant repository access: browser users still need the App installed on the repository and a GitHub role (`pull` to read, `push`/`admin` to edit); `/mcp` callers reach repositories with their own GitHub role, read through their Chopin sign-in or, from older clients, their GitHub bearer token (even with `AGENT=off`; see [Connect a coding agent over MCP](local-agent-mcp.md)).

## Choose and trust a harness

`HARNESS` selects where the Planner runs. Unknown names fail startup.

| `HARNESS`     | Where the Planner runs                                                 | Trust boundary                                                                                                  |
| ------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `copilot-sdk` | Inside the Chopin server through `@github/copilot-sdk` (default)       | Isolated: read-only GitHub/repo tools and doc edits; no shell or host files                                     |
| `remote`      | On the hosted runner pool (or an external client over `/api/v1/agent`) | Runs in isolated pool VMs; Chopin keeps docs, Decisions, and AI proxy keys                                      |
| `atomic`      | Inside the Chopin server through Atomic `0.11.0-alpha.2` headless SDK  | **No OS sandbox:** reads host files and loads extensions/MCP as the server user (`bash`/`edit`/`write` blocked) |

### `copilot-sdk` (default)

Each turn runs on the GitHub App token and Copilot seat of the person who caused it (see [Whose account each model call runs on](hosted-agent.md#whose-account-each-model-call-runs-on)). The Copilot CLI child inherits only proxy variables (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`) and custom CA variables (`NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`).

### The remote Planner

`HARNESS=remote` runs Planners on the hosted runner pool over `/api/v1/agent` (see [Hosted runner pool](chopin-cli.md) and [Agent connection](agent-connection.md)):

- Requires no `MODEL` (if set, passed as a hint) and refuses `HARNESS_AUTH`.
- Uses the AI accounts users connect on `/ai-accounts` through Chopin's credential proxy.
- Clean detaches keep ownership for `PLANNER_ATTACH_GRACE_MS` (2 minutes); unexpected drops with open questions hold indefinitely for `resumable-sessions` clients.
- Server pings every `AGENT_CONNECTION_PING_MS` (15 s), drops silent links after `AGENT_CONNECTION_TIMEOUT_MS` (2 min), and caps total silence at `AGENT_CONNECTION_MAX_SILENCE_MS` (15 min).

### `atomic`

> [!WARNING]
> **`HARNESS=atomic` runs every Planner session as the server process's user with no OS sandbox.** Direct writing tools (`bash`, `edit`, `write`, `kill`, `subagent`, `todo`, `intercom`) stay blocked, but local file reads, `HARNESS_EXTENSIONS`, `ATOMIC_CODING_AGENT_DIR`, operator MCP servers, and verified checkout `.atomic/settings.json` packages run with the server user's authority. Use `copilot-sdk` or `remote` for isolation.

- Requires `HARNESS_AUTH=auto` (loopback `127.0.0.1` only; reads host Atomic login and env keys) or `HARNESS_AUTH=ai-gateway` (any bind; uses `AI_GATEWAY_API_KEY`).
- Requires exact `MODEL` (`provider/model` in Atomic's catalog).
- Uses a verified `checkout` from MCP [`invoke_planner`](mcp-tools.md#hand-an-instruction-to-the-planner) or a private `$XDG_STATE_HOME/chopin/planner/<doc-id>` folder (mount `/var/lib/chopin` in Docker). Sessions do not persist across restarts; provider 429s share one cooldown up to 60 s.

## Register the GitHub App

Create one GitHub App per deployment using your exact `APP_ORIGIN`:

```text
Homepage URL: <APP_ORIGIN>
Callback URL: <APP_ORIGIN>/auth/github/callback
Setup URL:    <APP_ORIGIN>/auth/github/setup
```

1. Enable **Expire user authorization tokens**; disable **OAuth during installation** and **Device flow** (unless running `AUTH_MODE=local`). Disable **webhooks**, or enable them with `GITHUB_APP_WEBHOOK_SECRET` so someone revoking the App is signed out at once (see [End sign-ins when someone revokes the App](authentication.md#end-sign-ins-when-someone-revokes-the-app)).
2. Allow installation on **Any account** and grant these repository permissions (explained in [Authentication](authentication.md#repository-permissions)):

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

If using `GITHUB_ALLOWED_ORGANIZATIONS` or `GITHUB_ALLOWED_TEAMS`, also grant this organization permission and have an owner accept it on each organization (see [Organization admission](authentication.md#organization-admission)):

```text
Members:         Read-only
```

3. For pool runners to push branches and open PRs as `<app>[bot]`, configure `GITHUB_APP_ID` and the private key following [GitHub App identity](github-app-identity.md).

## Runtime configuration

Store secrets in a secret manager or a mode-`0600` env file outside Git. Generate `SESSION_ENCRYPTION_KEY` with `openssl rand -hex 32`.

| Variable                                                                                                      | Default                                              | What it controls                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STORAGE_DRIVER`                                                                                              | `postgres`                                           | Only `postgres` is accepted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `DATABASE_URL`                                                                                                | required                                             | `postgres://` or `postgresql://` connection string (never logged). See [below](#database-connection-names) for an `application_name` in it.                                                                                                                                                                                                                                                                                                                                                                   |
| `APP_ORIGIN`                                                                                                  | required                                             | Exact public origin with no path or trailing slash.                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `PREVIOUS_ORIGINS`                                                                                            | empty                                                | Comma-separated old origins during domain migration ([Move to a new origin](#move-to-a-new-origin)).                                                                                                                                                                                                                                                                                                                                                                                                          |
| `GITHUB_APP_SLUG`                                                                                             | required                                             | Lowercase GitHub App URL slug.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `GITHUB_APP_CLIENT_ID`                                                                                        | required                                             | GitHub App OAuth Client ID (not numeric App ID).                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `GITHUB_APP_CLIENT_SECRET`                                                                                    | required (hosted)                                    | OAuth Client Secret (unused under `AUTH_MODE=local`).                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `GITHUB_APP_ID`                                                                                               | empty                                                | Numeric App ID for pool runner tokens and team binding ([GitHub App identity](github-app-identity.md)).                                                                                                                                                                                                                                                                                                                                                                                                       |
| `GITHUB_APP_KEY_VAULT_KEY`                                                                                    | empty                                                | Key Vault key the server signs App tokens with and never reads ([Key Vault](github-app-identity.md#keep-the-key-in-azure-key-vault)).                                                                                                                                                                                                                                                                                                                                                                         |
| `AZURE_CLIENT_ID`                                                                                             | empty                                                | Client ID of the managed identity used for Key Vault, where the host has more than one.                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `GITHUB_APP_PRIVATE_KEY_FILE` / `GITHUB_APP_PRIVATE_KEY`                                                      | empty                                                | Mode-`0600` `.pem` path or inline PEM with `\n`. Set only one of these and `GITHUB_APP_KEY_VAULT_KEY`.                                                                                                                                                                                                                                                                                                                                                                                                        |
| `GITHUB_APP_WORKFLOW_REPOSITORIES`                                                                            | empty                                                | Comma-separated `owner/repo` list whose builds may change `.github/workflows`; none by default ([Workflow edits](github-app-identity.md#workflow-edits)).                                                                                                                                                                                                                                                                                                                                                     |
| `GITHUB_APP_WEBHOOK_SECRET`                                                                                   | empty                                                | Hosted only: App webhook secret; signs out someone who revokes the App ([End sign-ins](authentication.md#end-sign-ins-when-someone-revokes-the-app)).                                                                                                                                                                                                                                                                                                                                                         |
| `GITHUB_BEARER`                                                                                               | `allow`                                              | `deny` refuses a person's GitHub token as the bearer at `/mcp` and at `/api/v1/agent`, so only apps and clients signed in to Chopin reach them ([MCP clients](authentication.md#mcp-clients-and-oauth), [the agent link](authentication.md#the-agent-link-and-the-device-grant)).                                                                                                                                                                                                                             |
| `GITHUB_TOOLS`                                                                                                | `off`                                                | `on` gives launches the `/mcp` pull request tools, as the App; needs `GITHUB_APP_ID` and the App's key ([Pull request tools](github-app-identity.md#pull-request-tools)).                                                                                                                                                                                                                                                                                                                                     |
| `GIT_RELAY`                                                                                                   | `on`                                                 | `off` stops `GET /api/connector/version` advertising `gitRelay`, and `gitPush` and `githubTools` with it. Each machine's next launch then pushes and fetches as before the relay, with the launch's own GitHub token, and needs no new image. Set it and restart Chopin to take the relay out of use if launches can't push or fetch through it ([Declarations before spawn](hosted-endpoints-design.md#declarations-before-spawn)). An empty value counts as unset; any other value stops Chopin at startup. |
| `GITHUB_ALLOWED_USERS` / `_ORGANIZATIONS` / `_TEAMS`                                                          | empty                                                | Comma-separated admission lists ([Instance admission](authentication.md#instance-admission)).                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `SESSION_ENCRYPTION_KEY`                                                                                      | required                                             | 64 hex characters encrypting sessions, AI keys, and store passwords. Keep stable across deploys.                                                                                                                                                                                                                                                                                                                                                                                                              |
| `CREDENTIAL_KEY_VAULT_KEY`                                                                                    | empty                                                | Key Vault key that stored credentials may be sealed under; credentials sealed under it open only while it is set ([Seal stored credentials under a Key Vault key](#seal-stored-credentials-under-a-key-vault-key)).                                                                                                                                                                                                                                                                                           |
| `CREDENTIAL_SEAL`                                                                                             | `local`                                              | `key-vault` seals new and updated credentials under `CREDENTIAL_KEY_VAULT_KEY`; `local` seals them with `SESSION_ENCRYPTION_KEY` and still opens those sealed under the key.                                                                                                                                                                                                                                                                                                                                  |
| `AUTH_MODE`                                                                                                   | `hosted`                                             | `hosted` or `local` (loopback device-flow sign-in).                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `DEMO_PERSONAS`                                                                                               | `off`                                                | `on` with `AUTH_MODE=local` on loopback enables demo collaborators Lily and Felix.                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `CHOPIN_LOCAL_CREDENTIALS_DIR`                                                                                | OS default                                           | Local mode plaintext-fallback credential folder (must lie outside repo/cwd).                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `SERVER_HOST` / `PORT`                                                                                        | `127.0.0.1` / `8787`                                 | Bind address (Docker sets `0.0.0.0`) and HTTP/WS port.                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `CLIENT_DIR` / `DEV_CLIENT`                                                                                   | `apps/web/dist` / unset                              | Built frontend path, or Vite dev origin when developing.                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `AGENT` / `BACKGROUND_JOBS` / `WEB_RESEARCH`                                                                  | `on` / `on` / `on`                                   | Set `off` to disable Planner+jobs, background jobs, or `/research` web searches.                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `HARNESS` / `HARNESS_AUTH` / `HARNESS_EXTENSIONS`                                                             | `copilot-sdk` / unset / unset                        | Planner backend (`copilot-sdk`, `remote`, `atomic`), auth mode, and `atomic` extension paths.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `MODEL` / `HISTORY_MODEL`                                                                                     | `gpt-6.1-sol` / `MODEL`                              | Default Planner model and History summary model (required `provider/model` under `atomic`).                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `AI_GATEWAY_API_KEY`                                                                                          | unset                                                | Required when `HARNESS=atomic` and `HARNESS_AUTH=ai-gateway`.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `COPILOT_CLI_PATH`                                                                                            | automatic                                            | Custom Copilot CLI path (`copilot-sdk` only).                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `CONVERSATION_PLAN`                                                                                           | `off`                                                | Set `on` to enable Chat-derived Decision cards and research offers.                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `DECISIONS_MODEL` / `DECISIONS_TIMEOUT_MS`                                                                    | auto from key / `30000`                              | Helper classifier (`provider/id`) and timeout (100–60,000 ms).                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `CONVERSATION_INITIATIVE_MODEL` / `_SILENCE_MS`                                                               | `DECISIONS_MODEL` / `15000`                          | Group Chat turn-taking classifier and quiet wait (1,000–60,000 ms).                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `OPENAI_API_KEY` / `JEV_API_KEY` / `TYPESAFE_API_KEY`                                                         | unset                                                | Server-only API keys for the helper classifier and optional dictation.                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `TRANSCRIPTION_MODEL` / `TRANSCRIPTION_MAX_BYTES`                                                             | `off` / `5242880`                                    | `off` (browser on-device only) or `openai/<model>` (up to 25 MiB).                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `CHAT_ATTACHMENT_MAX_BYTES` / `_COUNT` / `_TOTAL_BYTES`                                                       | `1048576` / `5` / `4194304`                          | Chat file limits (capped at 1 MiB total under `HARNESS=remote`).                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `MAX_STORED_IMAGE_BYTES`                                                                                      | `10485760`                                           | Max decoded tool image size (1–256 MiB); larger images resize down.                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `RESEARCH_EVIDENCE_TIMEOUT_MS`                                                                                | `600000`                                             | Timeout per public research evidence attempt (2–30 min).                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `PLANNER_ATTACH_GRACE_MS`                                                                                     | `120000`                                             | `remote`: ownership grace after clean detach (0–3,600,000 ms).                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `AGENT_CONNECTION_PING_MS` / `_TIMEOUT_MS` / `_MAX_SILENCE_MS`                                                | `15000` / `120000` / `900000`                        | `remote` WebSocket liveness intervals.                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `CONNECTOR_VERSION`                                                                                           | bundled CLI version                                  | Recommended `chopin` version returned by `/api/connector/version`.                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `CHOPIN_BUILD_RESUME_MS`                                                                                      | `600000`                                             | Time a running build waits for its VM to reconnect (1,000–3,600,000 ms).                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `CHOPIN_OPERATORS` / `POOL_DEFAULT_NEEDS`                                                                     | unset / `os:linux`                                   | Pool operators and default capability needs (see [Hosted runner pool](chopin-cli.md#server-configuration-and-pool-api)).                                                                                                                                                                                                                                                                                                                                                                                      |
| `POOL_PLANNERS_PER_USER` / `POOL_RUNS_PER_USER`                                                               | unset                                                | Optional per-user concurrent pool caps (1–100).                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `POOL_RUNNER_RELEASE_MINUTES`                                                                                 | unset                                                | Idle minutes (5–120) before Chopin releases any pool runner with its Planner saved. Unset: Linux 5 and Windows 30 with `SNAPSHOT_IMAGES` on, or 30 for every OS with it off.                                                                                                                                                                                                                                                                                                                                  |
| `POOL_CONNECTIONS_MAX`                                                                                        | `4096`                                               | Most live pool connections one server process takes at once (32–100,000); each pool VM holds at most 4.                                                                                                                                                                                                                                                                                                                                                                                                       |
| `CHOPIN_POOL_ATTESTATION_TENANT` / `_AUDIENCE` / `_RESOURCES` / `_PRINCIPALS` / `_IDENTITIES`                 | unset                                                | Azure VM managed-identity pool pairing config (set all five or none).                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `CHOPIN_POOL_ATTESTATION_WINDOWS_RESOURCES`                                                                   | unset                                                | Trusted Windows Flexible scale-set ARM IDs within the allowed scope. See [Pool image pairing](pool-image-pairing.md).                                                                                                                                                                                                                                                                                                                                                                                         |
| `SNAPSHOT_IMAGES` / `POOL_SIGNING_KEY_FILE` / `POOL_SIGNING_KEY`                                              | `off` / unset / unset                                | Opt-in Azure pairing for snapshot images. Ed25519 key, server only: a `0600` `.pem` path or inline PEM, not both. See [Pair Azure pool machines](pool-image-pairing.md).                                                                                                                                                                                                                                                                                                                                      |
| `SNAPSHOT_KEY_VAULT_KEY`                                                                                      | unset                                                | Setting it turns snapshot encryption on, with this Key Vault RSA key wrapping data keys: its ID without a version, such as `https://VAULT.vault.azure.net/keys/chopin-snapshot-keys`. Not with `SNAPSHOT_KEY_FILE`.                                                                                                                                                                                                                                                                                           |
| `SNAPSHOT_KEY_FILE`                                                                                           | unset                                                | Setting it turns snapshot encryption on, with the 32-byte secret in this file wrapping data keys, such as `/etc/chopin/snapshot-keys/key`. See [Encrypt Planners' saved files](#encrypt-planners-saved-files).                                                                                                                                                                                                                                                                                                |
| `SNAPSHOT_PREVIOUS_KEY_FILE`                                                                                  | unset                                                | While you rotate `SNAPSHOT_KEY_FILE`: the old secret's file, such as `/etc/chopin/snapshot-keys/key.previous`, so keys wrapped under it still open and move under the new one. Only with `SNAPSHOT_KEY_FILE`.                                                                                                                                                                                                                                                                                                 |
| `SNAPSHOT_STORE_URL` / `SNAPSHOT_STORE_CLIENT_ID`                                                             | unset                                                | Azure Blob container where pool Planners save their files (see [Planner snapshot store](#planner-snapshot-store-snapshot_store_url)).                                                                                                                                                                                                                                                                                                                                                                         |
| `MACHINE_STORE_URL` / `_PASSWORD_FILE` / `_PASSWORD` / `_RETENTION_DAYS` / `_OPEN_DATABASES`                  | unset                                                | PostgreSQL 16+ server for per-repository Atomic session databases; see [Repository sessions database](#repository-sessions-database-machine_store_url).                                                                                                                                                                                                                                                                                                                                                       |
| `HANDOVER` / `HANDOVER_TURN_WAIT_MS` / `_UNREADY_MS` / `_REQUEST_WAIT_MS` / `_PLANNER_WINDOW_MS` / `_HOLD_MS` | unset / `10000` / `300` / `1000` / `10000` / `20000` | Zero-downtime overlapping restart settings ([Deploys nobody can see](zero-downtime-deploys.md)).                                                                                                                                                                                                                                                                                                                                                                                                              |
| `GIT_PROXY_SECRET`                                                                                            | unset                                                | Setting it serves the git proxy's internal routes: a secret of at least 32 characters that the proxy is given too ([The git proxy](git-proxy.md)).                                                                                                                                                                                                                                                                                                                                                            |
| `GIT_PROXY_PUSH`                                                                                              | `off`                                                | `on` advertises `gitPush: true` on `GET /api/connector/version` (unless `GIT_RELAY=off`), switching declaring launch relays to push through the git proxy; needs `GIT_PROXY_SECRET` and the App's key. Set `on` only after the push-capable proxy is deployed and serving, and set `off` before rolling the proxy back ([The git proxy](git-proxy.md#run-the-proxy)).                                                                                                                                         |

Chopin refuses to start while a replaced setting is still set, and names what replaces it. `MCP_GITHUB_BEARER` and `AGENT_GITHUB_BEARER` are replaced by `GITHUB_BEARER`, which decides for both endpoints, so choose `allow` or `deny` and remove the old names. `GIT_PROXY` is removed: `GIT_PROXY_SECRET` alone turns the git proxy on, so remove `GIT_PROXY`, and unset `GIT_PROXY_SECRET` to keep the proxy off. That includes a secret set ahead of turning the proxy on: once you upgrade, a set secret serves the proxy's routes to whoever holds it. An empty value counts as unset.

### Database connection names

Chopin names its database connections "chopin fence-v1" followed by its process's id. An `application_name` in `DATABASE_URL` follows that name on the connections of its pool and its startup check, cut to PostgreSQL's 63 bytes, so match it in `pg_stat_activity` as a suffix. The connection that holds the storage lease doesn't carry the configured name, so a filter on that suffix doesn't find every connection Chopin opens.

### Decisions

Group Chat pacing, reply checks, and `CONVERSATION_PLAN` share one classifier (`DECISIONS_MODEL`):

| `DECISIONS_MODEL`                           | Required env variable(s)                         |
| ------------------------------------------- | ------------------------------------------------ |
| `openai-decisions/gpt-6-luna`               | `OPENAI_API_KEY`                                 |
| `typesafe/jev-latest`                       | `JEV_API_KEY` or `TYPESAFE_API_KEY`              |
| `cloudflare-workers-ai/@cf/cloudflare/clef` | `CLOUDFLARE_API_KEY` and `CLOUDFLARE_ACCOUNT_ID` |

When `DECISIONS_MODEL` is unset, Chopin picks `typesafe/jev-latest` if `JEV_API_KEY`/`TYPESAFE_API_KEY` is set, else `openai-decisions/gpt-6-luna` if `OPENAI_API_KEY` is set. [Automatic participation](chat.md#automatic-participation) runs whenever `AGENT=on`. Document writes validate strictly against the MDX dialect with no server-side visual gate.

## Deploy the Docker image

The `Dockerfile` builds frontend and server into one container running as user `bun` (UID `1000`) and runs pending migrations on startup. On an upgrade, the build copies the previous JS/CSS chunks from the image the `chopin` container runs, so open browser tabs keep loading them (up to 2 prior builds or 30 days). Pass that image as `PREVIOUS_IMAGE` by a tag, such as `chopin:previous`: BuildKit doesn't take an image ID there. On a first deploy, pass `no-previous`, or leave `PREVIOUS_IMAGE` out; an empty value fails the build.

To build the image, run these commands from the repository root. They work for a first deploy and for an upgrade:

```bash
previous=no-previous
if running=$(docker container inspect --format '{{.Image}}' chopin 2>/dev/null); then
  docker tag "$running" chopin:previous
  previous=chopin:previous
fi
docker build --build-arg PREVIOUS_IMAGE="$previous" --tag chopin:next .
```

To start it, replacing the running `chopin` container on an upgrade, run:

```bash
if docker container inspect chopin >/dev/null 2>&1; then
  docker stop --timeout 60 chopin && docker rm chopin
fi && docker run --detach --name chopin --restart unless-stopped \
  --env-file /etc/chopin/chopin.env --publish 127.0.0.1:8787:8787 chopin:next
```

The stop gives the old container up to 60 seconds to finish its work. If stopping or removing it fails, the new container doesn't start: fix what the error says, then run the commands again. For an upgrade with no gap between the two containers, see [Zero-downtime deploys](zero-downtime-deploys.md).

To confirm that the new container serves, run this, which waits up to two minutes for it to start:

```bash
ready=
for attempt in $(seq 30); do
  if curl -fsS --max-time 2 http://127.0.0.1:8787/api/health/ready; then ready=yes; break; fi
  sleep 2
done
[ -n "$ready" ] || { echo "Chopin isn't ready: read docker logs chopin" >&2; false; }
```

It prints `ready` when Chopin takes requests. If Chopin doesn't start in time, it says so and fails; read the container's log with `docker logs chopin`.

Configure your reverse proxy (Caddy/Nginx) to terminate TLS at `APP_ORIGIN` (root `/`), forward `Host`, `Origin`, `Authorization`, `Sec-WebSocket-Protocol`, and `Sec-WebSocket-Extensions`, proxy WebSockets on `/ws`, `/ws/sidebar`, and `/api/v1/agent`, and preserve Chopin's `x-chopin-refusal: 1` header.

While no Chopin process is ready, the proxy answers for it. This happens, for example, when the server stops at its writer lease's deadline during a database outage, before another one is ready. Have it answer `503` with `Retry-After`. On `/oauth/token` and `/oauth/revoke`, have it answer the JSON error `temporarily_unavailable`, as Chopin's own `503` does. On `/mcp`, have it answer a JSON-RPC error, as Chopin's standby does, so an MCP client shows why its call failed. Answer this way only when the proxy sent the request to no server. A `502` or `504` from the proxy can come after Chopin read the request, so don't answer it as one to send again. Any status Chopin itself sends should pass through unchanged. The reference Caddy configuration, [`deploy/overlap/Caddyfile`](../deploy/overlap/Caddyfile), does this (see [Deploys nobody can see](zero-downtime-deploys.md#reverse-proxy-requirements)). It holds each request for up to 5 seconds (`lb_try_duration`) while it waits for a ready server, so while none answers, a client waits about 5 seconds per call before it gets the `503`. Caddy configured like the reference but without its `handle_errors` block answers that gap with an empty `503` and no `Retry-After`, so MCP and OAuth clients get nothing that tells them to send the request again. Route only to servers that answer `200` from `/api/health/ready`: a proxy without that check may send requests to a server that is listening but not ready.

`compose.yaml` and `compose.local.yaml` are for local dev and Coolify, not hardened production stacks.

### Deploy from source

```bash
bun install --frozen-lockfile
bun run build
bun run migrate
BUN_CONFIG_DNS_TIME_TO_LIVE_SECONDS=5 exec bun apps/server/src/main.ts
```

`bun run migrate` reads only `STORAGE_DRIVER` and `DATABASE_URL`. Run under a supervisor that restarts on all exits (including exit `0`, used on lease-loss shutdowns). For `AUTH_MODE=local` evaluation on loopback (`127.0.0.1`), run from source rather than Docker (see [Local device-flow sign-in](authentication.md#local-device-flow-sign-in)).

### Health endpoints and smoke test

- `GET /api/health/live`: `200 live` (or `200 standby` with `HANDOVER=wait`). In-memory only.
- `GET /api/health/ready`: `200 ready` when it holds the writer lease with startup complete and built UI present; else `503`. Route traffic only to ready slots.
- `GET /api/health/credentials`: `200` with `{"heldForKeyVault":{"count":0,"oldestSeconds":0}}`, unauthenticated and never cached. `count` is how many renewed tokens the process that answers holds in memory only, because a credential retirement refused their store while Key Vault didn't answer, and `oldestSeconds` is how long the oldest has waited. A process holds at most 32, and asks for no renewal it might have to hold past that. Through the proxy it is the ready slot that answers; a standby answers zeros. A process that hands over tries each once more, then revokes at GitHub each renewed sign-in token it still can't store and removes its record ([Deploys nobody can see](zero-downtime-deploys.md#handover-lifecycle)). A renewed AI sign-in it still holds then is lost, as is every renewal a process holds when it crashes; their records show only in the retirement's census, which is what a retirement waits on, and this route explains why. Check it with `curl -s https://chopin.example.com/api/health/credentials`.

After deploy: check startup admission logs, sign in, install the App on a test repo, test two-tab live editing, send `@chopin`, run `/research`, and optionally test `list_documents` over `/mcp`.

## Operations

### Pool machines

Set `CHOPIN_OPERATORS` (and `CHOPIN_POOL_ATTESTATION_*` for Azure VMs) so server-owned Linux and Windows pool VMs run remote Planners, investigations, and builds. Operators adjust runner sizes (default 8 vCPU / 32 GB RAM) on the **Runners** page (`/runners`). See [Hosted runner pool and `chopin` CLI](chopin-cli.md) for the complete `/api/pool/*` API, runner lifecycle, VM image preparation, and troubleshooting, and [Isolated agent sessions](sessions/README.md) for Linux MXC and Windows isolation setup.

### Rotate Azure IMDS certificate pins

Chopin verifies pool image pairing against the Microsoft issuer and root pins in `apps/server/src/experiments/pool-imds.ts`. It doesn't use the operating system's CA list for this check. If pairing returns `attestation-issuer-unpinned`, update the bundle before you retry:

1. Match the issuer in the server log to [Azure Certificate Authority details](https://learn.microsoft.com/en-us/azure/security/fundamentals/azure-ca-details).
2. Download the issuing certificate from Microsoft's certificate repository and verify its published identity and chain.
3. Add its PEM certificate to `apps/server/src/experiments/pool-imds-chain.pem` and its SHA-256 fingerprint to the matching position in `pool-imds.ts`. If Microsoft changes the root, update `pool-imds-roots.pem` and its fingerprint list too.
4. Run `bun test apps/server/src/experiments/pool-imds.test.ts` before you deploy the updated server.
5. Run `bun run verify:imds-pins` to compare the pins with Microsoft's current inventory.

The **verify Azure IMDS certificate pins** workflow runs this comparison weekly, one run at a time. A failed run opens one issue titled _Weekly Azure IMDS certificate pin check failed_, or comments on it while it stays open. The issue names up to 10 added, removed, or replaced certificates when Microsoft's inventory differs from the pins, and says how many more there are. It says nothing is known to differ when the inventory couldn't be read or parsed. Check the run and confirm the difference before you change a pin. Only the reporting job can write issues, and it runs no repository code. The workflow doesn't change the pins or deploy the server.

### Git proxy

The git proxy is an optional separate process that serves pool launches' git fetches, pushes, and read-only Git LFS downloads at `/git/<owner>/<repo>`, so a launch reaches its repository without a GitHub write credential on the VM. To roll out pushes safely, deploy and start the push-capable proxy first, then set `GIT_PROXY_PUSH=on` on Chopin's server and restart it; to roll back, set `GIT_PROXY_PUSH=off` (or `GIT_RELAY=off`) and restart the server before rolling back the proxy. See [The git proxy](git-proxy.md).

### Repository sessions database (`MACHINE_STORE_URL`)

Setting `MACHINE_STORE_URL` (passwordless `postgresql://` admin URL on PostgreSQL 16+) plus `MACHINE_STORE_PASSWORD` or `MACHINE_STORE_PASSWORD_FILE` maintains one isolated Atomic database per repository (`r_<digest>`, `NOLOGIN` owner `chopin:repository-store`) so Planners and builds across pool VMs resume earlier repository sessions. Use the same repository server and administrative database for both deployment slots.

- Each launch requests a temporary per-launch role (`r_<digest>_<16 hex>`, `POST /api/connector/repository-store`, `VALID UNTIL` 1 h for runs and 30 min for Planners, renewed while active) that connects only to its repository database (`ALTER ROLE … SET role`).
- Chopin revokes `PUBLIC` `CONNECT` on other databases and verifies isolation before returning a new or reopened login. If a previous server stopped before completing the check, the next request runs it again. List cloud-managed system databases that cannot revoke `PUBLIC` in `MACHINE_STORE_OPEN_DATABASES` (never list user-data or SQL-capture databases).
- Keep Atomic versions aligned across pool VM images sharing a repository database. Recover damaged repository sessions from PostgreSQL backups.
- When Chopin withdraws a Planner or the role's deadline passes, it disables the login and closes its sessions. If the Planner returns while Chopin still has its login record, it uses the same role and password. Delayed cleanup cannot disable the role after a newer revision has reopened it.
- When a run moves to another VM, that VM's first request gets a new login, and the VM the run left loses its own. Chopin checks that the run is still on the asking VM before and after it makes, renews, or ends a login. A request the old VM sent before the move, and that Chopin serves after it, is refused: it neither renews the old VM's login nor ends the new VM's. If the last check before Chopin hands out a login fails or can't finish, or the run ends on that server while the check runs, Chopin hands out nothing and ends that login, unless a later request has renewed it since. When a run ends, as a build stops or an investigation finishes, Chopin ends its login too, after any request for it that is under way. A run started again under the same ID, as a retried investigation is, gets a new login, and the earlier attempt's login ends. The earlier attempt's run credential gets nothing of the new attempt's, and the earlier attempt's end, however late it comes, leaves the new attempt's login alone.
- A permanent end, such as `POST /api/connector/repository-store/end` or VM revocation, removes the role's access. Chopin temporarily reserves its name with a `NOLOGIN` role that has no password, memberships, or grants. This blocks delayed requests from bringing the login back. The sweep removes that reservation after the last issued deadline passes on the repository server.
- A pool VM itself gets no login: `POST /api/connector/machine-store` names only the server's host and port, with the placeholder user and database `pool-store-bridge`, which nothing logs in as or to (chopin 0.0.67 needs them). `MACHINE_STORE_URL` can't name `pool-store-bridge` as its role or database.

#### Downgrade with an independent repository database

Older Chopin builds look for a `chopin:repository-login` comment on live roles. These builds refuse to renew roles with a revision suffix, such as `chopin:repository-login:live:12`. The launch can't open new connections after its login deadline passes.

1. Stop every newer Chopin server that uses the repository database.
2. Connect to the repository PostgreSQL server as its administrator, not to Chopin's primary database.
3. List the roles with revisioned comments:

   ```sql
   SELECT rolname, rolcanlogin, rolvaliduntil,
          shobj_description(oid, 'pg_authid') AS comment
   FROM pg_roles
   WHERE shobj_description(oid, 'pg_authid') LIKE 'chopin:repository-login:%'
   ORDER BY rolname;
   ```

4. Restore the legacy comment for each `live` or `suspended` role you intend to keep. Replace `ROLE_NAME` with the role name from the list. This command changes neither the password nor whether the role can sign in:

   ```sql
   COMMENT ON ROLE "ROLE_NAME" IS 'chopin:repository-login';
   ```

5. Leave all other roles unchanged. Don't restore a live comment on a role marked `checking`, `ending`, or `retired`. Remove a retired role only after its `rolvaliduntil` deadline passes on the repository server.
6. Rerun the list to verify that the roles you changed no longer appear.
7. Start the older Chopin server.
8. Open a Planner that uses the repository database to verify that it can load its earlier sessions.

### Planner snapshot store (`SNAPSHOT_STORE_URL`)

This section is for operators who run Chopin and its pool machines on Azure VMs. It shows how to set up an Azure Blob Storage container where Chopin saves pool Planners' files, so a Planner's next turn on another VM finds them where they were, and how to check it from a pool machine. To set up the pool machines themselves, see [Pool machines](#pool-machines).

Snapshots are off until you set `SNAPSHOT_STORE_URL`. A value Chopin can't use also leaves them off: Chopin logs one line that names the part to change, and starts as usual.

Snapshot images are off by default, including after an upgrade. To enable them, use a Linux pool image with the host snapshot engine, XFS data disk, and image helper. Configure `SNAPSHOT_STORE_URL` and set `SNAPSHOT_IMAGES=on`. See [Pair Azure pool machines](pool-image-pairing.md) for the signing key and pool settings. If the store is missing, invalid, unreachable, or unauthorized, Chopin doesn't take a snapshot or write one to a local fallback. Windows pool machines don't use snapshot images.

#### Before you begin

You need the following:

- Chopin running on an Azure VM with a managed identity. Chopin signs in to Azure Storage as that identity and never uses an account key.
- The Azure CLI (`az`), signed in as someone who can create storage accounts and role assignments in the resource group, such as its Owner.
- The names of the virtual network, Chopin's subnet, and the pool machines' subnet.
- `curl` and `jq` on one pool machine, for the check at the end.

#### Set up the snapshot store

1. Set the names that the later steps use:

   ```bash
   RESOURCE_GROUP="RESOURCE_GROUP_NAME"
   LOCATION="AZURE_REGION"
   VNET="VNET_NAME"
   ACCOUNT="STORAGE_ACCOUNT_NAME"
   CONTAINER="planner-snapshots"
   ```

   Replace the following:

   - `RESOURCE_GROUP_NAME`: the resource group for the storage account, such as Chopin's.
   - `AZURE_REGION`: the region of Chopin's VM, such as `eastus2`.
   - `VNET_NAME`: the virtual network of Chopin's VM and the pool machines.
   - `STORAGE_ACCOUNT_NAME`: a new storage account's name, 3 to 24 lowercase letters and digits, unique in Azure.

2. Turn on the `Microsoft.Storage` service endpoint on Chopin's subnet, then run the command again for the pool machines' subnet:

   ```bash
   az network vnet subnet update --resource-group "$RESOURCE_GROUP" \
     --vnet-name "$VNET" --name SUBNET_NAME \
     --service-endpoints Microsoft.Storage --output none
   ```

   Replace `SUBNET_NAME` with the subnet's name. `--service-endpoints` replaces the subnet's whole list, so if the subnet already has service endpoints, list them too, for example `--service-endpoints Microsoft.Storage Microsoft.KeyVault`. To see them, run `az network vnet subnet show --resource-group "$RESOURCE_GROUP" --vnet-name "$VNET" --name SUBNET_NAME --query "serviceEndpoints[].service"`.

3. Create the storage account, with shared-key access and anonymous blob access off, and network access denied unless a rule allows it:

   ```bash
   az storage account create --resource-group "$RESOURCE_GROUP" \
     --name "$ACCOUNT" --location "$LOCATION" \
     --sku Standard_LRS --kind StorageV2 \
     --allow-shared-key-access false --allow-blob-public-access false \
     --min-tls-version TLS1_2 --https-only true \
     --public-network-access Enabled --default-action Deny --output none
   ```

   Together, `--public-network-access Enabled` and `--default-action Deny` allow only the networks you add in the next step. Don't set public network access to `Disabled`: Azure then accepts only private endpoints, ignores virtual network rules, and refuses Chopin with `AuthorizationFailure`.

   A flat account, as this command creates, and one with a hierarchical namespace (`--enable-hierarchical-namespace true`) both work. Use a flat account unless you need a hierarchical namespace for something else.

4. Allow Chopin's subnet, then run the command again for the pool machines' subnet:

   ```bash
   az storage account network-rule add --resource-group "$RESOURCE_GROUP" \
     --account-name "$ACCOUNT" --vnet-name "$VNET" --subnet SUBNET_NAME \
     --output none
   ```

   Replace `SUBNET_NAME` with the subnet's name. Use virtual network rules, not IP rules: Azure doesn't apply IP rules to traffic from VMs in the account's own region.

5. Turn on blob soft delete:

   ```bash
   az storage account blob-service-properties update \
     --resource-group "$RESOURCE_GROUP" --account-name "$ACCOUNT" \
     --enable-delete-retention true --delete-retention-days 7 --output none
   ```

   Don't add a lifecycle management rule that deletes blobs: Chopin's cleanup deletes what no document needs any more (see [How the snapshot store works](#how-the-snapshot-store-works)).

6. Create the container:

   ```bash
   az storage container-rm create --resource-group "$RESOURCE_GROUP" \
     --storage-account "$ACCOUNT" --name "$CONTAINER" --public-access off \
     --output none
   ```

7. Get the principal ID of Chopin's managed identity:

   a. If Chopin uses a user-assigned identity, run the following command, and replace `IDENTITY_NAME` with the identity's name:

   ```bash
   PRINCIPAL_ID=$(az identity show --resource-group "$RESOURCE_GROUP" \
     --name IDENTITY_NAME --query principalId --output tsv)
   ```

   b. If Chopin uses its VM's system-assigned identity, run the following command, and replace `CHOPIN_VM_NAME` with the VM's name:

   ```bash
   PRINCIPAL_ID=$(az vm show --resource-group "$RESOURCE_GROUP" \
     --name CHOPIN_VM_NAME --query identity.principalId --output tsv)
   ```

8. Give the identity the Storage Blob Delegator role on the account, and the Storage Blob Data Contributor role on the container only:

   ```bash
   ACCOUNT_ID=$(az storage account show --resource-group "$RESOURCE_GROUP" \
     --name "$ACCOUNT" --query id --output tsv)
   az role assignment create --assignee-object-id "$PRINCIPAL_ID" \
     --assignee-principal-type ServicePrincipal \
     --role "Storage Blob Delegator" --scope "$ACCOUNT_ID" --output none
   az role assignment create --assignee-object-id "$PRINCIPAL_ID" \
     --assignee-principal-type ServicePrincipal \
     --role "Storage Blob Data Contributor" \
     --scope "$ACCOUNT_ID/blobServices/default/containers/$CONTAINER" \
     --output none
   ```

   The second scope ends in `/blobServices/default/containers/CONTAINER`, so the identity reaches this container and no other. A new role assignment can take a few minutes to apply.

9. Add the settings to Chopin's environment file:

   ```bash
   SNAPSHOT_STORE_URL=https://STORAGE_ACCOUNT_NAME.blob.core.windows.net/planner-snapshots
   SNAPSHOT_STORE_CLIENT_ID=CLIENT_ID
   ```

   Replace `STORAGE_ACCOUNT_NAME` with the account's name from step 1. Set `SNAPSHOT_STORE_CLIENT_ID` only for a user-assigned identity, and replace `CLIENT_ID` with its client ID, not its principal ID: `az identity show --resource-group "$RESOURCE_GROUP" --name IDENTITY_NAME --query clientId --output tsv`. For the VM's system-assigned identity, leave `SNAPSHOT_STORE_CLIENT_ID` out.

10. Restart Chopin. Its log names the store and the identity, `this VM's managed identity` when `SNAPSHOT_STORE_CLIENT_ID` is unset, and then says whether it can hand out credentials:

    ```text
      snapshot store: https://STORAGE_ACCOUNT_NAME.blob.core.windows.net/planner-snapshots (managed identity CLIENT_ID)
    chopin: snapshot store ready: Chopin signed a credential for https://STORAGE_ACCOUNT_NAME.blob.core.windows.net/planner-snapshots and wrote and read a blob with it
    ```

    For this check, Chopin asks Azure for a signing key once, then writes and reads one blob under `_probe/_chopin/` and tries to delete it; one it couldn't delete goes with the cleanup a day later. Readiness doesn't wait for the check. If the log says `chopin: snapshot store can't hand out credentials:` instead, the rest of that line names what to change (see [Snapshot store errors](#snapshot-store-errors)).

#### Confirm that a pool machine reaches the store

Chopin's startup check runs from Chopin's VM. Pool machines reach the store from their own subnet, so check from one of them too. These steps pass the machine's token and the probe credential to `curl` on standard input, so neither appears in the process list, and start those `curl` commands with `-q`, so no `.curlrc` adds tracing or redirects. Run them with shell tracing off (`set +x`).

1. On a pool machine, as the account that runs `chopin`, set Chopin's address and read the machine's token:

   ```bash
   CHOPIN_URL=https://CHOPIN_HOST
   STATE="${CHOPIN_HOME:-${XDG_STATE_HOME:-$HOME/.local/state}/chopin/connector}"
   TOKEN=$(jq -r --arg url "$CHOPIN_URL" '.servers[$url].token' "$STATE/machine.json")
   ```

   Replace `CHOPIN_HOST` with the host the machine paired with, as `jq -r '.servers | keys[]' "$STATE/machine.json"` lists it. The token is the machine's secret: keep it in this shell variable and out of tickets and logs.

2. Ask Chopin for a probe credential, with the connector protocol header and no body:

   ```bash
   PROTOCOL=$(curl -sS "$CHOPIN_URL/api/connector/version" | jq .protocol.max)
   PROBE=$(printf 'authorization: Bearer %s\n' "$TOKEN" |
     curl -q -sS --fail-with-body -X POST -H @- \
       -H "chopin-connector-protocol: $PROTOCOL" \
       "$CHOPIN_URL/api/connector/snapshot-probe")
   jq 'del(.credential.sas)' <<<"$PROBE"
   ```

   The answer, shown without its credential's signature, names the machine's probe prefix, where `MACHINE_ID` is the pool machine's ID, and when the credential ends, 15 minutes later:

   ```text
   {
     "url": "https://STORAGE_ACCOUNT_NAME.blob.core.windows.net/planner-snapshots/_probe/MACHINE_ID",
     "host": "STORAGE_ACCOUNT_NAME.blob.core.windows.net",
     "credential": {
       "type": "azure-sas",
       "expiresAt": "2026-12-06T04:15:00Z"
     }
   }
   ```

   An error shows as `error` and `message` instead (see [Snapshot store errors](#snapshot-store-errors)). Chopin checks one machine's prefix at most once every 10 seconds.

3. Write a blob with the credential, then read it back:

   ```bash
   URL=$(jq -r .url <<<"$PROBE")
   SAS=$(jq -r .credential.sas <<<"$PROBE")
   printf 'url = "%s/check.txt?%s"\n' "$URL" "$SAS" |
     curl -q -sS --fail --config - -X PUT -H "x-ms-blob-type: BlockBlob" \
       --data-binary "ok" -o /dev/null -w '%{http_code}\n'
   printf 'url = "%s/check.txt?%s"\n' "$URL" "$SAS" |
     curl -q -sS --fail --config - -w '\n%{http_code}\n'
   ```

   The write prints its status, and the read prints the blob, then its status:

   ```text
   201
   ok
   200
   ```

   A refused request prints curl's one-line error, such as `curl: (22) The requested URL returned error: 403`, then its status, and never the URL or Azure's answer (see [Snapshot store errors](#snapshot-store-errors)). Chopin's cleanup deletes the blob after a day.

A `200` from the probe proves the following:

- Azure gave Chopin's identity a signing key for the account, which the Storage Blob Delegator role allows.
- From Chopin's own VM, Chopin wrote a blob under `_probe/MACHINE_ID/` with the credential it returned, and read the same bytes back with it. So the container exists, Chopin's subnet reaches it, and its identity may write and read there, which the Storage Blob Data Contributor role allows.

It doesn't prove that the pool machine's subnet reaches the store: only the write and read in step 3 prove that. The credential reads, creates, and writes under `_probe/MACHINE_ID/` only. It can't list, delete, or reach any other prefix.

#### Snapshot store errors

The following table lists what the snapshot store's routes answer, and the server log lines that say why. Each log line says what to change and never holds a credential:

| Answer or log line                                                                               | Cause                                                                                                                                                                                                          | Fix                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Startup log: `chopin: snapshots are off:` and a reason                                           | `SNAPSHOT_STORE_URL` isn't an account's Blob endpoint and a container, or `SNAPSHOT_STORE_CLIENT_ID` isn't a client ID.                                                                                        | Change the part the line names.                                                                                                                            |
| `404 not-found`, "This Chopin has no snapshot store"                                             | `SNAPSHOT_STORE_URL` is unset or unusable.                                                                                                                                                                     | Set it, and check the startup log.                                                                                                                         |
| `404 not-found`, "Snapshot images are off on this Chopin"                                        | A Planner asked for its saved files, at `/api/connector/snapshot-store` or its `/alias`, while `SNAPSHOT_IMAGES` isn't `on`. These routes need it as well as the store; the probe needs only the store.        | Set `SNAPSHOT_IMAGES=on` after your Linux pool machines can restore images. See [Pair Azure pool machines](pool-image-pairing.md).                         |
| `503 snapshot-base-unavailable`, with a `Retry-After` header                                     | The repository has no base yet for the machine's OS and pool image. With `Retry-After: 30`, a build of one is queued or running; with `300`, none is, as when a build of it left no base within the last hour. | Wait the seconds `Retry-After` names; the connector asks again. If it stays at `300`, see [Build repository bases on pool builders](pool-image-bases.md).  |
| `409 snapshot-launch-legacy`, "This pool machine reports no single `image:` label"               | The machine reports no `image:` label, or more than one, so it gets no base. Its Planner starts from a plain clone without snapshot images, and the server logs the machine once.                              | Add `--capability image:VERSION` to the `chopin init` that builds the pool image. See [Set up bases](pool-image-bases.md#set-up-bases).                    |
| `404 not-found`, "Only a pool machine has a probe prefix"                                        | The token is a person's machine's.                                                                                                                                                                             | Run the probe on a pool machine.                                                                                                                           |
| `409 connector-update-required`, "sent no chopin-connector-protocol header"                      | The request has no protocol header, or one outside the range Chopin takes.                                                                                                                                     | Send `chopin-connector-protocol` with `protocol.max` from `GET /api/connector/version`, as step 2 does.                                                    |
| `400 invalid-request`, "This route takes no fields"                                              | The probe's body isn't empty or `{}`.                                                                                                                                                                          | Send no body, or `{}`.                                                                                                                                     |
| `429 snapshot-probe-busy`, with a `Retry-After` header                                           | Chopin checked this machine's prefix less than 10 seconds ago, is checking it now, or is running its most checks at once.                                                                                      | Wait the seconds `Retry-After` names, then ask again.                                                                                                      |
| `401 machine-revoked`                                                                            | The token isn't the machine's current token, or the machine was revoked.                                                                                                                                       | Read the token from `machine.json` again, or pair the machine again.                                                                                       |
| `503 snapshot-store-unavailable`                                                                 | Chopin couldn't hand out a credential.                                                                                                                                                                         | Read the line `chopin: could not hand out a snapshot probe credential:` (or `snapshot store credential:`) in the server log, and follow the rows below.    |
| `503 snapshot-keys-unavailable`, with `Retry-After: 30`                                          | With snapshot encryption on, Chopin couldn't open the document's data key: Key Vault didn't answer or refused, or a key is wrapped under a secret this server doesn't hold.                                    | Read the line `chopin: could not open the snapshot key of document` in the server log. See [Encrypt Planners' saved files](#encrypt-planners-saved-files). |
| Log: `Chopin couldn't reach ACCOUNT.blob.core.windows.net (its name doesn't resolve: ENOTFOUND)` | The account name in `SNAPSHOT_STORE_URL` is wrong, or Chopin's VM can't resolve it.                                                                                                                            | Correct the account name.                                                                                                                                  |
| Log: `Chopin couldn't reach ACCOUNT.blob.core.windows.net (no answer within ...)`                | Chopin's VM has no network path to the store.                                                                                                                                                                  | Check the VM's outbound rules.                                                                                                                             |
| Log: `Chopin couldn't reach Azure's instance metadata service at 169.254.169.254`                | Chopin doesn't run on an Azure VM, or something blocks the VM's metadata service.                                                                                                                              | Run Chopin on an Azure VM with a managed identity.                                                                                                         |
| Log: `This VM's managed identity gave no token for Azure Storage (400)`                          | No identity attached to Chopin's VM has that client ID, or the VM has several identities and `SNAPSHOT_STORE_CLIENT_ID` is unset.                                                                              | Set `SNAPSHOT_STORE_CLIENT_ID` to the client ID of a user-assigned identity attached to the VM (step 9).                                                   |
| Log: `(403 AuthorizationPermissionMismatch). Give ... the Storage Blob Delegator role`           | The identity has no Storage Blob Delegator role on the account.                                                                                                                                                | Assign it (step 8).                                                                                                                                        |
| Log: `(403 AuthorizationPermissionMismatch). Give ... the Storage Blob Data Contributor role`    | The identity has no Storage Blob Data Contributor role on the container, or the container doesn't exist: Azure checks a role scoped to the container first.                                                    | Assign the role, scoped to the container (step 8), and check that the container exists (step 6).                                                           |
| Log: `(403 AuthorizationFailure)`                                                                | The account doesn't allow Chopin's subnet, or its public network access is `Disabled`.                                                                                                                         | Add the service endpoint and network rule (steps 2 and 4), and set public network access to `Enabled` (step 3).                                            |
| Log: `(404 ContainerNotFound)`                                                                   | The container doesn't exist.                                                                                                                                                                                   | Create it (step 6), or correct `SNAPSHOT_STORE_URL`.                                                                                                       |
| A pool machine's write answers `403 AuthorizationFailure`                                        | The account doesn't allow the pool machines' subnet.                                                                                                                                                           | Add the service endpoint and network rule for that subnet (steps 2 and 4).                                                                                 |
| A pool machine's write answers `403 AuthenticationFailed`                                        | The probe credential ended after 15 minutes.                                                                                                                                                                   | Ask for a new one (step 2).                                                                                                                                |

`POST /api/connector/snapshot-store`, which a pool machine's connector asks with a Planner credential, also answers `409 microvm-required` when the connector doesn't run agents in a sandbox of their own, `409 credential-invalid` when the Planner credential, its document, or its reset no longer match, and `409 run-unknown` when Chopin no longer runs that Planner on the machine.

#### How the snapshot store works

- **Chopin's identity** needs exactly two roles: Storage Blob Delegator on the account, to get a signing key, and Storage Blob Data Contributor on the container, as Azure checks a credential's requests against its signer's roles.
- **Pool VMs get no storage role.** A pool machine asks `POST /api/connector/snapshot-store` with the Planner credential of the document it runs. Chopin answers only when `SNAPSHOT_IMAGES=on` as well as `SNAPSHOT_STORE_URL` is set; the probe, `POST /api/connector/snapshot-probe`, needs only the store. The answer is a user delegation SAS that:
  - Reads, creates, and writes only under `REPOSITORY/DOCUMENT/`, where `REPOSITORY` is the repository's ID and `DOCUMENT` the document's.
  - Never lists or deletes.
  - Lasts no longer than that Planner credential, at most 15 minutes.
  - Names the machine and document in storage's logs.

  The answer names the chain the Planner saves to and includes a signed record of the files to restore. The record names the receiving machine's helper key and expires after five minutes. The `base` field gives the machine a read-only SAS and a separate signed record for its prepared starting image. Its `id` names the image for the helper. The snapshot store uses `contentId`, `rawSha256`, and `compactSha256` to identify the stored base and check its files. `commit` names the repository commit the base was built from. Resetting a Planner starts a new chain. A Planner that starts without an image grant doesn't switch to snapshot images during that launch.

  A Planner whose repository has no base yet for the machine's OS and pool image gets `503 snapshot-base-unavailable`. Chopin asks for a build of that base unless a build of it left no base within the last hour. While a build is queued or running, the answer says so and has `Retry-After: 30`. Otherwise it says that no build is queued or running and has `Retry-After: 300`. A Planner on a pool machine that reports no `image:` label, or more than one, gets `409 snapshot-launch-legacy` instead and starts from a plain clone without snapshot images, and Chopin logs that machine once with the fix. See [Build repository bases on pool builders](pool-image-bases.md).

  If a Planner already has saved files, it waits until a Linux pool machine can restore them. The Planner stays queued if no such machine is available. Chopin posts one line in Chat instead of starting without those files. If you turn snapshot images off, Chopin tells Chat before the Planner starts without restoring files from its earlier runs.

  If the store has one newer generation that Chopin didn't accept, the restored files can become a new generation. The connector calls `POST /api/connector/snapshot-store/alias` with `action: "begin"` before publishing and `action: "finish"` after. Before accepting the result, Chopin checks the restored saved point's manifest against its signed record, and that the new generation holds exactly that content with no checkpoint attestation of its own, as the engine writes it. It keeps the original signer.

  The connector runs the snapshot engine on the host with explicit settings. The Planner gets only the mounted work and home folders, not the image, helper socket, or storage credentials. A backend restart on the same machine keeps the mounted files if the connector confirms that the mount still belongs to that Planner's active chain. Before it uploads a save, the connector checks the saved files for every credential it holds for the launch, including the key in the address the Planner uses to reach the connector's snapshot service. If it finds one, it doesn't upload that save and keeps the files on the machine. `chopin connect --env` values are settings, not secrets, and aren't checked.

  During **Restoring saved files**, Chopin waits for the machine to restore the signed generation. Waiting for the snapshot store doesn't count as a failed machine start or extend its start deadline. If the store is unreachable, Chopin reports it in Chat at most once per UTC day. A save that the store refuses leaves the files unsaved on the current machine.

  A Planner's saved points can be listed and restored through two routes, for clients of Chopin's API. Anyone who can read the document can list them; restoring one needs write access. While snapshot images are off, both routes answer `404 snapshot-images-off`.

  To list a document's saved points, run:

  ```bash
  curl --fail-with-body -sS https://CHOPIN_HOST/api/channels/DOCUMENT_ID/agent/saved-points \
    -H "Cookie: $CHOPIN_COOKIE"
  ```

  The answer lists them oldest first, under `savedPoints`, such as:

  <!-- dprint-ignore -->
  ```json
  {
    "savedPoints": [
      { "generation": 1, "savedAt": "2026-12-06T10:01:12.000Z", "turn": "TURN_ID" },
      { "generation": 2, "savedAt": "2026-12-06T10:20:40.000Z", "turn": "TURN_ID" },
      { "generation": 3, "savedAt": "2026-12-06T10:31:05.000Z", "turn": "TURN_ID", "restoredFrom": 1 }
    ],
    "latest": 3
  }
  ```

  Each saved point has its `generation`, when it was saved (`savedAt`), and the Planner turn it was saved after (`turn`). A saved point that was itself a restore names the one it restored (`restoredFrom`). `latest` names the newest, and `restoring` names a restore that waits for the Planner's next wake.

  To restore one, a writer sends its generation:

  ```bash
  curl --fail-with-body -sS -X POST https://CHOPIN_HOST/api/channels/DOCUMENT_ID/agent/rollback \
    -H "Cookie: $CHOPIN_COOKIE" -H "Origin: https://CHOPIN_HOST" \
    -H "Content-Type: application/json" -d '{"generation": GENERATION}'
  ```

  Replace the following:

  - `CHOPIN_HOST`: your server's host name. The `Origin` header must be Chopin's own address.
  - `DOCUMENT_ID`: the document's ID.
  - `GENERATION`: a saved point's `generation`.
  - `CHOPIN_COOKIE`: a signed-in session cookie as `NAME=VALUE`, from the browser's cookies for `CHOPIN_HOST`: copy its name and value as the browser shows them, such as `__Host-chopin_session=VALUE` over HTTPS, `chopin_session=VALUE` over plain `http://`, or `chopin_session_PORT=VALUE` with `AUTH_MODE=local`, where `PORT` is its port. It signs in as you, so keep it as secret as a password.

  With `--fail-with-body` (curl 7.76 or later), curl prints Chopin's refusal, which says what to change.

  Chopin answers `202 {"restoring": GENERATION}`. It lets the Planner's runner go the usual way, so the runner saves its latest files first, and every later saved point stays. The Planner's next wake, from a message or a build, restores that saved point and records it as the newest. Asking for the latest saved point answers `200 {"latest": GENERATION}` and withdraws a restore that waited. Chopin refuses a restore in these cases:

  - `409 planner-busy`: the Planner is in a turn. Wait for it to finish, or stop it.
  - `404 saved-point-not-found`: the generation isn't a saved point of the Planner's current chain. List them again.
  - `409 saved-points-busy`, with `Retry-After: 30`: a lost machine's last save or a cleanup is settling. Ask again after the wait.
  - `404 snapshot-images-off`: snapshot images are off on this Chopin. Its operator sets `SNAPSHOT_IMAGES=on`.

  Chat names the saved point restored and when it was saved.

  Anyone with write access to the repository can also start a new document of the same repository from a saved point. Its Planner starts from that saved point's files, with its programs started afresh, since a Planner's memory never moves to another document. To do so, create the document with `fork`:

  ```bash
  curl --fail-with-body -sS -X POST https://CHOPIN_HOST/api/repositories/OWNER/REPOSITORY/channels \
    -H "Cookie: $CHOPIN_COOKIE" -H "Origin: https://CHOPIN_HOST" -H "Content-Type: application/json" \
    -d '{"title": "TITLE", "fork": {"document": "DOCUMENT_ID", "generation": GENERATION}}'
  ```

  Replace `OWNER` and `REPOSITORY` with the repository's owner and name, `TITLE` with the new document's title, and `DOCUMENT_ID` and `GENERATION` with the source document and its saved point. Chopin answers `201` with the new document, as for any document, on Linux. Its Planner's first wake reads the saved point from the source document's files through a read-only credential, and its first save keeps them as its own first saved point. Until that save, the source's cleanups keep the saved point's files, even after the source is reset; resetting the new document's Planner first lets go of them. Chopin refuses before it makes the document in these cases:

  - `404 snapshot-images-off`: this Chopin keeps no saved points. Its operator sets `SNAPSHOT_IMAGES=on` as well as `SNAPSHOT_STORE_URL`.
  - `409 fork-unavailable`: the body asks for `"os": "windows"`; snapshot encryption is on and the pool has no copier (see below); the source runs on Windows; the source's files were saved with encryption on while it is off now, or before it was turned on; or no pool machine's snapshot engine can start a document from a saved point yet. A pool machine's connector says its engine can by adding the `snapshot:fork` label itself, and only where its machine gives the new Planner an identity of its own (host name, machine ID and SSH host keys) before it reaches the network.
  - `404 saved-point-not-found`: the source's current chain has no such saved point.
  - `404 fork-source-not-found`: the repository has no document with that ID.
  - `409 saved-points-busy`, with `Retry-After: 30`: a cleanup of the source's saved files is under way. Ask again after the wait.

  The fork's first wake goes only to a pool machine whose connector reports `snapshot:fork`. Any other gets `409 snapshot-fork-unsupported`, and the Planner waits for one that can. If no pool machine reports it any more, as after the pool went back to an older image, the Planner doesn't wait: Chat says so, and either an updated pool image or a Planner reset lets it start. Its answer adds `fork`, a read-only credential for the source document's files with the saved point's `chain` and `generation`; its record names the new document at generation 0 with the saved point's digest. If the source document is deleted before that wake, or snapshot encryption is turned on or off, the Planner can't start from it: Chat says so, and resetting the Planner starts it from the repository's base. While snapshot images are off, the Planner waits and Chat says why; it never starts without the saved point it was made from.

  With snapshot encryption on, the new document's Planner never gets the source's key. A copier makes the new document's first saved point instead: a pool machine of the pool's copier set, which takes one copy, boots no guest for it, and is spent after it.

  To add a copier set, build a pool image whose `chopin init` adds `--capability role:copier` (see [Stage the image](chopin-cli.md#2-stage-the-image-chopin-init)), and run it as a Flexible scale set of its own whose machines pair with their VM's identity. Set `POOL_COPIER_SCALE_SET` to that scale set's resource ID, within `CHOPIN_POOL_ATTESTATION_RESOURCES`, such as `POOL_COPIER_SCALE_SET=/subscriptions/SUBSCRIPTION/resourceGroups/GROUP/providers/Microsoft.Compute/virtualMachineScaleSets/COPIER_SET`, replacing `SUBSCRIPTION`, `GROUP` and `COPIER_SET` with yours. No existing setting names it: `CHOPIN_POOL_ATTESTATION_RESOURCES` says where any pool machine may pair, not which of them copy. The pool's scaler must send each VM's scale set as `scaleSet` when it maps the VM for pairing (see [Scaler registration](pool-image-pairing.md#scaler-registration)). Chopin counts a machine as a copier only where the scale set the scaler sent for the VM it paired as is that set, checked at every copy it hands out; a VM's name or the `role:copier` label never makes it one. So copier status rests on control of the copier set, and a copier is handed a sealed saved point's source key. Chopin trusts the scale set the scaler reported for the VM a machine paired as, kept from when the scaler mapped that VM. It doesn't check Azure's membership again, or the VM's image. The scaler reports the set Azure lists the VM in, so a VM Azure lists as a member of the copier set when the scaler maps it becomes a copier, whatever it runs. Limit to trusted operators everyone who can:

  - provision or add a VM to the copier set, or attach its managed identity;
  - change its image;
  - control a running member, for example through VM extensions or Run Command;
  - submit the scaler's mappings, which means holding a scaler token.

  Role assignments on the scale set alone don't cover all of these. Audit them before you turn snapshot encryption on. Give the copier set a resource group of its own, and scale it with an identity that scales nothing else. Roles granted on your pool's resource group, such as your pool scaler's, then don't reach the copiers.

  Chopin gives a copier no Planner, build, investigation or base build, whatever labels it reports, and hands a copy only to a machine that has never been leased as a runner or a base builder. Unset while snapshot encryption is on, no document starts from a saved point: every request to start one answers `409 fork-unavailable`, naming `POOL_COPIER_SCALE_SET`. Its connector adds the `snapshot:fork` label itself once its snapshot engine can copy. Until the pool has an unspent machine of the copier set whose connector reports `snapshot:fork`, a request to start a document from a saved point answers `409 fork-unavailable`, with the message "Chopin can't start a document from a saved point while snapshot encryption is on and the pool has no copier: a machine of its copier set copies sealed saved points. Its operator adds the copier set.", and no document is made.

  If forks still answer that after you've added copiers, check each copier's mapping. A machine that reports `role:copier` takes no Planner, build, investigation or base build, copier or not. One whose VM was mapped without `scaleSet` isn't a copier either: the scaler left it out, or mapped the VM before `GET /api/connector/version` answered `"poolVmScaleSet": true`, which fixes it at none. Such a machine sits idle. Delete its VM, and let the scaler map a new one with its `scaleSet`.

  Each copy spends its copier, so a copier set of one serves one fork. Size the copier set for the forks you expect, and replace each spent copier with a new machine: Chopin takes a fork only while an unspent copier is in the pool, and refuses it as above otherwise. The request can be made again once a copier is back.

  A copier asks `POST /api/connector/fork-copy` for a copy. Chopin first checks with GitHub that the person who started the new document can still read the repository; if it can't confirm that, it copies nothing, and Chat says so. The copier then gets exactly what the copy needs, and nothing else:

  - the source's disk key and a read-only credential for its files;
  - the new document's disk key and a credential to write its files;
  - the repository's base key and a read-only credential for its base;
  - `expiresInMs`, the time the copy has left by Chopin's database clock, which the copier times its work from.

  It saves the saved point as the new document's generation 1 and reports it at `POST /api/connector/fork-copy/report`. Chopin records the copy only where the copier's helper signed that save for exactly the saved point it copied, and only where the new document's head in the store is that save; otherwise it answers `409 fork-copy-refused`, and the next copier tries. Either way, the copier is spent, and a machine copies once. A copy has an hour, by the database's clock: a report after that records nothing, and the next copier tries. If an operator revokes the machine that signed the saved point, Chopin hands out nothing more for its copy and records none: the copier gets `409 fork-copy-ended`, and the new document's wake answers `409 snapshot-signer-revoked`, with a Chat notice to reset its Planner. Until the copy is recorded and every copier that held the source's key is reported gone, the new document's wake answers `503 snapshot-settlement-pending`. The pool scaler must report each spent copier's VM deleted with `POST /api/pool/machines/:id/deleted` (see [the pool API table](chopin-cli.md#operator-and-scaler-endpoints)): a scaler that doesn't leaves every fork of encrypted saved files waiting.

  The wake answer for a restore carries `rollback: { "head": N }`, where `N` is Chopin's newest generation, and its record names the saved point to restore. The connector restores it with `atomic snapshots host rollback`, which publishes it as generation `N + 1`, or `N + 2` over one save Chopin never accepted. The connector then calls `POST /api/connector/snapshot-store/rollback` with `planner`, the saved point it restored as `from`, and that `generation`. A report of a restore a writer has since replaced changes nothing (`409 snapshot-rollback-changed`). Chopin reads the store's head and records it only when it holds exactly the content of the saved point Chopin accepted, with no checkpoint attestation of its own, as the engine writes every restored generation. Otherwise Chat says the restore couldn't be verified, and the Planner continues from its latest saved point.

  If a machine disappears before confirming its last save, Chopin checks for that save with a separate read-only credential. If it can't reach the store, the next wake retries. While that check is pending, the route returns `503 snapshot-settlement-pending` and doesn't authorize a restore. If Azure refuses a storage credential, the route returns `503 snapshot-store-unavailable`.

  If you revoke a machine with `POST /api/pool/machines/MACHINE_ID/revoke`, where `MACHINE_ID` is the machine's ID, while snapshot images are on, Chopin blocks fresh grants for files it signed. Retiring a drained machine doesn't block its saved files. If Chopin can't find the pinned starting image, or if its signer is revoked, the Planner doesn't start. Chat explains how to reset it. A live chain keeps the starting image it was created with, even when the repository has a newer base.
- **Cleanup:** once an hour at most, the Chopin process that holds the writer lease deletes the saved files nothing needs, and probe prefixes older than a day. A document keeps every recorded generation of its current chain, so every saved point of its Planner stays restorable. An archived document keeps its chain.

  What a cleanup deletes:

  - Chains that a Planner reset left behind.
  - Saves that Chopin never recorded, such as a save that its runner made before it lost its lease.
  - Memory images (`memory/<id>/`) that no wake can resume: one a wake consumed, one whose key Chopin erased, one Chopin issued an ID for that no save recorded, and every image but the chain head's own.
  - Everything in a deleted document's prefix.
  - Bases that no Planner needs, and the folders of builds that recorded no base. See [Storage that bases take](pool-image-bases.md#storage-that-bases-take).

  What keeps a cleanup from deleting what a Planner needs:

  - Chopin cleans one document's prefix at a time, and only while no runner lease of the document lives and no lost runner's last save waits to be checked. A document whose Planner stays awake is cleaned once its runner goes to sleep. While Chopin cleans a document, a wake of it waits with `503 snapshot-settlement-pending`, and nothing records a save of it. One cleanup deletes at most 1,000 blobs, so that wait stays short; the rest go at the next cleanup.
  - Chopin cleans a repository's bases only while none of its builds is under way. While it cleans, no builder of the repository starts, and no new chain starts from a base.
  - In a document that still exists, Chopin deletes only the names the snapshot engine writes: chain heads (`heads/`), manifests (`manifests/`), data objects (`data/`), and the manifest and chunks of a memory image whose ID Chopin issued (`memory/mem-<32 hex>/`). Anything else stays, including any memory image Chopin never issued an ID for.
  - The chain head's memory image stays while a wake can still resume it: its key is kept and no wake has consumed it. A wake consumes the image as it starts to resume it, before the resume is known to work, so an image whose resume failed is deleted too, and the next wake starts that Planner from its saved disk. Because a cleanup runs only while no runner lease of the document lives, and wakes wait for it, no image is recorded, resumed or given an ID while it runs.
  - Before its first delete, Chopin writes in PostgreSQL what it deletes, each blob with the ETag it was listed with. Until every blob on that list is gone, the document's wakes keep waiting.
  - Each blob goes only with the ETag it was listed with, so one written since stays.
  - A prefix whose listing Chopin can't fully read keeps everything. So does a document whose recorded manifest Chopin can't read, or that differs from the one it recorded, and one whose current head, or the manifest the head names, is there but too large to read whole or isn't one Chopin can read.
  - A document keeps everything when a save it keeps names a data object that its prefix doesn't hold under the name Chopin expects, or when its current head names a manifest that isn't there. That happens when the save is already missing a file, or when the names Chopin gives encrypted data objects no longer match the ones the snapshot engine stored them under. Chopin then logs one line, `chopin: the snapshot store's cleanup kept every saved file of N documents whose kept saves name files the store doesn't hold`, with the documents' IDs. Nothing of theirs is deleted, and Chopin cleans them again once everything their kept saves and current head name is there under the name Chopin expects.
  - A top-level name starting with `_` is never a repository's.
  - On an account with a hierarchical namespace, Chopin deletes the files first, then the empty folders, deepest first, and a deleted document's own folder last. A folder that something was written to since stays.
  - No Planner's saved file is deleted for its age, and no clock decides which are deleted. Only the snapshot probe's own check files go after a day.

  When a cleanup fails, Chopin logs one line, `chopin: could not sweep the snapshot store:` and the reason:

  - If a cleanup of a document or of a repository's bases fails, as when Azure doesn't answer a delete, Chopin tries again a minute later.
  - A cleanup that wrote its list and didn't finish it, because it failed or its server process stopped, is finished first by the next cleanup, in any server process. Until then, the document's wakes keep waiting, as a delete that went unanswered may still land.
  - If Azure refuses the deletes of a cleanup Chopin has just begun, as when Chopin's identity lacks the Storage Blob Data Contributor role, Chopin ends that cleanup, logs the fix, and tries again an hour later. A refusal while Chopin finishes an unfinished cleanup doesn't end it: Chopin tries again every minute and logs the fix.
  - If Chopin can't list the store at all, as when it gets no token, it tries again an hour later.

  Chopin logs each misconfiguration once: whichever of the startup check and a cleanup meets it first logs it, and neither logs it again until a cleanup works again.
- **Storage per document:** each cleanup records what each document's prefix holds afterwards. An operator, or a pool status token, reads it with `GET /api/pool/snapshot-storage`. It answers `store`, `off` while `SNAPSHOT_STORE_URL` is unset, the total `bytes`, and each document's `document`, `repository`, `bytes`, `objects`, and `measuredAt`, the time of its last cleanup, the largest first. With snapshot encryption on, it also answers `unreadable`: the documents the last cleanup kept whole because it couldn't read them (see [Encrypt Planners' saved files](#encrypt-planners-saved-files)). A document that no cleanup has measured yet isn't listed:

  ```bash
  curl -fsS -H "Authorization: Bearer $POOL_STATUS_TOKEN" https://CHOPIN_HOST/api/pool/snapshot-storage
  ```

  Replace `CHOPIN_HOST` with your server's host name. `POOL_STATUS_TOKEN` holds a pool status token.
- **Repository bases:** with `SNAPSHOT_IMAGES=on`, each repository's bases go under `REPOSITORY/_bases/BASE_ID/`, where `REPOSITORY` is the repository's ID and `BASE_ID` the base's. The pool machine that builds a base writes it. A cleanup deletes a base's folder once no Planner needs it. See [Storage that bases take](pool-image-bases.md#storage-that-bases-take).
- **Runner network fence (`POST /api/connector/planner/fence`):** A live, unspent pool runner leased for a document can post `{ "document": "DOCUMENT_ID" }` with its machine token to check whether earlier runners of the same Planner have ended. Chopin answers `{ "open": true }` once every earlier runner is spent and every GitHub App token issued to those runners is known ended (recorded ended, or confirmed revoked or expired by the server that leased that runner; with no GitHub App, there are no tokens to wait for); otherwise it answers `{ "open": false, "waiting": "earlier-runner-live" | "earlier-runner-tokens", "runner": "MACHINE_ID", "retryAfterMs": MS }`. It answers `404 not-found` unless the caller is the live, unspent runner leased for that document, and refuses a revoked runner with `machine-revoked`.

#### What's next

- To set up pool machines, see [Hosted runner pool and `chopin` CLI](chopin-cli.md).
- To check a pool machine's path to the store again, for example after you change its subnet, repeat [Confirm that a pool machine reaches the store](#confirm-that-a-pool-machine-reaches-the-store).

### Writer lease

PostgreSQL holds one `chopin:writer` lease (30 s TTL, renewed every 10 s). Stop Chopin before restoring backups. After a crash, wait up to 30 s for lease expiry before takeover.

#### Encrypt Planners' saved files

Snapshot encryption is on while a wrapping key, `SNAPSHOT_KEY_VAULT_KEY` or `SNAPSHOT_KEY_FILE`, is set. With it on, Chopin gives each document a random 32-byte data key for its snapshot images, which the snapshot engine encrypts the document's saved files under. Chopin keeps each data key only wrapped, under one wrapping key of its own, and bound to its document, so a wrapped key copied to another document doesn't open. A wake hands the document's key to the pool machine that runs its Planner, only after every check of the machine, its lease and its Planner's credential, and Chopin never logs it. Chopin hands a key, to a Planner, a fork's copier or a base's builder, only to a machine whose connector says it keeps keys in memory alone at that moment: swap off, a private folder in memory to hand them to the snapshot engine in, and an engine that reads them from files. Any other gets `409 snapshot-keys-unfit` and no key, and a Planner's wake then waits for a machine that can take its keys, as for one whose engine can't start a fork. Keep swap off on the pool's machines that take encrypted Planners, as Azure's Linux images have it. Deleting a document deletes its keys, so nothing it saved can be read again.

The snapshot engine seals each saved point's manifest, the list of what it saved, under the document's key, and stores each piece of its files under a name that says nothing of its contents. To check a save before it records it, and to know what a cleanup may delete, Chopin opens the manifest with the document's key, only for that check or that cleanup, and keeps neither. A cleanup asks Key Vault for each document's key once. A document whose key Chopin can't open at the time, or whose manifests another key sealed, keeps all its files until a later cleanup can open them. Each cleanup logs one line naming those documents by ID, and the storage report, `GET /api/pool/snapshot-storage`, lists them under `unreadable` as `keyUnavailable` and `unopened`, with `measuredAt`.

Turn snapshot images and encryption on together, before Planners save files. A Planner's saved files are sealed, or not, as encryption was when its chain started. After you turn encryption on, a Planner whose files were saved without it can't restore them; after you turn it off, neither can one whose files were sealed. Its wake answers `409 snapshot-encryption-changed`, and Chat says so once. Reset the Planner to start again from the repository's base, or turn encryption back the way it was.

Each repository has a base key too, which its starting images (bases) are sealed under. Chopin hands it to the repository's builder, which makes the base, and to the pool machines that run the repository's Planners, which read it, never to another repository's. It is bound to the repository's ID and to a deployment ID that Chopin makes once, at random, and keeps in its database. Restoring the database restores the deployment ID. A backup of the wrapping key opens nothing without the database, and the database opens nothing without the wrapping key. If the database keeps base keys but its deployment ID is gone, as after a partial restore, Chopin refuses to start and says to restore `snapshot_deployment` from the same backup. Documents' keys aren't bound to the deployment ID, so a database that kept only documents' keys before base keys existed starts, and gets its ID with its next key.

To restore just that table from a custom-format backup (`pg_dump --format=custom`), run this, replacing `BACKUP_FILE` with the backup's path:

```bash
pg_restore --data-only --table=snapshot_deployment --dbname="$DATABASE_URL" BACKUP_FILE
```

> [!CAUTION]
> If you lose the wrapping key, the Key Vault key or the secret's file, no Planner's saved files can be read again. Back it up where you back up `SESSION_ENCRYPTION_KEY`.

Before you begin, set up the snapshot store and `SNAPSHOT_IMAGES=on`. Then choose one wrapping key:

- **A Key Vault key**, for a deployment on Azure. Create an RSA key, such as `chopin-snapshot-keys`, and give Chopin's managed identity only `wrapKey` and `unwrapKey` on it, as for [stored credentials](#seal-stored-credentials-under-a-key-vault-key). Use a key of its own, not the one that seals stored credentials.
- **A local secret**, for self-hosting. Make one in a folder of its own, in a file only Chopin's user can read:

  ```bash
  mkdir -p /etc/chopin/snapshot-keys
  openssl rand -hex 32 > /etc/chopin/snapshot-keys/key && chmod 600 /etc/chopin/snapshot-keys/key
  ```

  Chopin takes the secret as 64 hex digits, as here, as base64, or as 32 raw bytes. If Chopin runs in Docker, give the file to the container's user, UID `1000` (`chown 1000 /etc/chopin/snapshot-keys/key`), and mount the folder read-only: add `--volume /etc/chopin/snapshot-keys:/etc/chopin/snapshot-keys:ro` to `docker run`.

To turn encryption on:

1. Set `SNAPSHOT_KEY_VAULT_KEY` to the Key Vault key's identifier without its version, such as `https://VAULT.vault.azure.net/keys/chopin-snapshot-keys`, or set `SNAPSHOT_KEY_FILE` to the secret's file, such as `/etc/chopin/snapshot-keys/key`. Setting either one is what turns encryption on. Chopin wraps under the key's newest version, so it refuses an identifier that names a version.
2. Deploy. Chopin refuses to start, and says what to fix, if both kinds are set, if one is set but empty, if the secret isn't 32 bytes, if `SNAPSHOT_IMAGES` isn't on, or if it can't use `SNAPSHOT_STORE_URL`. Without a key, a store it can't use only turns snapshots off.

Confirm that Chopin keeps documents' keys: once a Planner wakes on a pool machine, run this query against Chopin's database, such as with `psql "$DATABASE_URL"`:

```sql
SELECT purpose, version, wrapper_id FROM snapshot_keys ORDER BY document LIMIT 5;
```

Each row names a key's purpose (`disk`), its version, and the wrapping key it is wrapped under: a Key Vault key version, or `local:` and the secret's ID.

To rotate the wrapping key:

1. Give Chopin the new key:
   - **A Key Vault key:** create a new version of it. Keep the older versions enabled.
   - **A local secret:** move the current secret aside first, then make a new one in its place:

     ```bash
     mv /etc/chopin/snapshot-keys/key /etc/chopin/snapshot-keys/key.previous
     openssl rand -hex 32 > /etc/chopin/snapshot-keys/key && chmod 600 /etc/chopin/snapshot-keys/key
     ```

     In Docker, give the new file to UID `1000` again. Set `SNAPSHOT_PREVIOUS_KEY_FILE=/etc/chopin/snapshot-keys/key.previous`, keep `SNAPSHOT_KEY_FILE` as it is, and deploy. Chopin refuses to start if the two files hold the same secret, as they would if the new secret overwrote the old one.
2. Wait while Chopin rewraps every key under the new one, documents' keys first and then repositories' base keys: up to 500 keys of both kinds together every 5 minutes, in the server that holds the writer lease, so 10,000 keys take about 100 minutes. No key itself changes, so no saved file or base is lost.
3. Confirm that no key of either kind is left under the old one. Run this query against Chopin's database, such as with `psql "$DATABASE_URL"`:

   ```sql
   SELECT wrapper_id, count(*)
   FROM (SELECT wrapper_id FROM snapshot_keys UNION ALL SELECT wrapper_id FROM snapshot_base_keys) AS keys
   GROUP BY wrapper_id;
   ```

   It shows exactly one row, carrying the new `wrapper_id`: the newest Key Vault key version, or the new secret's `local:` ID. Until it does, a base key may still be under the old one, and retiring the old one would leave every base sealed under it unreadable.
4. Retire the old key:
   - **A Key Vault key:** disable its older versions.
   - **A local secret:** unset `SNAPSHOT_PREVIOUS_KEY_FILE`, deploy, and then delete the old secret: `rm /etc/chopin/snapshot-keys/key.previous`.

When Key Vault doesn't answer or refuses, a wake answers `503 snapshot-keys-unavailable` with `Retry-After: 30`, and the server logs why.

### When the database is unavailable

A managed PostgreSQL's failover or maintenance restart refuses connections for seconds to minutes. Chopin keeps serving through a short outage and comes back by itself after a long one:

- **Up to 15 s:** The server keeps serving. A save the database drops waits and runs again, for as long as the server holds the writer lease. An editor's change is acknowledged only after it's committed, and until then the browser keeps it and sends it again after a reconnect. Any other request that needs the database while it refuses connections answers `503` with a `Retry-After`. Some routes say their own: sign-in routes may ask again after 1 s, OAuth answers its JSON error `temporarily_unavailable`, and `/mcp` answers a JSON-RPC error saying that Chopin couldn't complete the request. Otherwise the answer is `Retry-After: 5`, with `{"error": "storage is unavailable"}` under `/api/`. A client that asks again should wait a random moment longer than that, so clients don't all return at once. A request that changes something may already have made part or all of its change, so check what it changes before you send it again.
- **Longer than 25 s:** The server can no longer renew the writer lease, so it stops. Between 15 s and 25 s, whether it stops depends on when it last renewed the lease.
- **Readiness:** an outage alone doesn't make the server unready. `/api/health/ready` answers `200` once startup is done, while the server isn't draining and still holds the writer lease, whether or not the database answers. Through an outage the server stays ready, as it's still the only one that can write, and it may outlast a short outage. It answers `503` from when it starts draining or its lease ends, shortly before it stops. Meanwhile a proxy keeps sending it requests, and those that need the database answer `503` with `Retry-After`, as above.
- **A sign-in renewed during the outage:** If the database doesn't confirm storing its renewed GitHub token, Chopin stores it again; if that fails too, the sign-in ends, its new token is revoked, and its person signs in again. The server logs `[sessions] storage didn't confirm the renewed sign-in <id>… (sealed under <form>) twice: it ends, and its new grant is revoked`.
- **After the server stops:** The process that starts next, or a slot waiting with `HANDOVER=wait`, waits for the database instead of exiting, so a restart policy's backoff doesn't add to the outage. It usually takes the writer lease within about 5 s of the database answering again, then starts as usual. When connection attempts to the database hang instead of failing, allow up to about 15 s, since each attempt waits up to 10 s to connect. A failover can also move the database's name to another address: the Docker image resolves names again after 5 s (`BUN_CONFIG_DNS_TIME_TO_LIVE_SECONDS=5`), where Bun's own default keeps an address for 30 s, so set the same variable when you run Chopin from source.

While a process waits, the server log says where it's trying to reach and why it can't, then how long the wait took:

```text
chopin: can't reach the database at pg.internal:5432 (failed to connect); trying again until it answers
chopin: the database at pg.internal:5432 answered after 142 s (37 tries)
```

The process keeps logging that it's waiting every 30 s. A wrong host in `DATABASE_URL` looks the same as a database that's down, so check the host the log names. A wrong password or database name stops the process at once, and the log says which:

```text
chopin: storage could not start - cannot check storage: the database refused the password (28P01)
```

If your PostgreSQL keeps a standby in another availability zone, a failover leaves the primary in the standby's zone. Every commit then crosses zones and takes about 2.5 times as long, which lowers how many edits a second the server can save. After a failover, fail the primary back to the server's zone at a quiet time. For example, with Azure Database for PostgreSQL flexible server:

```bash
az postgres flexible-server restart --resource-group RESOURCE_GROUP --name SERVER_NAME --failover Planned
```

Replace `RESOURCE_GROUP` and `SERVER_NAME` with the database server's resource group and name. A planned failover refuses connections for about 20 s, which the server usually serves through.

### Seal stored credentials under a Key Vault key

Chopin stores the credentials it holds for people and launches in PostgreSQL, encrypted: sign-ins' GitHub tokens, AI accounts' keys and sign-in tokens, and launches' repository database passwords. By default each is encrypted with a key derived from `SESSION_ENCRYPTION_KEY`, so anyone who has that key and a database copy can open every credential. With `CREDENTIAL_SEAL=key-vault`, each credential is encrypted again under a random key of its own, and Azure Key Vault encrypts that key under a Key Vault key the server can't read. A database copy and `SESSION_ENCRYPTION_KEY` then open nothing without Key Vault, and only a server holding `SESSION_ENCRYPTION_KEY` can make a credential that opens.

Before you begin, you need:

- The [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli), signed in with `az login`.
- A Key Vault, and permission to create keys in it: the **Key Vault Crypto Officer** role on a vault that uses Azure role-based access control, or an access policy with the `create` key permission on one that uses access policies. Add `update` to that policy to disable or enable key versions later.
- On a vault that uses Azure role-based access control, permission to create a custom role and assign it: **Owner** or **User Access Administrator** on the scope. **Role Based Access Control Administrator** can assign roles but not create them; with it, assign the built-in **Key Vault Crypto Service Encryption User** role instead, which also lets the identity read the key's public part.
- A managed identity on the host that runs Chopin, and its object (principal) ID. Set `AZURE_CLIENT_ID` to its client ID if the host has more than one.

To seal stored credentials under a Key Vault key:

1. Create an RSA key that can only wrap and unwrap other keys:

   ```bash
   az keyvault key create --vault-name VAULT --name chopin-credentials --kty RSA --size 3072 --ops wrapKey unwrapKey
   ```

   Replace `VAULT` with your vault's name. The command prints the key's `kid`, such as `https://VAULT.vault.azure.net/keys/chopin-credentials/VERSION`.
2. Let the server's managed identity wrap and unwrap with that key, and nothing more:

   - **Azure role-based access control:** create a role with only those two actions, then assign it on the key:

     ```bash
     az role definition create --role-definition '{
       "Name": "Chopin credential key user",
       "Description": "Wrap and unwrap with a Key Vault key. Nothing else.",
       "Actions": [],
       "DataActions": ["Microsoft.KeyVault/vaults/keys/wrap/action", "Microsoft.KeyVault/vaults/keys/unwrap/action"],
       "AssignableScopes": ["/subscriptions/SUBSCRIPTION_ID"]
     }'
     az role assignment create --assignee-object-id PRINCIPAL_ID --assignee-principal-type ServicePrincipal \
       --role "Chopin credential key user" \
       --scope "$(az keyvault show --name VAULT --query id -o tsv)/keys/chopin-credentials"
     ```

     If you can assign roles but not create them, assign the built-in **Key Vault Crypto Service Encryption User** role on the key instead. It also lets the identity read the key's public part:

     ```bash
     az role assignment create --assignee-object-id PRINCIPAL_ID --assignee-principal-type ServicePrincipal \
       --role "Key Vault Crypto Service Encryption User" \
       --scope "$(az keyvault show --name VAULT --query id -o tsv)/keys/chopin-credentials"
     ```

   - **Access policies:** grant only those two permissions. An access policy applies to every key in the vault:

     ```bash
     az keyvault set-policy --name VAULT --object-id PRINCIPAL_ID --key-permissions wrapKey unwrapKey
     ```

   Replace `SUBSCRIPTION_ID` with your subscription's ID and `PRINCIPAL_ID` with the managed identity's object (principal) ID.
3. Set `CREDENTIAL_KEY_VAULT_KEY` to the key's identifier without its version, such as `https://VAULT.vault.azure.net/keys/chopin-credentials`, leave `CREDENTIAL_SEAL` unset, and deploy. The server doesn't start with a version in it: new credentials are sealed under the key's newest version, so a version would pin them all to one. Every process can now open credentials sealed under the key, and still seals new ones with `SESSION_ENCRYPTION_KEY`.
4. Wait for the deploy to finish, so that no process without `CREDENTIAL_KEY_VAULT_KEY` is still running. Such a process can't open a credential sealed under the key.
5. Set `CREDENTIAL_SEAL=key-vault`, and deploy. Each credential Chopin stores or updates from then on is sealed under the key. Credentials stored earlier stay as they are and keep opening.

Confirm that new credentials are sealed under the key: sign in to Chopin in a browser, then run this query against Chopin's database:

```sql
SELECT get_byte(credential_ciphertext, 0) AS envelope FROM web_sessions ORDER BY created_at DESC LIMIT 1;
```

`2` means your sign-in is sealed under the Key Vault key; `1` means it is sealed with `SESSION_ENCRYPTION_KEY`.

To stop sealing new credentials under the key, set `CREDENTIAL_SEAL=local` and deploy. Credentials sealed under the key keep opening. Keep `CREDENTIAL_KEY_VAULT_KEY` set, and the key and each of its versions enabled, while any stored credential is sealed under it: a process opening such a credential for the first time needs both. To disable a version or unset the key, retire it first (see [Retire a key version or the key](#retire-a-key-version-or-the-key)).

A process reuses the key of each credential it opened or sealed for up to 10 minutes, and drops expired keys the next time it asks Key Vault for one. A process waiting to take over (`HANDOVER=wait`) has Key Vault unwrap the keys of the stored sign-ins and of their people's AI credentials while it waits, a few at a time, and unwraps them again every 5 minutes. This is best effort. A key Key Vault couldn't unwrap in time, or one beyond the 512 of each kind a process keeps, is unwrapped as the process takes over. The waiting process opens no credential before it takes over, and asks Key Vault nothing for credentials sealed with `SESSION_ENCRYPTION_KEY`. Disabling a key version stops new unwraps at once. A process that already holds a key under that version, a waiting one included, can still open credentials with it for up to 10 minutes. To cut them off sooner, restart all of Chopin's processes, including any waiting to take over.

When Key Vault doesn't answer, refuses, or `CREDENTIAL_KEY_VAULT_KEY` isn't set for a credential sealed under the key, Chopin doesn't treat the credential as missing. It deletes nothing, and the same sign-in works again after Key Vault answers. Until then, a request that needs that credential, or that would store a new one, fails: sign-in and AI account requests answer `503` ("Chopin can't open stored sign-ins now"), and so does a launch's model request (`credential-unavailable`). A person whose sign-in can't be opened can see Chopin as signed out in the browser, and signing in again fails the same way, so ask them to wait rather than sign in again. Chopin asks Key Vault before it asks GitHub or an AI provider to renew a token, so a sign-in due for renewal keeps its current token until Key Vault answers, and a renewed token is never lost. The server logs what Key Vault answered, including its own cause (such as `ForbiddenByFirewall` or a disabled key version), and the change that fixes it, at most once a minute for each kind of credential. A credential the same process already opened keeps working meanwhile, for up to 10 minutes. The writer keeps trying to open the sign-ins it couldn't open when it started, one try at a time and no more often than every 30 seconds, while it goes on ending the sign-ins it holds. After one opens, a sign-in kept after its person signed out, for a Planner turn that has ended since, is deleted and revoked at GitHub after the same quiet time as any other.

#### Retire a key version or the key

Retire a form before you disable a version of the Key Vault key, or before you unset `CREDENTIAL_KEY_VAULT_KEY`. A form is what a stored credential is sealed under: one version of the key, or `SESSION_ENCRYPTION_KEY` alone. Retiring it confirms that no stored credential is sealed under it, and that none can be from then on, so no credential stops opening when the version or the key goes.

Before you begin:

- Stop every earlier release of Chopin, and make sure its deployment can't start it again. An earlier release's renewal isn't held back by a retirement, and could lose the token it renews.
- Make sure new credentials are sealed under another form:
  - To retire one version, create a newer version of the key: run `az keyvault key create` again with the same name, as in step 1 of [Seal stored credentials under a Key Vault key](#seal-stored-credentials-under-a-key-vault-key). New credentials are sealed under the newest version.
  - To retire every version before you unset the key, set `CREDENTIAL_SEAL=local` and deploy.
  - To retire `SESSION_ENCRYPTION_KEY` alone, set `CREDENTIAL_SEAL=key-vault` and deploy.
- Know the form to retire:
  - one version: `kv:` and the version's key identifier exactly as Key Vault gives it, such as `kv:https://VAULT.vault.azure.net/keys/chopin-credentials/VERSION`. The census lists the forms in use, and `retire` warns before it begins if nothing is sealed under the version you name, which may mean the form is mistyped;
  - every version of the key: `'kv:*'`, quoted so the shell doesn't expand it;
  - `SESSION_ENCRYPTION_KEY` alone: `local`.

The `credentials` command reads only `STORAGE_DRIVER` and `DATABASE_URL`, like `bun run migrate`, and never opens a credential. Run it from the source tree, or in the running container as `docker exec chopin bun run credentials`.

To retire a form:

1. Begin the retirement and fence the form:

   ```bash
   bun run credentials retire FORM
   ```

   Replace `FORM` with the form. The command records the retirement, so that no earlier release's session can claim a sign-in's refresh token from then on, then fences the form, so that storage refuses any new value sealed under it. It then prints the census: what still keeps the form from being retired, each item with the step that clears it, the oldest first. If an earlier release's claim is still open, the command doesn't fence the form yet, and says so instead.
2. Do the step printed beside each item:

   | Item                                                                                   | Step                                                                                                                                                                                                                                          |
   | -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | Values still sealed under the form                                                     | Wait until they're moved, then run the census again.                                                                                                                                                                                          |
   | A custody record that is waiting for Key Vault or still under way                      | Wait for its process to finish, then run the census again.                                                                                                                                                                                    |
   | A custody record whose outcome is unknown                                              | Run `bun run credentials acknowledge ATTEMPT`. Its sign-in, or AI account, may need a new sign-in.                                                                                                                                            |
   | A custody record whose process has no connection open and whose writer lease has ended | That doesn't show the process stopped: it may yet store what it got. Once you've confirmed it has stopped and can't start again, run `bun run credentials acknowledge ATTEMPT --stopped`. Its sign-in, or AI account, may need a new sign-in. |
   | A claim by an earlier release                                                          | Stop every earlier release so none can start again, then run `bun run credentials acknowledge-legacy all`. Or, once that process is gone, run `bun run credentials acknowledge-legacy SESSION`.                                               |
   | A connection from an earlier release or another process                                | Stop that process. If it's gone, end the connection with `SELECT pg_terminate_backend(PID)`.                                                                                                                                                  |
   | Values whose bytes name no form                                                        | Inspect those rows. The census doesn't certify while any is left.                                                                                                                                                                             |

   The census names each attempt, sign-in, row and process ID to use.

   The writer moves values off a form being retired every 10 minutes. Each stored credential is opened for its own record and sealed afresh under the form new credentials are sealed under now. It is written only if nothing changed it meanwhile; otherwise the next pass moves it. Each pass logs `[credentials] moved N stored credentials off FORM to FORM`, then what it left:

   - A credential written meanwhile is moved by the next pass.
   - A sign-in that expired or ended is deleted by the clean-up.
   - A credential this deployment can't open, or one in a column nothing moves, stays. Machines' database logins are in such a column. The census keeps naming it until you deal with that row.

   If new credentials are sealed under the form being retired, a pass moves nothing and says so. If Key Vault doesn't answer, it stops, and the next pass tries again.

   If Key Vault doesn't answer during a retirement, a renewal the fence refused is held in its process's memory, at most 32 per process, and the census waits for it: wait for Key Vault, then run the census again. [`GET /api/health/credentials`](#health-endpoints-and-smoke-test) shows what the process that answers holds; only the census also sees what an earlier process held before a handover or restart.
3. Run the census again, and repeat step 2 until it's certified:

   ```bash
   bun run credentials census FORM
   ```

   If `retire` stopped before the fence, run `bun run credentials retire FORM` again instead.
4. Once the census says `Certified`, disable the version or unset the key:

   - **One version:** disable it in Key Vault:

     ```bash
     az keyvault key set-attributes --vault-name VAULT --name chopin-credentials --version VERSION --enabled false
     ```

   - **Every version:** remove `CREDENTIAL_KEY_VAULT_KEY` and deploy.

To confirm, run the census once more: it still says `Certified`, and the command exits `0`. The command's exit status says how it went:

| Status | Meaning                                                                                    |
| ------ | ------------------------------------------------------------------------------------------ |
| `0`    | Done. For `census` and `retire`, the form is certified.                                    |
| `1`    | Storage failed. The message says how.                                                      |
| `2`    | Called wrongly: the command or its form isn't one it takes. The message says what to type. |
| `3`    | Something listed blocks it: do the step beside it, then run the command again.             |
| `4`    | Nothing to acknowledge: no such custody record, or no open claim on that sign-in.          |

To give up a retirement before you disable anything, run `bun run credentials unretire FORM`. It lifts the fence, and new values may be sealed under the form again.

### Backups and upgrades

Back up PostgreSQL consistently before upgrading, then use stop-then-start or zero-downtime `HANDOVER=wait` ([Deploys nobody can see](zero-downtime-deploys.md)). Migrations are checksummed and forward-only.

<a id="moving-to-a-new-origin"></a>

### Move to a new origin

Add the new callback URL to your GitHub App beside the old one, keep the old domain proxying `/mcp`, `/api`, `/connector*`, and `/auth/github/*` (redirecting browser routes), and start Chopin with `APP_ORIGIN=https://new.example` and `PREVIOUS_ORIGINS=https://old.example`. Credentials re-encrypt on first use; remove `PREVIOUS_ORIGINS` after the old domain retires. Apps connected to `/mcp` with OAuth were approved for the old address, so each is asked to connect again at the new one.

## Troubleshooting

- **OAuth error page:** Confirm `APP_ORIGIN`, GitHub App callback URL, and browser URL match verbatim.
- **No repositories appear:** Confirm the App is installed on the repositories, the user has access, and pending permission updates are accepted.
- **`503` "GitHub organization membership is temporarily unavailable":** Confirm **Members: Read-only** is saved on the App, installed on every org in `GITHUB_ALLOWED_ORGANIZATIONS` and `GITHUB_ALLOWED_TEAMS`, and accepted by an org owner. See [Organization admission](authentication.md#organization-admission).
- **Server started right after a crash waits before it starts:** A server that stopped without warning (killed, or crashed) keeps the `chopin:writer` lease until it expires, at most 30 seconds after it last renewed it. A server started in that time logs `chopin: waiting up to Ns for the previous server's writer lease to expire (held until <time>); if a running server still renews it, this one exits 5 seconds after that`, waits, then starts. Nothing needs doing.
- **Second process refuses to start:** If the lease is still held after that wait, another server is running and renewing it, and the new one exits at most 35 seconds after it first read the lease (the time the lease had left, at most 30 seconds, plus 5), with `chopin: storage writer lease could not start - another Chopin instance is running and still renews the database's writer lease, held until <time>: stop it, or start this one with HANDOVER=wait to take over once it stops.` Use `HANDOVER=wait` for overlapping deploys too.
- **Server logs `can't reach the database at HOST:PORT` and doesn't become ready:** It's waiting for PostgreSQL. Confirm that the database is up and that `HOST:PORT` is the host in `DATABASE_URL`. See [When the database is unavailable](#when-the-database-is-unavailable).
- **UI returns 404 while API works:** Run `bun run build` or fix `CLIENT_DIR`.
- **A Planner, build, or investigation fails to start on a pool machine:** Chat shows only the classified failure kind (and exit status for a Planner). When the connector reports recent `stderr` lines (up to 5 lines of 300 characters each, sandbox launcher lines like `bwrap:` / `lxc-exec` first, scrubbed of secrets and terminal controls), Chopin scrubs them again and writes them only to the server log (`chopin: <launch ids> failed to start; what it last printed:`), never to the document, Chat, or status.
- **Pool launches wait while VMs are free:** If the server logs `chopin: pool machine <id> wasn't leased now; its launch keeps its place in line, and no runner is leased for 2000 ms`, the database didn't record a VM's lease within 2 seconds. The launch is placed when the database records leases in time again. Check the database's CPU, commit latency, and connection count. See [Hosted runner pool](chopin-cli.md#the-pool).
- **A pool VM's lease is refused:** If the server logs `chopin: storage refused to lease pool machine <id>, which the server took for a spare; …`, the database held that VM, or the document's runner, in a state the server hadn't read, such as a lease the database recorded after the server stopped waiting for it. The launch keeps its place in line, and the server reads the VM's record again before the VM takes any work, so no action is needed.
- **Why a pool runner closed:** The server logs one line per runner close, `chopin: pool runner closed machine=<id> document=<id> reason=<idle|max-life|needs-change|drain|gone|start-deadline> leased=<n>s attached=<n>s|never`, and one per notice its document's people were told, `chopin: pool runner notice machine=<id> document=<id> notice=<start-deadline|start-failed|unsaved-dropped|unconfirmed-dropped|signed-out>`. An idle release reads `reason=idle`, and a Planner that never attached reads `reason=start-deadline attached=never`. A Planner runs on its person's sign-in, which a new server process restores from storage as it takes the writer lease, whether or not their browser is open, until they sign out of it, it expires, or GitHub refuses it: one whose person isn't signed in takes no runner, and one already on a runner waits there as an idle one does, never missing its start for that, until they are back or its release time is up, which reads `reason=idle` and `notice=signed-out`.
- **Public `/research` fails before searching:** Check server logs for `web-search-credential-rejected` (401/403), `web-search-not-offered`, or `web-search-unavailable` (logs print token prefix `ghu_`/`gho_` and sanitized error). Verify Copilot plan and org MCP policies, or set `WEB_RESEARCH=off`.
- **MCP returns 401/403:** `401` = the app's sign-in is missing, ended or expired (its `WWW-Authenticate` names where to sign in); `403` with `insufficient_scope` = the app needs another scope; `403` alone = allowlist refusal or mismatched `Origin`. See [Connect a coding agent over MCP](local-agent-mcp.md#troubleshooting).
