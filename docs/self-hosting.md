# Self-hosting

This guide is for operators who deploy and run their own Chopin server. A Chopin deployment has these parts:

- One Bun application.
- One PostgreSQL 17 database.
- One public HTTPS origin.
- One GitHub App.

## Support boundaries

- **GitHub.com only:** Chopin does not support GitHub Enterprise Server.
- **Root origin only:** Serve Chopin at the root of one domain (`https://chopin.example`), never under a subpath. Use HTTPS everywhere, except on loopback (`127.0.0.1` / `localhost`).
- **Single port:** The web UI, the HTTP API, MCP (`/mcp`), and WebSockets (`/ws`, `/ws/sidebar`, `/api/v1/agent`) share one origin and one internal port (`8787`).
- **Single active writer:** Only one server process writes to PostgreSQL at a time. For deploys with zero downtime, run two slots at the same time with `HANDOVER=wait` (see [Deploys nobody can see](zero-downtime-deploys.md)).
- **PostgreSQL 17:** Migrations go only forward, and Chopin verifies their checksums (`chopin_migrations`).
- **Restart behavior:** Documents, Chat, Decisions, background jobs, research, child documents, active builds, and hosted logins stay after a restart. Remote Planner links connect again within `HANDOVER_PLANNER_WINDOW_MS`.

## Choose the access policy first

Each browser user signs in with GitHub. On a deployment that the internet can reach, always limit admission.

Three environment variables control admission. They add to each other, and they ignore case. If all three are empty, Chopin admits any GitHub user:

