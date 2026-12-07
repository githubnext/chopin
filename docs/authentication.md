# Authentication and authorization

This guide explains how Chopin authenticates browser users and external clients, enforces instance allowlists, and protects GitHub tokens and sessions. It is for deployment operators configuring access control and contributors working on authentication or session boundaries. For full deployment steps, see [Self-hosting](self-hosting.md); for external Model Context Protocol (MCP) setup, see [Local coding-agent MCP](local-agent-mcp.md).

Chopin uses GitHub for user sign-in, repository permissions, and GitHub Copilot access. Every request passes the server's optional user, organization, and team allowlists before Chopin checks repository access:

- **Browser and hosted Planner:** Requires both a GitHub repository role and an accessible GitHub App installation on that repository.
- **External MCP clients (`/mcp`):** Sign in with OAuth to Chopin's own authorization server and present a Chopin token issued for `/mcp` alone (see [MCP clients and OAuth](#mcp-clients-and-oauth)). Chopin reads their repository roles with the GitHub App user access token of their own Chopin sign-in, which reaches only repositories that both they and the App can access. Older clients may still send a GitHub token as the bearer instead, unless `GITHUB_BEARER=deny`; Chopin then reads GitHub with that token.
- **A Planner attached from a person's own computer (`/api/v1/agent`):** Signs in to Chopin the same way, in a browser or with the device grant, and presents a Chopin token issued for the agent link alone (see [The agent link and the device grant](#the-agent-link-and-the-device-grant)). A GitHub bearer token is still accepted from older clients unless `GITHUB_BEARER=deny`.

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
- Turn off **OAuth during installation** and **Device flow** (unless you run [local device-flow sign-in](#local-device-flow-sign-in)).
- Turn off **Webhooks**, or turn them on for a hosted deployment as [End sign-ins when someone revokes the App](#end-sign-ins-when-someone-revokes-the-app) describes. Subscribe to no events, except **Push** where you want pool bases built again after a push (see [Build bases again after a push](#build-bases-again-after-a-push)).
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

Chopin's server never pushes to a repository itself. Pool launches write to GitHub as `APP_SLUG[bot]` only after Chopin verifies the requester's push access: when `GIT_PROXY_PUSH=on` and `GITHUB_TOOLS=on` are enabled for declaring protocol-9 launches, pushes go through Chopin's separate [git proxy](git-proxy.md) and pull requests are opened and edited on `/mcp` with server-held App tokens (`CHOPIN_GITHUB_TOOLS=1`, no App token on the runner); otherwise pool runners push branches and open pull requests with a 1-hour, single-repository installation token minted for that launch. See [GitHub App identity](github-app-identity.md).

Browser users act with their own GitHub App user token. Chopin also passes this token to GitHub's Copilot MCP endpoint for `/research` web search; if GitHub refuses a self-registered App, see [Troubleshooting](self-hosting.md#troubleshooting).

Follow these configuration rules:

- Set `GITHUB_APP_CLIENT_ID` to the OAuth Client ID, not the numeric `GITHUB_APP_ID`.
- Generate `SESSION_ENCRYPTION_KEY` with `openssl rand -hex 32` and store it outside PostgreSQL and Git.
- Set `APP_ORIGIN` to one exact `https://` origin with no path or trailing slash (`http://` is allowed only on loopback). Callbacks never trust `Host` or proxy headers.
- List prior origins in `PREVIOUS_ORIGINS` during [domain migrations](self-hosting.md#move-to-a-new-origin).

## Instance admission

Three optional comma-separated, case-insensitive environment variables restrict sign-in. Leaving all three empty admits any GitHub user:

- **`GITHUB_ALLOWED_USERS`:** Checked first without calling GitHub organization or team endpoints.
- **`GITHUB_ALLOWED_ORGANIZATIONS`:** Admits active members and administrators (never pending invites, outside collaborators, or billing managers).
- **`GITHUB_ALLOWED_TEAMS`:** Accepts `ORG/TEAM_SLUG` entries admitting active members and maintainers, including child teams. Requires `GITHUB_APP_ID` and a private key; malformed entries fail startup.

Chopin caches admission for 30 seconds per sign-in and rechecks on HTTP requests, WebSocket actions, MCP calls, Planner tool calls, every minute on idle sockets, and on `/api/v1/agent` links at every new session and turn and every 5 minutes.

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

Hosted sessions use an `HttpOnly`, `SameSite=Lax` cookie containing a session ID and a 256-bit secret. PostgreSQL stores only a secret hash and AES-256-GCM encrypted GitHub tokens, bound to origin, Client ID, session ID, user ID, expiry, and credential revision. They are encrypted with a key derived from `SESSION_ENCRYPTION_KEY`, or, with `CREDENTIAL_SEAL=key-vault`, with a key of their own that a Key Vault key wraps (see [Seal stored credentials under a Key Vault key](self-hosting.md#seal-stored-credentials-under-a-key-vault-key)). Plaintext tokens live only in server memory.

A browser request restores its login only by presenting its cookie's secret. When a process takes the writer lease, it also opens every unexpired login stored in PostgreSQL (`Sessions.restoreSealed`, one log line per login) so Planners and background work keep running on their own sign-in across a deploy even when no browser is open. Restored background logins never authenticate browser requests; every browser request still requires its cookie secret. Signing out, expiry, or GitHub refusing a token refresh ends both.

The following rules govern token lifetime, origin checks, and revocation:

- **Pool machine tokens:** Only pool VMs pair (by using an operator pairing key or Azure attestation) and store only token hashes; pool VMs hold no GitHub authorization of their own (see [Guest launches](github-app-identity.md#guest-launches)).
- **Token refresh and revocation:** GitHub user tokens expire after 8 hours and refresh 5 minutes early, saving rotated refresh tokens before use. When GitHub permanently refuses a token refresh, Chopin ends that sign-in, and also ends every sign-in of the person when GitHub confirms it refused the person (see [When GitHub refuses a token refresh](#when-github-refuses-a-token-refresh)). When the App's webhook reports that they revoked it, Chopin records the refusal at once (see [End sign-ins when someone revokes the App](#end-sign-ins-when-someone-revokes-the-app)). A sign-in whose GitHub code exchange began before a refusal was recorded, or in the same millisecond, doesn't clear it, since it may rest on the refused authorization: Chopin refuses that sign-in with a page asking to sign in again, even when a newer sign-in cleared the refusal first, and never restores a stored login authorized by then. The next sign-in clears the refusal.
- **Session lifetime and origin checks:** Sessions expire after 30 days and survive restarts while PostgreSQL, `SESSION_ENCRYPTION_KEY`, `APP_ORIGIN`, and `GITHUB_APP_CLIENT_ID` stay unchanged. State-changing browser routes and WebSockets require an `Origin` header matching `APP_ORIGIN` or `PREVIOUS_ORIGINS`.
- **Sign-out:** Signing out of a browser is one write under the writer lease, made before the server answers `204`, so no later server process restores that login for a browser. The same write ends every app that browser session approved (see [MCP clients and OAuth](#mcp-clients-and-oauth)). If no Planner turn rests on the login, the write deletes it. If a turn does, the write keeps the login without its cookie, for that turn only:
  - The turn finishes on the person's sign-in, including token renewals, its model calls, and saving its files. Chopin renews the kept login's GitHub token only while that turn runs. Only that turn's own AI launch, or the one it was renewed to, reads the kept login: another launch of the same person, on the same document or not, doesn't.
  - The kept login starts no new turn and no new build, for anyone. The person signs in again to start new work.
  - The server deletes the kept login after the turn has ended, its files are saved, and nothing has run on it for two minutes. A deploy in between keeps it: the next server process restores it with the turn resting on it.
  - A Planner that runs inside the server process (`HARNESS=atomic` or `copilot-sdk`) isn't kept: it ends at the sign-out.

  If the server process finds that it no longer holds the writer lease when it writes, it answers `503` with `Retry-After: 1` and keeps the cookie. The browser then asks again, for up to 30 seconds, until the process that holds the lease answers. Chopin refuses an ended login's credentials at once. Any ended login (signed out, expired, removed from admission, or refused by GitHub) also revokes its token at GitHub with the App's credentials (`DELETE /applications/CLIENT_ID/token`) in the background with retries so sign-out stays fast. The write that ends a login keeps its encrypted GitHub tokens in PostgreSQL (`revocations_owed`) until they are revoked, whichever server process ended it. The process holding the writer lease works through them, so a login it couldn't decrypt yet (Key Vault didn't answer) or one ended just before a deploy is still revoked. One that fails is tried again after 15 seconds, then twice as long each time, up to an hour. An earlier release leaves these rows alone, and they're revoked when a release that knows them runs again. If the access token already expired, Chopin refreshes it once, stores what GitHub returns in place of what it owed, and revokes that token, so a revocation that fails is tried again without refreshing again. GitHub answering that it no longer knows an access token never counts as its revocation, since the token may have run out, or been revoked, while its refresh token still works: Chopin ends the grant by its refresh token the same way, in the same pass. No clock decides that a grant ended, as each server process's clock can run apart from the one that recorded a token's lifetime. A refresh token Chopin's clock says has run out is presented anyway, and only GitHub refusing it, or the grant GitHub gives for it being revoked, ends what is owed. Each renewal or revocation records a claim on a refresh token before presenting it, and no other presents it after that, so GitHub never gets a refresh token it may have spent. If a renewal was under way as the login ended, the token that renewal brings back is the one revoked. A claim whose process records no outcome within 2 minutes is taken over by the writer, which presents the token: GitHub refuses one that process had spent, and that ends what is owed. A writer that starts draining after it takes a claim over but before it asks GitHub leaves its claim in place, so the next writer waits 2 minutes again and presents the token, rather than ending what is owed by the access token alone. A process past its writer lease exits within seconds, so only one paused that long is still waiting on GitHub then, and after it reads its answer it revokes what GitHub gave it itself. After that grant's access token has run out, the process presents its refresh token, which only it holds, once, and revokes what GitHub gives. If GitHub's answer to that is lost, the token isn't presented again: the process logs the grant as unresolved, and whatever GitHub issued in that answer runs out unrevoked. Removing the claimed row without presenting the token would lose a grant whose process stopped before asking GitHub, and never presenting it would leave that grant live. If GitHub's answer to a refresh never reached Chopin at all, whatever GitHub issued in that answer stays unrevoked, since Chopin never had it. If storing a renewed login fails twice and Chopin can't tell whether it was stored, the login ends and the new grant is revoked; its person signs in again. A renewal whose store a retirement refused while Key Vault didn't answer is held only in that process's memory. If the process stops first, the renewed token is lost, the sign-in needs a new sign-in, and its custody record keeps the retirement from being certified until an operator acknowledges it (see [Retire a key version or the key](self-hosting.md#retire-a-key-version-or-the-key)). If GitHub gave a grant but storage didn't keep the sign-in's login, Chopin revokes that grant at GitHub in the background, as it does other revocations, so the sign-in's answer doesn't wait on GitHub. The sign-in's custody record stands until GitHub confirms the revocation. If storage didn't say whether it kept the login, Chopin doesn't revoke the grant, since the login may hold it, and the custody record stands as one whose outcome is unknown, until an operator acknowledges it. The same happens if the revocation fails, or if GitHub's answer to the code was lost. Each takeover is logged once, naming the sign-in and how long the claim went without an outcome. A login stored under credentials the server can't decrypt, such as one stored under an origin it doesn't list, is still deleted on sign-out, but has no token for the server to revoke. The user's authorization grant for the App remains, matching GitHub's own sign-out behavior.
- **Sign out everywhere:** In the web app, choose your account at the foot of the Projects sidebar (on a phone, the account sheet), then **Sign out everywhere…**, and confirm. It isn't offered under local sign-in. The browser sends `POST /auth/logout?everywhere=1`; an operator sends `POST /api/operators/people/:login/sign-out-everywhere`. Either ends the person's access in one write under the writer lease:
  - Every login of the person ends, kept or not, and every app they approved, in any browser session.
  - Chopin stores when it happened. Every launch of theirs that started at or before that time is refused from then on: Planner credentials handed out by then, builds asked for by then (a build from a kept **Build plan** click is asked for when the click was made, and a click kept past its presser's sign-out everywhere starts no build at all), investigation attempts whose Run was asked for by then, AI launches handed out by then, and the tokens exchanged for any of them. A run refused this way gets nothing more from the connector's tools except the report that it stopped or failed. This holds after a restart and after the person signs in again. Work they start after signing in again runs as usual, an earlier investigation's Run or Retry included.
  - Both times are taken on PostgreSQL's clock, so a Chopin process whose own clock runs ahead or steps back can't let a launch begun before the sign-out outlive it. Each launch's start is read on PostgreSQL's clock when it begins, before the person's sign-in is last checked for it: a build or rebuild once the browser's cookie is known, before its sign-in is used for GitHub; a build that MCP's `build_plan` or an orchestrated plan starts as the call begins, before the caller's sign-in and their app's grant or launch are read again; an investigation's attempt as its Run comes in; a Planner credential as its requester's sign-in is looked up; and an AI launch as it begins.
  - The write that deletes the person's logins leaves their sign-out pending, and while it is pending every launch of theirs is refused. Once their logins are gone from storage and from the server process, and what they ran has been told, the sign-out is finished as of PostgreSQL's clock then. So a launch whose sign-in check still passed while the sign-out was being written counts as begun before it too, and launches started after it run.
  - If the server stops before finishing it, or the finishing write fails, the sign-out stays pending: every launch of the person is still refused. The process that holds the writer lease finishes it within one 15-second sweep, and tells what was minted on the person's word again, without the person signing out again. An earlier release refuses every launch of a person whose sign-out is pending, and never finishes it. An investigation queued before its attempts were timed counts as begun before any sign-out everywhere of its person, and runs again once they sign in and Run it.
  - Each person also has a sign-out generation, a count that PostgreSQL grows each time a sign-out everywhere of theirs is written and again when it is finished, by whichever release writes it, an earlier one rolled back to included. Each launch listed above keeps the generation it read with its start, before the person's sign-in was last checked for it, and is refused once their generation has grown, whatever any clock says. So a database failover to a primary whose clock is behind, or an operator setting the database's clock back, can't let such a launch begun before a sign-out outlive it. An investigation's Run keeps the generation with the Run, and only the run started from that Run is judged by it: once the investigation is asked for again, credentials of an earlier run of it get nothing. A launch kept before generations were kept, or an investigation's Run that an earlier release wrote, is judged by its start, as above.
  - A build that MCP's `build_plan` or an orchestrated plan starts reads its start and generation as the call begins, before its caller's app grant or launch, and their sign-in, are read again. A kept **Build plan** click, and an agent's request kept for a sleeping Planner, keep both from when they were made, and their build is recorded only in a database write that reads the person's sign-out everywhere itself.
  - The finished time is never earlier than the latest time the database's clock has given the server process that finishes it, nor than the person's last finished sign-out. If the database's clock stepped back, the finished time can be ahead of it, but only launches kept without a generation are judged by it.
  - Their Planners' running turns end, and the App tokens minted for their launches are revoked at GitHub.

  A browser that isn't signed in gets `401` from `?everywhere=1`, and the web app asks the person to sign in again first. The web app also sends `as=USER_ID`, the user id of the person who confirmed it: if the browser's cookie belongs to another account by then, as when another tab signed in as someone else, the server answers `409` and signs nobody out. `as` never chooses whose sign-ins end; that is always the cookie's account. While the writer changes hands, the browser asks again after each `503` for up to 30 seconds, saying how long it waits, as signing out of one browser does. Once a server signs out, the browser lands on the sign-in page, which says you're signed out everywhere and names the apps it disconnected. If an earlier try may have ended this browser's sign-in before a later one could confirm, the page says Chopin couldn't confirm it, and to sign in and sign out everywhere again to be sure.
- **Bearer-token borrowing:** A request to `/mcp` with a Chopin OAuth token, or to `/mcp` or `/api/v1/agent` with a GitHub token, borrows that user's login for their own work (AI accounts paying for turns or Planner ownership), whether their browser or the takeover restored it. Grants approved in other browser sessions stand apart from a browser sign-out, and the turn running at a browser sign-out finishes; signing out everywhere, GitHub refusing the authorization, or losing access ends them (see [Hosted endpoints design](hosted-endpoints-design.md), decisions D8 and D9).

## MCP clients and OAuth

`/mcp` is an OAuth protected resource, as the [MCP authorization specification](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) asks, and Chopin is its authorization server. An MCP client, which Chopin's pages call an app, discovers the rest from one `401` answer. The following table lists the addresses Chopin serves for OAuth:

| Address                                              | What it serves                                                                                                                                                                                                                                                                |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/.well-known/oauth-protected-resource/mcp`          | Protected Resource Metadata ([RFC 9728](https://www.rfc-editor.org/rfc/rfc9728)): `resource` is exactly `APP_ORIGIN/mcp`, the authorization server is `APP_ORIGIN`, and the scopes offered are `documents:read documents:write`. Also served at the root form.                |
| `/.well-known/oauth-authorization-server`            | Authorization server metadata ([RFC 8414](https://www.rfc-editor.org/rfc/rfc8414)), every scope included, the DPoP proof algorithms Chopin takes (`dpop_signing_alg_values_supported`: `ES256`, `Ed25519`, `EdDSA`), and `client_id_metadata_document_supported: true`        |
| `POST /oauth/register`                               | Dynamic client registration ([RFC 7591](https://www.rfc-editor.org/rfc/rfc7591)) for public apps that don't name themselves by URL, with HTTPS or loopback redirect URIs, or with none and the device grant                                                                   |
| `GET`/`POST /oauth/authorize`                        | The consent page, after a GitHub sign-in from the last 10 minutes                                                                                                                                                                                                             |
| `POST /oauth/token`                                  | Authorization codes with Proof Key for Code Exchange (PKCE) S256, rotating refresh tokens (bound to the client's key when it sends DPoP proofs), device codes, and token exchange for pool launches (see [Launch tokens by token exchange](#launch-tokens-by-token-exchange)) |
| `POST /oauth/revoke`                                 | Ends a grant and every token it issued ([RFC 7009](https://www.rfc-editor.org/rfc/rfc7009))                                                                                                                                                                                   |
| `/.well-known/oauth-protected-resource/api/v1/agent` | Protected Resource Metadata of the agent link: `resource` is exactly `APP_ORIGIN/api/v1/agent`, and its one scope is `planner:attach`. See [The agent link and the device grant](#the-agent-link-and-the-device-grant).                                                       |
| `POST /oauth/device_authorization`                   | Starts a device sign-in ([RFC 8628](https://www.rfc-editor.org/rfc/rfc8628)) for a client registered with the device grant, for `APP_ORIGIN/api/v1/agent` or `APP_ORIGIN/mcp`; without `resource`, for `/mcp`                                                                 |
| `GET`/`POST /oauth/device`                           | The page where a person enters a device's code, after a GitHub sign-in from the last 10 minutes                                                                                                                                                                               |
| `POST /oauth/device/decide`                          | Where the page's **Approve** and **Cancel** go                                                                                                                                                                                                                                |

The following rules govern challenges, scopes, approvals, grants, and tokens:

- **The challenge.** A request with no token gets `401` with `WWW-Authenticate: Bearer realm="…", resource_metadata="…", scope="documents:read documents:write"`. A token that names nobody gets `error="invalid_token"`. A token lacking a tool's scope gets `403` with `error="insufficient_scope"` and the scope to ask for. Admission and repository-role refusals stay `403` with no challenge.
- **Scopes.** `documents:read` reads; `documents:write` changes documents; `work:start` starts Planner turns and builds. Answering a decision and orchestrating need `documents:write` and `work:start`, because an answer can start the Planner. The pull request tools act for launches alone: a person's own grant can't use them, whatever its scopes. The scope check still counts `open_pull_request` and `update_pull_request` as tools that write. Each implies `documents:read`. A request naming no scope gets `documents:read documents:write`; one naming scopes gets the known ones plus `documents:read`, never more. A refresh may ask for fewer scopes, and its access token holds only those. A call that starts work also needs the person's admission and paying AI accounts, or a launch's live turn: the scope is never enough by itself.
- **Approving.** Consent needs a GitHub sign-in from the last 10 minutes, so an older browser session goes through GitHub first. If GitHub returns another account than the session's, approval is refused and nobody is signed in. An approval is stored in one write ordered with the sign-out of the login that gives it and with a GitHub refusal of the person, so it never outlives either. The page can't be framed, and its form posts only to Chopin, which checks the request's `Origin` and a token tying the approval to the session and to exactly what the page showed.
- **What a grant holds.** One person, one app, one resource (`APP_ORIGIN/mcp`, or `APP_ORIGIN/api/v1/agent`), its scopes, and the browser session that approved it. It holds no GitHub token: Chopin reads GitHub for the person with their own Chopin sign-in, so a grant works only while they have one. Its code is stored only as a SHA-256 digest, and its refresh tokens are not stored at all: each is derived from the grant and its generation with a key from `SESSION_ENCRYPTION_KEY`.
- **Tokens.** An access token (`chopin_at_…`) lasts an hour, names its grant, its audience, and its scopes, and is signed with a key of that audience alone, so a token issued for another resource never verifies at `/mcp`. Each use reads its grant again, so a revoked grant's tokens stop at once. A token is never passed on to GitHub.
- **Refresh tokens rotate.** Each refresh issues the next one. An app that lost the answer may send the previous one again within 60 seconds and gets the same successor. Any older token, or the previous one later than that, ends the grant, because only a stolen copy or an app that lost track sends it.
- **PostgreSQL's clock times grants and codes.** How long a code stays redeemable (a minute for an authorization code, 10 minutes for a device code), the 60-second grace for a previous refresh token, a device's polling interval, and a grant's 30 days unused and 90 days after approval are measured on PostgreSQL's clock. They last as long whichever Chopin process writes or checks them, whatever that process's own clock says. An access token's hour and a DPoP proof's five minutes are checked on the clock of the process that reads them.
- **DPoP binds refresh tokens to the app's key.** An app that sends a Demonstrating Proof of Possession (DPoP) proof ([RFC 9449](https://www.rfc-editor.org/rfc/rfc9449)) when it redeems its code, an authorization code or a device code, gets a grant bound to that key for the grant's life. A copied refresh token is then useless without the key. DPoP is optional, and a grant that starts without a proof stays unbound. See [DPoP-bound refresh tokens](#dpop-bound-refresh-tokens).
- **A grant ends** in any of these cases:
  - The person disconnects it under **Connected apps**, or the app revokes it.
  - The browser session that approved it ends, other than by its own expiry: its browser signs out, Chopin no longer admits the person through it, or GitHub refuses that sign-in's token but still accepts another of their sign-ins.
  - The person signs out everywhere.
  - Chopin learns that GitHub refused the person's authorization. The grant ends in the same write as the refusal: at once from the App's webhook, or else at the person's next token refresh.
  - It goes 30 days unused, or 90 days pass after approval.
  - The deployment moves to another origin (`APP_ORIGIN`). The grant ends at its next refresh.

  A login's own 30-day expiry ends no grant. While a refusal of the person is pending, a grant waits instead of ending (see [Pending refusals](#pending-refusals)).
- **Connected apps.** A signed-in person opens **Connected apps** (`/connected-apps`) from the account menu. It lists every grant that can still act for them, at `/mcp` or at the agent link: the name the app gave itself, what its scopes allow in the consent page's words, when and from which browser it was approved, the host its approval was sent to (or that it runs on the approving computer, for a loopback redirect), and when it last redeemed a code or refreshed. **Disconnect** ends the grant at once.
- **The new-app notice.** Every browser session of the person except the one that approved a grant shows a notice naming the app until the person reviews or dismisses it in one of them. The approving session showed the consent page, so it shows no notice and can't dismiss it for the others. While a Chopin page is in view, it checks for new grants a minute after its last check, and it checks at once when it comes back into view a minute or more later. Seeing the grant on **Connected apps** counts as reviewing it, and that page checks for new grants the same way. A first visit's project picker waits for the notice's first check, so it never covers the notice. The notice changes nothing about what the grant can do. A sign-out from the approving session ends its grants, and the sign-in page then names the apps it disconnected.
- **The routes behind them.** `GET /api/oauth/grants` lists the grants, `DELETE /api/oauth/grants/:id` disconnects one, and `POST /api/oauth/grants/:id/acknowledge` records that the person saw it. The last two take a request only from Chopin's own origin. Each answers `404` for a grant that isn't the signed-in person's, the same as for one that doesn't exist, and acknowledging from the approving session answers `409`.
- **Apps that name themselves by URL.** An app may use an HTTPS URL as its client ID instead of registering, for example `https://vscode.dev/oauth/client-metadata.json`. Chopin reads the app's name and redirect URIs from the JSON document at that URL, as the MCP specification's [Client ID Metadata Documents](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration#client-id-metadata-documents) describe. See [Client ID metadata documents](#client-id-metadata-documents) for the rules.
- **Registrations store nothing.** Anyone may register an app, so its client ID itself carries the registered name and redirect URIs, signed with a key from `SESSION_ENCRYPTION_KEY`, and an app is stored only when a person first approves it. A stored app unused for 90 days is forgotten. Every OAuth request body is read no further than 16 KiB and for at most 10 seconds, at most 32 at once in each process (`503` with `Retry-After` beyond that), and each process takes at most 600 registrations a minute (`429`). Fairness between sources belongs to a trusted ingress in front of Chopin: Chopin reads no forwarded address.
- **While PostgreSQL doesn't answer.** `POST /oauth/token` and `POST /oauth/revoke` answer `503` with `temporarily_unavailable`, and `/mcp` and the agent link answer `503` to an access token they couldn't check, without a challenge. Each answer has `Retry-After: 5`. That holds whether PostgreSQL refuses connections or takes them and never answers, as in a network partition: Chopin waits at most 3 seconds for each read or write. A read or write that waited longer goes on, waiting for a connection or running on one, until PostgreSQL answers or the connection closes, and a write may still land then, so the following advice holds after a hang too. After one read or write has waited past its 3 seconds, OAuth makes only one at a time, to learn whether PostgreSQL answers again, and answers `503` at once for the rest without asking PostgreSQL, until one answers in time. At most 64 of its reads and writes are under way at once, late ones included, so no more than that can land when PostgreSQL answers. While 64 are stuck, every request answers `503` until some answer. Its sign-in checks are a group of their own, with their own one-at-a-time check and their own 64. A hang of PostgreSQL itself also ends the writer lease after about 30 seconds, and with it the process. The lease renews on a connection of its own, though, so only the connections OAuth uses may stay stuck, as after a network fault that left them half-open. So OAuth makes its reads and writes on up to 4 connections of its own, and after they have hung for a minute, the server closes those and opens new ones. What was stuck on them fails, no other connection is touched, and requests keep answering `503` meanwhile. It logs one line naming what hung and for how long (`chopin: PostgreSQL didn't answer an OAuth request for 60 s; reopening the connections its calls are made on`), and does it again each minute the hang lasts. If `503`s go on after two such lines, check that PostgreSQL answers new connections from the server's host, as it may not for a while after a failover, then restart the server process. A `503` means Chopin couldn't confirm the outcome, not that nothing changed: keep the app's tokens, treat them as possibly still active, and ask again after that many seconds. Send the same refresh token again, and send a revocation again until it answers `200`, with a new DPoP proof if the grant is bound to a key. Send the same code or device code again only if you got no tokens for it. It may answer `invalid_grant` ("The code was already used" or "The device code was already used") if the first redemption was saved and only its answer was lost, or if the grant has ended. A code works once: a code sent again ends the sign-in its first redemption made, so start authorization again. An outage longer than about 30 seconds also ends the server's [writer lease](self-hosting.md#writer-lease): it stops taking requests, finishes what it can, and exits, so the process supervisor must restart it. Meanwhile, clients see refused connections or a proxy's `502` rather than a `503`.

### DPoP-bound refresh tokens

These rules apply to a client that sends a `DPoP` header with its token requests:

- **The proof.** Each request needs a new proof: a JSON Web Token (JWT) of type `dpop+jwt` signed with `ES256`, or with `Ed25519` (also accepted under its older name `EdDSA`), carrying its public key in the `jwk` header. An Ed25519 key must be encoded canonically and must not be a point of small order, because anyone can make a proof that checks against such a key. Its `htm` is `POST`, its `htu` is the address of the endpoint it goes to (`APP_ORIGIN/oauth/token` or `APP_ORIGIN/oauth/revoke`; a query or fragment is ignored), and its `iat` is less than five minutes before the server's clock when the request uses it, and at most five minutes after it. Chopin sends no `DPoP-Nonce`. A proof that fails any check gets a `400` whose `error` is `invalid_dpop_proof`, and the request changes nothing.
- **Each proof works once.** Chopin remembers every proof it accepts, by its key and `jti`, in PostgreSQL (`oauth_dpop_proofs`) until a minute after its five-minute window closes, so every server process refuses a second use with `invalid_dpop_proof`. This holds while the clocks of your server processes agree within 60 seconds; keep them synchronized with NTP. A client that lost an answer sends a new proof with its retry.
- **Binding.** The grant keeps the SHA-256 thumbprint of the key ([RFC 7638](https://www.rfc-editor.org/rfc/rfc7638)) whose proof came with the code, an authorization code or a device code. Every later refresh of that grant needs a proof by the same key, including a retry within the 60-second grace. Without one, the refresh gets `invalid_grant` and changes nothing: it neither rotates the token nor ends the grant. A proof sent on a later refresh of an unbound grant is checked, but binds nothing. A second redemption of the code still ends the grant, with or without the key, because whoever redeemed it first chose the key.
- **Access tokens stay `Bearer`.** The token response keeps `token_type: Bearer`, which RFC 9449 section 5 allows, so `/mcp` needs no proof.
- **Revoking.** To end a bound grant with its refresh token, send a proof by its key made for `APP_ORIGIN/oauth/revoke`. Without one, `/oauth/revoke` answers `invalid_dpop_proof` and the grant stays. A live access token revokes its grant without a proof.

### Client ID metadata documents

Anyone who starts a sign-in can make Chopin fetch a URL of their choosing, so Chopin limits what it fetches and where it fetches from. The following rules apply:

- **The URL.** The client ID is compared exactly as written, so it must already be in the form a URL parser gives it: HTTPS, a fully qualified host name rather than an IP address, no port (so 443), a path, and no query, fragment, or user name. It can't be on `APP_ORIGIN`, and it's at most 1,024 characters. A client ID that is an `http://` address gets a page saying it must use HTTPS.
- **The addresses.** Every address the host resolves to must be a public unicast address, and Chopin connects to one of those addresses, so a DNS answer that changes between the check and the connection can't send it elsewhere. TLS still checks the certificate against the host name. Chopin refuses private, loopback, link-local, shared (`100.64.0.0/10`), multicast, reserved and other special-use addresses, IPv6 outside global unicast (which covers IPv4-mapped and translated forms), and `168.63.129.16`.
- **The fetch.** Chopin connects directly, even when the server has `HTTPS_PROXY` or `ALL_PROXY` set, and checks the certificate even when `NODE_TLS_REJECT_UNAUTHORIZED=0`. It follows no redirect, reads at most 5 KiB (5,120 bytes), and gives up after 5 seconds, from the DNS question to the last byte. It sends no cookie or credential.
- **The document.** It must come with status `200` as JSON, name its own URL as `client_id`, and give a `client_name` and `redirect_uris`. Chopin uses the listed redirect URIs that follow the registration rules (HTTPS or loopback) and ignores the others. A document with a client secret, a secret-based token endpoint method, or no `none` method is refused.
- **The cache.** Each process keeps a valid document as long as its `Cache-Control`, `Expires`, `Date`, and `Age` headers allow, read as a shared cache reads them (RFC 9111), at most a day, or 5 minutes when they say nothing. It doesn't keep a document marked `no-store`, `no-cache`, or `private`, one already expired, or one with a date or age it can't read, so each step of a sign-in reads that one again. It never keeps an error or an invalid document.
- **The limits.** Each process starts at most 60 fetches a minute and has at most 8 DNS lookups and connections open at once. Fetches of one host share its lookup while it is open. A lookup can't be cancelled, so one that outlives its fetch counts until it ends, and a connection counts until its body has been read or let go of. Past either limit, the page asks the person to try again in a minute.
- **The consent page.** It shows the host the document came from beside the name the app gives itself, and the approval holds only for the name the page showed. A document that can't be fetched or used gets an error page, never a redirect to the app.
- **After approval.** The token endpoint doesn't read the document again, so a grant keeps the redirect URI it was approved with when the document changes. A token request from such an app must carry no client authentication: no `client_secret`, `client_assertion`, or `Authorization` header.

### Launch tokens by token exchange

A pool machine trades a launch's own credential for a token that reaches one Chopin resource, at `POST /oauth/token` with `grant_type=urn:ietf:params:oauth:grant-type:token-exchange` ([RFC 8693](https://datatracker.ietf.org/doc/html/rfc8693)). The machine's own token is the `actor_token`, and it authenticates the request, so no `client_id` is needed. The following table lists what each resource takes:

| `resource`             | `subject_token_type`                                                                                                                                                                                 | Token issued    |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| `APP_ORIGIN/mcp`       | `urn:chopin:params:oauth:token-type:planner-credential` or `urn:chopin:params:oauth:token-type:run-credential`                                                                                       | `chopin_mcp2_…` |
| `APP_ORIGIN/api/v1/ai` | `urn:chopin:params:oauth:token-type:ai-launch-credential`, the launch credential the AI relay sends in `x-chopin-launch`                                                                             | `chopin_ai2_…`  |
| `APP_ORIGIN/git`       | `urn:chopin:params:oauth:token-type:planner-credential` or `urn:chopin:params:oauth:token-type:run-credential`, only where the server runs its [git proxy](git-proxy.md) (`GIT_PROXY_SECRET` is set) | `chopin_git_…`  |

The following request exchanges a run's credential for its `/mcp` token. Send the connector's protocol and sandbox headers with it, as with every connector request:

```shell
curl -X POST "APP_ORIGIN/oauth/token" \
  -H "content-type: application/x-www-form-urlencoded" \
  -H "chopin-connector-protocol: PROTOCOL" -H "chopin-connector-sandbox: SANDBOX" \
  --data-urlencode "grant_type=urn:ietf:params:oauth:grant-type:token-exchange" \
  --data-urlencode "resource=APP_ORIGIN/mcp" \
  --data-urlencode "subject_token=RUN_CREDENTIAL" \
  --data-urlencode "subject_token_type=urn:chopin:params:oauth:token-type:run-credential" \
  --data-urlencode "actor_token=MACHINE_TOKEN" \
  --data-urlencode "actor_token_type=urn:chopin:params:oauth:token-type:machine-token"
```

Replace the following:

- `APP_ORIGIN`: the Chopin server's origin.
- `PROTOCOL` and `SANDBOX`: the connector protocol and sandbox the connector reports on its own routes.
- `RUN_CREDENTIAL`: the run's credential.
- `MACHINE_TOKEN`: the machine's own token.

The answer is a token for one resource:

```json
{
	"access_token": "chopin_mcp2_…",
	"issued_token_type": "urn:ietf:params:oauth:token-type:access_token",
	"token_type": "Bearer",
	"expires_in": 3600
}
```

For `resource=APP_ORIGIN/git`, when `GIT_RELAY` is not `off`, `GITHUB_TOOLS=on`, `GIT_PROXY_SECRET` and `GIT_PROXY_PUSH=on` are set, the App key is configured, and the connector speaks protocol 9 or later, the answer may also include optional `identity` (the GitHub App's commit identity) and `starter` (the verified requester) objects so launches that withhold GitHub App tokens still commit and credit properly without calling `/api/connector/github-token`:

```json
{
	"identity": {
		"login": "APP_SLUG[bot]",
		"id": 123,
		"name": "APP_SLUG[bot]",
		"email": "123+APP_SLUG[bot]@users.noreply.github.com"
	},
	"starter": {
		"login": "LOGIN",
		"id": 456,
		"name": "NAME",
		"email": "456+LOGIN@users.noreply.github.com"
	}
}
```

Replace `APP_SLUG`, `LOGIN`, and `NAME` with the App's slug and the requester's GitHub login and display name. Both fields are omitted when the App isn't configured or `GITHUB_TOOLS` is off, and other clients ignore them.

Every exchange follows these rules:

- **The actor is required.** `actor_token_type` is `urn:chopin:params:oauth:token-type:machine-token`. A token that isn't a live machine's gets `401` and `invalid_client`.
- **Only the credential's own machine.** A credential Chopin didn't give the asking machine, a launch that ended, or a credential that runs out while its token is made gets `invalid_grant`.
- **The database's clock decides.** A Planner credential's 15 minutes are stamped and judged on the database's clock, whichever server process hands it out or reads it, so a process whose own clock is behind never takes a credential past its end.
- **Never more than the credential.** A token lasts an hour at most, and never longer than the credential it came from. It is bound to the credential's own document. A `/mcp` token reaches what a launch token of that kind reaches from there: a Planner's also reaches the document's direct children and same-repository documents created from it, as [Pool runner `/mcp` tokens](#browser-cache-and-other-authorization-rules) says. A `/git` token reaches only its own document's repository, through the [git proxy](git-proxy.md), which checks its launch and document again on each request. A request with `scope` gets `invalid_scope`, because a launch's token carries its launch's own access. A `resource` not in the table, `APP_ORIGIN/git` on a server without its git proxy, a `resource` sent twice, or one not matching the credential gets `invalid_target`.
- **Same as the connector route.** `POST /api/connector/mcp-token` gives the same token as an exchange for `APP_ORIGIN/mcp`, after the same checks. A connector asks at `/oauth/token` when the server's authorization server metadata lists `urn:ietf:params:oauth:grant-type:token-exchange`, and at `/api/connector/mcp-token` otherwise, as older connectors always do. A connector reads the metadata once per server, and reads it again next time if the answer wasn't readable metadata. If a server it exchanged with answers `404` or `unsupported_grant_type`, as after a rollback, it uses the route from then on. A `401` `invalid_client` with no `chopin_error` comes from a server from before token exchange: the connector asks that server at the route at once, and reads its metadata again next time.
- **The model relay takes either.** It accepts a `chopin_ai2_…` token in `x-chopin-launch` in place of the launch credential, only while the launch runs on that machine under the machine token the exchange used, and never sends a request after the token expires. Chopin's `/mcp` never takes one.
- **Why it was refused.** Every refusal has `error` and `error_description`. A refusal from the checks the connector route also makes adds `chopin_error`, the code that route would answer, such as `run-unknown`. A refusal of the request's form, such as a missing parameter, has no `chopin_error`. A `503` (`temporarily_unavailable`) comes with `Retry-After`: ask again.

### When GitHub refuses a token refresh

GitHub ends a refresh token when it's used, together with the access token issued with it. So a refresh that GitHub refuses has one of two causes:

- **The person revoked the App** under **Authorized GitHub Apps**. Every token they gave Chopin is gone.
- **An earlier Chopin process used the refresh token** and stopped before it saved GitHub's answer, for example because it crashed. Only that sign-in's tokens are gone.

Checking the refused sign-in's own access token can't separate these causes, because GitHub ended that token in both. Chopin first reloads the refused sign-in from PostgreSQL: if an earlier process saved newer tokens for it, the sign-in goes on with those. If PostgreSQL can't answer, or holds newer tokens this server can't decrypt, Chopin leaves the sign-in as it is and answers the request with `503`, so a later request asks again.

Otherwise, Chopin asks GitHub about the person's other sign-ins on this server, newest first, three at most. It uses GitHub's [Check a token](https://docs.github.com/en/rest/apps/oauth-applications#check-a-token) endpoint (`POST /applications/CLIENT_ID/token`, authenticated with the App's client ID and secret), and reloads each sign-in from PostgreSQL before it asks.

The following table shows what Chopin does with GitHub's answer:

| GitHub's answer                                                                                                                                                                                                                                               | What Chopin does                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub accepts (`200`) another sign-in's access token                                                                                                                                                                                                         | Ends only the refused sign-in. The person's other sign-ins keep working, and no refusal is recorded.                                                                    |
| GitHub accepts none of them (`404` for each), or the person has no other sign-in                                                                                                                                                                              | Records the refusal in `github_refusals`, ends all the person's sign-ins, revokes active pool App tokens, and blocks new pool launches until the person signs in again. |
| GitHub or PostgreSQL doesn't answer within 20 seconds in all, GitHub answers anything else (such as `422` or `429`), another sign-in is being refreshed or has less than 5 minutes left on its access token, or the person has more than three other sign-ins | Ends only the refused sign-in, logs why, and records a pending refusal for the person (see [Pending refusals](#pending-refusals)).                                      |

A refusal recorded by one Chopin process ends the person's sign-ins on every other process within about 30 seconds while PostgreSQL answers: each process reads again every 15 seconds which of the people it holds sign-ins of GitHub refused. A sign-in PostgreSQL can't end is tried again at the next read, and doesn't hold up the others. It ends those sign-ins without recording the refusal again, and revokes only the pool App tokens minted for the person by the time it read the refusal. PostgreSQL ends each sign-in only while, in the same transaction, the refusal still stands and was recorded no earlier than the sign-in began. Until PostgreSQL answers, the process uses none of the person's sign-ins it holds, so a sign-in already deleted is never used. If no answer comes, none of the person's sign-ins is used until the delete, made again every 15 seconds, gets PostgreSQL's answer, given once any write to those sign-ins still under way has finished. The same applies when a sign-in of theirs is stored or restored while such a delete is under way, since the delete may remove it before the process holds it. A sign-in made after the refusal keeps working once PostgreSQL answers. If the person signs in again before their old sign-ins are ended, those stay too, and GitHub refuses them at their next use.

A sign-in lifts a recorded refusal only when its GitHub code exchange began after the refusal was recorded; one that began earlier, or in the same millisecond, is refused with a page asking to sign in again.

Which came first is decided on PostgreSQL's clock, which every Chopin process reads alike. Chopin stamps these times on it:

- when a sign-in's code exchange began;
- when a refusal, or a pending refusal, was recorded or asked about;
- when GitHub last took a sign-in's token (its sign-in, a refresh, or an admission check).

A Chopin process whose own clock runs ahead, falls behind or steps back can't reorder them. A few details:

- **Admission checks** read PostgreSQL's clock at most every 30 seconds. Between reads, the process counts on from the last one on its monotonic clock, which no clock step moves.
- **Pool App tokens.** A refusal revokes the ones minted by its time, or up to a second after it, read on the clock of the process that minted them. A token minted before that process's clock stepped is revoked too, since its mint time can't be compared any more.
- **Times recorded before this ordering.** When a server takes the writer lease, it moves back to PostgreSQL's clock every refusal time, pending refusal, sign-in and confirmation time later than that clock, and the made and authorized time of every sign-in it restores (each re-saved, so every server reads it so). Its log says how many it moved. A process whose clock ran ahead recorded such a time; moved back, it is no later than any time recorded afterwards. A sign-in saved before this change isn't restored at all for a person GitHub has ever refused, because which came first, the refusal or that sign-in's authorization, can't be told: they sign in again once, and the sign-in page says why. If another server is renewing such a sign-in, saved on a clock that ran ahead, just as a server takes the writer lease, the re-save still lands: the renewal's new token is revoked, and the sign-in ends once GitHub refuses its spent refresh token, as after a crash, so its person signs in again. Sign-ins saved before this change have all expired 30 days after it. The same happens to any sign-in made later than PostgreSQL's clock reads as a server takes the lease, because that clock was set back since, as after a failover to a primary whose clock is behind or an operator setting it back. Refusal times from before keep the order they had among themselves.

Chopin decides for one sign-in of a person at a time. When two of a person's sign-ins are refused together, the second decision finds the first sign-in already ended, so it has no other sign-in to ask about, and records the refusal. A recorded refusal covers every sign-in GitHub refused in the decisions that led to it, so a newer sign-in that ended alone doesn't keep it from being recorded. Checks count against the App's client-credential rate limit of 5,000 requests per hour (15,000 for an App owned by a GitHub Enterprise Cloud organization). Chopin checks only when GitHub refuses a refresh, and then three tokens at most.

A graceful restart rarely leaves a spent refresh token behind: the stopping process waits up to 20 seconds for refreshes already under way to save GitHub's answer before it hands over, and logs the sign-ins whose refresh hadn't (see [Zero-downtime deploys](zero-downtime-deploys.md)). A refresh that finishes after that can still save its tokens before the process exits, and the next process takes them when it reloads that sign-in. A renewal the process holds in memory because Key Vault didn't answer during a credential retirement is tried once more before it hands over; if it still can't be stored, its new token is revoked at GitHub, and storage keeps the refresh token GitHub spent, as after a crash, so its person signs in again once their access token runs out. Once the next process has decided to end that sign-in, it first moves the sign-in's stored revision on, so a late save is refused rather than saved and then deleted. An answer that is never saved leaves the next process a spent refresh token, as described in this section. One case remains. If a process crashes while it refreshes every sign-in a person has (usually their only one), the next process can't tell that from a revocation. It records a refusal although GitHub refused nobody, and the person must sign in again. This check doesn't wait for GitHub's [`github_app_authorization`](https://docs.github.com/en/webhooks/webhook-events-and-payloads#github_app_authorization) webhook, which reports a revoked authorization directly where it's set up (see [End sign-ins when someone revokes the App](#end-sign-ins-when-someone-revokes-the-app)): it records the refusal either way.

### Pending refusals

When Chopin can't tell whether GitHub refused a person, it records a pending refusal for them in `github_refusals`, with when it began and why. While the refusal is pending:

- Chopin mints no new token for the person's work on machines: launch MCP tokens, GitHub tokens and model relay tokens are refused with `503` and a message that GitHub couldn't confirm the person's authorization. Connectors ask again later.
- No new AI launch is made on the person's AI accounts, for a run, a Planner turn or a remote link: each is refused with a message that GitHub hasn't confirmed their sign-in yet, and is tried again. After GitHub's refusal is recorded, none is made until they sign in again.
- MCP apps the person connected with OAuth, and agent link clients, wait as well. Approving a new app answers `temporarily_unavailable`, and approving a device's code says to try again in a few minutes. A device's poll for a code the person already approved answers `503` `temporarily_unavailable` with `Retry-After: 60`, and the code stays redeemable until it expires. An agent link connection answers `503` with `Retry-After: 60`. The token endpoint answers `503` `temporarily_unavailable` with `Retry-After: 60` for a code or a refresh token, never `invalid_grant`, so the app keeps its refresh token, and the code or refresh token stays as it was. A refresh token used again past its grace still ends the grant. `/mcp` answers `503` with `Retry-After: 60` for the person's access tokens.
- Nothing ends while the refusal is pending: the person's browser sign-ins keep working, launch tokens and AI launches handed out before keep working until they're renewed or end, and the person's OAuth grants work again once the pending refusal is cleared.

Every 5 minutes, the server that holds the writer lease asks GitHub again about each person with a pending refusal. It waits longer each time GitHub can't say, from 5 minutes up to 1 hour. A sign-in whose access token has less than 5 minutes left is refreshed to ask, as its next use would be.

The following events end a pending refusal:

- **The person's authorization stands:** GitHub accepts the access token of one of their sign-ins, GitHub refreshes one of their sign-ins, or the person signs in again. The pending refusal is cleared.
- **GitHub refused the person:** GitHub accepts none of their tokens. The refusal is recorded, as described in [When GitHub refuses a token refresh](#when-github-refuses-a-token-refresh).
- **No answer for 24 hours:** the refusal is recorded, and the person signs in again to go on.

A refusal recorded from a pending one is a refusal like any other for the sign-ins under way: one whose code exchange began before it was recorded is refused, and the person signs in again. It also does what any recorded refusal does, in the same write: it ends every OAuth grant of the person, and no login they have then approves an app again.

A check that GitHub answers just before the person revokes the App can still clear a pending refusal. Chopin then learns of the revocation the next time one of the person's sign-ins is refreshed, as it does for any revocation.

### The agent link and the device grant

The agent link, `/api/v1/agent`, is a second protected resource. A client that attaches as a document's Planner from a person's own computer signs in for it as an MCP client signs in for `/mcp`, and presents a token issued for `APP_ORIGIN/api/v1/agent`. A token issued for `/mcp` never attaches, and an agent link token never reaches `/mcp`.

The following rules govern the agent link's sign-in:

- **One scope.** A grant for the agent link always holds `planner:attach`, whatever was asked, and nothing else. `/mcp`'s scopes are never granted for it, and `planner:attach` is never granted for `/mcp`.
- **The challenge.** An upgrade with no token gets `401` with `WWW-Authenticate: Bearer realm="…", resource_metadata="APP_ORIGIN/.well-known/oauth-protected-resource/api/v1/agent", scope="planner:attach"`. A token that names nobody here, one for another resource included, gets `error="invalid_token"`.
- **The link rests on its grant.** The token is checked when the link opens. After that, Chopin reads the grant and the person's held login from storage again at these points:
  - attaching a document, taking over its Planner, every new session and turn, and every 5 minutes, together with the person's admission and repository access, and the grant once more after them, so the grant is the last thing read. An attach or a takeover reads the grant again in the document's own queue, as the last thing before it closes an earlier link, ends another hold, or takes the Planner. That read waits at most 10 seconds, so a read that doesn't answer refuses its own request rather than holding up the document's next one;
  - before a `resume` takes back what an earlier link kept, and again after it waits for Chat to hold a handed-over turn open, the grant and the held login alone, with the grant read last;
  - before every host tool call, question, and catalog launch the client asks for, the grant and the held login alone. Frames the client sends after one of these wait for its check, so they take effect in the order sent. A check that takes over 10 seconds lets nothing through: the link ends, and the client connects again.

  Frames the client sends while a check, a takeover, or a `resume` is pending wait, at most 256 frames (8 MiB); frames sent after a `resume` wait until it is answered. A takeover, or a `resume` with all its checks and its wait for Chat, that keeps them waiting over 30 seconds ends the link. A takeover decided after its link ended takes nothing, and what an earlier link it closed kept stays for its client to resume.

  An ended grant, a login gone, or a refused person closes the link. A login that signs out or otherwise ends before its expiry, or a person GitHub refuses, in the same Chopin process has the link checked at once, after the grant it approved ended. When the grant ends in another process, the link can stay open up to 5 minutes, but nothing it starts or asks for meanwhile takes effect.
- **Waiting sign-ins.** At most 10,000 device sign-ins wait at once across every Chopin process sharing the database (`503` with `Retry-After` beyond that), and each process starts at most 600 a minute (`429`).
- **What the device code buys.** Polling answers `authorization_pending` until the person decides, `slow_down` (and 5 more seconds between polls) for a poll that came too soon, `access_denied` once they cancel, and `expired_token` after 10 minutes. After approval, the device code redeems the grant once: a second redemption ends the grant.
- **Guarding the code.** The device code is 256 random bits and stored only as a SHA-256 digest; the user code is stored only as a keyed digest. The page redirects at once to an address without the code, so its form, its next pages, and the referrers they send don't carry it. The first address, with the code, can stay in the browser's history. Each browser login may enter 5 codes that match nothing in 10 minutes, counted as each lookup starts, so lookups made at once share the same 5. A decision is taken only for a code its login looked up on that page, and any other is refused the same way whether or not that code is waiting. The approval is tied to the login that looked the code up and to exactly what its page showed, is stored in one write with its decision, and records that login, whose sign-out ends the grant. Never approve a code someone else sent you: it would let their device act as you.

A client without a browser signs a person in with the device grant ([RFC 8628](https://www.rfc-editor.org/rfc/rfc8628)) in these steps:

1. Register at `POST /oauth/register` with a JSON body, with `grant_types` holding `urn:ietf:params:oauth:grant-type:device_code` and `refresh_token`, no `redirect_uris`, and a `client_name`, which the person sees when they approve. Such a client can't use `/oauth/authorize`. For example:

   ```bash
   curl -X POST "APP_ORIGIN/oauth/register" -H "content-type: application/json" \
     -d '{"client_name":"CLIENT_NAME","grant_types":["urn:ietf:params:oauth:grant-type:device_code","refresh_token"]}'
   ```

   The answer is `201` with the `client_id` to use next. Replace `APP_ORIGIN` with Chopin's address and `CLIENT_NAME` with your app's name.
2. Send `client_id` and `resource=APP_ORIGIN/api/v1/agent` to `POST /oauth/device_authorization`, form-encoded, as the token endpoint takes them too. Without `resource`, the sign-in is for `/mcp`, and its token can't attach. For example:

   ```bash
   curl -X POST "APP_ORIGIN/oauth/device_authorization" \
     --data-urlencode "client_id=CLIENT_ID" --data-urlencode "resource=APP_ORIGIN/api/v1/agent"
   ```

   Replace `CLIENT_ID` with the `client_id` from step 1.
3. Show the person the answer's `user_code`, such as `BCDF-GHJK`, and its `verification_uri`, `APP_ORIGIN/oauth/device`. The answer's `verification_uri_complete` has the code filled in, for a link or a QR code.
4. Every `interval` seconds, send `grant_type=urn:ietf:params:oauth:grant-type:device_code`, `client_id`, and `device_code` to `POST /oauth/token`, form-encoded, and act on the answer. For example:

   ```bash
   curl -X POST "APP_ORIGIN/oauth/token" \
     --data-urlencode "grant_type=urn:ietf:params:oauth:grant-type:device_code" \
     --data-urlencode "client_id=CLIENT_ID" --data-urlencode "device_code=DEVICE_CODE"
   ```

   Replace `DEVICE_CODE` with the `device_code` from step 2. Act on each answer:
   - `authorization_pending`: poll again after the same interval.
   - `slow_down`: add 5 seconds to the interval, then poll again. The answer's `interval` says the new one. A poll sent sooner than a `503`'s `Retry-After` counts against the interval too.
   - `temporarily_unavailable` (`503`, with `Retry-After`): the person approved, but GitHub hasn't confirmed their authorization of Chopin yet (see [Pending refusals](#pending-refusals)), or Chopin's database didn't answer. Keep the same `device_code`, and poll again after `Retry-After` seconds, until the code expires.
   - Tokens: stop polling, and use them. Check that the answer has `token_type` `Bearer` and `scope` `planner:attach`.
   - Any other error, such as `access_denied`, `expired_token`, or `invalid_grant`: stop polling. The sign-in is over; start a new one to try again.

The person approves the sign-in in these steps:

1. Open `APP_ORIGIN/oauth/device` in any browser. Sign in to GitHub when Chopin asks: approving needs a sign-in from the last 10 minutes.
2. Enter the code the device shows, and check that the next page shows the same code.
3. Select **Approve**, or **Cancel** if you didn't start this sign-in yourself.

### Browser cache and other authorization rules

- **Browser cache:** Opening a document caches Yjs state and a top-screen snapshot in IndexedDB (see [Documents kept in the browser](storage.md#documents-kept-in-the-browser)). Sign-out, account switches, and server refusals clear cached copies immediately.
- **Pool runner `/mcp` tokens:** Pool launches receive short-lived `chopin_mcp2_…` tokens in `CHOPIN_MCP_TOKEN_FILE`. Planner tokens reach the document, direct children, and direct same-repository `createdFrom` documents; build and investigation tokens reach their own document for 1 hour. An investigation's token works only for the attempt of the investigation it was minted for: once the investigation is retried, the earlier attempt's tokens and run credential stop working. Neither can create documents. On `turn-launches` clients a Planner token's call that names no live launch of its session in `x-chopin-launch` only reads; anything that changes a document or starts work answers `turn-required`.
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

## End sign-ins when someone revokes the App

When a person revokes the GitHub App for Chopin under **Settings > Applications > Authorized GitHub Apps** on GitHub, GitHub sends the App's webhook a `github_app_authorization` event. With the webhook set up, Chopin acts on that event at once. It records the refusal, which ends the grants of every app the person connected to `/mcp` in the same write and stops new launch tokens for them. It ends the person's Chopin sign-ins that began before the refusal. In the background, each server process revokes the launch tokens it issued for them and still tracks; a token issued by a process that has since stopped stays valid with GitHub until it expires, within the hour, and is never renewed. Without the webhook, Chopin learns of the revocation at the person's next GitHub token refresh, at most 8 hours later. Until then, their connected apps keep working while they have a Chopin sign-in.

Set up the webhook on hosted deployments only. GitHub can't deliver to a loopback server, so Chopin refuses to start with `GITHUB_APP_WEBHOOK_SECRET` under `AUTH_MODE=local`.

### Before you begin

- Chopin serves `APP_ORIGIN` over HTTPS, and GitHub can reach it.
- You own the GitHub App or manage it, so you can edit its settings.
- Your ingress lets only GitHub's webhook addresses (the `hooks` list from `https://api.github.com/meta`) reach `/api/github/webhook`, and rate-limits that path. Chopin itself reads at most 8 deliveries at once, each within 3 seconds.

### Set up the webhook

1. Generate a webhook secret:

   ```bash
   openssl rand -hex 32
   ```

   Chopin refuses to start with a secret shorter than 32 characters, or one with spaces or control characters.

2. Set `GITHUB_APP_WEBHOOK_SECRET` to that secret in Chopin's environment.
3. Restart Chopin. It then answers `POST /api/github/webhook`; without the secret, that route doesn't exist.
4. On GitHub, go to **Settings > Developer settings > GitHub Apps** (your organization's **Settings** for an App it owns), and click **Edit** next to the App.
5. Under **Webhook**, select **Active**.
6. In **Webhook URL**, enter `APP_ORIGIN/api/github/webhook`, replacing `APP_ORIGIN` with your deployment's origin.
7. In **Webhook secret**, enter the same secret.
8. Click **Save changes**.

Leave every event under **Permissions & events > Subscribe to events** cleared, unless you want pool bases built again after a push (see [Build bases again after a push](#build-bases-again-after-a-push)): GitHub sends `github_app_authorization` to every App with an active webhook.

### Build bases again after a push

On a deployment that builds pool bases (see [Build repository bases on pool builders](pool-image-bases.md)), the webhook can tell Chopin when a push to a repository's default branch changes its setup: its `.atomic/blueprint.yaml` or a lockfile. Chopin then builds that repository's bases again right away, rather than when they are a day old.

To turn it on, set up the webhook as [Set up the webhook](#set-up-the-webhook) describes, then:

1. On the App's settings page, go to **Permissions & events**.
2. Under **Subscribe to events**, select **Push**. GitHub offers it because the App reads repository contents.
3. Click **Save changes**.

To confirm that it works, push a change to `.atomic/blueprint.yaml` on the default branch of a repository whose Planners ran on a pool machine this week. The push's delivery under **Recent deliveries** shows `202` with `{"result":"rebuilding"}`, and the pool's demand lists a base build for the repository.

Chopin reads only which files a push changed. It ignores pushes to other branches and tags, a branch deleted, and a push to a repository whose Planners didn't ask for a base in the last 7 days. Any Chopin server process can take the delivery: it keeps the push in the database, and the process holding the writer lease builds from it. If storage doesn't answer, Chopin answers `503`; GitHub doesn't redeliver it, so redeliver it from **Recent deliveries**, or the daily pass builds the base once it is a day old.

### How Chopin checks a revocation

GitHub signs each delivery's body, but the body carries no time, and the delivery's ID and event name aren't signed. So a signed revocation could reach Chopin long after the person authorized the App again: a delivery that failed and was redelivered later, or a replay under a new delivery ID by whoever captured it. Before it records a refusal, Chopin asks GitHub whether it still takes the 3 tokens refreshed last among the person's 10 newest sign-ins, whether this server process holds them or storage keeps them, (GitHub's [check a token](https://docs.github.com/en/rest/apps/oauth-applications#check-a-token) endpoint, with the App's client ID and secret). If GitHub takes one, the person authorized the App since, and Chopin refuses nothing.

The check errs toward signing out: if GitHub takes none of those tokens, Chopin acts on the delivery even when the person has older sign-ins it didn't ask about, or sign-ins unused for over 8 hours, whose tokens have expired. Such a delivery signs them out, and they sign in again. If GitHub or storage doesn't answer, storage keeps a sign-in of theirs that Chopin can't open, or a sign-in of theirs is refreshed between GitHub's answer and the moment the delivery is taken, Chopin can't confirm the revocation yet. It records a pending refusal for the person (see [Pending refusals](#pending-refusals)) and answers `202` with `pending`: nothing new is minted on their word, their running work and sign-ins go on, and the server that holds the writer lease asks GitHub again, waiting longer each time, until GitHub says. If GitHub then takes none of their tokens, or 24 hours pass without an answer, Chopin records the refusal and ends their sign-ins. A sign-in that begins after Chopin asked GitHub shows the person authorized the App again, and nothing is held. If storage can't record the pending refusal, Chopin takes nothing and answers `503`.

### Check the deliveries

The App's **Advanced** page lists each delivery under **Recent deliveries**, with Chopin's answer:

| Answer                                | Meaning                                                                                                                                                                                                                                                                  |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `200`, `{"result":"refused"}`         | Chopin recorded the refusal and ended the person's sign-ins that began before it. It revokes the App tokens of their launches in the background.                                                                                                                         |
| `200`, `{"result":"already handled"}` | Chopin took this delivery before. While the refusal stands, it ended any sign-in left from before it; otherwise nothing changed.                                                                                                                                         |
| `202`, `{"result":"stale"}`           | GitHub still takes a token of the person's, or they signed in again while Chopin took the delivery. A pending refusal an earlier try of the delivery left ends; nothing else changed.                                                                                    |
| `202`, `{"result":"pending"}`         | Chopin couldn't confirm the revocation yet, and holds the person's refusal pending: nothing new is minted on their word until GitHub answers Chopin's next check. A redelivery checks again at once.                                                                     |
| `202`, `{"result":"rebuilding"}`      | A push to the repository's default branch changed its setup, and Chopin asked for its bases to be built again.                                                                                                                                                           |
| `202`, `{"result":"ignored"}`         | Another event or action, a push that changes no base, a person who never signed in to Chopin, or a delivery ID Chopin took for another person. Nothing changed.                                                                                                          |
| `400`                                 | The delivery has no `X-GitHub-Event` or `X-GitHub-Delivery` header. Nothing changed.                                                                                                                                                                                     |
| `401`                                 | The signature is missing or doesn't match: `GITHUB_APP_WEBHOOK_SECRET` differs from the App's **Webhook secret**. Nothing changed.                                                                                                                                       |
| `408` or `413`                        | The body took over 3 seconds to arrive, or is larger than 1 MiB, which no revocation is. Chopin read no more of it and changed nothing.                                                                                                                                  |
| `500` or `503`                        | Chopin couldn't finish: storage failed or couldn't record a pending refusal, 8 other deliveries were being read at once, a deploy was handing over, or the delivery was still being taken, or its sign-ins still ending, when GitHub's 10 seconds ran out. Redeliver it. |

GitHub doesn't retry a failed delivery. Redeliver a `500` or `503` from **Recent deliveries** within 3 days, or redeliver failed deliveries automatically with GitHub's [script for a GitHub App webhook](https://docs.github.com/en/webhooks/using-webhooks/automatically-redelivering-failed-deliveries-for-a-github-app-webhook). A `503` answered during a deploy's hand-over, or while sign-ins were still ending, already recorded the refusal, so the person's connected apps and new launch tokens stop at once; the redelivery ends, or confirms the end of, their sign-ins on the server process serving it. Without a redelivery, those sign-ins end at their next call to GitHub.

Chopin takes each delivery ID once, with the refusal in the same write, and remembers it for 7 days. Redelivering a delivery it took never records another refusal, and never ends a sign-in that began after the first one.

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
GET    /api/oauth/grants                     DELETE /api/oauth/grants/:id
POST   /api/oauth/grants/:id/acknowledge
```

Under `AUTH_MODE=local`, the `/api/oauth/grants` routes return `404`, because no app connects with OAuth there. `/auth/github` and `/auth/github/callback` return `404` too, and device-flow routes replace them: `POST /auth/device`, `GET /auth/device`, `POST /auth/device/complete`, `POST /auth/device/consent`, and `POST /auth/device/cancel`. Live rooms use `/ws` (accepting `?actor=demo:lily` when `DEMO_PERSONAS=on`), sidebar updates use `/ws/sidebar` (see [Repository channels](channels.md)), AI proxy routes are documented in [Hosted agent](hosted-agent.md#ai-credentials), and external agents use `/mcp`.
