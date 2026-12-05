# Authentication and authorization

This guide explains how Chopin authenticates browser users and external clients, enforces instance allowlists, and protects GitHub tokens and sessions. It is for deployment operators configuring access control and contributors working on authentication or session boundaries. For full deployment steps, see [Self-hosting](self-hosting.md); for external Model Context Protocol (MCP) setup, see [Local coding-agent MCP](local-agent-mcp.md).

Chopin uses GitHub for user sign-in, repository permissions, and GitHub Copilot access. Every request passes the server's optional user, organization, and team allowlists before Chopin checks repository access:

- **Browser and hosted Planner:** Requires both a GitHub repository role and an accessible GitHub App installation on that repository.
- **External MCP clients (`/mcp`):** Authenticates the caller's GitHub bearer token directly against GitHub with no App installation required.

## GitHub App

Create one GitHub App per deployment using these exact URLs:

```text
Homepage URL: APP_ORIGIN
Callback URL: APP_ORIGIN/auth/github/callback
Setup URL:    APP_ORIGIN/auth/github/setup
```

Replace `APP_ORIGIN` with your deployment's exact origin, for example `https://chopin.example.com`.

Configure the following settings on your GitHub App:

- Turn on **Expire user authorization tokens** and **Redirect on update** (when **Setup URL** is set).
- Turn off **OAuth during installation**, **Webhooks**, and **Device flow** (unless you run [local device-flow sign-in](#local-device-flow-sign-in)).
- Allow installation on **Any account** and prefer **Only select repositories**.

### Repository permissions

Grant these repository permissions on your GitHub App:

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

The following table lists how Chopin uses each repository permission:

| Permission                 | What Chopin uses it for                                                                                                                                                                      |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contents                   | Reading files in Chopin and letting pool runners push branches.                                                                                                                              |
| Pull requests              | Previewing pull requests (PRs), running Planner PR tools, and letting pool runners open draft PRs.                                                                                           |
| Workflows                  | Letting pool runners push changes under `.github/workflows` only in repositories listed in `GITHUB_APP_WORKFLOW_REPOSITORIES` (see [Workflow edits](github-app-identity.md#workflow-edits)). |
| Actions                    | Letting builds and Planners inspect PR workflow runs.                                                                                                                                        |
| Checks and Commit statuses | Letting Planners and builds inspect PR checks and commit statuses.                                                                                                                           |
| Issues                     | Previewing linked GitHub issues.                                                                                                                                                             |
| Metadata                   | Granted automatically; lets Chopin verify user push access.                                                                                                                                  |

### Organization permissions

Grant this organization permission only when `GITHUB_ALLOWED_ORGANIZATIONS` or `GITHUB_ALLOWED_TEAMS` is set:

```text
Members:         Read-only
```

Chopin uses this permission to verify active organization and team membership at sign-in and before pool launches, and to resolve team slugs to team IDs.

### Who writes to repositories

Chopin's server never pushes to a repository itself. Only pool runners push branches or open PRs, acting as `APP_SLUG[bot]` with a 1-hour, single-repository installation token minted after verifying the requester's push access. See [GitHub App identity](github-app-identity.md).

Browser users act with their own GitHub App user token. Chopin also passes this token to GitHub's Copilot MCP endpoint for `/research` web search; if GitHub refuses a self-registered App, see [Troubleshooting](self-hosting.md#troubleshooting).

Follow these configuration rules:

- Set `GITHUB_APP_CLIENT_ID` to the OAuth Client ID, not the numeric `GITHUB_APP_ID`.
- Generate `SESSION_ENCRYPTION_KEY` with `openssl rand -hex 32` and store it outside PostgreSQL and Git.
- Set `APP_ORIGIN` to one exact `https://` origin with no path or trailing slash (`http://` is allowed only on loopback). Callbacks never trust `Host` or proxy headers.
- List prior origins in `PREVIOUS_ORIGINS` during [domain migrations](self-hosting.md#moving-to-a-new-origin).

## Instance admission

Three optional comma-separated, case-insensitive environment variables restrict sign-in. Leaving all three empty admits any GitHub user:

- **`GITHUB_ALLOWED_USERS`:** Checked first without calling GitHub organization or team endpoints.
- **`GITHUB_ALLOWED_ORGANIZATIONS`:** Admits active members and administrators (never pending invites, outside collaborators, or billing managers).
- **`GITHUB_ALLOWED_TEAMS`:** Accepts `ORG/TEAM_SLUG` entries admitting active members and maintainers, including child teams. Requires `GITHUB_APP_ID` and a private key; malformed entries fail startup.

Chopin caches admission for 30 seconds per sign-in and rechecks on HTTP requests, WebSocket actions, MCP calls, Planner tool calls, every minute on idle sockets, and every 5 minutes on `/api/v1/agent` bearer links.

Removing someone from a list, organization, or team has these effects:

- Refuses HTTP and MCP requests within 30 seconds, closes open browser tabs within about 90 seconds, and detaches bearer Planner links within 5.5 minutes.
- Ends active sessions, deletes stored tokens, releases Planner ownership, and revokes issued GitHub App tokens for that person's pool launches.

Pool launches recheck requester admission on every GitHub and MCP token mint, querying organization or team membership through the App even when the requester is signed out.

### Team admission

At startup (or first use), Chopin resolves each `ORG/TEAM_SLUG` entry through the App installation (`GET /orgs/ORG/teams/TEAM_SLUG`) and binds it to GitHub's numeric organization and team IDs in `allowed_teams`. Membership checks always query by bound ID, so a new team reusing a renamed or deleted slug never admits anyone. Chopin re-reads the slug at most every 10 minutes:

- If the slug names a different team, the entry admits nobody and logs an error naming both teams.
- If the slug names no team, a previously bound team keeps admitting its members; if the team was renamed, update the slug to its new name. A deleted team admits nobody. An unbound typo admits nobody until fixed.
- To replace a bound team deliberately, remove it from `GITHUB_ALLOWED_TEAMS`, restart Chopin to forget the binding, add the new entry, and restart again.

In listed organizations, restrict **Member privileges > Team creation rules** to owners and list only teams whose maintainers you trust with admission.

### Organization admission

Browser sign-in calls `GET /user/memberships/orgs/ORG` for organizations and `GET /organizations/ORG_ID/team/TEAM_ID/memberships/LOGIN` for bound teams using the user's token. Both calls require the following setup:

1. Save **Organization permissions > Members: Read-only** on the GitHub App.
2. Install the App on every organization named in `GITHUB_ALLOWED_ORGANIZATIONS` or owning a team in `GITHUB_ALLOWED_TEAMS` (select **Only select repositories** when installing).
3. Have an organization owner accept the permission request under **Settings > GitHub Apps > Review request**.

Non-404 GitHub errors—such as `403` from missing or unaccepted **Members: Read-only**—return HTTP `503` ("GitHub organization membership is temporarily unavailable") unless another allowlist entry admits the user. To diagnose a `503` response, check startup logs (`auth: github (restricted: N users, M organizations, K teams)`) and pending organization permission approvals.

## Session boundary

Hosted sessions use an `HttpOnly`, `SameSite=Lax` cookie containing a session ID and a 256-bit secret. PostgreSQL stores only a secret hash and AES-256-GCM encrypted GitHub tokens keyed from `SESSION_ENCRYPTION_KEY` and bound to origin, Client ID, session ID, user ID, expiry, and credential revision. Plaintext tokens live only in server memory.

A browser request restores its login only by presenting its cookie's secret. When a process takes the writer lease, it also opens every unexpired login stored in PostgreSQL (`Sessions.restoreSealed`, one log line per login) so Planners and background work keep running on their own sign-in across a deploy even when no browser is open. Restored background logins never authenticate browser requests; every browser request still requires its cookie secret. Signing out, expiry, or GitHub refusing a token refresh ends both.

The following rules govern token lifetime, origin checks, and revocation:

- **Pool machine tokens:** Only pool VMs pair (by using an operator pairing key or Azure attestation) and store only token hashes; pool VMs hold no GitHub authorization of their own (see [Guest launches](github-app-identity.md#guest-launches)).
- **Token refresh and revocation:** GitHub user tokens expire after 8 hours and refresh 5 minutes early, saving rotated refresh tokens before use. When GitHub permanently refuses a user's token (for example, after revoking the App under **Authorized GitHub Apps**), Chopin records the refusal in `github_refusals`, ends their sessions, revokes active pool App tokens, and blocks new pool launches until they sign in again.
- **Session lifetime and origin checks:** Sessions expire after 30 days and survive restarts while PostgreSQL, `SESSION_ENCRYPTION_KEY`, `APP_ORIGIN`, and `GITHUB_APP_CLIENT_ID` stay unchanged. State-changing browser routes and WebSockets require an `Origin` header matching `APP_ORIGIN` or `PREVIOUS_ORIGINS`.
- **Sign-out cleanup:** Signing out deletes the session row under the writer lease before the server answers `204`, so no later server process restores that login. If the server process finds that it no longer holds the writer lease when it goes to delete the row, it answers `503` with `Retry-After: 1` and keeps the cookie. The browser then asks again, for up to 30 seconds, until the process that holds the lease answers. Any ended login (signed out, expired, removed from admission, or refused by GitHub) also revokes its token at GitHub with the App's credentials (`DELETE /applications/CLIENT_ID/token`) in the background with retries so sign-out stays fast. If the access token already expired, Chopin refreshes it once and revokes that token. A login stored under credentials the server can't decrypt, such as one stored under an origin it doesn't list, is still deleted on sign-out, but has no token for the server to revoke. The user's authorization grant for the App remains, matching GitHub's own sign-out behavior.
- **Bearer-token borrowing:** A request to `/mcp` or `/api/v1/agent` carrying a GitHub token borrows that user's login for their own work (AI accounts paying for turns or Planner ownership), whether their browser or the takeover restored it. Grants stand apart from a browser sign-out, and active launches outlive a browser sign-out; signing out everywhere, GitHub refusing the authorization, or losing access ends them (see [Hosted endpoints design](hosted-endpoints-design.md), decisions D8 and D9).

### Browser cache and other authorization rules

- **Browser cache:** Opening a document caches Yjs state and a top-screen snapshot in IndexedDB (see [Documents kept in the browser](storage.md#documents-kept-in-the-browser)). Sign-out, account switches, and server refusals clear cached copies immediately.
- **Pool runner `/mcp` tokens:** Pool launches receive short-lived `chopin_mcp2_…` tokens in `CHOPIN_MCP_TOKEN_FILE`. Planner tokens reach the document, direct children, and direct same-repository `createdFrom` documents; build and investigation tokens reach their own document for 1 hour. Neither can create documents.
- **Where a run's credentials go:** A build or investigation gets its `/mcp` token, AI launch, and database login only on the machine the run's record names now. Being the document's runner isn't enough, and neither is holding the run's credential, for example after the build was taken back from its machine or after a server restart. A refused machine gets them again only once the run is assigned to it. A run's `/mcp` token stops working once the run's record names another machine or none, for example when the build goes back in the line.
- **Launch token format:** Each `chopin_mcp2_…` token is signed with Ed25519 for exactly one audience, `APP_ORIGIN/mcp`, and names the key that signed it. `/mcp` refuses a token signed for another audience, such as the git proxy (`chopin_git_…`) or the model relay (`chopin_ai2_…`). It also accepts the earlier `chopin_mcp_…` format until each token expires. See [Rotate launch token keys](#rotate-launch-token-keys).
- **Uploaded images:** `/images/HASH.EXT` requires browser read access to a document containing the image (`404` otherwise).
- **Deep links and SAML SSO:** Signed-out document links redirect back after sign-in (external and API paths fall back to `/`). Organizations using Security Assertion Markup Language (SAML) single sign-on (SSO) require an active SAML session before authorizing.

### Rotate launch token keys

Each audience's launch tokens are signed with a numbered key. `LAUNCH_KEYS` in `apps/server/src/experiments/mcp-token.ts` says which number signs and which numbers verify. Every key is derived from `SESSION_ENCRYPTION_KEY`, one per audience and number, so a new number needs no new secret. For the same reason, a new number doesn't protect you if `SESSION_ENCRYPTION_KEY` leaks.

To move signing from key 1 to key 2 without refusing any token in use, follow these steps:

1. Deploy with `LAUNCH_KEYS = { sign: 1, verify: [1, 2] }`. After this deploy, every server reads tokens signed with either key, so a rollback from step 2 refuses none.
2. Deploy with `{ sign: 2, verify: [1, 2] }`. After this deploy, servers sign every new token with key 2.
3. After 1 hour, when every token signed with key 1 has expired, deploy with `{ sign: 2, verify: [2] }`.

## Local device-flow sign-in

Use local mode to evaluate Chopin on loopback without configuring `GITHUB_APP_CLIENT_SECRET`.

### Before you begin

You need the following:

- Chopin running from source on loopback (`SERVER_HOST=127.0.0.1`), not in Docker.
- A local GitHub App with **Device flow** turned on.

Set `AUTH_MODE=local` when starting Chopin. Chopin saves your token in your OS vault (macOS Keychain, Windows Credential Manager, or Linux Secret Service, with a 5-second timeout). If no vault is available, Chopin prompts before writing a mode-`0600` plaintext file under `CHOPIN_LOCAL_CREDENTIALS_DIR` (defaults: `~/.config/chopin`, `~/Library/Application Support/Chopin`, or `%APPDATA%\Chopin`; repository and current working directories are refused). Local mode adds no OS sandbox for `HARNESS=atomic` (see [Full Atomic Planner](hosted-agent.md#full-atomic-planner)).

### Rehearse with local collaborators

To test live cursors, attribution, Chat, and Decisions in one browser, start local mode with demo collaborators **Lily** and **Felix** sharing your repository access:

```bash
AUTH_MODE=local DEMO_PERSONAS=on SERVER_HOST=127.0.0.1 APP_ORIGIN=http://127.0.0.1:8787 bun run dev
```

Confirm collaborator mode works:

1. Open a document in your browser.
2. Open the document's title menu and click **Open as collaborator: Lily**.
3. Verify that a new tab opens as **Lily** with live presence and editing.

You can also run the automated auth suite with `bun run e2e --project auth`. For hosted development VMs, see [exe.dev remote development](exe-dev.md).

## Browser HTTP API

The following routes handle sign-in, sessions, repositories, documents, and AI credentials in hosted mode. Other features' routes are described on their own pages:

```text
GET    /auth/github                          GET    /auth/github/callback
GET    /auth/github/install                  GET    /auth/github/setup
POST   /auth/logout                          GET    /api/session
GET    /api/github/installations?page=1      GET    /api/github/installations/:installationId/repositories?page=1
GET    /api/repositories/:owner/:repository/channels
POST   /api/repositories/:owner/:repository/channels
GET    /api/repositories/:owner/:repository/documents/:slug
GET    /api/channels/:channelId              PATCH  /api/channels/:channelId
POST   /api/channels/:channelId/archive      POST   /api/channels/:channelId/restore
DELETE /api/channels/:channelId              POST   /api/channels/:channelId/agent/reset
GET    /api/channels/:channelId/versions     GET    /api/channels/:channelId/versions/:versionId
POST   /api/channels/:channelId/version-summaries
POST   /api/channels/:channelId/versions/:versionId/restore
GET    /api/channels/:channelId/github-references?ref=owner/repository/pull/12
GET    /api/ai/credentials                   PUT    /api/ai/credentials/:provider
POST   /api/ai/credentials/github-copilot/check
POST   /api/ai/sign-ins/:provider            POST   /api/ai/sign-ins/:provider/finish
DELETE /api/ai/credentials/:provider         GET    /api/ai/usage
```

Under `AUTH_MODE=local`, `/auth/github` and `/auth/github/callback` return `404` and device-flow routes replace them: `POST /auth/device`, `GET /auth/device`, `POST /auth/device/complete`, `POST /auth/device/consent`, and `POST /auth/device/cancel`. Live rooms use `/ws` (accepting `?actor=demo:lily` when `DEMO_PERSONAS=on`), sidebar updates use `/ws/sidebar` (see [Repository channels](channels.md)), AI proxy routes are documented in [Hosted agent](hosted-agent.md#ai-credentials), and external agents use `/mcp`.