- **`GITHUB_ALLOWED_USERS`:** GitHub logins, separated by commas. Chopin checks this list first.
- **`GITHUB_ALLOWED_ORGANIZATIONS`:** Organizations, separated by commas. Chopin admits their active members. Each organization must accept **Organization permissions > Members: Read-only**.
- **`GITHUB_ALLOWED_TEAMS`:** Teams as `org/team-slug`, separated by commas. These need `GITHUB_APP_ID`, the App private key, and **Members: Read-only** on the organization of each team. Chopin binds each entry to its team by ID (see [Team admission](authentication.md#team-admission)).

Admission does not give repository access. These rules apply:

- Browser users still need the App installed on the repository. They also need a GitHub role: `pull` to read, and `push` or `admin` to edit.
- `/mcp` callers get to repositories with their own GitHub role. Chopin reads that role through their Chopin sign-in. For older clients, Chopin reads it through their GitHub bearer token. This also applies when `AGENT=off` (see [Connect a coding agent over MCP](local-agent-mcp.md)).

## Choose and trust a harness

`HARNESS` selects where the Planner runs. If the name is not known, the server does not start.

| `HARNESS`     | Where the Planner runs                                                   | Trust boundary                                                                                                      |
| ------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `copilot-sdk` | Inside the Chopin server through `@github/copilot-sdk` (default)         | Isolated: read-only GitHub and repository tools, and document edits. No shell and no host files.                    |
| `remote`      | On the hosted runner pool, or on an external client over `/api/v1/agent` | Runs in isolated pool VMs. Chopin keeps the documents, Decisions, and AI proxy keys.                                |
| `atomic`      | Inside the Chopin server through the Atomic `0.12.4` headless SDK        | **No OS sandbox:** reads host files and loads extensions and MCP as the server user (`bash`/`edit`/`write` blocked) |

### `copilot-sdk` (default)

Each turn uses the GitHub App token and the Copilot seat of the person who caused the turn. For details, see [Whose account each model call runs on](hosted-agent.md#whose-account-each-model-call-runs-on). The Copilot CLI child process gets only these variables from the server:

- The proxy variables: `HTTPS_PROXY`, `HTTP_PROXY`, and `NO_PROXY`.
- The custom CA variables: `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, and `SSL_CERT_DIR`.

### The remote Planner

`HARNESS=remote` runs Planners on the hosted runner pool over `/api/v1/agent` (see [Hosted runner pool](chopin-cli.md) and [Agent connection](agent-connection.md)). These rules apply:

- It does not need `MODEL`. If you set `MODEL`, Chopin gives it to the Planner as a hint. It refuses `HARNESS_AUTH`.
- It uses the AI accounts that users connect on `/ai-accounts`, through the credential proxy of Chopin.
- After a clean detach, the Planner keeps ownership for `PLANNER_ATTACH_GRACE_MS` (2 minutes). After an unexpected drop with open questions, a `resumable-sessions` client keeps its hold with no time limit.
- The server sends a ping every `AGENT_CONNECTION_PING_MS` (15 s). It drops a silent link after `AGENT_CONNECTION_TIMEOUT_MS` (2 min). The total silence can be `AGENT_CONNECTION_MAX_SILENCE_MS` (15 min) at most.

### `atomic`

> [!WARNING]
> **`HARNESS=atomic` runs each Planner session as the user of the server process, with no OS sandbox.** Chopin blocks the direct write tools (`bash`, `edit`, `write`, `kill`, `subagent`, `todo`, `intercom`). But some items run with the authority of the server user. These are local file reads, `HARNESS_EXTENSIONS`, `ATOMIC_CODING_AGENT_DIR`, and operator MCP servers. They also include the packages in the `.atomic/settings.json` of a verified checkout. For isolation, use `copilot-sdk` or `remote`.

- It needs `HARNESS_AUTH=auto` or `HARNESS_AUTH=ai-gateway`:
  - `HARNESS_AUTH=auto` works only on loopback `127.0.0.1`. It reads the host Atomic login and the key variables of the environment.
  - `HARNESS_AUTH=ai-gateway` works on any bind address. It uses `AI_GATEWAY_API_KEY`.
- It needs an exact `MODEL`, as `provider/model` from the catalog of Atomic.
- It uses a verified `checkout` from MCP [`invoke_planner`](mcp-tools.md#hand-an-instruction-to-the-planner). If there is none, it uses a private `$XDG_STATE_HOME/chopin/planner/DOCUMENT_ID` folder. `DOCUMENT_ID` is the UUID of the document. In Docker, mount `/var/lib/chopin`.
- Sessions do not stay after a restart. Provider `429` responses share one cooldown of up to 60 s.

## Register the GitHub App

Create one GitHub App for each deployment. Use your exact `APP_ORIGIN`:

```text
Homepage URL: APP_ORIGIN
Callback URL: APP_ORIGIN/auth/github/callback
Setup URL:    APP_ORIGIN/auth/github/setup
```

1. Enable **Expire user authorization tokens**.
2. Disable **OAuth during installation**. Also disable **Device flow**, unless you run `AUTH_MODE=local`.
3. Disable **webhooks**, or enable them with `GITHUB_APP_WEBHOOK_SECRET`. With webhooks, Chopin signs out a person immediately when that person revokes the App. See [End sign-ins when someone revokes the App](authentication.md#end-sign-ins-when-someone-revokes-the-app).
4. Allow installation on **Any account**, and grant these repository permissions:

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

For the reason for each permission, see [Authentication](authentication.md#repository-permissions).

If you use `GITHUB_ALLOWED_ORGANIZATIONS` or `GITHUB_ALLOWED_TEAMS`, also grant this organization permission:

```text
Members:         Read-only
```

An owner must accept it on each organization (see [Organization admission](authentication.md#organization-admission)).

5. Pool runners can push branches and open PRs as `APP_SLUG[bot]`, where `APP_SLUG` is the slug of your App. For this, configure `GITHUB_APP_ID` and the private key as [GitHub App identity](github-app-identity.md) tells you.

## Runtime configuration

Keep secrets in a secret manager, or in an env file with mode `0600` outside Git. To make `SESSION_ENCRYPTION_KEY`, run `openssl rand -hex 32`.

The following table lists the runtime variables:

| Variable                                                                                                      | Default                                              | What it controls                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STORAGE_DRIVER`                                                                                              | `postgres`                                           | Chopin accepts only `postgres`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `DATABASE_URL`                                                                                                | required                                             | A `postgres://` or `postgresql://` connection string. Chopin never logs it. For an `application_name` in it, see [Database connection names](#database-connection-names).                                                                                                                                                                                                                                                                                                                                                  |
| `APP_ORIGIN`                                                                                                  | required                                             | The exact public origin, with no path and no trailing slash.                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `PREVIOUS_ORIGINS`                                                                                            | empty                                                | Old origins, separated by commas, while you move to a new domain ([Move to a new origin](#move-to-a-new-origin)).                                                                                                                                                                                                                                                                                                                                                                                                          |
| `GITHUB_APP_SLUG`                                                                                             | required                                             | The URL slug of the GitHub App, in lowercase.                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `GITHUB_APP_CLIENT_ID`                                                                                        | required                                             | The OAuth Client ID of the GitHub App. This is not the numeric App ID.                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `GITHUB_APP_CLIENT_SECRET`                                                                                    | required (hosted)                                    | The OAuth Client Secret. Chopin does not use it under `AUTH_MODE=local`.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `GITHUB_APP_ID`                                                                                               | empty                                                | The numeric App ID, for pool runner tokens and team binding ([GitHub App identity](github-app-identity.md)).                                                                                                                                                                                                                                                                                                                                                                                                               |
| `GITHUB_APP_KEY_VAULT_KEY`                                                                                    | empty                                                | The Key Vault key that the server signs App tokens with. The server never reads this key ([Key Vault](github-app-identity.md#keep-the-key-in-azure-key-vault)).                                                                                                                                                                                                                                                                                                                                                            |
| `AZURE_CLIENT_ID`                                                                                             | empty                                                | The client ID of the managed identity for Key Vault, if the host has more than one managed identity.                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `GITHUB_APP_PRIVATE_KEY_FILE` / `GITHUB_APP_PRIVATE_KEY`                                                      | empty                                                | A path to a `.pem` file with mode `0600`, or an inline PEM with `\n`. When `GITHUB_APP_ID` is set, set exactly one of these three variables: `GITHUB_APP_PRIVATE_KEY_FILE`, `GITHUB_APP_PRIVATE_KEY`, or `GITHUB_APP_KEY_VAULT_KEY`.                                                                                                                                                                                                                                                                                       |
| `GITHUB_APP_WORKFLOW_REPOSITORIES`                                                                            | empty                                                | A list of `owner/repo` entries, separated by commas, whose builds can change `.github/workflows`. By default, the list is empty ([Workflow edits](github-app-identity.md#workflow-edits)).                                                                                                                                                                                                                                                                                                                                 |
| `GITHUB_APP_WEBHOOK_SECRET`                                                                                   | empty                                                | Hosted only: the webhook secret of the App. With it, Chopin signs out a person who revokes the App ([End sign-ins](authentication.md#end-sign-ins-when-someone-revokes-the-app)).                                                                                                                                                                                                                                                                                                                                          |
| `GITHUB_BEARER`                                                                                               | `allow`                                              | `deny` refuses the GitHub token of a person as the bearer at `/mcp` and at `/api/v1/agent`. Then only apps and clients that signed in to Chopin can use these endpoints ([MCP clients](authentication.md#mcp-clients-and-oauth), [the agent link](authentication.md#the-agent-link-and-the-device-grant)).                                                                                                                                                                                                                 |
| `GITHUB_TOOLS`                                                                                                | `off`                                                | `on` gives launches the `/mcp` pull request tools, as the App. It needs `GITHUB_APP_ID` and the key of the App ([Pull request tools](github-app-identity.md#pull-request-tools)).                                                                                                                                                                                                                                                                                                                                          |
| `GIT_RELAY`                                                                                                   | `on`                                                 | With `off`, `GET /api/connector/version` does not advertise `gitRelay`, `gitPush`, and `githubTools`. The next launch on each machine then pushes and fetches as it did before the relay, with the own GitHub token of the launch. It needs no new image. If launches cannot push or fetch through the relay, set `off` and restart Chopin to stop the relay ([Declarations before spawn](hosted-endpoints-design.md#declarations-before-spawn)). An empty value counts as unset. Any other value stops Chopin at startup. |
| `GITHUB_ALLOWED_USERS` / `_ORGANIZATIONS` / `_TEAMS`                                                          | empty                                                | Admission lists, separated by commas ([Instance admission](authentication.md#instance-admission)).                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `SESSION_ENCRYPTION_KEY`                                                                                      | required                                             | 64 hex characters that encrypt sessions, AI keys, and store passwords. Keep the same value across deploys.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `CREDENTIAL_KEY_VAULT_KEY`                                                                                    | empty                                                | A Key Vault key that can seal stored credentials. Credentials that Chopin sealed under this key open only while you set it ([Seal stored credentials under a Key Vault key](#seal-stored-credentials-under-a-key-vault-key)).                                                                                                                                                                                                                                                                                              |
| `CREDENTIAL_SEAL`                                                                                             | `local`                                              | `key-vault` seals new and updated credentials under `CREDENTIAL_KEY_VAULT_KEY`. `local` seals them with `SESSION_ENCRYPTION_KEY`, and still opens the credentials that are sealed under the key.                                                                                                                                                                                                                                                                                                                           |
| `AUTH_MODE`                                                                                                   | `hosted`                                             | `hosted`, or `local` for a sign-in with the device flow on loopback.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `DEMO_PERSONAS`                                                                                               | `off`                                                | With `AUTH_MODE=local` on loopback, `on` enables the demo collaborators Lily and Felix.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `CHOPIN_LOCAL_CREDENTIALS_DIR`                                                                                | OS default                                           | In local mode, the folder for the plaintext fallback of credentials. It must be outside the repository and the current directory.                                                                                                                                                                                                                                                                                                                                                                                          |
| `SERVER_HOST` / `PORT`                                                                                        | `127.0.0.1` / `8787`                                 | The bind address (Docker sets `0.0.0.0`), and the HTTP and WebSocket port.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `CLIENT_DIR` / `DEV_CLIENT`                                                                                   | `apps/web/dist` / unset                              | The path of the built frontend, or the Vite dev origin during development.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `AGENT` / `BACKGROUND_JOBS` / `WEB_RESEARCH`                                                                  | `on` / `on` / `on`                                   | Set `off` to disable the Planner and jobs, the background jobs, or the `/research` web searches.                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `HARNESS` / `HARNESS_AUTH` / `HARNESS_EXTENSIONS`                                                             | `copilot-sdk` / unset / unset                        | The Planner backend (`copilot-sdk`, `remote`, `atomic`), the authentication mode, and the extension paths for `atomic`.                                                                                                                                                                                                                                                                                                                                                                                                    |
| `MODEL` / `HISTORY_MODEL`                                                                                     | `gpt-6.1-sol` / `MODEL`                              | The default Planner model and the History summary model. Under `atomic`, you must set them as `provider/model`.                                                                                                                                                                                                                                                                                                                                                                                                            |
| `AI_GATEWAY_API_KEY`                                                                                          | unset                                                | Necessary when `HARNESS=atomic` and `HARNESS_AUTH=ai-gateway`.                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `COPILOT_CLI_PATH`                                                                                            | automatic                                            | A custom path for the Copilot CLI (`copilot-sdk` only).                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `CONVERSATION_PLAN`                                                                                           | `off`                                                | Set `on` to enable Decision cards and research offers from Chat.                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `DECISIONS_MODEL` / `DECISIONS_TIMEOUT_MS`                                                                    | auto from key / `30000`                              | The helper classifier (`provider/id`) and its timeout (100–60,000 ms).                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `CONVERSATION_INITIATIVE_MODEL` / `_SILENCE_MS`                                                               | `DECISIONS_MODEL` / `15000`                          | The classifier for turns in group Chat, and the quiet wait (1,000–60,000 ms).                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `OPENAI_API_KEY` / `JEV_API_KEY` / `TYPESAFE_API_KEY`                                                         | unset                                                | API keys that only the server uses, for the helper classifier and for optional dictation.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `TRANSCRIPTION_MODEL` / `TRANSCRIPTION_MAX_BYTES`                                                             | `off` / `5242880`                                    | `off` (only on-device recognition in the browser) or `openai/MODEL` (up to 25 MiB).                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `CHAT_ATTACHMENT_MAX_BYTES` / `_COUNT` / `_TOTAL_BYTES`                                                       | `1048576` / `5` / `4194304`                          | The file limits for Chat. Under `HARNESS=remote`, the total limit is 1 MiB.                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `MAX_STORED_IMAGE_BYTES`                                                                                      | `10485760`                                           | The maximum decoded size of a tool image (1–256 MiB). Chopin makes larger images smaller.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `RESEARCH_EVIDENCE_TIMEOUT_MS`                                                                                | `600000`                                             | The timeout for each try to get public research evidence (2–30 min).                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `PLANNER_ATTACH_GRACE_MS`                                                                                     | `120000`                                             | `remote`: how long the Planner keeps ownership after a clean detach (0–3,600,000 ms).                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `AGENT_CONNECTION_PING_MS` / `_TIMEOUT_MS` / `_MAX_SILENCE_MS`                                                | `15000` / `120000` / `900000`                        | `remote`: the liveness intervals of the WebSocket.                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `CONNECTOR_VERSION`                                                                                           | bundled CLI version                                  | The recommended `chopin` version that `/api/connector/version` returns.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `CHOPIN_BUILD_RESUME_MS`                                                                                      | `600000`                                             | How long a build in progress waits for its VM to connect again (1,000–3,600,000 ms).                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `CHOPIN_OPERATORS` / `POOL_DEFAULT_NEEDS`                                                                     | unset / `os:linux`                                   | The pool operators, and the default capability needs (see [Hosted runner pool](chopin-cli.md#server-configuration-and-pool-api)).                                                                                                                                                                                                                                                                                                                                                                                          |
| `POOL_PLANNERS_PER_USER` / `POOL_RUNS_PER_USER`                                                               | unset                                                | Optional limits for each user on concurrent pool work (1–100).                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `POOL_RUNNER_RELEASE_MINUTES`                                                                                 | unset                                                | The idle minutes (5–120) before Chopin releases a pool runner whose Planner is saved. If unset: Linux 5 and Windows 30 with `SNAPSHOT_IMAGES` on, or 30 for each OS with it off.                                                                                                                                                                                                                                                                                                                                           |
| `POOL_CONNECTIONS_MAX`                                                                                        | `4096`                                               | The maximum number of live pool connections that one server process takes at a time (32–100,000). Each pool VM holds 4 connections at most.                                                                                                                                                                                                                                                                                                                                                                                |
| `CHOPIN_POOL_ATTESTATION_TENANT` / `_AUDIENCE` / `_RESOURCES` / `_PRINCIPALS` / `_IDENTITIES`                 | unset                                                | The configuration to pair pool VMs by their Azure managed identity. Set all five or none.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `CHOPIN_POOL_ATTESTATION_WINDOWS_RESOURCES`                                                                   | unset                                                | The ARM IDs of trusted Windows Flexible scale sets in the allowed scope. See [Pool image pairing](pool-image-pairing.md).                                                                                                                                                                                                                                                                                                                                                                                                  |
| `SNAPSHOT_IMAGES` / `POOL_SIGNING_KEY_FILE` / `POOL_SIGNING_KEY`                                              | `off` / unset / unset                                | Optional Azure pairing for snapshot images. With `CHOPIN_POOL_ATTESTATION_*`, set `SNAPSHOT_IMAGES` to `on` or `off`, or the server does not start (see [Azure pools and `SNAPSHOT_IMAGES`](#azure-pool-saving)). The Ed25519 key is for the server only: a path to a `.pem` file with mode `0600`, or an inline PEM, not both. See [Pair Azure pool machines](pool-image-pairing.md).                                                                                                                                     |
| `SNAPSHOT_KEY_VAULT_KEY`                                                                                      | unset                                                | When you set it, snapshot encryption starts, and this Key Vault RSA key wraps the data keys. Use its ID without a version, for example `https://VAULT.vault.azure.net/keys/chopin-snapshot-keys`. Do not use it with `SNAPSHOT_KEY_FILE`.                                                                                                                                                                                                                                                                                  |
| `SNAPSHOT_KEY_FILE`                                                                                           | unset                                                | When you set it, snapshot encryption starts, and the 32-byte secret in this file wraps the data keys. An example is `/etc/chopin/snapshot-keys/key`. See [Encrypt Planners' saved files](#encrypt-planners-saved-files).                                                                                                                                                                                                                                                                                                   |
| `SNAPSHOT_PREVIOUS_KEY_FILE`                                                                                  | unset                                                | While you rotate `SNAPSHOT_KEY_FILE`: the file of the old secret, for example `/etc/chopin/snapshot-keys/key.previous`. Keys that the old secret wraps still open, and they move under the new secret. Use it only with `SNAPSHOT_KEY_FILE`.                                                                                                                                                                                                                                                                               |
| `SNAPSHOT_STORE_URL` / `SNAPSHOT_STORE_CLIENT_ID`                                                             | unset                                                | The Azure Blob container where pool Planners save their files (see [Planner snapshot store](#planner-snapshot-store-snapshot_store_url)).                                                                                                                                                                                                                                                                                                                                                                                  |
| `MACHINE_STORE_URL` / `_PASSWORD_FILE` / `_PASSWORD` / `_RETENTION_DAYS` / `_OPEN_DATABASES`                  | unset                                                | A PostgreSQL 16+ server for the Atomic session databases of each repository. See [Repository sessions database](#repository-sessions-database-machine_store_url).                                                                                                                                                                                                                                                                                                                                                          |
| `HANDOVER` / `HANDOVER_TURN_WAIT_MS` / `_UNREADY_MS` / `_REQUEST_WAIT_MS` / `_PLANNER_WINDOW_MS` / `_HOLD_MS` | unset / `10000` / `300` / `1000` / `10000` / `20000` | The settings for overlapped restarts with zero downtime ([Deploys nobody can see](zero-downtime-deploys.md)).                                                                                                                                                                                                                                                                                                                                                                                                              |
| `GIT_PROXY_SECRET`                                                                                            | unset                                                | When you set it, Chopin serves the internal routes of the git proxy. It is a secret of at least 32 characters, and the proxy gets it too ([The git proxy](git-proxy.md)).                                                                                                                                                                                                                                                                                                                                                  |
| `GIT_PROXY_PUSH`                                                                                              | `off`                                                | `on` advertises `gitPush: true` on `GET /api/connector/version`, unless `GIT_RELAY=off`. Launch relays that declare it then push through the git proxy. It needs `GIT_PROXY_SECRET` and the key of the App. Set `on` only after the push-capable proxy is deployed and serves. Set `off` before you roll the proxy back ([The git proxy](git-proxy.md#run-the-proxy)).                                                                                                                                                     |

Chopin does not start while a replaced setting still has a value. It names the setting that replaces it. These settings are replaced:

- `MCP_GITHUB_BEARER` and `AGENT_GITHUB_BEARER`: `GITHUB_BEARER` replaces them, and it decides for both endpoints. Choose `allow` or `deny`, and remove the old names.
- `GIT_PROXY`: Chopin removed it. `GIT_PROXY_SECRET` alone turns the git proxy on. Remove `GIT_PROXY`. To keep the proxy off, unset `GIT_PROXY_SECRET`. This also applies to a secret that you set before you turned the proxy on. After you upgrade, a set secret serves the routes of the proxy to each holder of the secret.

An empty value counts as unset.

### Database connection names

Chopin gives each of its database connections the name "chopin fence-v1", followed by the ID of its process. If `DATABASE_URL` contains an `application_name`, Chopin adds it after that name. This applies to the connections of its pool and its startup check. PostgreSQL cuts the full name to 63 bytes, so match the name in `pg_stat_activity` as a suffix. The connection that holds the storage lease does not carry the configured name. As a result, a filter on that suffix does not find every connection that Chopin opens.

### Decisions

The pace of group Chat, the reply checks, and `CONVERSATION_PLAN` share one classifier (`DECISIONS_MODEL`). The following table lists the variables that each model needs:

| `DECISIONS_MODEL`                           | Required env variable(s)                         |
| ------------------------------------------- | ------------------------------------------------ |
| `openai-decisions/gpt-6-luna`               | `OPENAI_API_KEY`                                 |
| `typesafe/jev-latest`                       | `JEV_API_KEY` or `TYPESAFE_API_KEY`              |
| `cloudflare-workers-ai/@cf/cloudflare/clef` | `CLOUDFLARE_API_KEY` and `CLOUDFLARE_ACCOUNT_ID` |

When `DECISIONS_MODEL` is unset, Chopin selects a model in this sequence:

1. `typesafe/jev-latest`, if `JEV_API_KEY` or `TYPESAFE_API_KEY` is set.
2. `openai-decisions/gpt-6-luna`, if `OPENAI_API_KEY` is set.

[Automatic participation](chat.md#automatic-participation) runs when `AGENT=on`. Chopin validates document writes strictly against the MDX dialect. There is no visual gate on the server.

## Deploy the Docker image

The `Dockerfile` builds the frontend and the server into one container. The container runs as user `bun` (UID `1000`), and it runs the pending migrations at startup. On an upgrade, the build copies the previous JS and CSS chunks from the image of the `chopin` container that runs now. As a result, browser tabs that are open can still load them. Chopin keeps up to 2 earlier builds, or 30 days of builds.

Give that image as `PREVIOUS_IMAGE` by a tag, for example `chopin:previous`. BuildKit does not accept an image ID there. On a first deploy, give `no-previous`, or do not set `PREVIOUS_IMAGE`. An empty value makes the build fail.

To build the image, run these commands from the root of the repository. They work for a first deploy and for an upgrade:

```bash
previous=no-previous
if running=$(docker container inspect --format '{{.Image}}' chopin 2>/dev/null); then
  docker tag "$running" chopin:previous
  previous=chopin:previous
fi
docker build --build-arg PREVIOUS_IMAGE="$previous" --tag chopin:next .
```

To start the container, run these commands. On an upgrade, they replace the running `chopin` container:

```bash
if docker container inspect chopin >/dev/null 2>&1; then
  docker stop --timeout 60 chopin && docker rm chopin
fi && docker run --detach --name chopin --restart unless-stopped \
  --env-file /etc/chopin/chopin.env --publish 127.0.0.1:8787:8787 chopin:next
```

The stop gives the old container up to 60 seconds to finish its work. If the stop or the removal fails, the new container does not start. Correct the problem that the error message gives, and then run the commands again. For an upgrade without a gap between the two containers, see [Zero-downtime deploys](zero-downtime-deploys.md).

To make sure that the new container serves, run these commands. They wait up to two minutes for the container to start:

```bash
ready=
for attempt in $(seq 30); do
  if curl -fsS --max-time 2 http://127.0.0.1:8787/api/health/ready; then ready=yes; break; fi
  sleep 2
done
[ -n "$ready" ] || { echo "Chopin isn't ready: read docker logs chopin" >&2; false; }
```

When Chopin accepts requests, the commands print `ready`. If Chopin does not start in time, the commands tell you and fail. Then read the log of the container with `docker logs chopin`.

Configure your reverse proxy (Caddy or Nginx) to do these tasks:

- Terminate TLS at `APP_ORIGIN` (root `/`).
- Forward `Host`, `Origin`, `Authorization`, `Sec-WebSocket-Protocol`, and `Sec-WebSocket-Extensions`.
- Proxy WebSockets on `/ws`, `/ws/sidebar`, and `/api/v1/agent`.
- Keep the `x-chopin-refusal: 1` header of Chopin.

Sometimes no Chopin process is ready, for example after a writer-lease stop during a database outage. For this case, configure the reverse proxy as follows:

- Send traffic only to servers that answer `200` on `/api/health/ready`.
- When the proxy sent a request to no slot, answer `503` with `Retry-After`.
  - On `/oauth/token` and `/oauth/revoke`, return the JSON error `temporarily_unavailable`.
  - On `/mcp`, return a JSON-RPC error, so that MCP clients show the reason.
- Pass the responses of Chopin through without a change. Never treat a `502` or `504` from the proxy as safe to retry, because Chopin possibly got the request.
- See [`deploy/overlap/Caddyfile`](../deploy/overlap/Caddyfile) and [Reverse proxy requirements](zero-downtime-deploys.md#reverse-proxy-requirements). The Caddyfile holds requests for up to 5 seconds with `lb_try_duration`. If you remove its `handle_errors` block, it returns an empty `503` without `Retry-After`.

`compose.yaml` and `compose.local.yaml` are for local development and Coolify. They are not hardened production stacks.

### Deploy from source

To deploy from source, run these commands:

```bash
bun install --frozen-lockfile
bun run build
bun run migrate
BUN_CONFIG_DNS_TIME_TO_LIVE_SECONDS=5 exec bun apps/server/src/main.ts
```

`bun run migrate` reads only `STORAGE_DRIVER` and `DATABASE_URL`. Run the server under a supervisor that restarts it on all exits. This includes exit `0`, which the server uses when it stops after it loses the lease. To evaluate `AUTH_MODE=local` on loopback (`127.0.0.1`), run from source, not from Docker (see [Local device-flow sign-in](authentication.md#local-device-flow-sign-in)).

### Health endpoints and smoke test

The server has these health endpoints:

- `GET /api/health/live`: Returns `200 live`, or `200 standby` with `HANDOVER=wait`. It uses only memory.
- `GET /api/health/ready`: Returns `200 ready` when the server holds the writer lease, startup is complete, and the built UI is present. If not, it returns `503`. Send traffic only to ready slots.
- `GET /api/health/credentials`: Returns `200` with `{"heldForKeyVault":{"count":0,"oldestSeconds":0}}`. It needs no authentication, and clients never cache it. Use it with `curl -s https://chopin.example.com/api/health/credentials`. It shows how many renewed tokens the ready slot holds in memory. The slot holds a token when a credential retirement could not store it while Key Vault was not available. These rules apply:
  - Each process holds 32 tokens at most. It does not ask for a renewal that it possibly must hold past that limit. A standby slot answers with zeros.
  - At handover, the slot tries each token again one time. It revokes the sign-in tokens that it could not store at GitHub, and removes their records ([Handover lifecycle](zero-downtime-deploys.md#handover-lifecycle)).
  - Lost AI sign-in renewals, and renewals that a crash lost, show in the retirement census.

After a deploy, do these checks:

1. Read the admission logs from startup.
2. Sign in.
3. Install the App on a test repository.
4. Test live edits in two tabs.
5. Send `@chopin`.
6. Run `/research`.
7. Optional: Test `list_documents` over `/mcp`.

## Operations

### Pool machines

To let pool VMs that the server owns run remote Planners, investigations, and builds, set `CHOPIN_OPERATORS`. For Azure VMs, also set `CHOPIN_POOL_ATTESTATION_*`. These VMs run Linux and Windows. Operators change the runner sizes on the **Runners** page (`/runners`). The default size is 8 vCPU and 32 GB RAM. For more information, see these guides:

- [Hosted runner pool and `chopin` CLI](chopin-cli.md) for the full `/api/pool/*` API, the runner lifecycle, the preparation of VM images, and troubleshooting.
- [Isolated agent sessions](sessions/README.md) for the setup of Linux MXC and Windows isolation.

<a id="azure-pool-saving"></a>

### Azure pools and `SNAPSHOT_IMAGES`

A Planner on a pool VM keeps the files of its replies on that VM. With saving on, Chopin saves those files in the [Planner snapshot store](#planner-snapshot-store-snapshot_store_url), and a different VM can continue the work. Chopin does not release a runner while its Planner has unsaved files. Idle time, the 12-hour limit, and a change of needs do not stop that Planner. Without saving, a VM that stops loses those files.

With Azure managed-identity pairing (`CHOPIN_POOL_ATTESTATION_*`), the server does not start until you set `SNAPSHOT_IMAGES`:

- To save the files of Planners, set `SNAPSHOT_IMAGES=on`. Also set `SNAPSHOT_STORE_URL` and the pool signing key (see [Pair Azure pool machines](pool-image-pairing.md)).
- To run the pool without saving, set `SNAPSHOT_IMAGES=off`. The server then logs this warning each time it starts: `chopin: saving is off (SNAPSHOT_IMAGES=off): a Planner's unsaved files are lost if its pool VM stops, and a VM whose Planner holds unsaved files is never released`.

Without Azure pairing, `SNAPSHOT_IMAGES` is `off` by default.

To find the runners that a Planner with unsaved files keeps, read `unsavedPlanner: true` in `GET /api/pool/machines` or `GET /api/pool/demand`.

### Rotate Azure IMDS certificate pins

Chopin verifies the pairing of pool images against the Microsoft issuer and root pins in `apps/server/src/experiments/pool-imds.ts`. It does not use the CA list of the operating system for this check. If pairing returns `attestation-issuer-unpinned`, update the bundle before you try again:

1. Match the issuer in the server log to [Azure Certificate Authority details](https://learn.microsoft.com/en-us/azure/security/fundamentals/azure-ca-details).
2. Download the issuing certificate from the certificate repository of Microsoft. Verify its published identity and chain.
3. Add its PEM certificate to `apps/server/src/experiments/pool-imds-chain.pem`. Add its SHA-256 fingerprint at the same position in `pool-imds.ts`. If Microsoft changes the root, also update `pool-imds-roots.pem` and its fingerprint list.
4. Before you deploy the updated server, run `bun test apps/server/src/experiments/pool-imds.test.ts`.
5. To compare the pins with the current inventory of Microsoft, run `bun run verify:imds-pins`.

The **verify Azure IMDS certificate pins** workflow runs this comparison one time each week, and only one run at a time. These rules apply:

- A failed run opens one issue with the title _Weekly Azure IMDS certificate pin check failed_. While the issue stays open, later failures add comments to it.
- If the inventory of Microsoft is different from the pins, the issue names up to 10 certificates that were added, removed, or replaced. It also gives the number of other differences.
- If the workflow could not read or parse the inventory, the issue says that no difference is known.
- Check the run and confirm the difference before you change a pin.
- Only the reporting job can write issues, and it runs no code from the repository. The workflow does not change the pins or deploy the server.

### Git proxy

The git proxy is an optional, separate process. It serves the git fetches, the pushes, and the read-only Git LFS downloads of pool launches at `/git/OWNER/REPO`, where `OWNER/REPO` is the repository. As a result, a launch gets to its repository without a GitHub write credential on the VM.

- To roll out pushes safely, first deploy and start the push-capable proxy. Then set `GIT_PROXY_PUSH=on` on the Chopin server, and restart the server.
- To roll back, set `GIT_PROXY_PUSH=off` (or `GIT_RELAY=off`) and restart the server. Then roll back the proxy.

See [The git proxy](git-proxy.md).

### Repository sessions database (`MACHINE_STORE_URL`)

With this database, Planners and builds on different pool VMs can continue earlier repository sessions. To enable it, set these variables:

- `MACHINE_STORE_URL`: an admin URL `postgresql://` without a password, on PostgreSQL 16+.
- `MACHINE_STORE_PASSWORD` or `MACHINE_STORE_PASSWORD_FILE`.

Chopin then keeps one isolated Atomic database for each repository. The database name is `r_DIGEST`, where `DIGEST` is the hash of the repository. Its owner is a `NOLOGIN` role, `chopin:repository-store`. Use the same repository server and the same administrative database for both deployment slots. These rules apply:

- **Login for each launch:** Each launch requests a temporary role for that launch only (`r_DIGEST_HEX16`, `POST /api/connector/repository-store`). The role is `VALID UNTIL` 1 h for runs and 30 min for Planners. Chopin renews it while the launch is active. The role connects only to its repository database (`ALTER ROLE … SET role`).
- **Isolation check:** Chopin revokes `PUBLIC` `CONNECT` on other databases. It verifies the isolation before it returns a new or reopened login. If an earlier server stopped before it completed the check, the next request runs the check again. Some cloud-managed system databases cannot revoke `PUBLIC`. List them in `MACHINE_STORE_OPEN_DATABASES`. Never list databases with user data or SQL capture.
- **Atomic versions:** Keep the same Atomic version on all pool VM images that share a repository database. To recover damaged repository sessions, use PostgreSQL backups.
- **End of a login:** When Chopin withdraws a Planner, or when the deadline of the role passes, Chopin disables the login and closes its sessions. If the Planner returns while Chopin still has its login record, the Planner uses the same role and password. A cleanup that comes late cannot disable the role after a newer revision reopened it.
- **Run moves and retries:** When a run moves to a different VM, the new VM gets a new login. The earlier VM loses its own login. These rules apply:
  - Chopin checks the assignment of the run to the VM before and after it creates, renews, or ends a login.
  - Chopin refuses old requests from old VMs. If the final check fails, or the run ends at the same time, Chopin revokes the login.
  - When a run ends, Chopin closes its login after the requests in progress finish.
  - A retried investigation with the same ID gets a new login. That login is isolated from the credentials of the earlier try.
- **Permanent end:** A permanent end, for example `POST /api/connector/repository-store/end` or a VM revocation, removes the access of the role. Chopin then reserves the name of the role for a time, with a `NOLOGIN` role that has no password, memberships, or grants. As a result, late requests cannot bring the login back. After the last issued deadline passes on the repository server, the sweep removes that reservation.
- **No login for a VM:** A pool VM itself gets no login. `POST /api/connector/machine-store` gives only the host and port of the server, with the placeholder user and database `pool-store-bridge`. Nothing connects as this user or to this database, but chopin 0.0.67 needs them. `MACHINE_STORE_URL` cannot name `pool-store-bridge` as its role or its database.

#### Downgrade with an independent repository database

Older Chopin builds look for a `chopin:repository-login` comment on live roles. These builds refuse to renew roles with a revision suffix, for example `chopin:repository-login:live:12`. After the deadline of its login passes, the launch cannot open new connections. To downgrade, do these steps:

1. Stop each newer Chopin server that uses the repository database.
2. Connect to the repository PostgreSQL server as its administrator. Do not connect to the primary database of Chopin.
3. List the roles with revision comments:

   ```sql
   SELECT rolname, rolcanlogin, rolvaliduntil,
          shobj_description(oid, 'pg_authid') AS comment
   FROM pg_roles
   WHERE shobj_description(oid, 'pg_authid') LIKE 'chopin:repository-login:%'
   ORDER BY rolname;
   ```

4. For each `live` or `suspended` role that you want to keep, restore the legacy comment. Replace `ROLE_NAME` with the role name from the list. This command does not change the password, and does not change whether the role can sign in:

   ```sql
   COMMENT ON ROLE "ROLE_NAME" IS 'chopin:repository-login';
   ```

5. Leave all other roles unchanged. Do not restore a live comment on a role with the mark `checking`, `ending`, or `retired`. Remove a retired role only after its `rolvaliduntil` deadline passes on the repository server.
6. Run the list again. Make sure that the roles that you changed do not show.
7. Start the older Chopin server.
8. Open a Planner that uses the repository database. Make sure that it can load its earlier sessions.

### Planner snapshot store (`SNAPSHOT_STORE_URL`)

This section is for operators who run Chopin and its pool machines on Azure VMs. It shows how to configure an Azure Blob Storage container where Chopin saves the files of pool Planners. As a result, the next turn of a Planner on a different VM finds the files where they were. The section also shows how to check the store from a pool machine. To configure the pool machines themselves, see [Pool machines](#pool-machines).

Snapshots are off until you set `SNAPSHOT_STORE_URL`. If Chopin cannot use the value, snapshots also stay off. Chopin then logs one line that names the part to change, and starts as usual.

Snapshot images are off by default, also after an upgrade. To enable them, do these steps:

1. Use a Linux pool image with the host snapshot engine, an XFS data disk, and the image helper.
2. Configure `SNAPSHOT_STORE_URL`.
3. Set `SNAPSHOT_IMAGES=on`.

For the signing key and the pool settings, see [Pair Azure pool machines](pool-image-pairing.md). If the store is missing, not valid, not available, or not authorized, Chopin does not take a snapshot. It also does not write a snapshot to a local fallback. Windows pool machines do not use snapshot images.

#### Before you begin

Make sure that you have these items:

- Chopin on an Azure VM with a managed identity. Chopin signs in to Azure Storage as that identity, and never uses an account key.
- The Azure CLI (`az`), signed in as a person who can create storage accounts and role assignments in the resource group. An example is the Owner of the resource group.
- The names of the virtual network, the subnet of Chopin, and the subnet of the pool machines.
- `curl` and `jq` on one pool machine, for the check at the end.

<a id="set-up-the-snapshot-store"></a>

#### Configure the snapshot store

1. Set the names that the later steps use:

   ```bash
   RESOURCE_GROUP="RESOURCE_GROUP_NAME"
   LOCATION="AZURE_REGION"
   VNET="VNET_NAME"
   ACCOUNT="STORAGE_ACCOUNT_NAME"
   CONTAINER="planner-snapshots"
   ```

   Replace the following:

   - `RESOURCE_GROUP_NAME`: the resource group for the storage account, for example the resource group of Chopin.
   - `AZURE_REGION`: the region of the Chopin VM, for example `eastus2`.
   - `VNET_NAME`: the virtual network of the Chopin VM and the pool machines.
   - `STORAGE_ACCOUNT_NAME`: the name of a new storage account. Use 3 to 24 lowercase letters and digits. The name must be unique in Azure.

2. Enable the `Microsoft.Storage` service endpoint on the subnet of Chopin. Then run the command again for the subnet of the pool machines:

   ```bash
   az network vnet subnet update --resource-group "$RESOURCE_GROUP" \
     --vnet-name "$VNET" --name SUBNET_NAME \
     --service-endpoints Microsoft.Storage --output none
   ```

   Replace `SUBNET_NAME` with the name of the subnet. `--service-endpoints` replaces the full list of the subnet. If the subnet already has service endpoints, list them too, for example `--service-endpoints Microsoft.Storage Microsoft.KeyVault`. To see them, run `az network vnet subnet show --resource-group "$RESOURCE_GROUP" --vnet-name "$VNET" --name SUBNET_NAME --query "serviceEndpoints[].service"`.

3. Create the storage account. Shared-key access and anonymous blob access are off. Network access is denied, unless a rule allows it:

   ```bash
   az storage account create --resource-group "$RESOURCE_GROUP" \
     --name "$ACCOUNT" --location "$LOCATION" \
     --sku Standard_LRS --kind StorageV2 \
     --allow-shared-key-access false --allow-blob-public-access false \
     --min-tls-version TLS1_2 --https-only true \
     --public-network-access Enabled --default-action Deny --output none
   ```

   Together, `--public-network-access Enabled` and `--default-action Deny` allow only the networks that you add in the next step. Do not set public network access to `Disabled`. Azure then accepts only private endpoints and ignores virtual network rules. It then refuses Chopin with `AuthorizationFailure`.

   Two types of account work: a flat account, as this command creates, and an account with a hierarchical namespace (`--enable-hierarchical-namespace true`). Use a flat account, unless you need a hierarchical namespace for a different purpose.

4. Allow the subnet of Chopin. Then run the command again for the subnet of the pool machines:

   ```bash
   az storage account network-rule add --resource-group "$RESOURCE_GROUP" \
     --account-name "$ACCOUNT" --vnet-name "$VNET" --subnet SUBNET_NAME \
     --output none
   ```

   Replace `SUBNET_NAME` with the name of the subnet. Use virtual network rules, not IP rules. Azure does not apply IP rules to traffic from VMs in the same region as the account.

5. Enable blob soft delete:

   ```bash
   az storage account blob-service-properties update \
     --resource-group "$RESOURCE_GROUP" --account-name "$ACCOUNT" \
     --enable-delete-retention true --delete-retention-days 7 --output none
   ```

   Do not add a lifecycle management rule that deletes blobs. The cleanup of Chopin deletes what no document needs anymore (see [How the snapshot store works](#how-the-snapshot-store-works)).

6. Create the container:

   ```bash
   az storage container-rm create --resource-group "$RESOURCE_GROUP" \
     --storage-account "$ACCOUNT" --name "$CONTAINER" --public-access off \
     --output none
   ```

7. Get the principal ID of the managed identity of Chopin:

   a. If Chopin uses a user-assigned identity, run the following command. Replace `IDENTITY_NAME` with the name of the identity:

   ```bash
   PRINCIPAL_ID=$(az identity show --resource-group "$RESOURCE_GROUP" \
     --name IDENTITY_NAME --query principalId --output tsv)
   ```

   b. If Chopin uses the system-assigned identity of its VM, run the following command. Replace `CHOPIN_VM_NAME` with the name of the VM:

   ```bash
   PRINCIPAL_ID=$(az vm show --resource-group "$RESOURCE_GROUP" \
     --name CHOPIN_VM_NAME --query identity.principalId --output tsv)
   ```

8. Give the identity the Storage Blob Delegator role on the account. Also give it the Storage Blob Data Contributor role, but only on the container:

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

   The second scope ends in `/blobServices/default/containers/CONTAINER`. As a result, the identity gets to this container and to no other container. A new role assignment can take a few minutes to apply.

9. Add the settings to the environment file of Chopin:

   ```bash
   SNAPSHOT_STORE_URL=https://STORAGE_ACCOUNT_NAME.blob.core.windows.net/planner-snapshots
   SNAPSHOT_STORE_CLIENT_ID=CLIENT_ID
   ```

   Replace `STORAGE_ACCOUNT_NAME` with the name of the account from step 1. Set `SNAPSHOT_STORE_CLIENT_ID` only for a user-assigned identity. Replace `CLIENT_ID` with its client ID, not its principal ID. To get the client ID, run `az identity show --resource-group "$RESOURCE_GROUP" --name IDENTITY_NAME --query clientId --output tsv`. For the system-assigned identity of the VM, do not set `SNAPSHOT_STORE_CLIENT_ID`.

10. Restart Chopin. Its log names the store and the identity. When `SNAPSHOT_STORE_CLIENT_ID` is unset, the identity is `this VM's managed identity`. Then the log tells you whether Chopin can give out credentials:

    ```text
      snapshot store: https://STORAGE_ACCOUNT_NAME.blob.core.windows.net/planner-snapshots (managed identity CLIENT_ID)
    chopin: snapshot store ready: Chopin signed a credential for https://STORAGE_ACCOUNT_NAME.blob.core.windows.net/planner-snapshots and wrote and read a blob with it
    ```

    For this check, Chopin asks Azure for a signing key one time. Then it writes and reads one blob under `_probe/_chopin/`, and tries to delete it. If Chopin could not delete the blob, the cleanup deletes it one day later. Readiness does not wait for the check. If the log shows `chopin: snapshot store can't hand out credentials:`, the rest of that line names what to change (see [Snapshot store errors](#snapshot-store-errors)).

#### Confirm that a pool machine reaches the store

The startup check of Chopin runs from the Chopin VM. Pool machines get to the store from their own subnet, so also check from one of them. These steps give the token of the machine and the probe credential to `curl` on standard input. As a result, neither of them shows in the process list. The `curl` commands that get the token or the credential start with `-q`, so that no `.curlrc` adds tracing or redirects. Run the steps with shell tracing off (`set +x`).

1. On a pool machine, as the account that runs `chopin`, set the Chopin address and read the machine token:

   ```bash
   CHOPIN_URL=https://CHOPIN_HOST
   STATE="${CHOPIN_HOME:-${XDG_STATE_HOME:-$HOME/.local/state}/chopin/connector}"
   TOKEN=$(jq -r --arg url "$CHOPIN_URL" '.servers[$url].token' "$STATE/machine.json")
   ```

   Replace `CHOPIN_HOST` with the host that the machine paired with. To list it, run `jq -r '.servers | keys[]' "$STATE/machine.json"`. The token is the secret of the machine. Keep it in this shell variable, and keep it out of tickets and logs.

2. Ask Chopin for a probe credential, with the connector protocol header and no body:

   ```bash
   PROTOCOL=$(curl -sS "$CHOPIN_URL/api/connector/version" | jq .protocol.max)
   PROBE=$(printf 'authorization: Bearer %s\n' "$TOKEN" |
     curl -q -sS --fail-with-body -X POST -H @- \
       -H "chopin-connector-protocol: $PROTOCOL" \
       "$CHOPIN_URL/api/connector/snapshot-probe")
   jq 'del(.credential.sas)' <<<"$PROBE"
   ```

   The command shows the answer without the signature of the credential. The answer names the probe prefix of the machine, where `MACHINE_ID` is the ID of the pool machine. It also tells when the credential ends, 15 minutes later:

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

   If there is an error, the answer shows `error` and `message` (see [Snapshot store errors](#snapshot-store-errors)). Chopin checks the prefix of one machine at most one time every 10 seconds.

3. Write a blob with the credential, and then read it back:

   ```bash
   URL=$(jq -r .url <<<"$PROBE")
   SAS=$(jq -r .credential.sas <<<"$PROBE")
   printf 'url = "%s/check.txt?%s"\n' "$URL" "$SAS" |
     curl -q -sS --fail --config - -X PUT -H "x-ms-blob-type: BlockBlob" \
       --data-binary "ok" -o /dev/null -w '%{http_code}\n'
   printf 'url = "%s/check.txt?%s"\n' "$URL" "$SAS" |
     curl -q -sS --fail --config - -w '\n%{http_code}\n'
   ```

   The write prints its status. The read prints the blob and then its status:

   ```text
   201
   ok
   200
   ```

   A refused request prints the one-line error of curl, for example `curl: (22) The requested URL returned error: 403`, and then its status. It never prints the URL or the answer from Azure (see [Snapshot store errors](#snapshot-store-errors)). The cleanup of Chopin deletes the blob after one day.

A `200` from the probe proves these facts:

- Azure gave the identity of Chopin a signing key for the account. The Storage Blob Delegator role allows this.
- From its own VM, Chopin wrote a blob under `_probe/MACHINE_ID/` with the credential that it returned. Chopin then read the same bytes back with that credential. As a result, the container exists, and the subnet of Chopin gets to it. The identity of Chopin can write and read there, which the Storage Blob Data Contributor role allows.

The probe does not prove that the subnet of the pool machine gets to the store. Only the write and the read in step 3 prove this. The credential can only read, create, and write under `_probe/MACHINE_ID/`. It cannot list, delete, or get to a different prefix.

#### Snapshot store errors

The following table lists the answers of the snapshot store routes, and the server log lines that give the reason. Each log line tells you what to change. A log line never contains a credential.

| Answer or log line                                                                               | Cause                                                                                                                                                                                                                                      | Fix                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Startup log: `chopin: snapshots are off:` and a reason                                           | `SNAPSHOT_STORE_URL` is not the Blob endpoint of an account and a container. Or, `SNAPSHOT_STORE_CLIENT_ID` is not a client ID.                                                                                                            | Change the part that the line names.                                                                                                                                        |
| `404 not-found`, "This Chopin has no snapshot store"                                             | `SNAPSHOT_STORE_URL` is unset, or Chopin cannot use it.                                                                                                                                                                                    | Set it, and check the startup log.                                                                                                                                          |
| `404 not-found`, "Snapshot images are off on this Chopin"                                        | A Planner asked for its saved files at `/api/connector/snapshot-store` or its `/alias`, but `SNAPSHOT_IMAGES` is not `on`. These routes need this setting and the store. The probe needs only the store.                                   | After your Linux pool machines can restore images, set `SNAPSHOT_IMAGES=on`. See [Pair Azure pool machines](pool-image-pairing.md).                                         |
| `503 snapshot-base-unavailable`, with a `Retry-After` header                                     | The repository has no base yet for the OS and the pool image of the machine. `Retry-After: 30` means that a build of a base is queued or runs. `300` means that no build runs, for example when a build left no base within the last hour. | Wait for the number of seconds in `Retry-After`. The connector asks again. If the value stays at `300`, see [Build repository bases on pool builders](pool-image-bases.md). |
| `409 snapshot-launch-legacy`, "This pool machine reports no single `image:` label"               | The machine reports no `image:` label, or more than one. As a result, it gets no base. Its Planner starts from a plain clone without snapshot images. The server logs the machine one time.                                                | Add `--capability image:VERSION` to the `chopin init` that builds the pool image. See [Set up bases](pool-image-bases.md#set-up-bases).                                     |
| `404 not-found`, "Only a pool machine has a probe prefix"                                        | The token is from the machine of a person.                                                                                                                                                                                                 | Run the probe on a pool machine.                                                                                                                                            |
| `409 connector-update-required`, "sent no chopin-connector-protocol header"                      | The request has no protocol header, or a header outside the range that Chopin accepts.                                                                                                                                                     | Send `chopin-connector-protocol` with `protocol.max` from `GET /api/connector/version`, as step 2 does.                                                                     |
| `400 invalid-request`, "This route takes no fields"                                              | The body of the probe is not empty and not `{}`.                                                                                                                                                                                           | Send no body, or `{}`.                                                                                                                                                      |
| `429 snapshot-probe-busy`, with a `Retry-After` header                                           | Chopin checked the prefix of this machine less than 10 seconds ago, or checks it now. Or, Chopin runs its maximum number of checks at the same time.                                                                                       | Wait for the number of seconds in `Retry-After`, and then ask again.                                                                                                        |
| `401 machine-revoked`                                                                            | The token is not the current token of the machine, or the machine was revoked.                                                                                                                                                             | Read the token from `machine.json` again, or pair the machine again.                                                                                                        |
| `503 snapshot-store-unavailable`                                                                 | Chopin could not give out a credential.                                                                                                                                                                                                    | In the server log, read `chopin: could not hand out a snapshot probe credential:` (or `snapshot store credential:`). Then do the fix in the matching log row of this table. |
| `503 snapshot-keys-unavailable`, with `Retry-After: 30`                                          | Snapshot encryption is on, and Chopin could not open the data key of the document. Key Vault did not answer or refused. Or, a key is wrapped under a secret that this server does not hold.                                                | In the server log, read the line `chopin: could not open the snapshot key of document`. See [Encrypt Planners' saved files](#encrypt-planners-saved-files).                 |
| Log: `Chopin couldn't reach ACCOUNT.blob.core.windows.net (its name doesn't resolve: ENOTFOUND)` | The account name in `SNAPSHOT_STORE_URL` is wrong, or the Chopin VM cannot resolve it.                                                                                                                                                     | Correct the account name.                                                                                                                                                   |
| Log: `Chopin couldn't reach ACCOUNT.blob.core.windows.net (no answer within ...)`                | The Chopin VM has no network path to the store.                                                                                                                                                                                            | Check the outbound rules of the VM.                                                                                                                                         |
| Log: `Chopin couldn't reach Azure's instance metadata service at 169.254.169.254`                | Chopin does not run on an Azure VM, or something blocks the metadata service of the VM.                                                                                                                                                    | Run Chopin on an Azure VM with a managed identity.                                                                                                                          |
| Log: `This VM's managed identity gave no token for Azure Storage (400)`                          | No identity attached to the Chopin VM has that client ID. Or, the VM has more than one identity, and `SNAPSHOT_STORE_CLIENT_ID` is unset.                                                                                                  | Set `SNAPSHOT_STORE_CLIENT_ID` to the client ID of a user-assigned identity attached to the VM (step 9).                                                                    |
| Log: `(403 AuthorizationPermissionMismatch). Give ... the Storage Blob Delegator role`           | The identity has no Storage Blob Delegator role on the account.                                                                                                                                                                            | Assign the role (step 8).                                                                                                                                                   |
| Log: `(403 AuthorizationPermissionMismatch). Give ... the Storage Blob Data Contributor role`    | The identity has no Storage Blob Data Contributor role on the container, or the container does not exist. Azure first checks a role with the container as its scope.                                                                       | Assign the role with the container as its scope (step 8). Make sure that the container exists (step 6).                                                                     |
| Log: `(403 AuthorizationFailure)`                                                                | The account does not allow the subnet of Chopin, or its public network access is `Disabled`.                                                                                                                                               | Add the service endpoint and the network rule (steps 2 and 4). Set public network access to `Enabled` (step 3).                                                             |
| Log: `(404 ContainerNotFound)`                                                                   | The container does not exist.                                                                                                                                                                                                              | Create it (step 6), or correct `SNAPSHOT_STORE_URL`.                                                                                                                        |
| A pool machine's write answers `403 AuthorizationFailure`                                        | The account does not allow the subnet of the pool machines.                                                                                                                                                                                | Add the service endpoint and the network rule for that subnet (steps 2 and 4).                                                                                              |
| A pool machine's write answers `403 AuthenticationFailed`                                        | The probe credential ended after 15 minutes.                                                                                                                                                                                               | Ask for a new credential (step 2).                                                                                                                                          |

The connector of a pool machine asks `POST /api/connector/snapshot-store` with a Planner credential. This route can also give these answers:

- `409 microvm-required`, when the connector does not run each agent in its own sandbox.
- `409 credential-invalid`, when the Planner credential, its document, or its reset no longer match.
- `409 run-unknown`, when Chopin no longer runs that Planner on the machine.

#### How the snapshot store works

- **The identity of Chopin** needs exactly two roles. Azure checks the requests of a credential against the roles of its signer:
  - Storage Blob Delegator on the account, to get a signing key.
  - Storage Blob Data Contributor on the container.
- **Pool VMs get no storage role.** A pool machine asks `POST /api/connector/snapshot-store` with the Planner credential of the document that it runs. Chopin answers only when `SNAPSHOT_IMAGES=on` and `SNAPSHOT_STORE_URL` is set. The probe, `POST /api/connector/snapshot-probe`, needs only the store. The answer is a user delegation SAS with these properties:
  - It reads, creates, and writes only under `REPOSITORY/DOCUMENT/`. `REPOSITORY` is the ID of the repository, and `DOCUMENT` is the ID of the document.
  - It never lists or deletes.
  - It lasts no longer than that Planner credential, and 15 minutes at most.
  - It names the machine and the document in the logs of the storage account.

  The answer names the chain that the Planner saves to. It includes a signed record of the files to restore. The record names the helper key of the machine that gets it, and expires after five minutes. These fields describe the base:
  - The `base` field gives the machine a read-only SAS, and a separate signed record for its prepared starting image.
  - The `id` field names the image for the helper.
  - The snapshot store uses `contentId`, `rawSha256`, and `compactSha256` to identify the stored base and check its files.
  - `commit` names the repository commit that the base was built from.

  A reset of a Planner starts a new chain. A Planner that starts without an image grant does not change to snapshot images during that launch.

  The repository of a Planner possibly has no base yet for the OS and the pool image of the machine. Then the Planner gets `503 snapshot-base-unavailable`. Chopin asks for a build of that base, unless a build of it left no base within the last hour. While a build is queued or runs, the answer says so and has `Retry-After: 30`. If no build is queued or runs, the answer says so and has `Retry-After: 300`.

  A pool machine can report no `image:` label, or more than one. A Planner on that machine gets `409 snapshot-launch-legacy`, and starts from a plain clone without snapshot images. Chopin logs that machine one time, with the fix. See [Build repository bases on pool builders](pool-image-bases.md).

  If a Planner already has saved files, it waits until a Linux pool machine can restore them. If no such machine is available, the Planner stays in the queue. Chopin posts one line in Chat, and does not start the Planner without those files. If you turn snapshot images off, Chopin tells Chat before the Planner starts without the files from its earlier runs.

  The store can have one newer generation that Chopin did not accept. Then the restored files can become a new generation. These rules apply:
  - The connector calls `POST /api/connector/snapshot-store/alias` with `action: "begin"` before it publishes, and with `action: "finish"` after.
  - Before Chopin accepts the result, it checks the manifest of the restored saved point against its signed record.
  - Chopin also checks that the new generation holds exactly that content, as the engine writes it, with no checkpoint attestation of its own.
  - The generation keeps the original signer.

  The connector runs the snapshot engine on the host with explicit settings. The Planner gets only the mounted work and home folders. It does not get the image, the helper socket, or the storage credentials. These rules apply:
  - A backend restart on the same machine keeps the mounted files, if the connector confirms one condition. The mount must still belong to the active chain of that Planner.
  - Before the connector uploads a save, it checks the saved files for every credential that it holds for the launch. This includes the key in the address that the Planner uses to get to the snapshot service of the connector.
  - If the connector finds a credential, it does not upload that save. It keeps the files on the machine.
  - `chopin connect --env` values are settings, not secrets. The connector does not check them.

  During **Restoring saved files**, Chopin waits for the machine to restore the signed generation. These rules apply:
  - The wait for the snapshot store does not count as a failed machine start, and does not extend the start deadline.
  - If the store is not available, Chopin reports it in Chat at most one time each UTC day.
  - If the store refuses a save, the files stay unsaved on the current machine.

  Clients of the API of Chopin can list and restore the saved points of a Planner through two routes. Any person who can read the document can list them. A restore needs write access. While snapshot images are off, both routes answer `404 snapshot-images-off`.

  To list the saved points of a document, run this command:

  ```bash
  curl --fail-with-body -sS https://CHOPIN_HOST/api/channels/DOCUMENT_ID/agent/saved-points \
    -H "Cookie: $CHOPIN_COOKIE"
  ```

  The answer lists them under `savedPoints`, the oldest first, for example:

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

  Each saved point has these fields:
  - `generation`.
  - `savedAt`: when Chopin saved it.
  - `turn`: the Planner turn that it was saved after.
  - `restoredFrom`: for a saved point that was itself a restore, the saved point that it restored.

  `latest` names the newest saved point. `restoring` names a restore that waits for the next wake of the Planner.

  To restore a saved point, a writer sends its generation:

  ```bash
  curl --fail-with-body -sS -X POST https://CHOPIN_HOST/api/channels/DOCUMENT_ID/agent/rollback \
    -H "Cookie: $CHOPIN_COOKIE" -H "Origin: https://CHOPIN_HOST" \
    -H "Content-Type: application/json" -d '{"generation": GENERATION}'
  ```

  Replace the following:

  - `CHOPIN_HOST`: the host name of your server. The `Origin` header must be the address of Chopin itself.
  - `DOCUMENT_ID`: the ID of the document.
  - `GENERATION`: the `generation` of a saved point.
  - `CHOPIN_COOKIE`: a signed-in session cookie as `NAME=VALUE`, from the browser cookies for `CHOPIN_HOST`. Copy its name and value as the browser shows them. Examples are `__Host-chopin_session=VALUE` over HTTPS, `chopin_session=VALUE` over plain `http://`, and `chopin_session_PORT=VALUE` with `AUTH_MODE=local`, where `PORT` is its port. The cookie signs in as you, so keep it as secret as a password.

  With `--fail-with-body` (curl 7.76 or later), curl prints the refusal of Chopin, which says what to change.

  Chopin answers `202 {"restoring": GENERATION}`. It releases the runner of the Planner the usual way. As a result, the runner saves its latest files first, and every later saved point stays. The next wake of the Planner, from a message or a build, restores that saved point and records it as the newest. If you ask for the latest saved point, Chopin answers `200 {"latest": GENERATION}` and withdraws a restore that waited. Chopin refuses a restore in these cases:

  - `409 planner-busy`: The Planner is in a turn. Wait for the turn to finish, or stop it.
  - `404 saved-point-not-found`: The generation is not a saved point of the current chain of the Planner. List the saved points again.
  - `409 saved-points-busy`, with `Retry-After: 30`: The last save of a lost machine, or a cleanup, is not settled yet. Ask again after the wait.
  - `404 snapshot-images-off`: Snapshot images are off on this Chopin. The operator must set `SNAPSHOT_IMAGES=on`.

  Chat names the restored saved point and when Chopin saved it.

  A person with write access to the repository can also start a new document of the same repository from a saved point. Its Planner starts from the files of that saved point, and its programs start again. The memory of a Planner never moves to a different document. To start the document, create it with `fork`:

  ```bash
  curl --fail-with-body -sS -X POST https://CHOPIN_HOST/api/repositories/OWNER/REPOSITORY/channels \
    -H "Cookie: $CHOPIN_COOKIE" -H "Origin: https://CHOPIN_HOST" -H "Content-Type: application/json" \
    -d '{"title": "TITLE", "fork": {"document": "DOCUMENT_ID", "generation": GENERATION}}'
  ```

  Replace `OWNER` and `REPOSITORY` with the owner and the name of the repository. Replace `TITLE` with the title of the new document. Replace `DOCUMENT_ID` and `GENERATION` with the source document and its saved point.

  Chopin answers `201` with the new document on Linux, as for any document. These rules apply:
  - The first wake of its Planner reads the saved point from the files of the source document, through a read-only credential.
  - Its first save keeps those files as its own first saved point.
  - Until that save, the cleanups of the source keep the files of the saved point, even after a reset of the source. A reset of the Planner of the new document releases them first.

  Chopin refuses before it makes the document in these cases:

  - `404 snapshot-images-off`: This Chopin keeps no saved points. The operator must set `SNAPSHOT_IMAGES=on` and `SNAPSHOT_STORE_URL`.
  - `409 fork-unavailable`: One of these conditions applies:
    - The body asks for `"os": "windows"`.
    - Snapshot encryption is on, and the pool has no copier (see the copier setup in this section).
    - The source runs on Windows.
    - Chopin saved the files of the source with encryption on, and encryption is off now. Or, Chopin saved them before encryption was turned on.
    - No snapshot engine of a pool machine can start a document from a saved point yet. The connector of a pool machine advertises fork support with `snapshot:fork` only when it gives the new Planner its own identity before networking starts. The identity is a host name, a machine ID, and SSH host keys.
  - `404 saved-point-not-found`: The current chain of the source has no such saved point.
  - `404 fork-source-not-found`: The repository has no document with that ID.
  - `409 saved-points-busy`, with `Retry-After: 30`: A cleanup of the saved files of the source is in progress. Ask again after the wait.

  The first wake of the fork goes only to a pool machine that advertises `snapshot:fork`. A machine without this capability gets `409 snapshot-fork-unsupported`, and the Planner waits for a machine that can. If no pool machine advertises `snapshot:fork`, for example after a rollback to an older pool image, these steps occur:
  1. The Planner stops its wait.
  2. The wake returns `409 snapshot-fork-unavailable`.
  3. Chat reports why, until the pool updates or a person resets the Planner.

  The wake response includes `fork`, a read-only source credential with `chain` and `generation`. It also includes a record for the new document at generation 0. A person can delete the source document, or the encryption setting can change, before that wake. Then Chat reports why and asks for a reset of the Planner. While snapshot images are off, the Planner waits, and does not start without its saved point.

  With snapshot encryption on, the Planner of the new document never gets the key of the source. A copier makes the first saved point of the new document. A copier is a pool machine of the copier set of the pool. It takes one copy, starts no guest for it, and is spent after the copy.

  To add a copier set, do these steps:
  1. Build a pool image with `chopin init --capability role:copier` (see [Stage the image](chopin-cli.md#2-stage-the-image-chopin-init)).
  2. Deploy the image in its own Flexible scale set that pairs by VM identity.
  3. Set `POOL_COPIER_SCALE_SET` to the ARM ID of that scale set, inside `CHOPIN_POOL_ATTESTATION_RESOURCES`. An example is `/subscriptions/SUBSCRIPTION/resourceGroups/GROUP/providers/Microsoft.Compute/virtualMachineScaleSets/COPIER_SET`.

  The scaler must send the scale set of each VM as `scaleSet` during the mapping (see [Scaler registration](pool-image-pairing.md#scaler-registration)). Chopin gives copier status only when the recorded `scaleSet` matches, on each copy. It never uses the VM name or `role:copier` for this. After the mapping, it does not check the Azure membership or the image again. Copiers get sealed source keys. As a result, only trusted operators can be allowed to do these things:

  - Provision a VM, or add a VM to the copier set, or attach its managed identity.
  - Change its image.
  - Control a running member, for example through VM extensions or Run Command.
  - Submit the mappings of the scaler. This means to hold a scaler token.

  Role assignments on the scale set alone do not cover all of these. Before you turn snapshot encryption on, do these steps:
  1. Audit who can do these things.
  2. Put the copier set in its own resource group.
  3. Scale the copier set with a dedicated identity, so that the roles of the pool scaler cannot get to copiers.

  Chopin never puts Planners, builds, investigations, or base builds on copiers. It gives copies only to machines that it never leased as runners or builders. While snapshot encryption is on, fork requests fail with `409 fork-unavailable` in two cases, and Chopin creates no document:
  - `POOL_COPIER_SCALE_SET` is unset. The error names `POOL_COPIER_SCALE_SET`.
  - No unspent copier that advertises `snapshot:fork` is online. The error is `"Chopin can't start a document from a saved point while snapshot encryption is on and the pool has no copier: a machine of its copier set copies sealed saved points. Its operator adds the copier set."`.

  If forks continue to fail after you add copiers, do these checks:
  - Make sure that the scaler mapped each copier VM with `scaleSet` after `GET /api/connector/version` advertised `"poolVmScaleSet": true`. Unmapped `role:copier` VMs stay idle. Delete them, so that the scaler maps new VMs with `scaleSet`.
  - Each copy spends its copier. Size the copier set for the number of forks that you expect at the same time. Replace spent copiers quickly. A failed fork request can try again after a copier is available again.

  A copier requests work at `POST /api/connector/fork-copy`. Chopin first checks on GitHub that the starter of the fork still has read access to the repository. If Chopin cannot confirm this, it stops the copy with a Chat notice. Then Chopin gives only what the copy needs:

  - The disk key of the source, and a read-only credential for its files.
  - The disk key of the new document, and a credential to write its files.
  - The base key of the repository, and a read-only credential for its base.
  - `expiresInMs`: the time that the copy has left, by the database clock of Chopin. The copier times its work from this value.

  The copier writes generation 1 for the new document. It reports to `POST /api/connector/fork-copy/report` within 1 hour, by the database clock. These rules apply:
  - Chopin records the copy only if the helper of the copier signed that exact saved point and the store head matches. If not, Chopin answers `409 fork-copy-refused`, and a different copier can try again. In both cases, the copier is spent.
  - If a person revokes the signer of the source saved point, the copies end (`409 fork-copy-ended` / `409 snapshot-signer-revoked`). Chat then asks for a reset of the Planner.
  - The wakes of the fork return `503 snapshot-settlement-pending` until two things occur. Chopin records the copy. The scaler reports, through `POST /api/pool/machines/:id/deleted`, that each copier that held the source key is deleted ([Pool API](chopin-cli.md#operator-and-scaler-endpoints)).

  The wake answer for a restore carries `rollback: { "head": N }`, where `N` is the newest generation in Chopin. It also carries a record that names the target saved point. These steps occur:
  1. The connector runs `atomic snapshots host rollback`. This publishes generation `N + 1`, or `N + 2` after a save that Chopin did not accept.
  2. The connector reports to `POST /api/connector/snapshot-store/rollback` (`planner`, `from`, `generation`). A restore that a newer restore replaced returns `409 snapshot-rollback-changed`.
  3. Chopin reads the store head. It records the head only when it holds the exact accepted saved point, with no checkpoint attestation of its own. If not, Chat reports a failed verification, and the Planner stays on its latest saved point.

  A machine can disappear before it confirms its last save. Then Chopin checks for that save with a separate read-only credential. If Chopin cannot get to the store, the next wake tries again. While that check is pending, the route returns `503 snapshot-settlement-pending`, and does not authorize a restore. If Azure refuses a storage credential, the route returns `503 snapshot-store-unavailable`.

  You can revoke a machine with `POST /api/pool/machines/MACHINE_ID/revoke`, where `MACHINE_ID` is the ID of the machine. If you do this while snapshot images are on, Chopin blocks new grants for the files that the machine signed. When you retire a drained machine, its saved files are not blocked. If Chopin cannot find the pinned starting image, or its signer is revoked, the Planner does not start. Chat then tells how to reset it. A live chain keeps the starting image that it was created with, even when the repository has a newer base.
- **Cleanup:** At most one time each hour, the Chopin process that holds the writer lease deletes the saved files that nothing needs. It also deletes probe prefixes older than one day. A document keeps each recorded generation of its current chain. As a result, you can still restore each saved point of its Planner. An archived document keeps its chain.

  A cleanup deletes these items:

  - Chains that a Planner reset left behind.
  - Saves that Chopin never recorded. An example is a save that a runner made before it lost its lease.
  - Memory images (`memory/ID/`) that no wake can continue from. These are an image that a wake consumed, an image whose key Chopin erased, and an image whose ID Chopin issued but no save recorded. They also include each image other than the image of the chain head.
  - Everything in the prefix of a deleted document.
  - Bases that no Planner needs, and the folders of builds that recorded no base. See [Storage that bases take](pool-image-bases.md#storage-that-bases-take).

  These rules stop a cleanup from deleting what a Planner needs:

  - Chopin cleans the prefix of one document at a time. It does this only while no runner lease of the document is live, and no last save of a lost runner waits for its check. If the Planner of a document stays awake, Chopin cleans the document after its runner sleeps. While Chopin cleans a document, wakes wait with `503 snapshot-settlement-pending`, and no saves record. Each pass deletes 1,000 blobs at most, so that waits stay short.
  - Chopin cleans the bases of a repository only while no build of it is in progress. During the cleanup, no builder of the repository starts, and no new chain starts from a base.
  - In an existing document, Chopin deletes only prefixes that the engine owns: `heads/`, `manifests/`, `data/`, and the `memory/mem-HEX32/` directories that Chopin issued. Paths that Chopin did not issue stay.
  - The memory image of the chain head stays while a wake can still continue from it. This is true while Chopin keeps its key and no wake consumed it. A wake consumes the image when it starts to continue from it, before Chopin knows that this works. As a result, Chopin also deletes an image whose resume failed, and the next wake starts that Planner from its saved disk. A cleanup runs only while no runner lease of the document is live, and wakes wait for it. As a result, no image is recorded, continued, or given an ID while a cleanup runs.
  - Before its first delete, Chopin writes the list of what it deletes in PostgreSQL. Each blob has the ETag that Chopin listed it with. The wakes of the document wait until Chopin resolves each planned delete. A delete is resolved when Azure deletes the blob, when the blob is already gone, or when its ETag changed.
  - Chopin deletes each blob only with the ETag that it listed. As a result, a blob that something wrote since then stays, and Chopin counts its item as complete.
  - These items keep all their files:
    - A prefix whose listing Chopin cannot read fully.
    - A document whose recorded manifest Chopin cannot read, or whose manifest is different from the recorded manifest.
    - A document whose current head, or the manifest that the head names, is there but Chopin cannot read it. The file is too large to read fully, or its form is not known.
  - A document keeps all its files if a kept save refers to a missing data object, or its head refers to a missing manifest. This can occur after drift in the names of encryption keys. Chopin then logs `chopin: the snapshot store's cleanup kept every saved file of N documents whose kept saves name files the store doesn't hold` with those IDs. Chopin tries the cleanup again after all referenced objects exist.
  - A top-level name that starts with `_` is never the name of a repository.
  - On an account with a hierarchical namespace, Chopin deletes the files first. Then it deletes the empty folders, the deepest first, and the own folder of a deleted document last. A folder that something wrote to since then stays.
  - Chopin never deletes a saved file of a Planner because of its age, and no clock decides which files Chopin deletes. Only the check files of the snapshot probe go after one day.

  When a cleanup fails, Chopin logs one line, `chopin: could not sweep the snapshot store:`, and the reason. These rules apply:

  - If a cleanup of a document, or of the bases of a repository, fails, Chopin tries again one minute later. An example is when Azure does not answer a delete.
  - A cleanup can write its list but not finish it, because it failed or its server process stopped. The next cleanup, in any server process, finishes that list first. Until then, the wakes of the document continue to wait, because a delete without an answer can still occur.
  - Azure can refuse the deletes of a cleanup that Chopin started. An example is when the identity of Chopin does not have the Storage Blob Data Contributor role. Chopin then ends that cleanup, logs the fix, and tries again one hour later. A refusal while Chopin finishes an unfinished cleanup does not end it. Chopin tries again every minute and logs the fix.
  - If Chopin cannot list the store at all, for example when it gets no token, it tries again one hour later.

  Chopin logs each configuration error one time. The startup check or a cleanup logs it, whichever finds it first. Neither logs it again until a cleanup works again.
- **Storage for each document:** Each cleanup records what the prefix of each document holds after the cleanup. An operator, or a pool status token, reads it with `GET /api/pool/snapshot-storage`. The answer contains these fields:
  - `store`: `"on"` or `"off"`. It is `"off"` while `SNAPSHOT_STORE_URL` is unset, and also when it is set but Chopin cannot use it.
  - The total `bytes`.
  - `documents`: an array with one record for each document, the largest first. Each record has `document`, `repository`, `bytes`, `objects`, and `measuredAt`, the time of its last cleanup.
  - With snapshot encryption on, `unreadable`: the documents that the last cleanup kept whole because it could not read them (see [Encrypt Planners' saved files](#encrypt-planners-saved-files)).

  A document that no cleanup measured yet is not in the list. To read the list, run this command:

  ```bash
  curl -fsS -H "Authorization: Bearer $POOL_STATUS_TOKEN" https://CHOPIN_HOST/api/pool/snapshot-storage
  ```

  Replace `CHOPIN_HOST` with the host name of your server. `POOL_STATUS_TOKEN` holds a pool status token.
- **Repository bases:** With `SNAPSHOT_IMAGES=on`, the bases of each repository are under `REPOSITORY/_bases/BASE_ID/`. Pool builders write them. The cleanup deletes them after no Planner needs them. See [Storage that bases take](pool-image-bases.md#storage-that-bases-take).
- **Runner network fence (`POST /api/connector/planner/fence`):** A live, unspent pool runner that is leased for a document posts `{ "document": "DOCUMENT_ID" }` with its machine token. With this call, it checks whether earlier runners of the same Planner ended. These answers are possible:
  - `{ "open": true }`: Each earlier runner is spent, and each GitHub App token issued to them is known to be ended. A token is ended when Chopin recorded it as ended, or the server that leased that runner confirmed it as revoked or expired. Without a GitHub App, there are no tokens to wait for.
  - `{ "open": false, "waiting": "earlier-runner-live" | "earlier-runner-tokens", "runner": "MACHINE_ID", "retryAfterMs": MS }`: An earlier runner, or its tokens, are still live.
  - `404 not-found`: The caller does not hold the live lease.
  - `machine-revoked`: The machine is revoked.

<a id="whats-next"></a>

#### Next steps

- To configure pool machines, see [Hosted runner pool and `chopin` CLI](chopin-cli.md).
- To check the path from a pool machine to the store again, do [Confirm that a pool machine reaches the store](#confirm-that-a-pool-machine-reaches-the-store) again. Do this, for example, after you change its subnet.

### Writer lease

PostgreSQL holds one `chopin:writer` lease. The lease has a TTL of 30 s, and the holder renews it every 10 s. Stop Chopin before you restore backups. After a crash, wait up to 30 s for the lease to expire before a different process becomes the writer.

#### Encrypt Planners' saved files

To enable snapshot encryption, set `SNAPSHOT_KEY_VAULT_KEY` or `SNAPSHOT_KEY_FILE`. Chopin then gives each document a random 32-byte data key. Chopin stores the data key only wrapped under that wrapping key, and binds it to the document. As a result, a different document cannot use the key. When you delete a document, Chopin deletes its keys permanently.

Chopin gives a data key to a Planner, a fork copier, or a base builder only when these conditions are true:

- All machine, lease, and credential checks pass.
- The connector confirms that it keeps the key only in memory. Swap is off, it uses a private folder in memory, and the engine gets the key from a file.

A machine that does not meet these conditions gets `409 snapshot-keys-unfit`. The Planner then waits for a machine that meets them. Keep swap disabled on pool VMs that run encrypted Planners.

The snapshot engine seals the manifests under the document key, and writes opaque objects that are addressed by their content. Chopin opens manifests only for a short time, for the verification of saves and for cleanup. This needs one Key Vault unwrap for each document in each cleanup. If the key of a document is not available or cannot be read, the cleanup skips that document and logs its ID. `GET /api/pool/snapshot-storage` then reports the document under `unreadable` (`keyUnavailable` / `unopened`, with `measuredAt`).

Enable snapshot images and encryption together, before Planners save files. Each chain keeps the encryption mode that it started with. If you change the encryption setting after that, the chain gets `409 snapshot-encryption-changed`, and Chat shows a notice one time. Then reset the Planner, or restore the earlier encryption setting.

Each repository also has a wrapped base key. A builder seals each base that it publishes under that key. The Planners of the repository read the base with the same key. Before Chopin records a base, it opens the descriptor and the compact image of the base with the key. It refuses a base that is not sealed under the key.

The base key is bound to the ID of the repository, and to a random deployment ID. The deployment ID is a single row in `snapshot_deployment`. As a result, neither the wrapping key alone nor the database alone opens bases. These rules apply:

- If `snapshot_deployment` is missing while base keys exist, Chopin does not start. It tells you to restore `snapshot_deployment` from a backup.
- A database that has only document keys makes the deployment ID when it makes the next base key.

To restore only that table from a backup in custom format (`pg_dump --format=custom`), run this command. Replace `BACKUP_FILE` with the path of the backup:

```bash
pg_restore --data-only --table=snapshot_deployment --dbname="$DATABASE_URL" BACKUP_FILE
```

> [!CAUTION]
> The wrapping key is the Key Vault key or the file of the secret. If you lose it, nobody can read the saved files of any Planner again. Keep a backup of it in the same place as the backup of `SESSION_ENCRYPTION_KEY`.

Before you begin, configure the snapshot store and `SNAPSHOT_IMAGES=on`. Then choose one wrapping key:

- **A Key Vault key**, for a deployment on Azure. Create an RSA key, for example `chopin-snapshot-keys`. Give the managed identity of Chopin only `wrapKey` and `unwrapKey` on it, as for [stored credentials](#seal-stored-credentials-under-a-key-vault-key). Use a separate key, not the key that seals stored credentials.
- **A local secret**, for self-hosting. Make the secret in its own folder, in a file that only the user of Chopin can read:

  ```bash
  mkdir -p /etc/chopin/snapshot-keys
  openssl rand -hex 32 > /etc/chopin/snapshot-keys/key && chmod 600 /etc/chopin/snapshot-keys/key
  ```

  Chopin accepts the secret as 64 hex digits (as in this example), as base64, or as 32 raw bytes. If Chopin runs in Docker, give the file to the user of the container, UID `1000` (`chown 1000 /etc/chopin/snapshot-keys/key`). Mount the folder as read-only: add `--volume /etc/chopin/snapshot-keys:/etc/chopin/snapshot-keys:ro` to `docker run`.

To turn encryption on, do these steps:

1. Set `SNAPSHOT_KEY_VAULT_KEY` to the identifier of the Key Vault key without its version, for example `https://VAULT.vault.azure.net/keys/chopin-snapshot-keys`. Or, set `SNAPSHOT_KEY_FILE` to the file of the secret, for example `/etc/chopin/snapshot-keys/key`. Either setting turns encryption on. Chopin wraps under the newest version of the key, so it refuses an identifier that names a version.
2. Deploy. Chopin does not start, and tells you what to correct, in these cases:
   - Both kinds of key are set.
   - One kind is set but empty.
   - The secret is not 32 bytes.
   - `SNAPSHOT_IMAGES` is not on.
   - Chopin cannot use `SNAPSHOT_STORE_URL`.

   Without a key, a store that Chopin cannot use only turns snapshots off.

Make sure that Chopin keeps the keys of documents. After a Planner wakes on a pool machine, run this query against the database of Chopin, for example with `psql "$DATABASE_URL"`:

```sql
SELECT purpose, version, wrapper_id FROM snapshot_keys ORDER BY document LIMIT 5;
```

Each row names the purpose of a key (`disk`), its version, and the wrapping key that it is wrapped under. The wrapping key is a Key Vault key version, or `local:` and the ID of the secret.

To rotate the wrapping key, do these steps:

1. Give Chopin the new key:
   - **A Key Vault key:** Create a new version of it. Keep the older versions enabled.
   - **A local secret:** First move the current secret to a different name. Then make a new secret in its place:

     ```bash
     mv /etc/chopin/snapshot-keys/key /etc/chopin/snapshot-keys/key.previous
     openssl rand -hex 32 > /etc/chopin/snapshot-keys/key && chmod 600 /etc/chopin/snapshot-keys/key
     ```

     In Docker, give the new file to UID `1000` again. Set `SNAPSHOT_PREVIOUS_KEY_FILE=/etc/chopin/snapshot-keys/key.previous`, keep `SNAPSHOT_KEY_FILE` as it is, and deploy. If the two files hold the same secret, Chopin does not start. This occurs if the new secret overwrote the old secret.
2. Wait while Chopin wraps every key again under the new key. It does the keys of documents first, and then the base keys of repositories. These rules apply:
   - The server that holds the writer lease does up to 500 keys of both kinds together every 5 minutes. As a result, 10,000 keys take about 100 minutes.
   - No key itself changes, so you lose no saved file and no base.
3. Make sure that no key of either kind is still under the old key. Run this query against the database of Chopin, for example with `psql "$DATABASE_URL"`:

   ```sql
   SELECT wrapper_id, count(*)
   FROM (SELECT wrapper_id FROM snapshot_keys UNION ALL SELECT wrapper_id FROM snapshot_base_keys) AS keys
   GROUP BY wrapper_id;
   ```

   The query must show exactly one row, with the new `wrapper_id`. This is the newest Key Vault key version, or the `local:` ID of the new secret. Until then, a base key can still be under the old key. If you retire the old key too soon, nobody can read the bases that are sealed under it.
4. Retire the old key:
   - **A Key Vault key:** Disable its older versions.
   - **A local secret:** Unset `SNAPSHOT_PREVIOUS_KEY_FILE` and deploy. Then delete the old secret: `rm /etc/chopin/snapshot-keys/key.previous`.

When Key Vault does not answer or refuses, a wake answers `503 snapshot-keys-unavailable` with `Retry-After: 30`. The server logs the reason.

### When the database is unavailable

The failover or the maintenance restart of a managed PostgreSQL refuses connections for seconds or minutes. Chopin continues to serve through a short outage. After a long outage, it recovers without help:

- **Up to 15 s:** The server continues to serve. These rules apply:
  - Dropped saves try again while the writer lease holds.
  - Editor edits without an acknowledgement replay when the editor connects again.
  - Other requests that need the database return `503` with `Retry-After`.
    - Sign-in routes can use `1` s.
    - OAuth returns `temporarily_unavailable`.
    - `/mcp` returns a JSON-RPC error.
    - Other `/api/` routes return `Retry-After: 5` and `{"error": "storage is unavailable"}`.
  - Clients must add jitter before they try again. They must also check whether calls that change data already completed.
- **Longer than 25 s:** The server loses its writer lease and stops. This occurs between 15 s and 25 s, as a function of the last renewal.
- **Readiness:** After startup, `/api/health/ready` stays `200` while the process holds the writer lease and does not drain. This is also true during short problems with the database, when routes that need the database return `503`. The endpoint changes to `503` only when the process drains or loses the lease.
- **A sign-in renewed during the outage:** Chopin can fail two times to store a renewed GitHub token. Then Chopin ends the sign-in and revokes the new token. It logs `[sessions] storage didn't confirm the renewed sign-in SESSION_ID… (sealed under FORM) twice: it ends, and its new grant is revoked`.
- **After the server stops:** Processes that start, or that run with `HANDOVER=wait`, wait for PostgreSQL and do not exit. They claim the lease within about 5 s after PostgreSQL is available again. If connections hang at the 10 s connect timeout, this takes about 15 s. Docker sets `BUN_CONFIG_DNS_TIME_TO_LIVE_SECONDS=5`, so that DNS changes during a failover show faster than the default of 30 s in Bun. When you run from source, also set this variable.

While a process waits, the server log tells where it tries to connect and why it cannot. Then it tells how long the wait took:

```text
chopin: can't reach the database at pg.internal:5432 (failed to connect); trying again until it answers
chopin: the database at pg.internal:5432 answered after 142 s (37 tries)
```

The process logs that it waits every 30 s. A wrong host in `DATABASE_URL` looks the same as a database that is down. As a result, check the host that the log names. A wrong password or database name stops the process immediately, and the log tells which:

```text
chopin: storage could not start - cannot check storage: the database refused the password (28P01)
```

Your PostgreSQL can keep a standby in a different availability zone. Then a failover leaves the primary in the zone of the standby. Each commit then crosses zones and takes about 2.5 times as long. This lowers the number of edits that the server can save each second. After a failover, at a quiet time, move the primary back to the zone of the server. For example, with Azure Database for PostgreSQL flexible server, run this command:

```bash
az postgres flexible-server restart --resource-group RESOURCE_GROUP --name SERVER_NAME --failover Planned
```

Replace `RESOURCE_GROUP` and `SERVER_NAME` with the resource group and the name of the database server. A planned failover refuses connections for about 20 s. The server usually serves through this.

### Seal stored credentials under a Key Vault key

Chopin stores the credentials that it holds for people and launches in PostgreSQL, in encrypted form. These are the GitHub tokens of sign-ins, the keys and sign-in tokens of AI accounts, and the repository database passwords of launches. By default, Chopin encrypts each credential with a key derived from `SESSION_ENCRYPTION_KEY`. As a result, a person with that key and a copy of the database can open every credential.

With `CREDENTIAL_SEAL=key-vault`, Chopin encrypts each credential again, under a random key for that credential only. Azure Key Vault encrypts that random key under a Key Vault key that the server cannot read. Then a copy of the database and `SESSION_ENCRYPTION_KEY` are not sufficient to open a credential that is sealed under the Key Vault key. Key Vault is also necessary. Also, only a server that holds `SESSION_ENCRYPTION_KEY` can make a credential that opens. Credentials that Chopin sealed earlier with `SESSION_ENCRYPTION_KEY` do not move, and they still open with that key.

Before you begin, make sure that you have these items:

- The [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli), signed in with `az login`.
- A Key Vault, and permission to create keys in it. On a vault that uses Azure role-based access control, you need the **Key Vault Crypto Officer** role. On a vault that uses access policies, you need an access policy with the `create` key permission. To disable or enable key versions later, add `update` to that policy.
- On a vault that uses Azure role-based access control, permission to create a custom role and assign it. You need **Owner** or **User Access Administrator** on the scope. **Role Based Access Control Administrator** can assign roles but cannot create them. With that role, assign the built-in **Key Vault Crypto Service Encryption User** role. That role also lets the identity read the public part of the key.
- A managed identity on the host that runs Chopin, and its object (principal) ID. If the host has more than one managed identity, set `AZURE_CLIENT_ID` to the client ID of this identity.

To seal stored credentials under a Key Vault key, do these steps:

1. Create an RSA key that can only wrap and unwrap other keys:

   ```bash
   az keyvault key create --vault-name VAULT --name chopin-credentials --kty RSA --size 3072 --ops wrapKey unwrapKey
   ```

   Replace `VAULT` with the name of your vault. The command prints the `kid` of the key, for example `https://VAULT.vault.azure.net/keys/chopin-credentials/VERSION`.
2. Let the managed identity of the server wrap and unwrap with that key, and nothing more:

   - **Azure role-based access control:** Create a role with only those two actions. Then assign it on the key:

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

     If you can assign roles but cannot create them, assign the built-in **Key Vault Crypto Service Encryption User** role on the key. This role also lets the identity read the public part of the key:

     ```bash
     az role assignment create --assignee-object-id PRINCIPAL_ID --assignee-principal-type ServicePrincipal \
       --role "Key Vault Crypto Service Encryption User" \
       --scope "$(az keyvault show --name VAULT --query id -o tsv)/keys/chopin-credentials"
     ```

   - **Access policies:** Grant only those two permissions. An access policy applies to every key in the vault:

     ```bash
     az keyvault set-policy --name VAULT --object-id PRINCIPAL_ID --key-permissions wrapKey unwrapKey
     ```

   Replace `SUBSCRIPTION_ID` with the ID of your subscription. Replace `PRINCIPAL_ID` with the object (principal) ID of the managed identity.
3. Set `CREDENTIAL_KEY_VAULT_KEY` to the identifier of the key without its version, for example `https://VAULT.vault.azure.net/keys/chopin-credentials`. Do not set `CREDENTIAL_SEAL`. Deploy. These rules apply:
   - The server does not start if the identifier has a version. Chopin seals new credentials under the newest version of the key, and a version in the identifier would pin all credentials to one version.
   - After the deploy, each process can open credentials sealed under the key. Each process still seals new credentials with `SESSION_ENCRYPTION_KEY`.
4. Wait for the deploy to finish, so that no process without `CREDENTIAL_KEY_VAULT_KEY` still runs. Such a process cannot open a credential sealed under the key.
5. Set `CREDENTIAL_SEAL=key-vault`, and deploy. From then on, Chopin seals each credential that it stores or updates under the key. Credentials that Chopin stored earlier do not change, and they still open.

Make sure that Chopin seals new credentials under the key. Sign in to Chopin in a browser. Then run this query against the database of Chopin:

```sql
SELECT get_byte(credential_ciphertext, 0) AS envelope FROM web_sessions ORDER BY created_at DESC LIMIT 1;
```

`2` means that Chopin sealed your sign-in under the Key Vault key. `1` means that Chopin sealed it with `SESSION_ENCRYPTION_KEY`.

To stop the seal of new credentials under the key, set `CREDENTIAL_SEAL=local` and deploy. Credentials sealed under the key still open. While any stored credential is sealed under the key, keep the items in this list. A process that opens such a credential for the first time needs both:

- `CREDENTIAL_KEY_VAULT_KEY`, set.
- The key and each of its versions, enabled.

To disable a version or unset the key, retire it first (see [Retire a key version or the key](#retire-a-key-version-or-the-key)).

Each process keeps unwrapped credential keys in a cache for up to 10 minutes. It drops an expired key at the next Key Vault call. These rules apply:

- A `HANDOVER=wait` standby prepares up to 512 keys of each kind every 5 minutes, when it can. It does not open credentials, and it does not ask Key Vault about entries sealed with `SESSION_ENCRYPTION_KEY`.
- When you disable a key version, Key Vault blocks new unwraps immediately. But processes that hold keys in their cache can still use them for up to 10 minutes. To stop this, restart all processes, including standbys.

During a Key Vault outage, or when `CREDENTIAL_KEY_VAULT_KEY` is missing, Chopin never deletes the affected credentials. They work again automatically after the problem ends. Until then, these rules apply:

- The affected sign-in and AI routes return `503` (`"Chopin can't open stored sign-ins now"` / `credential-unavailable`).
- Keys in the cache continue to work for up to 10 minutes.
- Renewals check Key Vault before they call providers, so that tokens are not lost.
- Chopin logs the Key Vault cause, for example `ForbiddenByFirewall`, at most one time each minute for each credential type.
- For sign-ins that startup blocked, Chopin tries to open them again, one at a time, every 30 seconds.

#### Retire a key version or the key

Retire a form before you disable a version of the Key Vault key, or before you unset `CREDENTIAL_KEY_VAULT_KEY`. A form is what a stored credential is sealed under: one version of the key, or `SESSION_ENCRYPTION_KEY` alone. A retirement confirms that no stored credential is sealed under the form, and that from then on, none can be. As a result, no credential stops to open when the version or the key goes.

Before you begin, do these things:

- Stop each earlier release of Chopin, and make sure that its deployment cannot start it again. A retirement does not hold back a renewal by an earlier release. That renewal could lose the token that it renews.
- Make sure that Chopin seals new credentials under a different form:
  - To retire one version, create a newer version of the key. Run `az keyvault key create` again with the same name, as in step 1 of [Seal stored credentials under a Key Vault key](#seal-stored-credentials-under-a-key-vault-key). Chopin seals new credentials under the newest version.
  - To retire each version before you unset the key, set `CREDENTIAL_SEAL=local` and deploy.
  - To retire `SESSION_ENCRYPTION_KEY` alone, set `CREDENTIAL_SEAL=key-vault` and deploy.
- Know the form to retire:
  - One version: `kv:` and the key identifier of the version, exactly as Key Vault gives it, for example `kv:https://VAULT.vault.azure.net/keys/chopin-credentials/VERSION`. The census lists the forms in use. If nothing is sealed under the version that you name, `retire` warns you before it starts. This can mean that the form has a typing error.
  - Each version of the key: `'kv:*'`, in quotes so that the shell does not expand it.
  - `SESSION_ENCRYPTION_KEY` alone: `local`.

The `credentials` command reads only `STORAGE_DRIVER` and `DATABASE_URL`, like `bun run migrate`. It never opens a credential. Run it from the source tree, or in the container that runs Chopin as `docker exec chopin bun run credentials`.

To retire a form, do these steps:

1. Start the retirement and fence the form:

   ```bash
   bun run credentials retire FORM
   ```

   Replace `FORM` with the form. The command does these things:
   - It records the retirement. From then on, no session of an earlier release can claim the refresh token of a sign-in.
   - It fences the form. Storage then refuses any new value sealed under the form.
   - It prints the census. The census lists what still stops the retirement of the form, the oldest first. Each item has the step that clears it.

   If a claim from an earlier release is still open, the command does not fence the form yet. It tells you this.
2. Do the step next to each item:

   | Item                                                                                   | Step                                                                                                                                                                                                                                                 |
   | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | Values still sealed under the form                                                     | Wait until Chopin moves them. Then run the census again.                                                                                                                                                                                             |
   | A custody record that waits for Key Vault or is still in progress                      | Wait for its process to finish. Then run the census again.                                                                                                                                                                                           |
   | A custody record whose outcome is not known                                            | Run `bun run credentials acknowledge ATTEMPT`. Its sign-in, or AI account, can need a new sign-in.                                                                                                                                                   |
   | A custody record whose process has no connection open and whose writer lease has ended | This does not prove that the process stopped. It can still store what it got. After you confirm that it stopped and cannot start again, run `bun run credentials acknowledge ATTEMPT --stopped`. Its sign-in, or AI account, can need a new sign-in. |
   | A claim by an earlier release                                                          | Stop each earlier release, so that none can start again. Then run `bun run credentials acknowledge-legacy all`. Or, after that process is gone, run `bun run credentials acknowledge-legacy SESSION`.                                                |
   | A connection from an earlier release or a different process                            | Stop that process. If it is gone, end the connection with `SELECT pg_terminate_backend(PID)`.                                                                                                                                                        |
   | Values whose bytes name no form                                                        | Examine those rows. The census does not certify while any is left.                                                                                                                                                                                   |

   The census names each attempt, sign-in, row, and process ID to use.

   Every 10 minutes, the writer moves values off a form that is in retirement. These rules apply:
   - It opens each stored credential for its own record, and seals it again under the form that Chopin now uses for new credentials.
   - It writes the value only if nothing changed it in the meantime. If something did, the next pass moves it.
   - Each pass logs `[credentials] moved N stored credentials off FORM to FORM`, and then what it left:
     - The next pass moves a credential that something wrote in the meantime.
     - The cleanup deletes a sign-in that expired or ended.
     - A credential that this deployment cannot open stays. A credential in a column that nothing moves also stays. The database logins of machines are in such a column. The census continues to name such a row until you deal with it.
   - If Chopin seals new credentials under the form that you retire, a pass moves nothing and says so.
   - If Key Vault does not answer, the pass stops, and the next pass tries again.

   If Key Vault does not answer during a retirement, these rules apply:
   - The process holds a renewal that the fence refused in its memory, at most 32 for each process. The census waits for it. Wait for Key Vault, and then run the census again.
   - [`GET /api/health/credentials`](#health-endpoints-and-smoke-test) shows what the process that answers holds. Only the census also sees what an earlier process held before a handover or a restart.
3. Run the census again. Do step 2 again until the census certifies the form:

   ```bash
   bun run credentials census FORM
   ```

   If `retire` stopped before the fence, run `bun run credentials retire FORM` again.
4. When the census says `Certified`, disable the version or unset the key:

   - **One version:** Disable it in Key Vault:

     ```bash
     az keyvault key set-attributes --vault-name VAULT --name chopin-credentials --version VERSION --enabled false
     ```

   - **Each version:** Remove `CREDENTIAL_KEY_VAULT_KEY` and deploy.

To make sure, run the census one more time. It still says `Certified`, and the command exits with `0`. The exit status of the command tells the result:

| Status | Meaning                                                                                         |
| ------ | ----------------------------------------------------------------------------------------------- |
| `0`    | Done. For `census` and `retire`, the form is certified.                                         |
| `1`    | Storage failed. The message tells how.                                                          |
| `2`    | Wrong call: the command or its form is not one that it accepts. The message tells what to type. |
| `3`    | An item in the list blocks it. Do the step next to the item, and then run the command again.    |
| `4`    | Nothing to acknowledge: no such custody record, or no open claim on that sign-in.               |

To cancel a retirement before you disable anything, run `bun run credentials unretire FORM`. This removes the fence. Chopin can then seal new values under the form again.

### Backups and upgrades

Before you upgrade, make a consistent backup of PostgreSQL. Then stop the old server and start the new one, or use `HANDOVER=wait` for zero downtime ([Deploys nobody can see](zero-downtime-deploys.md)). Migrations have checksums and go only forward.

**Breaking change for Azure pools:** A server with `CHOPIN_POOL_ATTESTATION_*` and no `SNAPSHOT_IMAGES` does not start. To keep the previous behavior, set `SNAPSHOT_IMAGES=off` (see [Azure pools and `SNAPSHOT_IMAGES`](#azure-pool-saving)).

<a id="moving-to-a-new-origin"></a>

### Move to a new origin

To move Chopin to a new domain, do these steps:

1. Add the new callback URL to your GitHub App, next to the old callback URL.
2. Keep the old domain as a proxy for `/mcp`, `/api`, `/connector*`, and `/auth/github/*`. Redirect browser routes.
3. Start Chopin with `APP_ORIGIN=https://new.example` and `PREVIOUS_ORIGINS=https://old.example`.
4. After you retire the old domain, remove `PREVIOUS_ORIGINS`.

Credentials are encrypted again at their first use. Apps that connected to `/mcp` with OAuth were approved for the old address. As a result, each app must connect again at the new address.

<a id="troubleshooting"></a>

## Troubleshoot self-hosting

- **OAuth error page:** Make sure that `APP_ORIGIN`, the callback URL of the GitHub App, and the URL in the browser match exactly.
- **No repositories show:** Make sure that the App is installed on the repositories, that the user has access, and that pending permission updates are accepted.
- **`503` "GitHub organization membership is temporarily unavailable":** Make sure that **Members: Read-only** is saved on the App. It must be installed on each organization in `GITHUB_ALLOWED_ORGANIZATIONS` and `GITHUB_ALLOWED_TEAMS`, and an owner of each organization must accept it. See [Organization admission](authentication.md#organization-admission).
- **A server that starts immediately after a crash waits before it starts:** A crashed server holds `chopin:writer` until the lease expires. This is at most 30 seconds after the last renewal. The new server logs `chopin: waiting up to Ns for the previous server's writer lease to expire (held until TIME); if a running server still renews it, this one exits 5 seconds after that`. It waits, and then it starts automatically.
- **A second process does not start:** After that wait (at most 35 seconds), a different server can still renew the lease. The new process then exits with `chopin: storage writer lease could not start - another Chopin instance is running and still renews the database's writer lease, held until TIME: stop it, or start this one with HANDOVER=wait to take over once it stops.` For overlapped deploys, use `HANDOVER=wait`.
- **The server logs `can't reach the database at HOST:PORT` and does not become ready:** The server waits for PostgreSQL. Make sure that the database is up, and that `HOST:PORT` is the host in `DATABASE_URL`. See [When the database is unavailable](#when-the-database-is-unavailable).
- **The UI returns 404 while the API works:** Run `bun run build`, or correct `CLIENT_DIR`.
- **A Planner, build, or investigation does not start on a pool machine:** Chat shows only the classified type of failure. For a Planner, it also shows the exit status. The recent `stderr` lines go only to the server logs (`chopin: LAUNCH_IDS failed to start; what it last printed:`). Chopin removes secrets from them and keeps up to 5 lines of 300 characters. Errors of the sandbox launcher, like `bwrap:` / `lxc-exec`, come first. These lines never go to documents, Chat, or status.
- **Pool launches wait while VMs are free:** The log line `chopin: pool machine MACHINE_ID wasn't leased now; its launch keeps its place in line, and no runner is leased for 2000 ms` means that PostgreSQL did not record the lease within 2 seconds. Check the CPU, the commit latency, and the number of connections of the database (see [Hosted runner pool](chopin-cli.md#the-pool)).
- **Chopin refuses the lease of a pool VM:** The log line `chopin: storage refused to lease pool machine MACHINE_ID, which the server took for a spare; …` means that storage held newer state for that VM. Chopin reads the record of the VM again automatically. You do not have to do anything.
- **Why a pool runner closed:** The server logs record two lines:
  - `chopin: pool runner closed machine=MACHINE_ID document=DOCUMENT_ID reason=REASON leased=SECONDSs attached=SECONDSs|never`. `REASON` is `idle`, `max-life`, `needs-change`, `drain`, `gone`, or `start-deadline`.
  - `chopin: pool runner notice machine=MACHINE_ID document=DOCUMENT_ID notice=NOTICE`. `NOTICE` is `start-deadline`, `start-failed`, `unsaved-dropped`, `unconfirmed-dropped`, or `signed-out`.

  A Planner whose person is not signed in takes no runner. A Planner that is already on a runner waits there like an idle runner, and does not miss its start. It waits until the person signs in again, or until the idle release (`reason=idle notice=signed-out`).
- **Public `/research` fails before it searches:** In the server logs, look for `web-search-credential-rejected` (401/403), `web-search-not-offered`, or `web-search-unavailable`. The logs print the token prefix `ghu_`/`gho_` and a cleaned error. Check the Copilot plan and the MCP policies of the organization, or set `WEB_RESEARCH=off`.
- **MCP returns 401/403:** These answers are possible:
  - `401`: The sign-in of the app is missing, ended, or expired. Its `WWW-Authenticate` header names where to sign in.
  - `403` with `insufficient_scope`: The app needs a different scope.
  - `403` alone: The allowlist refused the call, or the `Origin` does not match.

  See [Connect a coding agent over MCP](local-agent-mcp.md#troubleshooting).
