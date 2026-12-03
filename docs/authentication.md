# Authentication and authorization

Chopin uses GitHub for user identity, repository permissions, and GitHub Copilot access. Every request must pass the server's optional user and organization allowlist first. After that, repository permissions depend on how you connect:

- **Browser and hosted Planner** check both your GitHub repository role and whether the repository is included in a GitHub App installation you can access.
- **External MCP clients (`/mcp`)** supply a GitHub bearer token directly, and Chopin checks that token's repository role on GitHub without requiring a GitHub App installation.

## GitHub App

Create one GitHub App per Chopin deployment using these URLs:

```text
Homepage URL: <APP_ORIGIN>
Callback URL: <APP_ORIGIN>/auth/github/callback
Setup URL:    <APP_ORIGIN>/auth/github/setup
```

Configure the App with these settings:

- Keep **Expire user authorization tokens** enabled.
- Keep **Request user authorization (OAuth) during installation** disabled.
- Keep device flow disabled unless you use [local device-flow sign-in](#local-device-flow-sign-in).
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

Required only when `GITHUB_ALLOWED_ORGANIZATIONS` is set:

```text
Members:         Read-only
```

See [Organization admission](#organization-admission) for how to add the permission, accept it on each organization, and pick repositories.

### Who writes to repositories

Chopin's server never pushes to a repository itself. Only work running on a paired machine pushes branches or opens pull requests, acting as the App's bot account. Before minting a one-hour, single-repository installation token with the App's private key, the server checks that the person requesting the work has push access to that repository. See [GitHub App identity](github-app-identity.md) to set this up.

### User tokens and server configuration

For browser users, Chopin acts with each person's own GitHub App user token so repository permissions and Copilot seats remain tied to their account. Chopin also passes that token to GitHub's Copilot MCP endpoint for the Planner's pull request tools and `/research` web search. GitHub does not document which self-registered Apps that endpoint accepts for web search; see [Troubleshooting](self-hosting.md#troubleshooting) if `/research` reports a refused login. The App's private key is used only to mint machine tokens, and no webhook secret is needed.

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
SESSION_ENCRYPTION_KEY=<64 hex characters>
```

The **Client ID** is different from the numeric **App ID**. Generate `SESSION_ENCRYPTION_KEY` with `openssl rand -hex 32` and store it in your deployment's secret manager (outside the database and Git). Keep it stable across deploys; rotating it signs out existing hosted sessions.

`APP_ORIGIN` must be a single `http://` or `https://` origin with no path, query, fragment, or trailing slash. HTTPS is required everywhere except local loopback (`http://127.0.0.1:8787`). Callback URLs always use `APP_ORIGIN`, never incoming `Host` or proxy headers.

If you move your server to a new URL, list the old origin in `PREVIOUS_ORIGINS`. Existing encrypted browser and machine logins decrypt under the old origin and automatically re-encrypt under the new `APP_ORIGIN`. See [Moving to a new origin](self-hosting.md#moving-to-a-new-origin).

See [Self-hosting](self-hosting.md) for every configuration option and deployment step.

## Local device-flow sign-in

Setting `AUTH_MODE=local` switches browser sign-in from the standard OAuth callback flow to GitHub's device flow and saves your credentials locally so you stay signed in across restarts. Local mode works only on loopback (`SERVER_HOST` set to `127.0.0.1`, `::1`, or `localhost`, with `APP_ORIGIN` matching the same port). Because the Docker image listens on `0.0.0.0`, run local mode directly from a source checkout instead.

Device flow uses only your App's public `GITHUB_APP_CLIENT_ID`; `GITHUB_APP_CLIENT_SECRET` is ignored. Enable **Device flow** on your local GitHub App settings (unlike hosted deployments) and keep **Expire user authorization tokens** enabled.

How sign-in works in local mode:

1. Chopin requests a device code from GitHub and displays the short verification code and link in your browser (the secret `device_code` stays on the server, bound to your browser with an HttpOnly cookie).
2. You approve the code on GitHub in any browser or device while Chopin polls GitHub in the background.
3. Once approved, Chopin verifies your account and allowlist access, then saves your token.
4. If your operating system's secure credential vault is unavailable, Chopin shows the exact file path and asks whether you want to save the token in a plaintext file or cancel sign-in. Declining cancels sign-in completely and leaves no partial session.
5. You can cancel sign-in at any time, discarding all pending credentials.

**Where credentials are stored.** Chopin tries your operating system's credential vault first (macOS Keychain, Windows Credential Manager, or Linux Secret Service such as `gnome-keyring`), with a 5-second timeout so a locked vault cannot freeze sign-in. (Vault integration has been verified directly on Linux `gnome-keyring`; macOS and Windows use the same platform API and have not yet been verified live.)

If the OS vault is missing, locked, or times out, Chopin keeps the token in memory and shows this exact prompt before writing anything to disk:

```text
System vault not available

The recommended secure storage (keychain, keyring, or credential manager) could not be found or accessed. You may need to install or configure one.

Storing the token in the config file saves it as plain text, which is insecure. If you decline, sign-in will be cancelled and no account state will be changed.

Store token in plain text config file?

Yes, store in plain text (insecure)
No, cancel sign-in
```

If you accept, Chopin writes the credential file under `CHOPIN_LOCAL_CREDENTIALS_DIR` (by default `$XDG_CONFIG_HOME/chopin` or `~/.config/chopin` on Linux, `~/Library/Application Support/Chopin` on macOS, or `%APPDATA%\Chopin` on Windows) with private permissions (`0700` folder, `0600` file on Unix) using an atomic write-and-rename. File permissions restrict other local users from reading it, but the contents are not encrypted. Chopin refuses to write inside a repository or working directory. Consent applies to that single sign-in; future token refreshes never silently fall back to plaintext if the OS vault later fails.

**Restoring after a restart.** On successful local sign-in, Chopin sets a long-lived HttpOnly browser cookie. After a restart, your browser automatically reloads the saved token, verifies your identity and allowlist status again, and opens a fresh session without repeating the device-code prompt. Interrupted Planner work is not replayed.

**Signing out.** Logging out deletes the saved local credential and clears your browser cookies. Because revoking a device-flow grant on GitHub requires the App's client secret, also remove the App under GitHub's **Settings > Applications** if you want to revoke GitHub-side access completely.

Local mode does not sandbox the Planner's tools. Under `HARNESS=atomic`, Planner sessions have shell and file access as the user running Chopin, even on loopback. See [Full Atomic Planner](hosted-agent.md#full-atomic-planner).

### Rehearse with local collaborators

To try multi-user collaboration from a single browser, enable device flow on your local GitHub App and start Chopin with:

```bash
AUTH_MODE=local DEMO_PERSONAS=on SERVER_HOST=127.0.0.1 APP_ORIGIN=http://127.0.0.1:8787 bun run dev
```

Sign in once with GitHub. Two built-in demo collaborators, Lily and Felix, share your repository access without needing separate GitHub accounts. Demo collaborators require `AUTH_MODE=local` on loopback and are off by default.

Try a quick walkthrough:

1. Open a document as yourself, open the document's title menu, and choose **Open as collaborator: Lily**. Place both tabs side by side to see both avatars and live cursors.
2. Edit different paragraphs, send Chat messages, leave comments, and settle a Decision as Lily to see her attribution.
3. Reload Lily's tab (she stays signed in and catches up), close it (only Lily leaves), and open her again later (her earlier messages, comments, and answers remain attributed to her, even after a server restart).

Demo tabs show a collaborator badge and keep their identity isolated to that tab. Plain document links opened in a new tab always use your own account. Restart with `DEMO_PERSONAS=off` and reload tabs to return to normal mode.

To run the automated collaboration rehearsal test, run `bun run e2e --project auth`.

## Instance admission

Two optional environment variables (comma-separated, case-insensitive) restrict who can sign in to your Chopin server:

- **`GITHUB_ALLOWED_USERS`** lists GitHub usernames admitted by name. Chopin checks this list first and admits matching accounts immediately without querying GitHub for organization membership, so listed users stay unaffected if organization checks fail.
- **`GITHUB_ALLOWED_ORGANIZATIONS`** lists GitHub organizations whose active members and admins are admitted. Pending invites, outside collaborators, and billing managers are not admitted.

If both are empty, any authenticated GitHub user can sign in. If either is set, a user is admitted if they match `GITHUB_ALLOWED_USERS` or any listed organization.

- Admission results are cached for 30 seconds and rechecked across browser requests, open WebSockets, MCP calls, and Planner tool calls.
- Removing someone from the allowlist ends their active session, deletes their stored credentials, and releases any Planner ownership on the next check.
- Changes to either list take effect after restarting Chopin; update the lists if a GitHub username or organization is renamed.

### Organization admission

Chopin checks organization membership by calling `GET /user/memberships/orgs/<org>` with the signed-in user's GitHub App user token. For browser sign-in to work with `GITHUB_ALLOWED_ORGANIZATIONS`:

- the GitHub App must declare **Organization permissions > Members: Read-only**;
- the App must be installed on every organization listed in `GITHUB_ALLOWED_ORGANIZATIONS`; and
- an owner of each organization must accept the **Members: Read-only** permission on that organization's installation.

**Add and accept the permission.** GitHub does not allow changing an App's permissions through the API, so an App manager edits them in GitHub's UI and each organization owner accepts the update:

1. As an App owner or manager, open the App's settings (`https://github.com/settings/apps/<slug>` for a personal App, or `https://github.com/organizations/<org>/settings/apps/<slug>` for an organization App).
2. Open **Permissions & events** > **Organization permissions**, set **Members** to **Read-only**, and click **Save changes**.
3. For each organization in `GITHUB_ALLOWED_ORGANIZATIONS`:
   - If the App is not yet installed there, an organization owner installs it at `https://github.com/apps/<slug>/installations/new`.
   - If the App is already installed there, an organization owner opens the organization's **Settings > GitHub Apps**, selects the App, and clicks **Review request** to accept the updated permissions.

**Choose repositories with least privilege.** Installing the App on an organization may require selecting repositories. Choose **Only select repositories** and pick as few as GitHub allows: the App can write to every selected repository, and those repositories appear in **Add project** for anyone with access to them.

**Until it is accepted, and how an operator tells.** On `GET /user/memberships/orgs/<org>`, GitHub returns `404` when a user is not a member and `200` when they are. Any other GitHub error—such as `403` while the App lacks **Members: Read-only**, is not installed on that organization, or awaits an owner's approval—makes sign-in answer HTTP `503` with `"GitHub organization membership is temporarily unavailable"` whenever neither `GITHUB_ALLOWED_USERS` nor another listed organization admits the person. Users in `GITHUB_ALLOWED_USERS` are checked first and stay unaffected.

To tell what is wrong:

- Check the server's startup log (`auth: github (restricted: <N> users, <M> organizations)`) to confirm the lists reached the server.
- If listed users sign in normally while organization-only members consistently get `"GitHub organization membership is temporarily unavailable"` when GitHub is healthy, check that **Organization permissions > Members: Read-only** is saved on the App, the App is installed on every listed organization, and each organization's **Settings > GitHub Apps** page has no pending **Review request**.
- Temporary GitHub outages or rate limits produce the same `503` for new sign-ins without signing out already-active browser sessions.

## Authorization and installation

Authorizing a GitHub App (signing in) and installing it on repositories are separate steps on GitHub. After signing in, Chopin shows only installations and repositories you have access to, with a link to install or update the App on GitHub when a repository is missing.

The repository picker loads your available repositories for the current browser tab, refreshes stale pages efficiently on search, and clears its cache on logout, account change, or after changing App installations.

Documents you opened are kept in the browser so they reopen at once (see [Documents kept in the browser](storage.md#documents-kept-in-the-browser)). Signing out, or any visit that finds nobody signed in, deletes every one of them; another account signed in to the same browser deletes yours when it opens its first document; and a document the server no longer lets you read is deleted when it refuses you. A reopened document's first screen shows before the server has looked the document up again, so after losing access you may see your own earlier copy of its top until the server has said so: two lookups, as one asked as the page starts that fails is asked again by the page's own opening. The refusal takes it down.

Two special credential paths work differently from browser sessions:

- **External MCP (`/mcp`).** External coding agents pass their own GitHub bearer token. Chopin checks repository permissions directly against GitHub without requiring the App to be installed. However, an MCP-created document on a repository without the App installed will stay hidden in the browser and hosted Planner until the App is installed on that repository. See [Local agent MCP](local-agent-mcp.md).
- **Paired machines calling `/mcp`.** Jobs and Planners on a paired machine receive a short-lived Chopin MCP token (`chopin_mcp_…`) in `CHOPIN_MCP_TOKEN_FILE` instead of a GitHub token. A Planner's token is scoped to its document and children; a build or investigation token is scoped to its document for one hour. Both stop working immediately when the Planner or run ends, and neither can create new documents.

Other authorization rules:

- **Uploaded images.** Uploading an image via MCP (`upload_image`) requires push or admin access. Viewing an uploaded image in the browser (`/images/<hash>.<ext>`) requires a browser session with read access to a document containing that image (or to the specific `?document=<id>` requested). Unauthorized requests return `404` so URLs never leak whether an image exists.
- **`invoke_planner` over MCP.** Calling `invoke_planner` runs the Planner under the document's existing owner (or claims ownership only if the caller also has an active browser login on Chopin), never under the raw MCP bearer token. Automatic system follow-ups (`as: "system"`) are restricted to the document's creator or current Planner owner.
- **Deep links after sign-in.** Opening a document link while signed out saves that local path inside the encrypted sign-in cookie and redirects you back after login. External URLs and API paths are rejected and fall back to `/`.
- **SAML SSO organizations.** If your organization enforces SAML SSO, make sure you have an active SAML session before authorizing. If organization repositories are still missing, revoke the App under GitHub's **Authorized GitHub Apps** and sign in again with SAML active.
- **No webhooks.** Self-hosted Chopin disables GitHub webhooks and instead rechecks installation and role changes on demand and every minute on open WebSockets.

See [Remote development](exe-dev.md) for proxy and callback settings on hosted dev VMs.

## Session boundary

Hosted browser sessions use an HttpOnly, `SameSite=Lax` cookie holding a session ID and a random 256-bit secret. Chopin stores only a cryptographic hash of the cookie secret in PostgreSQL alongside your encrypted GitHub access and refresh tokens. Plaintext tokens exist only in server memory while a session is active.

- **Encryption.** Tokens are encrypted with AES-256-GCM using a key derived from `SESSION_ENCRYPTION_KEY` and bound to the server origin, App client ID, session ID, user ID, expiry, and credential revision. A database backup alone cannot reveal usable tokens without `SESSION_ENCRYPTION_KEY`; protect backups and keys with the same care.
- **Paired machine tokens.** Paired machines receive their own separate GitHub App user token pair (because GitHub refresh tokens are single-use and cannot be shared with your browser login). Clicking **Add machine** runs a quick second GitHub authorization for that machine without changing your browser session. Machine bearer tokens are stored only as hashes; if GitHub rejects a refresh or the owner fails the allowlist, the machine stops working until re-authorized.
- **Token refresh and rotation.** GitHub App user tokens expire after 8 hours. Chopin refreshes them 5 minutes before expiry and saves the rotated refresh token before using it. If GitHub permanently rejects a refresh token, Chopin signs out that session and deletes its stored tokens. Temporary GitHub outages (`5xx`, rate limits, network errors) keep the session alive so it can retry.
- **Session lifetime and restarts.** Hosted sessions expire after 30 days (restarts never extend the deadline). Valid encrypted sessions survive server restarts as long as the database, `SESSION_ENCRYPTION_KEY`, `APP_ORIGIN`, and `GITHUB_APP_CLIENT_ID` stay the same. When a token rotates, any in-memory Planner session holding the old token stops cleanly, and the next turn rebuilds from saved Chat history without replaying interrupted tool calls.
- **Origin protection.** State-changing browser routes and WebSockets require an `Origin` header matching `APP_ORIGIN` (or `PREVIOUS_ORIGINS`). Non-browser MCP requests may omit `Origin`, but a mismatched `Origin` is always rejected.
- **Logging out.** Signing out clears the in-memory session and deletes the database row immediately (it does not revoke the GitHub App authorization on GitHub).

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

See [Hosted agent](hosted-agent.md#ai-credentials) for the AI credential and proxy routes.

When `AUTH_MODE=local` is enabled, `/auth/github` and `/auth/github/callback` return `404` and these device-flow routes are registered instead (while `/auth/github/install` and `/auth/github/setup` remain active):

```text
POST /auth/device
GET  /auth/device
POST /auth/device/complete
POST /auth/device/consent
POST /auth/device/cancel
```

Live document collaboration runs over `/ws`, live Projects sidebar decision counts run over `/ws/sidebar` (see [Repository channels](channels.md)), and external coding agents connect to `/mcp`.

When `DEMO_PERSONAS=on`, `/ws` accepts an `actor` query parameter matching a built-in demo collaborator (such as `demo:lily`) to attribute edits, Chat messages, comments, and Decision answers to that collaborator while keeping your underlying repository permissions and Planner ownership unchanged.
