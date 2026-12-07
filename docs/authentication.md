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
- **Token refresh and revocation:** GitHub user tokens expire after 8 hours and refresh 5 minutes early, saving rotated refresh tokens before use. Permanent refresh refusals end that sign-in (and all sign-ins if GitHub confirms person-wide revocation; see [When GitHub refuses a token refresh](#when-github-refuses-a-token-refresh)), while the App webhook records revocations immediately (see [End sign-ins when someone revokes the App](#end-sign-ins-when-someone-revokes-the-app)). Any sign-in whose code exchange began at or before a recorded refusal is refused (never restored) even if a newer sign-in already cleared the refusal; the next fresh sign-in clears it.
- **Session lifetime and origin checks:** Sessions expire after 30 days and survive restarts while PostgreSQL, `SESSION_ENCRYPTION_KEY`, `APP_ORIGIN`, and `GITHUB_APP_CLIENT_ID` stay unchanged. State-changing browser routes and WebSockets require an `Origin` header matching `APP_ORIGIN` or `PREVIOUS_ORIGINS`.
- **Sign-out:** Signing out of a browser is one write under the writer lease, made before the server answers `204`, so no later server process restores that login for a browser. The same write ends every app that browser session approved (see [MCP clients and OAuth](#mcp-clients-and-oauth)). If no Planner turn rests on the login, the write deletes it. If a turn does, the write keeps the login without its cookie, for that turn only:
  - The turn finishes on the person's sign-in, including token renewals, its model calls, and saving its files. Chopin renews the kept login's GitHub token only while that turn runs. Only that turn's own AI launch, or the one it was renewed to, reads the kept login: another launch of the same person, on the same document or not, doesn't.
  - The kept login starts no new turn and no new build, for anyone. The person signs in again to start new work.
  - The server deletes the kept login after the turn has ended, its files are saved, and nothing has run on it for two minutes. A deploy in between keeps it: the next server process restores it with the turn resting on it.
  - A Planner that runs inside the server process (`HARNESS=atomic` or `copilot-sdk`) isn't kept: it ends at the sign-out.

  If the server process no longer holds the writer lease on write, it returns `503` with `Retry-After: 1` and keeps the cookie while the browser retries for up to 30 seconds. Chopin refuses ended login credentials immediately. Any ended login (signed out, expired, removed from admission, or refused by GitHub) also revokes its GitHub token (`DELETE /applications/CLIENT_ID/token`) asynchronously with retries; the user's overall App authorization grant stays intact, matching GitHub sign-out.

  **Background GitHub token revocation (`revocations_owed`):**
  - The write ending a login copies its encrypted GitHub tokens into `revocations_owed` so whichever server holds the writer lease completes revocation (retrying from 15 seconds up to 1 hour if temporarily unreadable during a Key Vault outage or across a deploy; earlier releases leave these rows untouched). A login stored under credentials this deployment can't decrypt (such as an unlisted origin) still deletes on sign-out, with no usable token to revoke upstream.
  - If an access token has expired or GitHub reports it unknown, Chopin refreshes it once, saves the replacement in `revocations_owed`, and revokes that grant. No local clock declares a grant expired; only GitHub refusing a refresh token or revoking the resulting grant clears the row.
  - **Refresh-token claim safety:** Every renewal or revocation records a claim before calling GitHub so no second attempt sends a potentially spent refresh token (renewals in flight at sign-out revoke the returned token). Stale claims without an outcome after 2 minutes are taken over (logged once with login and age) by the active writer (draining writers leave claims for the next writer). A paused process that finishes after lease loss revokes its returned grant directly (logging as unresolved if GitHub's reply is lost); if GitHub's reply never reached Chopin at all, the issued grant expires unrevoked.
  - **Storage and Key Vault failure handling:** If storing a renewed login fails twice with unknown outcome, the login ends and the new grant revokes. Renewals blocked by a credential retirement while Key Vault is down stay in process memory only (lost on exit, leaving a custody record requiring operator acknowledgement; see [Retire a key version or the key](self-hosting.md#retire-a-key-version-or-the-key)). For a new sign-in, if storage definitively didn't save the login, Chopin revokes the grant in the background (holding the custody record until confirmed); if storage outcome is unknown or revocation fails, Chopin leaves the custody record marked unknown for an operator.
- **Sign out everywhere:** In the web app, choose your account at the foot of the Projects sidebar (on a phone, the account sheet), then **Sign out everywhere…**, and confirm (not offered under local sign-in). Browsers call `POST /auth/logout?everywhere=1`; operators call `POST /api/operators/people/:login/sign-out-everywhere`. Access ends in two phases:
  - **Fenced database write:** Under the writer lease, one write ends every login (kept or not), disconnects every OAuth app approved in any browser session, and marks the sign-out pending to refuse all launches.
  - **Downstream stop and upstream revocation:** After the write commits, Chopin stops active Planner turns and starts revoking tracked pool App tokens at GitHub asynchronously (retrying unanswered revocations until expiry; tokens no longer tracked after a server restart expire).
  - **Launch cutoff on PostgreSQL's clock:** Chopin records the sign-out timestamp and increments a per-user sign-out generation in PostgreSQL. Every launch records its start time and generation on PostgreSQL's clock before its final sign-in check — covering Planner credentials, browser/MCP/`orchestrate` builds (and kept **Build plan** clicks), investigation **Run** attempts, AI launches, and exchanged tokens. Any launch whose generation is older (or whose pre-generation start time is at or before sign-out) is refused even after restarts, clock rollbacks, or signing back in, receiving no connector tools except reporting stopped/failed.
  - **Pending sign-out safety:** Deleting logins leaves the sign-out pending (refusing all launches) until in-memory logins clear and running work is notified, then marks it finished on PostgreSQL's clock (never earlier than the latest DB clock seen by that process or prior finished sign-outs). If a server stops mid-way, the next writer finishes within 15 seconds; earlier releases keep refusing pending sign-outs.
  - **Pre-generation records and kept clicks:** Pre-generation launches and investigation runs compare against the finished timestamp; kept **Build plan** clicks and sleeping-Planner MCP build requests keep their click-time generation and recheck sign-out inside the database commit. New work started after signing back in runs normally.
  - **Browser safeguards:** Unauthenticated `?everywhere=1` returns `401`. Browsers pass `as=USER_ID`; if the cookie now belongs to another account, Chopin returns `409` without signing anyone out (`as` never selects a target). Handover `503`s retry for up to 30 seconds; on completion, the sign-in page lists disconnected apps (or warns to repeat if confirmation failed).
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
- **Scopes:** `documents:read` reads, `documents:write` edits documents, and `work:start` starts Planner turns and builds (answering decisions and orchestrating need both `documents:write` and `work:start`). Pull request tools work for launches only (counting `open_pull_request` and `update_pull_request` as writes). Every scope implies `documents:read`; omitting scopes grants `documents:read documents:write`, while refreshes can narrow scopes. Starting work still requires admission and paying AI accounts (or a live turn).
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
- **The new-app notice:** Every browser session other than the approving one displays a notice naming the newly connected app until reviewed (including visiting **Connected apps**) or dismissed in one of them. Open tabs poll after 1 minute (and immediately on returning to view after 1 minute); first-visit project pickers wait for the initial check so they never cover the notice. Signing out of the approving session ends its grants and lists disconnected apps on the sign-in page.
- **The routes behind them.** `GET /api/oauth/grants` lists the grants, `DELETE /api/oauth/grants/:id` disconnects one, and `POST /api/oauth/grants/:id/acknowledge` records that the person saw it. The last two take a request only from Chopin's own origin. Each answers `404` for a grant that isn't the signed-in person's, the same as for one that doesn't exist, and acknowledging from the approving session answers `409`.
- **Apps that name themselves by URL.** An app may use an HTTPS URL as its client ID instead of registering, for example `https://vscode.dev/oauth/client-metadata.json`. Chopin reads the app's name and redirect URIs from the JSON document at that URL, as the MCP specification's [Client ID Metadata Documents](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration#client-id-metadata-documents) describe. See [Client ID metadata documents](#client-id-metadata-documents) for the rules.
- **Registrations store nothing.** Anyone may register an app, so its client ID itself carries the registered name and redirect URIs, signed with a key from `SESSION_ENCRYPTION_KEY`, and an app is stored only when a person first approves it. A stored app unused for 90 days is forgotten. Every OAuth request body is read no further than 16 KiB and for at most 10 seconds, at most 32 at once in each process (`503` with `Retry-After` beyond that), and each process takes at most 600 registrations a minute (`429`). Fairness between sources belongs to a trusted ingress in front of Chopin: Chopin reads no forwarded address.
- **While PostgreSQL doesn't answer:**
  - **Responses and circuit breaking:** `POST /oauth/token` and `POST /oauth/revoke` return `503 temporarily_unavailable` (and `/mcp` and `/api/v1/agent` return `503` without a challenge), all with `Retry-After: 5`. Chopin stops waiting for each OAuth read or write after 3 seconds, though already-submitted database calls keep running and a write might still land after the `503`. After a 3-second wait, OAuth probes one call at a time (immediately answering `503` to others), capping total in-flight calls — including late reads and writes — at 64 for OAuth operations and separately at 64 for sign-in checks until a probe answers in time.
  - **Dedicated pool recycling:** OAuth uses up to 4 dedicated connections; after a 60-second hang, Chopin recycles them (`chopin: PostgreSQL didn't answer an OAuth request for 60 s; reopening the connections its calls are made on`) every minute until recovery. If `503`s persist past two lines, verify PostgreSQL accepts new connections and restart the server. An outage over ~30 seconds also ends the [writer lease](self-hosting.md#writer-lease) so the process exits for supervisor restart (clients then see connection refusals or proxy `502`).
  - **Client retry rules:** Treat `503` as unknown outcome (tokens might still be active): retry refresh tokens and revocations with a fresh DPoP proof if bound. Retry an authorization or device code only if no tokens were received; `"The code was already used"` / `"The device code was already used"` (`invalid_grant`) indicates the first redemption succeeded or ended. Because a code works once and a second redemption ends the sign-in it created, re-authorize from scratch instead of replaying a redeemed code.

### DPoP-bound refresh tokens

These rules apply to a client that sends a `DPoP` header with its token requests:

- **The proof:** Each request requires a fresh `dpop+jwt` JSON Web Token (JWT) signed with `ES256` or `Ed25519` (also accepted as `EdDSA`) carrying its public key in `jwk` (Ed25519 keys must be canonical and not small-order points). Set `htm` to `POST`, `htu` to the endpoint URL (`APP_ORIGIN/oauth/token` or `APP_ORIGIN/oauth/revoke`, ignoring query/fragment), and `iat` strictly less than 5 minutes before and at most 5 minutes after the server clock. Chopin sends no `DPoP-Nonce` and returns `400 invalid_dpop_proof` without modifying state on any failure.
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

Replace `APP_SLUG`, `LOGIN`, and `NAME` with the App's slug and the requester's GitHub login and display name. Both fields are omitted whenever any of those conditions aren't met, and other clients ignore them.

Every exchange follows these rules:

- **The actor is required.** `actor_token_type` is `urn:chopin:params:oauth:token-type:machine-token`. A token that isn't a live machine's gets `401` and `invalid_client`.
- **Only the credential's own machine.** A credential Chopin didn't give the asking machine, a launch that ended, or a credential that runs out while its token is made gets `invalid_grant`.
- **The database's clock decides.** A Planner credential's 15 minutes are stamped and judged on the database's clock, whichever server process hands it out or reads it, so a process whose own clock is behind never takes a credential past its end.
- **Never more than the credential:** Exchanged tokens last at most 1 hour (never longer than their source credential) and bind to the credential's document: `/mcp` tokens match their launch scope (see [Pool runner `/mcp` tokens](#browser-cache-and-other-authorization-rules)), and `/git` tokens reach only that document's repository through the [git proxy](git-proxy.md). Requests with `scope` return `invalid_scope`; unknown, duplicated, unconfigured, or mismatched `resource` values return `invalid_target`.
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

A refusal recorded by one Chopin process ends the person's sign-ins on every other process within about 30 seconds while PostgreSQL answers: each process re-reads refusals every 15 seconds, ends matching sign-ins without re-recording the refusal, and revokes pool App tokens minted by the read time. PostgreSQL deletes each sign-in only while the refusal still stands and was recorded at or after the sign-in began.

While a delete or concurrent sign-in store/restore is pending against PostgreSQL, the process withholds that person's sign-ins (retrying deletes every 15 seconds) so deleted sign-ins are never used. Sign-ins begun after the refusal keep working after PostgreSQL answers; older sign-ins left open if the person re-signed in fail at GitHub on next use.

A sign-in lifts a recorded refusal only when its GitHub code exchange began strictly after the refusal was recorded; one that began earlier, or in the same millisecond, is refused with a page asking to sign in again.

Which came first is decided on PostgreSQL's clock, which every Chopin process reads alike. Chopin stamps these times on it:

- when a sign-in's code exchange began;
- when a refusal, or a pending refusal, was recorded or asked about;
- when GitHub last took a sign-in's token (its sign-in, a refresh, or an admission check).

A Chopin process whose own clock runs ahead, falls behind, or steps back can't reorder them:

- **Admission checks:** Read PostgreSQL's clock at most every 30 seconds, advancing between reads on the process monotonic clock.
- **Pool App tokens:** A refusal revokes tokens minted at or within 1 second after its time on the minting process's clock, plus any token minted before a clock step.
- **Future-dated and pre-ordering timestamps:** On writer-lease takeover, Chopin clamps any refusal, pending-refusal, or restored sign-in timestamp ahead of PostgreSQL's clock back to PostgreSQL's clock (logging the count), whether caused by an ahead process clock or a DB clock rollback. Sign-ins saved before this ordering change aren't restored for anyone GitHub ever refused (requiring one fresh sign-in; all such pre-change logins expire within 30 days). If another server finishes renewing a clamped login during takeover, the renewed token is revoked and the user signs in again after GitHub rejects the spent refresh token. Existing refusal times keep their relative order.

Chopin decides for one sign-in of a person at a time. When two of a person's sign-ins are refused together, the second decision finds the first sign-in already ended, so it has no other sign-in to ask about, and records the refusal. A recorded refusal covers every sign-in GitHub refused in the decisions that led to it, so a newer sign-in that ended alone doesn't keep it from being recorded. Checks count against the App's client-credential rate limit of 5,000 requests per hour (15,000 for an App owned by a GitHub Enterprise Cloud organization). Chopin checks only when GitHub refuses a refresh, and then three tokens at most.

Graceful restarts rarely leave a spent refresh token behind:

- The stopping process waits up to 20 seconds for in-flight refreshes to save (logging any that didn't; see [Zero-downtime deploys](zero-downtime-deploys.md)), and late completions can still save before exit for the next process to reload.
- In-memory renewals held during a Key Vault outage under a credential retirement retry once at handover; any that still fail revoke their new token at GitHub, leaving the spent refresh token so the user signs in again after access expiry.
- Before ending a sign-in, the next process advances its stored revision so late saves fail rather than resurrecting it.
- If a process crashes while refreshing every sign-in a person holds (usually their only one), the next process can't distinguish that from revocation and records a refusal so the person signs in again. This check runs independently of GitHub's [`github_app_authorization`](https://docs.github.com/en/webhooks/webhook-events-and-payloads#github_app_authorization) webhook (see [End sign-ins when someone revokes the App](#end-sign-ins-when-someone-revokes-the-app)).

### Pending refusals

When Chopin can't tell whether GitHub refused a person, it records a pending refusal for them in `github_refusals`, with when it began and why. While the refusal is pending:

- Chopin mints no new token for the person's work on machines: launch MCP tokens, GitHub tokens and model relay tokens are refused with `503` and a message that GitHub couldn't confirm the person's authorization. Connectors ask again later.
- No new AI launch is made on the person's AI accounts, for a run, a Planner turn or a remote link: each is refused with a message that GitHub hasn't confirmed their sign-in yet, and is tried again. After GitHub's refusal is recorded, none is made until they sign in again.
- **OAuth apps and agent links wait:** Approving new apps returns `temporarily_unavailable`, device approval asks to retry shortly, and device polls, agent links, `/oauth/token` (never returning `invalid_grant` so refresh tokens stay intact, though replay past grace still revokes), and `/mcp` return `503` with `Retry-After: 60`.
- Nothing ends while the refusal is pending: browser sign-ins keep working, existing launch tokens and AI launches continue until renewal or exit, and OAuth grants resume after the pending refusal clears.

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
- **Guarding the code:** Device codes are 256 random bits stored as SHA-256 digests; user codes are stored as keyed digests. The verification page strips the code with an immediate redirect so forms, next pages, and referrers omit it (though the initial URL can remain in browser history). Each browser login can enter at most five unmatched codes per 10 minutes (counted at lookup start). Decisions apply only to a code that login looked up on that page, tied atomically to that login and displayed scope; signing out of that login ends the grant. Never approve a code someone else sent you.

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
- **Pool runner `/mcp` tokens:** Pool launches receive short-lived `chopin_mcp2_…` tokens in `CHOPIN_MCP_TOKEN_FILE`. Planner tokens reach the document, direct children, and direct same-repository `createdFrom` documents; build and investigation tokens reach their own document for 1 hour. An investigation's token works only for the attempt it was minted for — after retry, earlier attempt tokens and run credentials stop working. Neither can create documents. On `turn-launches` clients, Planner calls without a live launch in `x-chopin-launch` can only read (`turn-required` on writes or starts).
- **Where a run's credentials go:** A build or investigation gets its `/mcp` token, AI launch, and database login only on the machine its run record names (being the document's runner or holding the run credential isn't enough after reassignment or restart). Refused machines receive credentials again only after the run is reassigned to them; `/mcp` tokens stop working as soon as the run names another machine or none.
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

When a person revokes the GitHub App under **Settings > Applications > Authorized GitHub Apps**, GitHub delivers a `github_app_authorization` webhook event. With the webhook configured, Chopin records the refusal immediately — ending all connected `/mcp` app grants in the same write, blocking new launch tokens, ending sign-ins begun before the refusal, and revoking tracked launch tokens in the background (tokens minted by stopped processes expire unrenewed within the hour).

Without the webhook, Chopin discovers revocation at the person's next GitHub token refresh (up to 8 hours later), while connected apps keep working under their active Chopin sign-in.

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

Chopin reads only which files a push changed. It ignores pushes to other branches and tags, deleted branches, and pushes to repositories whose Planners didn't request a base in the last 7 days. Any server process stores the push for the writer lease holder to build. If storage doesn't answer, Chopin returns `503`; GitHub doesn't auto-retry, so redeliver from **Recent deliveries** (or wait for the daily refresh after the base reaches 24 hours old).

### How Chopin checks a revocation

Because GitHub's signed webhook body carries no timestamp (and delivery ID and event name aren't signed), a delayed redelivery or replay could arrive after the person re-authorized the App. Before recording a refusal, Chopin checks the 3 most recently refreshed tokens among the person's 10 newest sign-ins (in memory or storage) using GitHub's [check a token](https://docs.github.com/en/rest/apps/oauth-applications#check-a-token) endpoint. If GitHub accepts any of them, Chopin records nothing.

The check errs toward signing out: if GitHub rejects all three checked tokens, Chopin acts even if older or expired (>8 h idle) sign-ins exist. If GitHub or storage is unreachable, a stored sign-in can't be opened, or a concurrent refresh lands mid-check, Chopin records a pending refusal (see [Pending refusals](#pending-refusals)) and returns `202 pending` (rechecking with backoff for up to 24 hours before recording a final refusal; a fresh sign-in begun after Chopin queried GitHub clears it immediately). If storage can't record the pending refusal, Chopin returns `503`.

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
