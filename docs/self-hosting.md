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
| `copilot-sdk` | Inside the Chopin server via `@github/copilot-sdk` (default)           | Isolated: read-only GitHub/repo tools and doc edits; no shell or host files                                     |
| `remote`      | On the hosted runner pool (or an external client over `/api/v1/agent`) | Runs in isolated pool VMs; Chopin keeps docs, Decisions, and AI proxy keys                                      |
| `atomic`      | Inside the Chopin server via Atomic `0.10.31` headless SDK             | **No OS sandbox:** reads host files and loads extensions/MCP as the server user (`bash`/`edit`/`write` blocked) |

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
- Uses a verified `checkout` from MCP [`invoke_planner`](local-agent-mcp.md#hand-an-instruction-to-the-planner) or a private `$XDG_STATE_HOME/chopin/planner/<doc-id>` folder (mount `/var/lib/chopin` in Docker). Sessions do not persist across restarts; provider 429s share one cooldown up to 60 s.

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

| Variable                                                                                                      | Default                                              | What it controls                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STORAGE_DRIVER`                                                                                              | `postgres`                                           | Only `postgres` is accepted.                                                                                                                              |
| `DATABASE_URL`                                                                                                | required                                             | `postgres://` or `postgresql://` connection string (never logged).                                                                                        |
| `APP_ORIGIN`                                                                                                  | required                                             | Exact public origin with no path or trailing slash.                                                                                                       |
| `PREVIOUS_ORIGINS`                                                                                            | empty                                                | Comma-separated old origins during domain migration ([Moving to a new origin](#moving-to-a-new-origin)).                                                  |
| `GITHUB_APP_SLUG`                                                                                             | required                                             | Lowercase GitHub App URL slug.                                                                                                                            |
| `GITHUB_APP_CLIENT_ID`                                                                                        | required                                             | GitHub App OAuth Client ID (not numeric App ID).                                                                                                          |
| `GITHUB_APP_CLIENT_SECRET`                                                                                    | required (hosted)                                    | OAuth Client Secret (unused under `AUTH_MODE=local`).                                                                                                     |
| `GITHUB_APP_ID`                                                                                               | empty                                                | Numeric App ID for pool runner tokens and team binding ([GitHub App identity](github-app-identity.md)).                                                   |
| `GITHUB_APP_KEY_VAULT_KEY`                                                                                    | empty                                                | Key Vault key the server signs App tokens with and never reads ([Key Vault](github-app-identity.md#keep-the-key-in-azure-key-vault)).                     |
| `AZURE_CLIENT_ID`                                                                                             | empty                                                | Client ID of the managed identity used for Key Vault, where the host has more than one.                                                                   |
| `GITHUB_APP_PRIVATE_KEY_FILE` / `GITHUB_APP_PRIVATE_KEY`                                                      | empty                                                | Mode-`0600` `.pem` path or inline PEM with `\n`. Set only one of these and `GITHUB_APP_KEY_VAULT_KEY`.                                                    |
| `GITHUB_APP_WORKFLOW_REPOSITORIES`                                                                            | empty                                                | Comma-separated `owner/repo` list whose builds may change `.github/workflows`; none by default ([Workflow edits](github-app-identity.md#workflow-edits)). |
| `GITHUB_APP_WEBHOOK_SECRET`                                                                                   | empty                                                | Hosted only: App webhook secret; signs out someone who revokes the App ([End sign-ins](authentication.md#end-sign-ins-when-someone-revokes-the-app)).     |
| `MCP_GITHUB_BEARER`                                                                                           | `allow`                                              | `deny` refuses a GitHub token as `/mcp`'s bearer, so only apps signed in with OAuth reach it ([MCP clients](authentication.md#mcp-clients-and-oauth)).    |
| `GITHUB_ALLOWED_USERS` / `_ORGANIZATIONS` / `_TEAMS`                                                          | empty                                                | Comma-separated admission lists ([Instance admission](authentication.md#instance-admission)).                                                             |
| `SESSION_ENCRYPTION_KEY`                                                                                      | required                                             | 64 hex characters encrypting sessions, AI keys, and store passwords. Keep stable across deploys.                                                          |
| `AUTH_MODE`                                                                                                   | `hosted`                                             | `hosted` or `local` (loopback device-flow sign-in).                                                                                                       |
| `DEMO_PERSONAS`                                                                                               | `off`                                                | `on` with `AUTH_MODE=local` on loopback enables demo collaborators Lily and Felix.                                                                        |
| `CHOPIN_LOCAL_CREDENTIALS_DIR`                                                                                | OS default                                           | Local mode plaintext-fallback credential folder (must lie outside repo/cwd).                                                                              |
| `SERVER_HOST` / `PORT`                                                                                        | `127.0.0.1` / `8787`                                 | Bind address (Docker sets `0.0.0.0`) and HTTP/WS port.                                                                                                    |
| `CLIENT_DIR` / `DEV_CLIENT`                                                                                   | `apps/web/dist` / unset                              | Built frontend path, or Vite dev origin when developing.                                                                                                  |
| `AGENT` / `BACKGROUND_JOBS` / `WEB_RESEARCH`                                                                  | `on` / `on` / `on`                                   | Set `off` to disable Planner+jobs, background jobs, or `/research` web searches.                                                                          |
| `HARNESS` / `HARNESS_AUTH` / `HARNESS_EXTENSIONS`                                                             | `copilot-sdk` / unset / unset                        | Planner backend (`copilot-sdk`, `remote`, `atomic`), auth mode, and `atomic` extension paths.                                                             |
| `MODEL` / `HISTORY_MODEL`                                                                                     | `gpt-6.1-sol` / `MODEL`                              | Default Planner model and History summary model (required `provider/model` under `atomic`).                                                               |
| `AI_GATEWAY_API_KEY`                                                                                          | unset                                                | Required when `HARNESS=atomic` and `HARNESS_AUTH=ai-gateway`.                                                                                             |
| `COPILOT_CLI_PATH`                                                                                            | automatic                                            | Custom Copilot CLI path (`copilot-sdk` only).                                                                                                             |
| `CONVERSATION_PLAN`                                                                                           | `off`                                                | Set `on` to enable Chat-derived Decision cards and research offers.                                                                                       |
| `DECISIONS_MODEL` / `DECISIONS_TIMEOUT_MS`                                                                    | auto from key / `30000`                              | Helper classifier (`provider/id`) and timeout (100–60,000 ms).                                                                                            |
| `CONVERSATION_INITIATIVE_MODEL` / `_SILENCE_MS`                                                               | `DECISIONS_MODEL` / `15000`                          | Group Chat turn-taking classifier and quiet wait (1,000–60,000 ms).                                                                                       |
| `OPENAI_API_KEY` / `JEV_API_KEY` / `TYPESAFE_API_KEY`                                                         | unset                                                | Server-only API keys for the helper classifier and optional dictation.                                                                                    |
| `TRANSCRIPTION_MODEL` / `TRANSCRIPTION_MAX_BYTES`                                                             | `off` / `5242880`                                    | `off` (browser on-device only) or `openai/<model>` (up to 25 MiB).                                                                                        |
| `CHAT_ATTACHMENT_MAX_BYTES` / `_COUNT` / `_TOTAL_BYTES`                                                       | `1048576` / `5` / `4194304`                          | Chat file limits (capped at 1 MiB total under `HARNESS=remote`).                                                                                          |
| `MAX_STORED_IMAGE_BYTES`                                                                                      | `10485760`                                           | Max decoded tool image size (1–256 MiB); larger images resize down.                                                                                       |
| `RESEARCH_EVIDENCE_TIMEOUT_MS`                                                                                | `600000`                                             | Timeout per public research evidence attempt (2–30 min).                                                                                                  |
| `PLANNER_ATTACH_GRACE_MS`                                                                                     | `120000`                                             | `remote`: ownership grace after clean detach (0–3,600,000 ms).                                                                                            |
| `AGENT_CONNECTION_PING_MS` / `_TIMEOUT_MS` / `_MAX_SILENCE_MS`                                                | `15000` / `120000` / `900000`                        | `remote` WebSocket liveness intervals.                                                                                                                    |
| `CONNECTOR_VERSION`                                                                                           | bundled CLI version                                  | Recommended `chopin` version returned by `/api/connector/version`.                                                                                        |
| `CHOPIN_BUILD_RESUME_MS`                                                                                      | `600000`                                             | Time a running build waits for its VM to reconnect (1,000–3,600,000 ms).                                                                                  |
| `CHOPIN_OPERATORS` / `POOL_DEFAULT_NEEDS`                                                                     | unset / `os:linux`                                   | Pool operators and default capability needs (see [Hosted runner pool](chopin-cli.md#server-configuration-and-pool-api)).                                  |
| `POOL_PLANNERS_PER_USER` / `POOL_RUNS_PER_USER`                                                               | unset                                                | Optional per-user concurrent pool caps (1–100).                                                                                                           |
| `POOL_RUNNER_RELEASE_MINUTES`                                                                                 | `30`                                                 | Minutes a pool runner stays idle with its Planner saved before it is released (5–120).                                                                    |
| `CHOPIN_POOL_ATTESTATION_TENANT` / `_AUDIENCE` / `_RESOURCES` / `_PRINCIPALS` / `_IDENTITIES`                 | unset                                                | Azure VM managed-identity pool pairing config (set all five or none).                                                                                     |
| `CHOPIN_POOL_ATTESTATION_WINDOWS_RESOURCES`                                                                   | unset                                                | Trusted Windows Flexible scale-set ARM IDs within the allowed scope. See [Pool image pairing](pool-image-pairing.md).                                     |
| `SNAPSHOT_IMAGES` / `POOL_SIGNING_KEY`                                                                        | `off` / unset                                        | Opt-in Azure pairing for snapshot images. Set the Ed25519 PKCS#8 secret only on the server. See [Pair Azure pool machines](pool-image-pairing.md).        |
| `SNAPSHOT_STORE_URL` / `SNAPSHOT_STORE_CLIENT_ID`                                                             | unset                                                | Azure Blob container where pool Planners save their files (see [Planner snapshot store](#planner-snapshot-store-snapshot_store_url)).                     |
| `MACHINE_STORE_URL` / `_PASSWORD_FILE` / `_PASSWORD` / `_RETENTION_DAYS` / `_OPEN_DATABASES`                  | unset                                                | PostgreSQL 16+ server for per-repository Atomic session databases (below).                                                                                |
| `HANDOVER` / `HANDOVER_TURN_WAIT_MS` / `_UNREADY_MS` / `_REQUEST_WAIT_MS` / `_PLANNER_WINDOW_MS` / `_HOLD_MS` | unset / `10000` / `300` / `1000` / `10000` / `20000` | Zero-downtime overlapping restart settings ([Deploys nobody can see](zero-downtime-deploys.md)).                                                          |

### Decisions

Group Chat pacing, reply checks, and `CONVERSATION_PLAN` share one classifier (`DECISIONS_MODEL`):

| `DECISIONS_MODEL`                           | Required env variable(s)                         |
| ------------------------------------------- | ------------------------------------------------ |
| `openai-decisions/gpt-6-luna`               | `OPENAI_API_KEY`                                 |
| `typesafe/jev-latest`                       | `JEV_API_KEY` or `TYPESAFE_API_KEY`              |
| `cloudflare-workers-ai/@cf/cloudflare/clef` | `CLOUDFLARE_API_KEY` and `CLOUDFLARE_ACCOUNT_ID` |

When `DECISIONS_MODEL` is unset, Chopin picks `typesafe/jev-latest` if `JEV_API_KEY`/`TYPESAFE_API_KEY` is set, else `openai-decisions/gpt-6-luna` if `OPENAI_API_KEY` is set. [Automatic participation](chat.md#automatic-participation) runs whenever `AGENT=on`. Document writes validate strictly against the MDX dialect with no server-side visual gate.

## Deploy the Docker image

The `Dockerfile` builds frontend and server into one container running as user `bun` (UID `1000`) and runs pending migrations on startup. Pass the running image as `PREVIOUS_IMAGE` so open browser tabs keep loading previous JS/CSS chunks across upgrades (kept up to 2 prior builds or 30 days):

```bash
docker build --build-arg PREVIOUS_IMAGE="$(docker inspect --format '{{.Image}}' chopin)" --tag chopin:next .
docker run --detach --name chopin --restart unless-stopped \
  --env-file /etc/chopin/chopin.env --publish 127.0.0.1:8787:8787 chopin:next
```

Configure your reverse proxy (Caddy/Nginx) to terminate TLS at `APP_ORIGIN` (root `/`), forward `Host`, `Origin`, `Authorization`, `Sec-WebSocket-Protocol`, and `Sec-WebSocket-Extensions`, proxy WebSockets on `/ws`, `/ws/sidebar`, and `/api/v1/agent`, and preserve Chopin's `x-chopin-refusal: 1` header.

`compose.yaml` and `compose.local.yaml` are for local dev and Coolify, not hardened production stacks.

### Deploy from source

```bash
bun install --frozen-lockfile
bun run build
bun run migrate
exec bun apps/server/src/main.ts
```

`bun run migrate` reads only `STORAGE_DRIVER` and `DATABASE_URL`. Run under a supervisor that restarts on all exits (including exit `0`, used on lease-loss shutdowns). For `AUTH_MODE=local` evaluation on loopback (`127.0.0.1`), run from source rather than Docker (see [Local device-flow sign-in](authentication.md#local-device-flow-sign-in)).

### Health endpoints and smoke test

- `GET /api/health/live`: `200 live` (or `200 standby` with `HANDOVER=wait`). In-memory only.
- `GET /api/health/ready`: `200 ready` once holding the writer lease with startup complete and built UI present; else `503`. Route traffic only to ready slots.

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

### Repository sessions database (`MACHINE_STORE_URL`)

Setting `MACHINE_STORE_URL` (passwordless `postgresql://` admin URL on PostgreSQL 16+) plus `MACHINE_STORE_PASSWORD` or `MACHINE_STORE_PASSWORD_FILE` maintains one isolated Atomic database per repository (`r_<digest>`, `NOLOGIN` owner `chopin:repository-store`) so Planners and builds across pool VMs resume earlier repository sessions. Use the same repository server and administrative database for both deployment slots.

- Each launch requests a temporary per-launch role (`r_<digest>_<16 hex>`, `POST /api/connector/repository-store`, `VALID UNTIL` 1 h for runs and 30 min for Planners, renewed while active) that connects only to its repository database (`ALTER ROLE … SET role`).
- Chopin revokes `PUBLIC` `CONNECT` on other databases and verifies isolation before returning a new or reopened login. If a previous server stopped before completing the check, the next request runs it again. List cloud-managed system databases that cannot revoke `PUBLIC` in `MACHINE_STORE_OPEN_DATABASES` (never list user-data or SQL-capture databases).
- Keep Atomic versions aligned across pool VM images sharing a repository database. Recover damaged repository sessions from PostgreSQL backups.
- When Chopin withdraws a Planner or the role's deadline passes, it disables the login and closes its sessions. If the Planner returns while Chopin still has its login record, it uses the same role and password. Delayed cleanup cannot disable the role after a newer revision has reopened it.
- When a run moves to another VM, that VM's first request gets a new login, and the VM the run left loses its own. Chopin checks that the run is still on the asking VM before and after it makes, renews, or ends a login. A request the old VM sent before the move, and that Chopin serves after it, is refused: it neither renews the old VM's login nor ends the new VM's. If the last check before Chopin hands out a login fails or can't finish, or the run ends on that server while the check runs, Chopin hands out nothing and ends that login, unless a later request has renewed it since.
- A permanent end, such as `POST /api/connector/repository-store/end` or VM revocation, removes the role's access. Chopin temporarily reserves its name with a `NOLOGIN` role that has no password, memberships, or grants. This blocks delayed requests from bringing the login back. The sweep removes that reservation after the last issued deadline passes on the repository server.
- A pool VM itself gets no login: `POST /api/connector/machine-store` names only the server's host and port, with the placeholder user and database `pool-store-bridge`, which nothing logs in as or to (chopin 0.0.67 needs them). `MACHINE_STORE_URL` can't name `pool-store-bridge` as its role or database.

#### Downgrade with an independent repository database

Older Chopin builds look for a `chopin:repository-login` comment on live roles. These builds refuse to renew roles with a revision suffix, such as `chopin:repository-login:live:12`. The launch can't open new connections once its login deadline passes.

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

`SNAPSHOT_STORE_URL` names an Azure Blob Storage container where Chopin saves pool Planners' files, so a Planner's next turn on another VM finds them where they were. Write it as `https://ACCOUNT.blob.core.windows.net/CONTAINER`, where `ACCOUNT` is the storage account's name and `CONTAINER` the container's, with no credential in it.

Snapshots are off until you set it. A value Chopin can't use also leaves them off: Chopin logs one line saying why and starts, and Planners move with their conversation only.

The store works like this:

- **Chopin signs in with its VM's managed identity**, or the user-assigned one `SNAPSHOT_STORE_CLIENT_ID` names. It needs exactly two roles:
  - Storage Blob Delegator on the account.
  - Storage Blob Data Contributor on the container.
- **Pool VMs get no storage role.** A pool machine asks `POST /api/connector/snapshot-store` with the Planner credential of the document it runs. The answer is a user delegation SAS that:
  - Reads, creates, and writes only under `REPOSITORY/DOCUMENT/`, where `REPOSITORY` is the repository's ID and `DOCUMENT` the document's.
  - Never lists or deletes.
  - Lasts no longer than that Planner credential, at most 15 minutes.
  - Names the machine and document in storage's logs.

  The answer also names the chain the Planner saves to. Resetting a Planner starts a new chain, so its files start afresh. If Azure refuses Chopin its key, the route answers `503 snapshot-store-unavailable`, and the Planner runs without saving there.
- **Health check:** `POST /api/connector/snapshot-probe`, asked with a pool machine's own token, answers a SAS for that machine's scratch prefix `_probe/MACHINE_ID/` alone, for 15 minutes, where `MACHINE_ID` is the pool machine's ID. An operator's check proves from the machine that it reaches the store with a prefix credential, and that no document's files are in its reach.
- **Cleanup:** once an hour at most, Chopin deletes the prefixes of documents that no longer exist, and probe prefixes older than a day. These rules keep it from deleting what could still be written, or what isn't a document's:
  - A gone document's files go only after 20 minutes have passed since a sweep first found it gone, longer than any SAS handed out before then lasts. A restart starts the wait again.
  - A prefix written in the last 20 minutes stays; a later sweep catches anything written after.
  - Each blob goes only with the ETag it was listed with, so one written since stays.
  - A prefix whose listing Chopin can't fully read keeps everything.
  - A name starting with `_`, such as a repository's bases, is never a document's.
  - On an account with a hierarchical namespace, it deletes the files first, then the empty folders, deepest first, and the document's own folder last. A folder that something was written to since stays.
  - An archived document's files stay. Nothing is deleted for age.
- **Account settings:**
  - Shared-key access off and public access off.
  - Network access only from the pool's and Chopin's subnets, through service endpoints with VNet rules, since IP rules don't apply to traffic from the same region.
  - Blob soft delete on.
  - No lifecycle rule that deletes.

### Writer lease

PostgreSQL holds one `chopin:writer` lease (30 s TTL, renewed every 10 s). Stop Chopin before restoring backups. After a crash, wait up to 30 s for lease expiry before takeover.

### Backups and upgrades

Back up PostgreSQL consistently before upgrading, then use stop-then-start or zero-downtime `HANDOVER=wait` ([Deploys nobody can see](zero-downtime-deploys.md)). Migrations are checksummed and forward-only.

### Moving to a new origin

Add the new callback URL to your GitHub App beside the old one, keep the old domain proxying `/mcp`, `/api`, `/connector*`, and `/auth/github/*` (redirecting browser routes), and start Chopin with `APP_ORIGIN=https://new.example` and `PREVIOUS_ORIGINS=https://old.example`. Credentials re-encrypt on first use; remove `PREVIOUS_ORIGINS` once the old domain retires. Apps connected to `/mcp` with OAuth were approved for the old address, so each is asked to connect again at the new one.

## Troubleshooting

- **OAuth error page:** Confirm `APP_ORIGIN`, GitHub App callback URL, and browser URL match verbatim.
- **No repositories appear:** Confirm the App is installed on the repositories, the user has access, and pending permission updates are accepted.
- **`503` "GitHub organization membership is temporarily unavailable":** Confirm **Members: Read-only** is saved on the App, installed on every org in `GITHUB_ALLOWED_ORGANIZATIONS` and `GITHUB_ALLOWED_TEAMS`, and accepted by an org owner. See [Organization admission](authentication.md#organization-admission).
- **Second process refuses to start:** Another process holds `chopin:writer`; use `HANDOVER=wait` only for overlapping deploys.
- **UI returns 404 while API works:** Run `bun run build` or fix `CLIENT_DIR`.
- **A Planner, build, or investigation fails to start on a pool machine:** Chat shows only the classified failure kind (and exit status for a Planner). When the connector reports recent `stderr` lines (up to 5 lines of 300 characters each, sandbox launcher lines like `bwrap:` / `lxc-exec` first, scrubbed of secrets and terminal controls), Chopin scrubs them again and writes them only to the server log (`chopin: <launch ids> failed to start; what it last printed:`), never to the document, Chat, or status.
- **Why a pool runner closed:** The server logs one line per runner close, `chopin: pool runner closed machine=<id> document=<id> reason=<idle|max-life|needs-change|drain|gone|start-deadline> leased=<n>s attached=<n>s|never`, and one per notice its document's people were told, `chopin: pool runner notice machine=<id> document=<id> notice=<start-deadline|start-failed|unsaved-dropped|unconfirmed-dropped|signed-out>`. An idle release reads `reason=idle`, and a Planner that never attached reads `reason=start-deadline attached=never`. A Planner runs on its person's sign-in, which a new server process restores from storage as it takes the writer lease, whether or not their browser is open, until they sign out of it, it expires, or GitHub refuses it: one whose person isn't signed in takes no runner, and one already on a runner waits there as an idle one does, never missing its start for that, until they are back or its release time is up, which reads `reason=idle` and `notice=signed-out`.
- **Public `/research` fails before searching:** Check server logs for `web-search-credential-rejected` (401/403), `web-search-not-offered`, or `web-search-unavailable` (logs print token prefix `ghu_`/`gho_` and sanitized error). Verify Copilot plan and org MCP policies, or set `WEB_RESEARCH=off`.
- **MCP returns 401/403:** `401` = the app's sign-in is missing, ended or expired (its `WWW-Authenticate` names where to sign in); `403` with `insufficient_scope` = the app needs another scope; `403` alone = allowlist refusal or mismatched `Origin`. See [Connect a coding agent over MCP](local-agent-mcp.md#troubleshooting).
