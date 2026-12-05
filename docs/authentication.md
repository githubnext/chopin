# Authentication and authorization

Chopin uses GitHub for user sign-in, repository permissions, and GitHub Copilot access. Every request must pass the server's optional user, organization, and team allowlists before checking repository access:

- **Browser and hosted Planner:** Requires both a GitHub repository role and an accessible GitHub App installation on that repository.
- **External MCP clients (`/mcp`):** Authenticates the caller's GitHub bearer token directly against GitHub with no App installation required.

## GitHub App

Create one GitHub App per deployment using these exact URLs:

```text
Homepage URL: <APP_ORIGIN>
Callback URL: <APP_ORIGIN>/auth/github/callback
Setup URL:    <APP_ORIGIN>/auth/github/setup
```

App settings:

- Enable **Expire user authorization tokens** and **Redirect on update** (when Setup URL is set).
- Disable **OAuth during installation**, **webhooks**, and **Device flow** (unless running [local device-flow sign-in](#local-device-flow-sign-in)).
- Allow installation on **Any account** and prefer **Only select repositories**.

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

| Permission                 | What Chopin uses it for                                                                                                                                                                   |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contents                   | Reading files in Chopin; pool runners push branches.                                                                                                                                      |
| Pull requests              | Previewing PRs and Planner PR tools; pool runners open draft PRs.                                                                                                                         |
| Workflows                  | Letting pool runners push changes under `.github/workflows`, only in repositories listed in `GITHUB_APP_WORKFLOW_REPOSITORIES` ([Workflow edits](github-app-identity.md#workflow-edits)). |
| Actions                    | Letting builds and Planners inspect PR workflow runs.                                                                                                                                     |
| Checks and Commit statuses | Letting the Planner and builds inspect PR checks and statuses.                                                                                                                            |
| Issues                     | Previewing linked GitHub issues.                                                                                                                                                          |
| Metadata                   | Granted automatically; lets Chopin check user push access.                                                                                                                                |

### Organization permissions

Required only when `GITHUB_ALLOWED_ORGANIZATIONS` or `GITHUB_ALLOWED_TEAMS` is set:

```text
Members:         Read-only
```

Used to verify active organization and team membership at sign-in and before pool launches, and to resolve team slugs to team IDs.

### Who writes to repositories

Chopin's server never pushes to a repository itself. Only pool runners push branches or open PRs, acting as `<app>[bot]` with a 1-hour single-repository installation token minted after verifying the requester's push access. See [GitHub App identity](github-app-identity.md).

Browser users act with their own GitHub App user token (also passed to GitHub's Copilot MCP endpoint for `/research` web search; see [Troubleshooting](self-hosting.md#troubleshooting) if a self-registered App is refused).

Keep these config rules in mind:

- `GITHUB_APP_CLIENT_ID` is the OAuth Client ID, not the numeric `GITHUB_APP_ID`.
- Generate `SESSION_ENCRYPTION_KEY` with `openssl rand -hex 32` and keep it stable outside PostgreSQL and Git.
- `APP_ORIGIN` must be one exact `https://` origin (no path or trailing slash; `http://` only on loopback). Callbacks never trust `Host` or proxy headers.
- List old origins in `PREVIOUS_ORIGINS` during [domain migrations](self-hosting.md#moving-to-a-new-origin).

## Instance admission

Three optional comma-separated, case-insensitive variables restrict sign-in (leaving all three empty admits any GitHub user):

- **`GITHUB_ALLOWED_USERS`:** Checked first without calling GitHub org/team endpoints.
- **`GITHUB_ALLOWED_ORGANIZATIONS`:** Admits active members and admins (never pending invites, outside collaborators, or billing managers).
- **`GITHUB_ALLOWED_TEAMS`:** Entries as `org/team-slug` admitting active members and maintainers (including child teams). Requires `GITHUB_APP_ID` and private key; malformed entries fail startup.

Admission caches for 30 seconds per sign-in and rechecks on HTTP requests, WebSocket actions, MCP calls, Planner tool calls, every minute on idle sockets, and every 5 minutes on `/api/v1/agent` bearer links.

- Removing someone from a list, org, or team refuses HTTP/MCP requests within 30 s, closes open browser tabs within ~90 s, and detaches bearer Planner links within 5½ min.
- Refusal ends active sessions, deletes stored tokens, releases Planner ownership, and revokes issued GitHub App tokens for their pool launches.
- Pool launches recheck requester admission on every GitHub and MCP token mint (even if the requester is signed out, querying org/team membership through the App).

### Team admission

At startup (or first use), Chopin resolves each `org/team-slug` through the App installation (`GET /orgs/<org>/teams/<team-slug>`) and binds the entry to GitHub's numeric org and team IDs in `allowed_teams`. Membership checks always query by bound ID so a later team reusing a renamed or deleted slug never admits anyone. Chopin re-reads the slug at most every 10 minutes:

- If the slug now names a different team, the entry admits nobody and logs an error naming both teams.
- If the slug names no team, a previously bound team keeps admitting its members (update the slug if renamed; deleted teams admit nobody); an unbound typo admits nobody until fixed.
- To replace a bound team deliberately, remove it from `GITHUB_ALLOWED_TEAMS`, restart Chopin (forgetting the binding), re-add it, and restart again.

In listed organizations, restrict **Member privileges > Team creation rules** to owners and list only teams whose maintainers you trust with admission.

### Organization admission

Browser sign-in calls `GET /user/memberships/orgs/<org>` (orgs) and `GET /organizations/<org_id>/team/<team_id>/memberships/<login>` (bound teams) with the user's token. Both require:

1. **Organization permissions > Members: Read-only** saved on the GitHub App.
2. The App installed on every organization named in `GITHUB_ALLOWED_ORGANIZATIONS` or owning a team in `GITHUB_ALLOWED_TEAMS` (select **Only select repositories** when installing).
3. An organization owner accepting the permission request under **Settings > GitHub Apps > Review request**.

Non-404 GitHub errors (such as `403` from missing or unaccepted **Members: Read-only**) return HTTP `503` ("GitHub organization membership is temporarily unavailable") unless another allowlist entry admits the user. Check startup logs (`auth: github (restricted: N users, M organizations, K teams)`) and pending org permission approvals to diagnose `503`.

## Session boundary

Hosted sessions use an `HttpOnly`, `SameSite=Lax` cookie containing a session ID and 256-bit secret. PostgreSQL stores only a secret hash and AES-256-GCM encrypted GitHub tokens (keyed from `SESSION_ENCRYPTION_KEY`, bound to origin, Client ID, session ID, user ID, expiry, and credential revision). Plaintext tokens live only in server memory. A browser request restores its login only with its cookie's secret. The process that takes the writer lease also opens every unexpired login PostgreSQL keeps (`Sessions.restoreSealed`, one log line each), so a person's Planners and background work keep running on their own sign-in across a deploy, though no browser of theirs is open. It never makes such a login a browser's: every browser request still has to show its cookie's secret. Signing out, expiry, or GitHub refusing the login's refresh ends that too.

- **Pool machine tokens:** Only pool VMs pair (via operator key or Azure attestation) and store only token hashes; pool VMs hold no GitHub authorization of their own (see [Guest launches](github-app-identity.md#guest-launches)).
- **Token refresh and revocation:** GitHub user tokens expire after 8 hours and refresh 5 minutes early (saving rotated refresh tokens before use). When GitHub permanently refuses a user's token (such as after revoking the App under **Authorized GitHub Apps**), Chopin records the refusal in `github_refusals`, ends their sessions, revokes active pool App tokens, and blocks new pool launches until they sign in again.
- **Lifetime and origin checks:** Sessions expire after 30 days and survive restarts while PostgreSQL, `SESSION_ENCRYPTION_KEY`, `APP_ORIGIN`, and Client ID stay unchanged. State-changing browser routes and WebSockets require `Origin` matching `APP_ORIGIN` (or `PREVIOUS_ORIGINS`). Signing out deletes the session row immediately. A login that ends, signed out of, expired, no longer admitted or refused by GitHub, also has its token revoked at GitHub with the App's own credentials (`DELETE /applications/{client_id}/token`), in the background and retried, never holding up the sign-out; where its access token has run out, it is refreshed once and that token revoked. The person's authorization of the App (its grant) stays, as signing out of GitHub leaves the apps you authorized. A request to `/mcp` or `/api/v1/agent` that bears a GitHub token GitHub attributes to a person borrows that person's login for their own work, their AI accounts paying for a turn or their Planner's ownership, whether their browser or the takeover restored it: a grant stands apart from a browser sign-out, and a launch outlives one, while signing out everywhere, GitHub refusing the authorization or losing access ends it (the hosted-endpoints design's decisions D8 and D9, whose first phase retires accepting a GitHub token as `/mcp`'s bearer).

### Browser cache and other authorization rules

- **Browser cache:** Opening a document caches Yjs state and a top-screen snapshot in IndexedDB ([Documents kept in the browser](storage.md#documents-kept-in-the-browser)). Sign-out, account switches, and server refusals clear cached copies immediately.
- **Pool runner `/mcp` tokens:** Pool launches receive short-lived `chopin_mcp_…` tokens in `CHOPIN_MCP_TOKEN_FILE` (Planner: own document, direct children, direct same-repo `createdFrom` docs; build/investigation: own document for 1 hour). Neither can create documents.
- **Uploaded images:** `/images/<hash>.<ext>` requires browser read access to a document containing the image (`404` otherwise).
- **Deep links & SAML SSO:** Signed-out document links redirect back after login (external/API paths fall back to `/`). SAML orgs require an active SAML session before authorizing.

## Local device-flow sign-in

Set `AUTH_MODE=local` on loopback (`SERVER_HOST=127.0.0.1`, running from source—not Docker) to evaluate Chopin using GitHub's Device Flow without `GITHUB_APP_CLIENT_SECRET`. Enable **Device flow** on your local GitHub App.

Chopin saves the token in your OS vault (macOS Keychain, Windows Credential Manager, or Linux Secret Service, 5 s timeout). If unavailable, Chopin prompts explicitly before writing a plaintext `0600` file under `CHOPIN_LOCAL_CREDENTIALS_DIR` (defaults: `~/.config/chopin`, `~/Library/Application Support/Chopin`, `%APPDATA%\Chopin`; refuses repo/cwd paths). Local mode adds no OS sandbox for `HARNESS=atomic` (see [Full Atomic Planner](hosted-agent.md#full-atomic-planner)).

### Rehearse with local collaborators

Start local mode with demo collaborators **Lily** and **Felix** sharing your repository access:

```bash
AUTH_MODE=local DEMO_PERSONAS=on SERVER_HOST=127.0.0.1 APP_ORIGIN=http://127.0.0.1:8787 bun run dev
```

Open a document's title menu and pick **Open as collaborator: Lily** to test live cursors, attribution, Chat, and Decisions in one browser (`bun run e2e --project auth`). See [exe.dev remote development](exe-dev.md) for hosted dev VMs.

## Browser HTTP API

```text
GET    /auth/github                          GET    /auth/github/callback
GET    /auth/github/install                  GET    /auth/github/setup
POST   /auth/logout                          GET    /api/session
GET    /api/github/installations?page=1      GET    /api/github/installations/:installationId/repositories?page=1
GET    /api/repositories/:owner/:repository/channels
POST   /api/repositories/:owner/:repository/channels
GET    /api/repositories/:owner/:repository/documents/:slug
GET    /api/channels/:channelId              PATCH  /api/channels/:channelId
POST   /api/channels/:channelId/agent/reset
GET    /api/channels/:channelId/github-references?ref=owner/repository/pull/12
GET    /api/ai/credentials                   PUT    /api/ai/credentials/:provider
POST   /api/ai/credentials/github-copilot/check
DELETE /api/ai/credentials/:provider         GET    /api/ai/usage
```

Under `AUTH_MODE=local`, `/auth/github` and `/auth/github/callback` return `404` and device-flow routes replace them: `POST`/`GET /auth/device`, `POST /auth/device/complete`, `/consent`, `/cancel`. Live rooms use `/ws` (accepting `?actor=demo:lily` when `DEMO_PERSONAS=on`), sidebar updates use `/ws/sidebar` ([Repository channels](channels.md)), AI proxy routes are in [Hosted agent](hosted-agent.md#ai-credentials), and external agents use `/mcp`.
