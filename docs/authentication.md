# Authentication and authorization

Chopin uses GitHub for user sign-in, repository permissions, and GitHub Copilot access. Every request must first pass the server's optional user, organization and team allowlist. After that, repository access depends on how you connect:

- **Browser and hosted Planner:** Check both your GitHub repository role and whether the repository is in a GitHub App installation you can reach.
- **External MCP clients (`/mcp`):** Send a GitHub bearer token directly. Chopin checks that token's repository role on GitHub without requiring a GitHub App installation.

## GitHub App

Create one GitHub App per Chopin deployment using these exact URLs:

```text
Homepage URL: <APP_ORIGIN>
Callback URL: <APP_ORIGIN>/auth/github/callback
Setup URL:    <APP_ORIGIN>/auth/github/setup
```

Configure these settings on the App:

- Keep **Expire user authorization tokens** enabled.
- Keep **Request user authorization (OAuth) during installation** disabled.
- Keep **Device flow** disabled unless you run [local device-flow sign-in](#local-device-flow-sign-in).
- Enable **Redirect on update** when a Setup URL is set.
- Disable webhooks.
- Choose **Any account** so both personal accounts and organizations can install the App.
- Prefer **Only select repositories** when installing (see [Organization admission](#organization-admission) when installing on an organization).

### Repository permissions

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

| Permission                 | What Chopin uses it for                                                                              |
| -------------------------- | ---------------------------------------------------------------------------------------------------- |
| Contents                   | Reading repository files in Chopin. Paired machines push branches.                                   |
| Pull requests              | Previewing linked pull requests and running Planner pull request tools. Machines open draft PRs.     |
| Workflows                  | Letting paired machines push changes to `.github/workflows`.                                         |
| Actions                    | Letting builds and Planners on paired machines see their pull requests' workflow runs.               |
| Checks and Commit statuses | Letting the Planner, and builds on paired machines, inspect CI checks and statuses on pull requests. |
| Issues                     | Previewing linked GitHub issues. Without it, issue links appear as plain links.                      |
| Metadata                   | Granted automatically to every GitHub App.                                                           |

### Organization permissions

Required only when `GITHUB_ALLOWED_ORGANIZATIONS` or `GITHUB_ALLOWED_TEAMS` is set:

```text
Members:         Read-only
```

| Permission | What Chopin uses it for                                                                                                                                                                                            |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Members    | Checking that a person is an active member of an allowed organization or team when they sign in, and again before a teammate's launch runs on a shared machine; reading which team each allowed team's slug names. |

See [Organization admission](#organization-admission) to add this permission, accept it on each organization, and pick repositories.

### Who writes to repositories

Chopin's server never pushes to a repository itself. Only work running on a paired machine pushes branches or opens pull requests, acting as the App's bot account.

Before minting a one-hour, single-repository installation token with the App's private key, Chopin verifies that the person who requested the work has push access to that repository. See [GitHub App identity](github-app-identity.md) to configure this.

### User tokens and server configuration

For browser users, Chopin acts with each person's own GitHub App user token so repository permissions and Copilot seats stay tied to their account. Chopin also passes that token to GitHub's Copilot MCP endpoint for the Planner's pull request tools and `/research` web search. GitHub does not document which self-registered Apps that endpoint accepts for web search; see [Troubleshooting](self-hosting.md#troubleshooting) if `/research` reports a refused login. The App's private key is used only to mint machine tokens, and no webhook secret is needed.

A minimal production configuration looks like this:

```text
STORAGE_DRIVER=postgres
DATABASE_URL=postgresql://<user>:<password>@<database-host>:5432/<database>
APP_ORIGIN=https://chopin.example
GITHUB_APP_SLUG=chopin-example
GITHUB_APP_CLIENT_ID=...
GITHUB_APP_CLIENT_SECRET=...
GITHUB_ALLOWED_USERS=octocat,hubot
GITHUB_ALLOWED_ORGANIZATIONS=githubnext
GITHUB_ALLOWED_TEAMS=octo-org/octo-team
SESSION_ENCRYPTION_KEY=<64 hex characters>
```

Keep these configuration rules in mind:

- **Client ID vs. App ID:** `GITHUB_APP_CLIENT_ID` is the OAuth Client ID, not the numeric App ID.
- **Encryption key:** Generate `SESSION_ENCRYPTION_KEY` with `openssl rand -hex 32` and store it in your secret manager (outside PostgreSQL and Git). Keep it stable across deploys; rotating it signs out existing hosted sessions.
- **Exact origin:** `APP_ORIGIN` must be a single `http://` or `https://` origin with no path, query, fragment, or trailing slash. HTTPS is required everywhere except loopback (`http://127.0.0.1:8787`). Callback URLs always use `APP_ORIGIN`, never incoming `Host` or proxy headers.
- **Domain migrations:** When moving to a new URL, list the old origin in `PREVIOUS_ORIGINS`. Existing encrypted browser and machine logins decrypt under the old origin and re-encrypt automatically under the new `APP_ORIGIN`. See [Moving to a new origin](self-hosting.md#moving-to-a-new-origin).

See [Self-hosting](self-hosting.md) for every environment variable and deployment step.

## Local device-flow sign-in

Set `AUTH_MODE=local` to sign in with GitHub's device flow and save credentials locally so you stay signed in across restarts. Local mode works only on loopback (`SERVER_HOST` set to `127.0.0.1`, `::1`, or `localhost`, with `APP_ORIGIN` matching the same port). Because the Docker image binds to `0.0.0.0`, run local mode directly from a source checkout.

Device flow uses only your App's public `GITHUB_APP_CLIENT_ID` (`GITHUB_APP_CLIENT_SECRET` is ignored). Enable **Device flow** on your local GitHub App and keep **Expire user authorization tokens** enabled.

### Sign-in steps

1. Chopin requests a device code from GitHub and shows the short verification code and link in your browser. The secret `device_code` stays on the server, bound to your browser with an `HttpOnly` cookie.
2. Approve the code on GitHub in any browser or device while Chopin polls GitHub in the background.
3. Once approved, Chopin verifies your account and allowlist access, then saves your token.
4. If your OS credential vault is unavailable, Chopin shows the exact file path and asks whether to store the token in plaintext or cancel sign-in. Declining cancels sign-in and leaves no partial session.
5. You can cancel sign-in at any time to discard pending credentials.

### Where local credentials are stored

Chopin tries your OS credential vault first—macOS Keychain, Windows Credential Manager, or Linux Secret Service (such as `gnome-keyring`)—with a 5-second timeout so a locked vault cannot freeze sign-in. (Vault storage has been verified live on Linux `gnome-keyring`; macOS and Windows use the same platform API and have not yet been verified live.)

If the OS vault is missing, locked, or times out, Chopin keeps the token in memory and shows this exact prompt before writing anything to disk:

```text
System vault not available

The recommended secure storage (keychain, keyring, or credential manager) could not be found or accessed. You may need to install or configure one.

Storing the token in the config file saves it as plain text, which is insecure. If you decline, sign-in will be cancelled and no account state will be changed.

Store token in plain text config file?

Yes, store in plain text (insecure)
No, cancel sign-in
```

If you accept, Chopin writes the unencrypted credential file with private permissions (`0700` folder, `0600` file on Unix) using an atomic write-and-rename under `CHOPIN_LOCAL_CREDENTIALS_DIR`. Default folders are:

| OS      | Default credential folder                       |
| ------- | ----------------------------------------------- |
| Linux   | `$XDG_CONFIG_HOME/chopin` or `~/.config/chopin` |
| macOS   | `~/Library/Application Support/Chopin`          |
| Windows | `%APPDATA%\Chopin`                              |

Chopin refuses to write inside a repository or working directory. Plaintext consent applies only to that single sign-in; future token refreshes never fall back to plaintext silently if the vault later fails.

### Restarts, sign-out, and local isolation

- **Restarts:** Local sign-in sets a long-lived `HttpOnly` browser cookie. After a restart, your browser reloads the saved token automatically, rechecks your identity and allowlist status, and opens a fresh session without repeating device flow. Interrupted Planner turns are not replayed.
- **Sign-out:** Signing out deletes the saved local credential and clears browser cookies. Because revoking a device-flow grant on GitHub requires the App's client secret, remove the App under GitHub's **Settings > Applications** to revoke GitHub-side access completely.
- **No Planner sandbox:** Local mode does not sandbox the Planner. Under `HARNESS=atomic`, Planner sessions run without an OS sandbox as the user running Chopin, even on loopback: direct shell and file-writing tools are blocked on Planner turns, while local file reads, extensions, and MCP servers act with that user's authority. See [Full Atomic Planner](hosted-agent.md#full-atomic-planner).

### Rehearse with local collaborators

To test multi-user collaboration from one browser, enable device flow on your local GitHub App and start Chopin with:

```bash
AUTH_MODE=local DEMO_PERSONAS=on SERVER_HOST=127.0.0.1 APP_ORIGIN=http://127.0.0.1:8787 bun run dev
```

Sign in once with GitHub. Two built-in demo collaborators—**Lily** and **Felix**—share your repository access without separate GitHub accounts. Demo collaborators require `AUTH_MODE=local` on loopback and are off by default.

Walkthrough:

1. Open a document as yourself, open the document's title menu, and choose **Open as collaborator: Lily**. Place both tabs side by side to see live cursors and avatars.
2. Edit paragraphs, send Chat messages, leave comments, and settle a Decision as Lily to verify attribution.
3. Reload Lily's tab (she stays signed in), close it (only Lily leaves), and open her again later (earlier messages, comments, and answers stay attributed to her across restarts).

Demo tabs show a collaborator badge and isolate their identity to that tab. Plain document links opened in a new tab always use your own account. Restart with `DEMO_PERSONAS=off` and reload tabs to return to normal mode.

Run the automated rehearsal test with `bun run e2e --project auth`.

## Instance admission

Three optional environment variables (comma-separated, case-insensitive) restrict who can sign in to your Chopin server:

- **`GITHUB_ALLOWED_USERS`:** GitHub usernames admitted by name. Chopin checks this list first and admits matches immediately without calling GitHub for organization or team membership, so listed users stay unaffected if those checks fail.
- **`GITHUB_ALLOWED_ORGANIZATIONS`:** GitHub organizations whose active members and admins are admitted. Pending invites, outside collaborators, and billing managers are not admitted.
- **`GITHUB_ALLOWED_TEAMS`:** GitHub teams as `org/team-slug` (the slug from the team's URL, `https://github.com/orgs/<org>/teams/<team-slug>`), whose active members and maintainers are admitted without admitting the rest of their organization. Members of a listed team's child teams count, as GitHub counts them. Pending invites are not admitted. Teams need `GITHUB_APP_ID` and the App's private key (see [GitHub App identity](github-app-identity.md)): the App reads which team each entry names. An entry that isn't `org/team-slug` stops Chopin at startup.

Leaving all three variables empty lets any authenticated GitHub user sign in. When any is set, a user is admitted exactly when they match `GITHUB_ALLOWED_USERS`, are an active member of a listed organization, or are an active member of a listed team. A membership check that fails never admits anyone, and never refuses someone another entry admits.

- Admission results cache for 30 seconds per sign-in. They recheck on every browser request, each document action sent over an open WebSocket, MCP calls, and Planner tool calls. An open document or sidebar WebSocket also rechecks every minute while nothing is sent, and a Planner client attached over `/api/v1/agent` with a person's own GitHub token every 5 minutes.
- Removing someone from a list, an organization or a team therefore refuses their next request within 30 seconds, closes a browser tab they left open within about 90 seconds (a minute's recheck plus the 30-second cache, plus however long a slow GitHub check takes), and detaches a Planner client they attached with their own token within 5½ minutes. The check that refuses them also ends their active session, deletes stored credentials, releases Planner ownership, and revokes at GitHub the App tokens already handed out for their runs and their Planners on teammates' machines.
- Work on paired machines rechecks the person it runs for, signed in or not: each GitHub token and MCP token minted for a run, a teammate's Planner or a pool machine's, and that launch's MCP calls, which stop within 30 seconds of the person losing admission. Without a sign-in here, an allowed organization or team is asked through the App (see [Who writes to repositories](#who-writes-to-repositories)). Finding someone no longer admitted that way, signed in or not, also revokes the App tokens already handed out for their work.
- Allowlist edits take effect after restarting Chopin. Update the lists if a GitHub username, organization or team is renamed.

### Team admission

**Each team entry is bound to its team.** A team's slug is free for anyone in its organization once the team is renamed or deleted. So when Chopin starts, the App's installation on each listed team's organization reads which team its slug names (`GET /orgs/<org>/teams/<team-slug>`), and Chopin keeps GitHub's ids for that team in its database. An entry it couldn't read then is bound at its first use. From then on Chopin asks about membership of that team by id, so a team made later with the same slug never admits anyone, even after a restart. Chopin reads the slug again at most every 10 minutes:

- While the slug names another team, the entry admits nobody, not even the bound team's members, and the server logs an error naming both teams.
- While the slug names no team, the bound team keeps admitting its members: it was renamed, so list its new slug. A deleted team admits nobody.
- A slug that names no team when Chopin first reads it stays unbound and admits nobody, and the server logs an error at each check saying so. The first team made with that slug is the one it binds, so fix a misspelled slug at once.

To admit a team that deliberately replaced a listed one with the same slug, take its entry out of `GITHUB_ALLOWED_TEAMS`, restart Chopin (which forgets the old binding as it starts, even when no entry is left), then put the entry back and restart again.

**Who can change what a team admits.** Unless an owner restricts it, any organization member can create a team, and a team's maintainers can add child teams, whose members the listed team admits. In each organization whose teams you list, set **Settings > Member privileges > Team creation rules** so only owners create teams, and list teams whose maintainers you trust with admission.

### Organization admission

Chopin checks organization membership by calling `GET /user/memberships/orgs/<org>`, and team membership by calling `GET /organizations/<org_id>/team/<team_id>/memberships/<login>` for the team the entry is bound to (see [Team admission](#team-admission)), both with the user's GitHub App user token. Browser sign-in with `GITHUB_ALLOWED_ORGANIZATIONS` or `GITHUB_ALLOWED_TEAMS` requires three things:

1. The GitHub App declares **Organization permissions > Members: Read-only**.
2. The App is installed on every organization listed in `GITHUB_ALLOWED_ORGANIZATIONS`, and on every organization that owns a team listed in `GITHUB_ALLOWED_TEAMS`.
3. An owner of each of those organizations has accepted the **Members: Read-only** permission on that installation.

#### Add and accept the permission

GitHub does not allow changing App permissions through its API, so edit them in GitHub's UI and accept the update on each organization:

1. As an App owner or manager, open the App settings (`https://github.com/settings/apps/<slug>` for a personal App, or `https://github.com/organizations/<org>/settings/apps/<slug>` for an organization App).
2. Open **Permissions & events** > **Organization permissions**, set **Members** to **Read-only**, and click **Save changes**.
3. For each organization in `GITHUB_ALLOWED_ORGANIZATIONS`, and each organization a team in `GITHUB_ALLOWED_TEAMS` belongs to:
   - If not yet installed, an organization owner installs it at `https://github.com/apps/<slug>/installations/new`.
   - If already installed, an organization owner opens **Settings > GitHub Apps**, selects the App, and clicks **Review request** to accept the updated permissions.

When installing on an organization, select **Only select repositories** and pick as few repositories as GitHub allows. The App can write to every selected repository, and those repositories appear in **Add project** for anyone with access to them.

#### Troubleshooting organization admission

On `GET /user/memberships/orgs/<org>`, GitHub returns `200` for active members and `404` for non-members. On the team endpoint, it returns `200` with the membership's `state` (`active` or `pending`), and `404` when the user is not in the team. A misspelled slug names no team, so its entry admits nobody, with an error in the server's log. Any other GitHub error on either endpoint—such as `403` when **Members: Read-only** is missing, the App is not installed on that organization, or an owner has not accepted the update—makes sign-in return HTTP `503` with `"GitHub organization membership is temporarily unavailable"` unless `GITHUB_ALLOWED_USERS` or another listed organization or team admits the user.

To diagnose a `503`:

- Check the startup log (`auth: github (restricted: <N> users, <M> organizations, <K> teams)`) to verify the lists reached the server.
- If users in `GITHUB_ALLOWED_USERS` sign in normally while organization-only or team-only members hit `503` during healthy GitHub status, verify **Members: Read-only** is saved on the App, the App is installed on every organization the lists name, and no organization has a pending **Review request** under **Settings > GitHub Apps**.
- If a team's members are refused as not allowed, look for the server's log line about that entry: its slug may name no team (check the team's URL on GitHub) or another team than the one it was bound to (see [Team admission](#team-admission)). Also verify the App's permission is accepted on the team's organization.
- Temporary GitHub outages or rate limits also return `503` for new sign-ins without signing out already-active sessions.

## Authorization and installation

Authorizing a GitHub App (signing in) and installing it on repositories are separate steps on GitHub. After signing in, Chopin shows only installations and repositories you can access, with a link to install or update the App when a repository is missing.

The repository picker loads your available repositories for the current tab, refreshes stale pages on search, and clears its cache on sign-out, account switch, or installation changes.

### Browser document cache and revoked access

Your browser caches opened documents so they reopen immediately (see [Documents kept in the browser](storage.md#documents-kept-in-the-browser)). Chopin clears cached documents whenever access changes:

- **Sign-out or signed-out visit:** Deletes every cached document in that browser.
- **Account switch:** When another account opens its first document in that browser, all copies from the previous account are deleted.
- **Revoked read access:** When the server refuses a document, the browser deletes its cached copy immediately.

Because a reopened document renders its cached top screen before the server answers, someone who just lost access may briefly see their earlier copy of the top screen until the server refuses it (up to two lookups if an early page-start lookup fails and the page open checks again). The refusal takes it down right away.

### Special credential paths

- **External MCP (`/mcp`):** Coding agents pass their own GitHub bearer token. Chopin checks repository permissions directly against GitHub without requiring the App installation. Documents created over MCP in a repository without the App stay hidden in the browser and hosted Planner until the App is installed there. See [Local agent MCP](local-agent-mcp.md).
- **Paired machines calling `/mcp`:** Jobs and Planners on paired machines receive a short-lived Chopin MCP token (`chopin_mcp_…`) in `CHOPIN_MCP_TOKEN_FILE` instead of a GitHub token. A Planner's token reaches its document, direct children, and direct same-repository `createdFrom` documents; a build or investigation token reaches only its document for one hour. Both stop working immediately when the Planner or run ends, and neither can create new documents.

### Other authorization rules

- **Uploaded images:** Uploading via MCP (`upload_image`) requires push or admin access. Viewing `/images/<hash>.<ext>` requires a browser session with read access to a document containing that image (or to `?document=<id>`). Unauthorized requests return `404` so URLs never leak whether an image exists.
- **`invoke_planner` over MCP:** Runs the Planner under the document's existing owner (or claims ownership only if the caller also has an active Chopin browser sign-in), never under the raw MCP bearer token. Automatic system follow-ups (`as: "system"`) are limited to the document's creator or current Planner owner.
- **Deep links after sign-in:** Opening a document link while signed out stores that local path in the encrypted sign-in cookie and redirects back after login. External URLs and API paths are rejected and fall back to `/`.
- **SAML SSO organizations:** Ensure you have an active SAML session before authorizing. If organization repositories still do not appear, revoke the App under GitHub's **Authorized GitHub Apps** and sign in again with SAML active.
- **No webhooks:** Self-hosted Chopin disables GitHub webhooks and instead rechecks installation and role changes on demand and every minute on open WebSockets.

See [Remote development](exe-dev.md) for proxy and callback settings on hosted dev VMs.

## Session boundary

Hosted browser sessions use an `HttpOnly`, `SameSite=Lax` cookie holding a session ID and a random 256-bit secret. PostgreSQL stores only a cryptographic hash of the cookie secret alongside encrypted GitHub access and refresh tokens. Plaintext tokens live only in server memory while a session is active.

- **Encryption:** Tokens encrypt with AES-256-GCM using a key derived from `SESSION_ENCRYPTION_KEY`, bound to the server origin, App client ID, session ID, user ID, expiry, and credential revision. A database backup alone cannot reveal usable tokens without `SESSION_ENCRYPTION_KEY`; protect both with equal care.
- **Paired machine tokens:** GitHub refresh tokens are single-use and cannot be shared with a browser session, so paired machines receive their own separate GitHub App user token pair. Clicking **Add machine** runs a quick second GitHub authorization without affecting your browser session. Machine bearer tokens are stored only as hashes; if GitHub rejects a refresh or the owner fails the allowlist, the machine stops working until re-authorized.
- **Token refresh and rotation:** GitHub App user tokens expire after 8 hours. Chopin refreshes them 5 minutes before expiry and saves the rotated refresh token before using it. Permanent GitHub refresh refusals sign out the session and delete its stored tokens; temporary GitHub outages (`5xx`, rate limits, network errors) keep the session alive to retry.
- **GitHub refusing an authorization:** When GitHub refuses a sign-in's or a paired machine's authorization (it ends the refresh token, or answers a freshly refreshed token with `401`, as once someone revokes the App under GitHub's **Authorized GitHub Apps**), Chopin records it for the person. Until they sign in again, it mints no token for their work on paired machines (no GitHub token, no MCP token, and their launches' MCP calls stop), even where a list, an organization or a team would still admit them. It also ends their other sign-ins on this server and revokes the App tokens already handed out for that work. A refusal of a token GitHub last accepted before the person's latest sign-in, such as a browser tab left open elsewhere since before they signed in again, records nothing.
- **Session lifetime and restarts:** Hosted sessions expire after 30 days (restarts never extend the deadline). Valid encrypted sessions survive restarts as long as PostgreSQL, `SESSION_ENCRYPTION_KEY`, `APP_ORIGIN`, and `GITHUB_APP_CLIENT_ID` stay unchanged. When a token rotates, any in-memory Planner session holding the old token stops cleanly and the next turn rebuilds from saved Chat history without replaying interrupted tool calls.
- **Origin protection:** State-changing browser routes and WebSockets require an `Origin` header matching `APP_ORIGIN` (or `PREVIOUS_ORIGINS`). Non-browser MCP requests may omit `Origin`, but a mismatched `Origin` is always rejected.
- **Logging out:** Signing out clears the in-memory session and deletes the database row immediately (it does not revoke the GitHub App authorization on GitHub).

## Browser HTTP API

Standard authentication, session, repository, and AI credential routes:

```text
GET  /auth/github
GET  /auth/github/callback
GET  /auth/github/install
GET  /auth/github/setup
GET  /api/session
GET  /api/github/installations?page=1
GET  /api/github/installations/:installationId/repositories?page=1
GET  /api/repositories/:owner/:repository/channels
POST /api/repositories/:owner/:repository/channels
GET  /api/repositories/:owner/:repository/documents/:slug
GET  /api/channels/:channelId
PATCH /api/channels/:channelId
POST /api/channels/:channelId/agent/reset
GET  /api/channels/:channelId/github-references?ref=owner/repository/pull/12
GET  /api/ai/credentials
PUT  /api/ai/credentials/:provider
POST /api/ai/credentials/github-copilot/check
DELETE /api/ai/credentials/:provider
GET  /api/ai/usage
POST /auth/logout
```

See [Hosted agent](hosted-agent.md#ai-credentials) for the full AI credential and proxy routes.

When `AUTH_MODE=local` is enabled, `/auth/github` and `/auth/github/callback` return `404` and these device-flow routes replace them (`/auth/github/install` and `/auth/github/setup` stay active):

```text
POST /auth/device
GET  /auth/device
POST /auth/device/complete
POST /auth/device/consent
POST /auth/device/cancel
```

Live document collaboration uses `/ws`, live Projects sidebar decision counts use `/ws/sidebar` (see [Repository channels](channels.md)), and external coding agents connect to `/mcp`.

When `DEMO_PERSONAS=on`, `/ws` accepts an `actor` query parameter naming a built-in demo collaborator (such as `demo:lily`) to attribute edits, Chat messages, comments, and Decision answers to that collaborator while keeping your underlying repository permissions and Planner ownership unchanged.
