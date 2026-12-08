# Authentication and authorization

This guide explains how Chopin authenticates browser users and external clients, applies the allowlists of an instance, and protects GitHub tokens and sessions. It is for operators who configure access control, and for contributors who work on authentication or session boundaries. For the full deployment steps, see [Self-hosting](self-hosting.md). For the setup of external Model Context Protocol (MCP) clients, see [Local coding-agent MCP](local-agent-mcp.md).

Chopin uses GitHub for user sign-in, repository permissions, and GitHub Copilot access. Each request must pass the optional user, organization, and team allowlists of the server. Then Chopin checks the repository access:

- **Browser and hosted Planner:** Needs a GitHub repository role and an accessible installation of the GitHub App on that repository.
- **External MCP clients (`/mcp`):** These clients sign in with OAuth to the authorization server of Chopin. They present a Chopin token that Chopin issued only for `/mcp` (see [MCP clients and OAuth](#mcp-clients-and-oauth)). These rules apply:
  - Chopin reads their repository roles with the GitHub App user access token of their own Chopin sign-in. This token gets only to repositories that both the person and the App can access.
  - Older clients can still send a GitHub token as the bearer, unless `GITHUB_BEARER=deny`. Chopin then reads GitHub with that token.
- **A Planner attached from the own computer of a person (`/api/v1/agent`):** The Planner signs in to Chopin the same way, in a browser or with the device grant. It presents a Chopin token that Chopin issued only for the agent link (see [The agent link and the device grant](#the-agent-link-and-the-device-grant)). Chopin still accepts a GitHub bearer token from older clients, unless `GITHUB_BEARER=deny`.

## GitHub App

Create one GitHub App for each deployment. Use these exact URLs:

```text
Homepage URL: APP_ORIGIN
Callback URL: APP_ORIGIN/auth/github/callback
Setup URL:    APP_ORIGIN/auth/github/setup
```

Replace `APP_ORIGIN` with the exact origin of your deployment, for example `https://chopin.example.com`.

Configure these settings on your GitHub App:

- Enable **Expire user authorization tokens**. When **Setup URL** is set, also enable **Redirect on update**.
- Disable **OAuth during installation** and **Device flow**, unless you run [local device-flow sign-in](#local-device-flow-sign-in).
- Disable **Webhooks**. Or, for a hosted deployment, enable them as [End sign-ins when someone revokes the App](#end-sign-ins-when-someone-revokes-the-app) tells you. Subscribe to no events. The only exception is **Push**, if you want Chopin to build pool bases again after a push (see [Build bases again after a push](#build-bases-again-after-a-push)).
- Allow installation on **Any account**. **Only select repositories** is the better choice.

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

| Permission                 | What Chopin uses it for                                                                                                                                                                   |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contents                   | To read files in Chopin, and to let pool runners push branches.                                                                                                                           |
| Pull requests              | To preview pull requests (PRs), to run the PR tools of the Planner, and to let pool runners open draft PRs.                                                                               |
| Workflows                  | To let pool runners push changes under `.github/workflows`, only in the repositories in `GITHUB_APP_WORKFLOW_REPOSITORIES` (see [Workflow edits](github-app-identity.md#workflow-edits)). |
| Actions                    | To let builds and Planners examine the workflow runs of PRs.                                                                                                                              |
| Checks and Commit statuses | To let Planners and builds examine PR checks and commit statuses.                                                                                                                         |
| Issues                     | To preview linked GitHub issues.                                                                                                                                                          |
| Metadata                   | GitHub grants it automatically. Chopin uses it to verify the push access of a user.                                                                                                       |

### Organization permissions

Grant this organization permission only when `GITHUB_ALLOWED_ORGANIZATIONS` or `GITHUB_ALLOWED_TEAMS` is set:

```text
Members:         Read-only
```

Chopin uses this permission for these tasks:

- To verify active membership in an organization or a team, at sign-in and before pool launches.
- To find the team ID for each team slug.

### Who writes to repositories

The server of Chopin never pushes to a repository itself. Pool launches write to GitHub as `APP_SLUG[bot]`. They do this only after Chopin verifies the push access of the requester. There are two ways:

- When `GIT_PROXY_PUSH=on` and `GITHUB_TOOLS=on` are enabled for protocol-9 launches that declare them, these rules apply:
  - Pushes use the separate [git proxy](git-proxy.md) of Chopin.
  - The launch opens and edits pull requests on `/mcp` with App tokens that the server holds (`CHOPIN_GITHUB_TOOLS=1`). The runner has no App token.
- In all other cases, pool runners push branches and open pull requests with an installation token that Chopin makes for that launch. The token is valid for 1 hour and for one repository.

See [GitHub App identity](github-app-identity.md).

Browser users act with their own GitHub App user token. Chopin also gives this token to the Copilot MCP endpoint of GitHub for the `/research` web search. If GitHub refuses an App that you registered yourself, see [Troubleshooting](self-hosting.md#troubleshooting).

Obey these configuration rules:

- Set `GITHUB_APP_CLIENT_ID` to the OAuth Client ID, not the numeric `GITHUB_APP_ID`.
- Make `SESSION_ENCRYPTION_KEY` with `openssl rand -hex 32`. Keep it outside PostgreSQL and Git.
- Set `APP_ORIGIN` to one exact `https://` origin, with no path and no trailing slash. Chopin allows `http://` only on loopback. Callbacks never trust `Host` or proxy headers.
- During [domain migrations](self-hosting.md#move-to-a-new-origin), list the earlier origins in `PREVIOUS_ORIGINS`.

## Instance admission

Three optional environment variables limit sign-in. Each holds a list separated by commas, and ignores case. If all three are empty, Chopin admits any GitHub user:

- **`GITHUB_ALLOWED_USERS`:** Chopin checks this list first, without calls to GitHub organization or team endpoints.
- **`GITHUB_ALLOWED_ORGANIZATIONS`:** Admits active members and administrators. It never admits pending invitations, outside collaborators, or billing managers.
- **`GITHUB_ALLOWED_TEAMS`:** Accepts `ORG/TEAM_SLUG` entries. It admits active members and maintainers, also of child teams. It needs `GITHUB_APP_ID` and a private key. If an entry is not correctly formed, the server does not start.

Chopin keeps the admission result in a cache for 30 seconds for each sign-in. It checks the admission again at these times:

- On HTTP requests, WebSocket actions, MCP calls, and Planner tool calls.
- Every minute on idle sockets.
- On `/api/v1/agent` links, at each new session and turn, and every 5 minutes.

When you remove a person from a list, an organization, or a team, these things occur:

- Chopin refuses HTTP and MCP requests within 30 seconds. It closes open browser tabs within about 90 seconds. It detaches bearer Planner links within 5.5 minutes.
- Chopin ends active sessions, deletes stored tokens, and releases Planner ownership. It also revokes the GitHub App tokens that it issued for the pool launches of that person.

Pool launches check the admission of the requester again each time that Chopin makes a GitHub or MCP token. Chopin asks about organization or team membership through the App, even when the requester is signed out.

### Team admission

At startup, or at first use, Chopin finds each `ORG/TEAM_SLUG` entry through the App installation (`GET /orgs/ORG/teams/TEAM_SLUG`). It binds the entry to the numeric organization ID and team ID of GitHub in `allowed_teams`. Membership checks always use the bound ID. As a result, a new team that uses the slug of a renamed or deleted team never admits anyone. Chopin reads the slug again at most every 10 minutes. These rules apply:

- If the slug names a different team, the entry admits nobody. Chopin logs an error that names both teams.
- If the slug names no team, a team that was bound earlier continues to admit its members. If someone renamed the team, change the slug to its new name. A deleted team admits nobody. An unbound typing error admits nobody until you correct it.
- To replace a bound team intentionally, do these steps:
  1. Remove the team from `GITHUB_ALLOWED_TEAMS`.
  2. Restart Chopin, so that it forgets the binding.
  3. Add the new entry.
  4. Restart Chopin again.

In the listed organizations, limit **Member privileges > Team creation rules** to owners. List only teams whose maintainers you trust with admission.

### Organization admission

Browser sign-in uses the token of the user for two calls. For organizations, it calls `GET /user/memberships/orgs/ORG`. For bound teams, it calls `GET /organizations/ORG_ID/team/TEAM_ID/memberships/LOGIN`. Both calls need this setup:

1. Save **Organization permissions > Members: Read-only** on the GitHub App.
2. Install the App on each organization in `GITHUB_ALLOWED_ORGANIZATIONS`, and on each organization that owns a team in `GITHUB_ALLOWED_TEAMS`. When you install it, select **Only select repositories**.
3. Ask an owner of the organization to accept the permission request under **Settings > GitHub Apps > Review request**.

GitHub can return errors other than 404, for example `403` when **Members: Read-only** is missing or not accepted. Chopin then returns HTTP `503` ("GitHub organization membership is temporarily unavailable"), unless a different allowlist entry admits the user. To find the cause of a `503` response, check the startup logs (`auth: github (restricted: N users, M organizations, K teams)`) and the pending permission approvals of the organization.

## Session boundary

Hosted sessions use an `HttpOnly`, `SameSite=Lax` cookie that contains a session ID and a 256-bit secret. These rules apply to storage:

- PostgreSQL stores only a hash of the secret, and the GitHub tokens encrypted with AES-256-GCM.
- The tokens are bound to the origin, the Client ID, the session ID, the user ID, the expiry, and the credential revision.
- By default, a key derived from `SESSION_ENCRYPTION_KEY` encrypts them. With `CREDENTIAL_SEAL=key-vault`, a separate key for each credential encrypts them, and a Key Vault key wraps that key. For details, see [Seal stored credentials under a Key Vault key](self-hosting.md#seal-stored-credentials-under-a-key-vault-key).
- Plaintext tokens are only in the memory of the server.

A browser request restores its login only when it presents the secret of its cookie. When a process takes the writer lease, it also opens each unexpired login stored in PostgreSQL (`Sessions.restoreSealed`, one log line for each login). As a result, Planners and background work continue to run on their own sign-in across a deploy, even when no browser is open. These rules apply:

- Restored background logins never authenticate browser requests. Each browser request still needs its cookie secret.
- A sign-out, an expiry, or a refused token refresh by GitHub ends both.

The following rules apply to token lifetime, origin checks, and revocation:

- **Pool machine tokens:** Only pool VMs pair, with an operator pairing key or Azure attestation. Chopin stores only the hashes of their tokens. Pool VMs hold no GitHub authorization of their own (see [Guest launches](github-app-identity.md#guest-launches)).
- **Token refresh and revocation:** These rules apply:
  - GitHub user tokens expire after 8 hours. Chopin refreshes them 5 minutes early, and saves the rotated refresh tokens before it uses them.
  - A permanent refusal of a refresh ends that sign-in. If GitHub confirms a revocation for the full person, it ends all sign-ins (see [When GitHub refuses a token refresh](#when-github-refuses-a-token-refresh)).
  - The App webhook records revocations immediately (see [End sign-ins when someone revokes the App](#end-sign-ins-when-someone-revokes-the-app)).
  - Chopin refuses, and never restores, any sign-in whose code exchange started at or before a recorded refusal. This is true even if a newer sign-in already cleared the refusal. The next new sign-in clears it.
- **Session lifetime and origin checks:** Sessions expire after 30 days. They stay after restarts while PostgreSQL, `SESSION_ENCRYPTION_KEY`, `APP_ORIGIN`, and `GITHUB_APP_CLIENT_ID` do not change. Browser routes that change state, and WebSockets, need an `Origin` header that matches `APP_ORIGIN` or `PREVIOUS_ORIGINS`.
- **Sign-out:** A sign-out from a browser is one write under the writer lease. Chopin makes the write before the server answers `204`. As a result, no later server process restores that login for a browser. The same write ends each app that the browser session approved (see [MCP clients and OAuth](#mcp-clients-and-oauth)).

  If no Planner turn depends on the login, the write deletes it. If a turn depends on it, the write keeps the login without its cookie, only for that turn. These rules apply:
  - The turn finishes on the sign-in of the person. This includes token renewals, its model calls, and the save of its files.
  - Chopin renews the GitHub token of the kept login only while that turn runs.
  - Only the AI launch of that turn, or the launch that it was renewed to, reads the kept login. A different launch of the same person does not, on the same document or on a different one.
  - The kept login starts no new turn and no new build, for any person. To start new work, the person signs in again.
  - The server deletes the kept login after three conditions: the turn ended, its files are saved, and nothing ran on it for two minutes. A deploy before this cleanup keeps the login. The next server process restores the login, and counts the two minutes again on its own clock.
  - Chopin does not keep a Planner that runs inside the server process (`HARNESS=atomic` or `copilot-sdk`). That Planner ends at the sign-out.

  If the server process no longer holds the writer lease when it writes, it returns `503` with `Retry-After: 1`. It keeps the cookie while the browser tries again for up to 30 seconds. Chopin refuses the credentials of an ended login immediately.

  Each ended login also revokes its GitHub token (`DELETE /applications/CLIENT_ID/token`), in the background, with retries. A login ends when it is signed out, expired, removed from admission, or refused by GitHub. The overall App authorization grant of the user does not change, as with a GitHub sign-out.

  **Background GitHub token revocation (`revocations_owed`):**
  - The write that ends a login copies its encrypted GitHub tokens into `revocations_owed`. As a result, the server that holds the writer lease completes the revocation. If Chopin cannot read the tokens for a time, it tries again from 15 seconds up to 1 hour. This can occur during a Key Vault outage or across a deploy. Earlier releases do not change these rows.
  - A login stored under credentials that this deployment cannot decrypt is still deleted at sign-out. An example is a login for an origin that is not listed. Then there is no usable token to revoke at GitHub.
  - If an access token expired, or GitHub reports that it does not know it, Chopin refreshes it one time. It saves the replacement in `revocations_owed`, and revokes that grant. No local clock declares a grant expired. Only two events clear the row: GitHub refuses a refresh token, or GitHub revokes the grant that results.
  - **Safety of refresh-token claims:** Each renewal or revocation records a claim before it calls GitHub. As a result, no second try sends a refresh token that was possibly used. These rules apply:
    - Renewals in progress at sign-out revoke the token that they get back.
    - After 2 minutes, the active writer becomes the owner of old claims that have no outcome. It logs this one time, with the login and the age. Writers that drain leave the claims for the next writer.
    - A paused process that finishes after it lost the lease revokes the grant that it got back directly. If the reply from GitHub is lost, it logs the claim as not resolved.
    - If the reply from GitHub never got to Chopin, the issued grant expires without a revocation.
  - **Failures of storage and Key Vault:** These rules apply:
    - The storage of a renewed login can fail two times with an outcome that is not known. Then the login ends, and Chopin revokes the new grant.
    - A credential retirement can block renewals while Key Vault is down. These renewals stay only in the memory of the process. If the process exits, they are lost, and a custody record stays that an operator must acknowledge (see [Retire a key version or the key](self-hosting.md#retire-a-key-version-or-the-key)).
    - For a new sign-in, storage can confirm that it did not save the login. Then Chopin revokes the grant in the background, and holds the custody record until GitHub confirms.
    - If the outcome of the storage is not known, or the revocation fails, Chopin marks the custody record as unknown for an operator.
- **Sign out everywhere:** In the web app, choose your account at the bottom of the Projects sidebar. On a phone, use the account sheet. Then choose **Sign out everywhere…**, and confirm. Local sign-in does not offer this. Browsers call `POST /auth/logout?everywhere=1`, and operators call `POST /api/operators/people/:login/sign-out-everywhere`. Access ends in two phases:
  - **Fenced database write:** Under the writer lease, one write ends each login, kept or not. It disconnects each OAuth app that a browser session approved. It marks the sign-out as pending, so that Chopin refuses all launches.
  - **Stop downstream and revoke upstream:** After the write commits, Chopin stops active Planner turns. It starts to revoke the tracked pool App tokens at GitHub, in the background. It tries again for revocations without an answer until the tokens expire. After a server restart, Chopin no longer tracks some tokens, and these tokens expire.
  - **Launch cutoff on the clock of PostgreSQL:** Chopin records the time of the sign-out, and increases a sign-out generation for the user in PostgreSQL. These rules apply:
    - Each launch records its start time and generation on the clock of PostgreSQL, before its final sign-in check.
    - This covers Planner credentials, builds from the browser, MCP, and `orchestrate` (and kept **Build plan** clicks), **Run** tries of investigations, AI launches, and exchanged tokens.
    - Chopin refuses any launch whose generation is older. It also refuses a launch from before generations existed, whose start time is at or before the sign-out.
    - The refusal stays after restarts, clock rollbacks, and a new sign-in. The refused launch gets no connector tools, except to report that it stopped or failed.
  - **Safety of a pending sign-out:** These rules apply:
    - After the logins are deleted, the sign-out stays pending, and Chopin refuses all launches.
    - The sign-out stays pending until the logins in memory clear and Chopin notifies the work in progress. Then Chopin marks it as finished on the clock of PostgreSQL.
    - The finish time is never earlier than the latest database time that the process saw, or than earlier finished sign-outs.
    - If a server stops during this, the next writer finishes the sign-out within 15 seconds. Earlier releases continue to refuse pending sign-outs.
  - **Records from before generations, and kept clicks:** Launches and investigation runs from before generations existed are compared with the finish time. Kept **Build plan** clicks, and MCP build requests for a sleeping Planner, keep the generation from the time of their click. They check the sign-out again inside the database commit. New work that starts after a new sign-in runs normally.
  - **Browser safeguards:** These rules apply:
    - Without authentication, `?everywhere=1` returns `401`.
    - Browsers send `as=USER_ID`. If the cookie now belongs to a different account, Chopin returns `409` and signs nobody out. `as` never selects a target.
    - Handover `503` answers try again for up to 30 seconds.
    - When the sign-out is complete, the sign-in page lists the disconnected apps. If the confirmation failed, the page tells you to do it again.
- **Use of a bearer token:** Some requests use the login of the user for their own work. These are a request to `/mcp` with a Chopin OAuth token, and a request to `/mcp` or `/api/v1/agent` with a GitHub token. Examples are AI accounts that pay for turns, and Planner ownership. This is true whether the browser or the takeover restored the login. These rules apply:
  - Grants that the person approved in other browser sessions do not end at a browser sign-out.
  - The turn that runs at a browser sign-out finishes.
  - A sign-out everywhere, a refusal of the authorization by GitHub, or a loss of access ends these grants. For details, see [Hosted endpoints design](hosted-endpoints-design.md), decisions D8 and D9.

## MCP clients and OAuth

`/mcp` is an OAuth protected resource, as the [MCP authorization specification](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) asks. Chopin is its authorization server. An MCP client, which the pages of Chopin call an app, finds all other information from one `401` answer. The following table lists the addresses that Chopin serves for OAuth:

| Address                                              | What it serves                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/.well-known/oauth-protected-resource/mcp`          | Protected Resource Metadata ([RFC 9728](https://www.rfc-editor.org/rfc/rfc9728)). `resource` is exactly `APP_ORIGIN/mcp`, the authorization server is `APP_ORIGIN`, and the offered scopes are `documents:read documents:write`. Chopin also serves it at the root form.           |
| `/.well-known/oauth-authorization-server`            | Authorization server metadata ([RFC 8414](https://www.rfc-editor.org/rfc/rfc8414)). It includes each scope, the DPoP proof algorithms that Chopin accepts (`dpop_signing_alg_values_supported`: `ES256`, `Ed25519`, `EdDSA`), and `client_id_metadata_document_supported: true`.   |
| `POST /oauth/register`                               | Dynamic client registration ([RFC 7591](https://www.rfc-editor.org/rfc/rfc7591)) for public apps that do not identify themselves with a URL. The redirect URIs are HTTPS or loopback, or there are none and the app uses the device grant.                                         |
| `GET`/`POST /oauth/authorize`                        | The consent page, after a GitHub sign-in from the last 10 minutes.                                                                                                                                                                                                                 |
| `POST /oauth/token`                                  | Authorization codes with Proof Key for Code Exchange (PKCE) S256, rotated refresh tokens (bound to the key of the client when it sends DPoP proofs), device codes, and token exchange for pool launches (see [Launch tokens by token exchange](#launch-tokens-by-token-exchange)). |
| `POST /oauth/revoke`                                 | Ends a grant and each token that it issued ([RFC 7009](https://www.rfc-editor.org/rfc/rfc7009)).                                                                                                                                                                                   |
| `/.well-known/oauth-protected-resource/api/v1/agent` | Protected Resource Metadata of the agent link. `resource` is exactly `APP_ORIGIN/api/v1/agent`, and its one scope is `planner:attach`. See [The agent link and the device grant](#the-agent-link-and-the-device-grant).                                                            |
| `POST /oauth/device_authorization`                   | Starts a device sign-in ([RFC 8628](https://www.rfc-editor.org/rfc/rfc8628)) for a client registered with the device grant, for `APP_ORIGIN/api/v1/agent` or `APP_ORIGIN/mcp`. Without `resource`, it is for `/mcp`.                                                               |
| `GET`/`POST /oauth/device`                           | The page where a person types the code of a device, after a GitHub sign-in from the last 10 minutes.                                                                                                                                                                               |
| `POST /oauth/device/decide`                          | The target of **Approve** and **Cancel** on that page.                                                                                                                                                                                                                             |

The following rules apply to challenges, scopes, approvals, grants, and tokens:

- **The challenge:** These answers are possible:
  - A request with no token gets `401` with `WWW-Authenticate: Bearer realm="…", resource_metadata="…", scope="documents:read documents:write"`.
  - A token that names nobody gets `error="invalid_token"`.
  - A token without the scope of a tool gets `403` with `error="insufficient_scope"`, and the scope to ask for.
  - Refusals for admission and repository role stay `403`, with no challenge.
- **Scopes:** These rules apply:
  - `documents:read` reads, `documents:write` edits documents, and `work:start` starts Planner turns and builds.
  - To answer decisions and to orchestrate, an app needs both `documents:write` and `work:start`.
  - Pull request tools work only for launches. `open_pull_request` and `update_pull_request` count as writes.
  - Each scope includes `documents:read`. If an app names no scopes, it gets `documents:read documents:write`. A refresh can make the scopes narrower.
  - To start work, a person still needs admission and AI accounts that pay, or a live turn.
- **Approval:** These rules apply:
  - Consent needs a GitHub sign-in from the last 10 minutes. As a result, an older browser session must sign in to GitHub first.
  - If GitHub returns a different account than the account of the session, Chopin refuses the approval and signs in nobody.
  - Chopin stores an approval in one write. That write is in sequence with the sign-out of the login that gives the approval, and with a GitHub refusal of the person. As a result, an approval never outlasts either of them.
  - The page cannot be in a frame, and its form posts only to Chopin. Chopin checks the `Origin` of the request, and a token that ties the approval to the session and to exactly what the page showed.
- **What a grant holds:** A grant holds one person, one app, one resource (`APP_ORIGIN/mcp` or `APP_ORIGIN/api/v1/agent`), its scopes, and the browser session that approved it. These rules apply:
  - It holds no GitHub token. Chopin reads GitHub for the person with their own Chopin sign-in. As a result, a grant works only while the person has one.
  - Chopin stores its code only as a SHA-256 digest.
  - Chopin does not store its refresh tokens at all. Chopin derives each refresh token from the grant and its generation, with a key from `SESSION_ENCRYPTION_KEY`.
- **Tokens:** An access token (`chopin_at_…`) lasts one hour. It names its grant, its audience, and its scopes. A key of that audience only signs it. As a result, a token that Chopin issued for a different resource never verifies at `/mcp`. Each use reads its grant again, so the tokens of a revoked grant stop immediately. Chopin never gives a token to GitHub.
- **Refresh tokens rotate:** Each refresh issues the next refresh token. These rules apply:
  - An app that lost the answer can send the previous token again within 60 seconds, and gets the same next token.
  - Any older token, or the previous token after 60 seconds, ends the grant. Only a stolen copy, or an app that lost track, sends such a token.
- **The clock of PostgreSQL times grants and codes:** These periods use the clock of PostgreSQL:
  - How long a code stays redeemable: one minute for an authorization code, and 10 minutes for a device code.
  - The grace of 60 seconds for a previous refresh token.
  - The polling interval of a device.
  - The 30 days without use, and the 90 days after approval, of a grant.

  These periods are the same for each Chopin process that writes or checks them, whatever the clock of that process says. The one hour of an access token, and the five minutes of a DPoP proof, use the clock of the process that reads them.
- **DPoP binds refresh tokens to the key of the app:** An app can send a Demonstrating Proof of Possession (DPoP) proof ([RFC 9449](https://www.rfc-editor.org/rfc/rfc9449)) when it redeems its code, an authorization code or a device code. It then gets a grant bound to that key for the life of the grant. A copied refresh token is then not usable without the key. DPoP is optional. A grant that starts without a proof stays unbound. See [DPoP-bound refresh tokens](#dpop-bound-refresh-tokens).
- **A grant ends** in any of these cases:
  - The person disconnects it under **Connected apps**, or the app revokes it.
  - The browser session that approved it ends, for a reason other than its own expiry. Examples are a sign-out of its browser, or a loss of admission through that session. Another example is when GitHub refuses the token of that sign-in, but still accepts a different sign-in of the person.
  - The person signs out everywhere.
  - Chopin learns that GitHub refused the authorization of the person. The grant ends in the same write as the refusal. This occurs immediately from the webhook of the App, or at the next token refresh of the person.
  - The grant is not used for 30 days, or 90 days pass after the approval.
  - The deployment moves to a different origin (`APP_ORIGIN`). The grant ends at its next refresh.

  The 30-day expiry of a login itself ends no grant. While a refusal of the person is pending, a grant waits and does not end (see [Pending refusals](#pending-refusals)).
- **Connected apps:** A signed-in person opens **Connected apps** (`/connected-apps`) from the account menu. It lists each grant that can still act for the person, at `/mcp` or at the agent link. For each grant, it shows these items:
  - The name that the app gave itself.
  - What its scopes allow, in the words of the consent page.
  - When and from which browser the person approved it.
  - The host that its approval was sent to. For a loopback redirect, it shows that the app runs on the approving computer.
  - When the app last redeemed a code or refreshed.

  **Disconnect** ends the grant immediately.
- **The new-app notice:** Each browser session, other than the approving session, shows a notice that names the new app. The notice stays until the person reviews it or dismisses it in one of the sessions. A visit to **Connected apps** counts as a review. These rules apply:
  - A visible tab checks when it opens, and then every minute. A hidden tab does not check.
  - A tab that becomes visible again checks immediately, but only if at least one minute passed since the start of its last check.
  - On a first visit, the project picker waits for the first check, so that it never covers the notice. It waits 5 seconds at most. A check that does not answer in that time counts as no notice.
  - A sign-out of the approving session ends its grants, and the sign-in page lists the disconnected apps.
- **The routes behind them:** These rules apply:
  - `GET /api/oauth/grants` lists the grants.
  - `DELETE /api/oauth/grants/:id` disconnects one grant.
  - `POST /api/oauth/grants/:id/acknowledge` records that the person saw it.
  - The last two routes accept a request only from the own origin of Chopin.
  - The two routes with a grant ID answer `404` for a grant of a different person. They give the same answer for a grant that does not exist.
  - An acknowledgement from the approving session answers `409`.
- **Apps that identify themselves with a URL:** An app can use an HTTPS URL as its client ID, and not register. An example is `https://vscode.dev/oauth/client-metadata.json`. Chopin reads the name and redirect URIs of the app from the JSON document at that URL. This is the method that the [Client ID Metadata Documents](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration#client-id-metadata-documents) section of the MCP specification describes. For the rules, see [Client ID metadata documents](#client-id-metadata-documents).
- **Registrations store nothing:** Any person can register an app. As a result, the client ID itself carries the registered name and redirect URIs, signed with a key from `SESSION_ENCRYPTION_KEY`. Chopin stores an app only when a person first approves it. These limits apply:
  - Chopin forgets a stored app that is not used for 90 days.
  - Chopin reads each OAuth request body to 16 KiB at most, and for 10 seconds at most.
  - Each process reads 32 bodies at the same time at most. After that, it answers `503` with `Retry-After`.
  - Each process accepts 600 registrations each minute at most (`429`).
  - A trusted ingress in front of Chopin must give fairness between sources. Chopin reads no forwarded address.
- **While PostgreSQL does not answer:**
  - **Responses and circuit breaking:** These rules apply:
    - `POST /oauth/token` and `POST /oauth/revoke` return `503 temporarily_unavailable`. `/mcp` and `/api/v1/agent` return `503` without a challenge. All these answers have `Retry-After: 5`.
    - Chopin stops its wait for each OAuth read or write after 3 seconds. But database calls that Chopin already sent continue to run, and a write can still complete after the `503`.
    - After a wait of 3 seconds, OAuth sends one probe call at a time, and answers `503` to all other calls immediately.
    - The total number of calls in progress, which includes late reads and writes, is 64 at most for OAuth operations. Sign-in checks have a separate limit of 64. These limits apply until a probe answers in time.
  - **Recycled dedicated pool:** OAuth uses up to 4 dedicated connections. After a hang of 60 seconds, Chopin recycles them, and logs `chopin: PostgreSQL didn't answer an OAuth request for 60 s; reopening the connections its calls are made on`. It does this every minute until PostgreSQL recovers. These rules apply:
    - If `503` answers continue after two of these lines, make sure that PostgreSQL accepts new connections, and restart the server.
    - An outage of more than about 30 seconds also ends the [writer lease](self-hosting.md#writer-lease). The process then exits, and the supervisor restarts it. Clients then see refused connections or a `502` from the proxy.
  - **Retry rules for clients:** These rules apply:
    - Treat `503` as an outcome that is not known. Tokens can still be active.
    - Try refresh tokens and revocations again. If the grant is bound, use a new DPoP proof.
    - Try an authorization code or a device code again only if you got no tokens. `"The code was already used"` / `"The device code was already used"` (`invalid_grant`) means that the first redemption succeeded or ended.
    - A code works one time, and a second redemption ends the sign-in that it created. As a result, authorize again from the start, and do not replay a redeemed code.

### DPoP-bound refresh tokens

These rules apply to a client that sends a `DPoP` header with its token requests:

- **The proof:** Each request needs a new `dpop+jwt` JSON Web Token (JWT). These rules apply:
  - Sign it with `ES256` or `Ed25519` (Chopin also accepts `EdDSA`). Put the public key in `jwk`. Ed25519 keys must be canonical, and must not be small-order points.
  - Set `htm` to `POST`, and `htu` to the endpoint URL (`APP_ORIGIN/oauth/token` or `APP_ORIGIN/oauth/revoke`). Chopin ignores the query and the fragment.
  - Set `iat` to less than 5 minutes before the server clock, and to at most 5 minutes after it.
  - Chopin sends no `DPoP-Nonce`. On any failure, it returns `400 invalid_dpop_proof` and changes no state.
- **Each proof works one time:** Chopin remembers each proof that it accepts, by its key and `jti`, in PostgreSQL (`oauth_dpop_proofs`). It keeps them until one minute after the five-minute window closes. As a result, each server process refuses a second use with `invalid_dpop_proof`. This is true while the clocks of your server processes agree within 60 seconds. Keep them synchronized with NTP. A client that lost an answer sends a new proof with its retry.
- **Binding:** The grant keeps the SHA-256 thumbprint ([RFC 7638](https://www.rfc-editor.org/rfc/rfc7638)) of the key whose proof came with the code. The code is an authorization code or a device code. These rules apply:
  - Each later refresh of that grant needs a proof by the same key. This includes a retry within the grace of 60 seconds.
  - Without a proof, the refresh gets `invalid_grant` and changes nothing. It does not rotate the token, and it does not end the grant.
  - Chopin checks a proof on a later refresh of an unbound grant, but the proof binds nothing.
  - A second redemption of the code still ends the grant, with or without the key, because the first person to redeem it chose the key.
- **Access tokens stay `Bearer`:** The token response keeps `token_type: Bearer`. Section 5 of RFC 9449 allows this. As a result, `/mcp` needs no proof.
- **Revocation:** To end a bound grant with its refresh token, send a proof by its key, made for `APP_ORIGIN/oauth/revoke`. Without a proof, `/oauth/revoke` answers `invalid_dpop_proof`, and the grant stays. A live access token revokes its grant without a proof.

### Client ID metadata documents

Any person who starts a sign-in can make Chopin fetch a URL of their choice. As a result, Chopin limits what it fetches and where it fetches from. These rules apply:

- **The URL:** Chopin compares the client ID exactly as written. As a result, the client ID must already be in the form that a URL parser gives. These rules apply:
  - It must use HTTPS and a fully qualified host name, not an IP address.
  - It must have a path and no port, so the port is 443. It must have no query, fragment, or user name.
  - It cannot be on `APP_ORIGIN`, and it has 1,024 characters at most.
  - A client ID that is an `http://` address gets a page that says it must use HTTPS.
- **The addresses:** Each address that the host resolves to must be a public unicast address. Chopin connects to one of those addresses. As a result, a DNS answer that changes between the check and the connection cannot send Chopin to a different place. TLS still checks the certificate against the host name. Chopin refuses these addresses:
  - Private, loopback, link-local, and shared (`100.64.0.0/10`) addresses.
  - Multicast, reserved, and other special-use addresses.
  - IPv6 outside global unicast. This includes the IPv4-mapped and translated forms.
  - `168.63.129.16`.
- **The fetch:** Chopin connects directly, even when the server has `HTTPS_PROXY` or `ALL_PROXY` set. It checks the certificate, even when `NODE_TLS_REJECT_UNAUTHORIZED=0`. It follows no redirect, and reads 5 KiB (5,120 bytes) at most. It stops after 5 seconds, from the DNS question to the last byte. It sends no cookie or credential.
- **The document:** It must come with status `200` as JSON. It must name its own URL as `client_id`, and give a `client_name` and `redirect_uris`. Chopin uses the listed redirect URIs that obey the registration rules (HTTPS or loopback), and ignores the others. Chopin refuses a document with a client secret, or with a secret-based method for the token endpoint. If the document names no method for the token endpoint, the method is `none`. Chopin refuses a document that names a method, or a list of methods, without `none`.
- **The cache:** Each process keeps a valid document as long as its `Cache-Control`, `Expires`, `Date`, and `Age` headers allow. It reads these headers as a shared cache does (RFC 9111). It keeps a document for one day at most, or 5 minutes when the headers say nothing. These rules apply:
  - It does not keep a document marked `no-store`, `no-cache`, or `private`. It does not keep a document that already expired, or a document with a date or an age that it cannot read. As a result, each step of a sign-in reads that document again.
  - It never keeps an error or a document that is not valid.
- **The limits:** Each process starts 60 fetches each minute at most. It has 8 DNS lookups and connections open at the same time at most. These rules apply:
  - Fetches of one host share its lookup while the lookup is open.
  - A lookup cannot be cancelled. As a result, a lookup that continues after its fetch counts until it ends.
  - A connection counts until its body is read or released.
  - After either limit, the page asks the person to try again in one minute.
- **The consent page:** It shows the host that the document came from, next to the name that the app gives itself. The approval applies only to the name that the page showed. A document that Chopin cannot fetch or use gets an error page, and never a redirect to the app.
- **After approval:** The token endpoint does not read the document again. As a result, a grant keeps the redirect URI that the person approved, when the document changes. A token request from such an app must carry no client authentication: no `client_secret`, no `client_assertion`, and no `Authorization` header.

### Launch tokens by token exchange

A pool machine trades the own credential of a launch for a token that gets to one Chopin resource. It does this at `POST /oauth/token` with `grant_type=urn:ietf:params:oauth:grant-type:token-exchange` ([RFC 8693](https://datatracker.ietf.org/doc/html/rfc8693)). The own token of the machine is the `actor_token`, and it authenticates the request. As a result, no `client_id` is necessary. The following table lists what each resource accepts:

| `resource`             | `subject_token_type`                                                                                                                                                                                 | Token issued    |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| `APP_ORIGIN/mcp`       | `urn:chopin:params:oauth:token-type:planner-credential` or `urn:chopin:params:oauth:token-type:run-credential`                                                                                       | `chopin_mcp2_…` |
| `APP_ORIGIN/api/v1/ai` | `urn:chopin:params:oauth:token-type:ai-launch-credential`, the launch credential that the AI relay sends in `x-chopin-launch`                                                                        | `chopin_ai2_…`  |
| `APP_ORIGIN/git`       | `urn:chopin:params:oauth:token-type:planner-credential` or `urn:chopin:params:oauth:token-type:run-credential`, only where the server runs its [git proxy](git-proxy.md) (`GIT_PROXY_SECRET` is set) | `chopin_git_…`  |

The following request exchanges the credential of a run for its `/mcp` token. Send the protocol and sandbox headers of the connector with it, as with each connector request:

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

- `APP_ORIGIN`: the origin of the Chopin server.
- `PROTOCOL` and `SANDBOX`: the connector protocol and the sandbox that the connector reports on its own routes.
- `RUN_CREDENTIAL`: the credential of the run.
- `MACHINE_TOKEN`: the own token of the machine.

The answer is a token for one resource:

```json
{
	"access_token": "chopin_mcp2_…",
	"issued_token_type": "urn:ietf:params:oauth:token-type:access_token",
	"token_type": "Bearer",
	"expires_in": 3600
}
```

For `resource=APP_ORIGIN/git`, the answer can also include two optional objects. These are `identity`, the commit identity of the GitHub App, and `starter`, the verified requester. With them, launches that do not get GitHub App tokens can still commit and give credit correctly, without a call to `/api/connector/github-token`. The answer includes them only when all these conditions are true:

- `GIT_RELAY` is not `off`.
- `GITHUB_TOOLS=on`.
- `GIT_PROXY_SECRET` and `GIT_PROXY_PUSH=on` are set.
- The App key is configured.
- The connector uses protocol 9 or later.

An example of the two objects follows:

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

Replace `APP_SLUG` with the slug of the App. Replace `LOGIN` and `NAME` with the GitHub login and the display name of the requester. If any of those conditions is not true, the answer has neither field. Other clients ignore them.

Each exchange obeys these rules:

- **The actor is necessary.** `actor_token_type` is `urn:chopin:params:oauth:token-type:machine-token`. A token that is not the token of a live machine gets `401` and `invalid_client`.
- **Only the own machine of the credential.** These credentials get `invalid_grant`:
  - A credential that Chopin did not give to the asking machine.
  - The credential of a launch that ended.
  - A credential that ends while Chopin makes its token.
- **The database clock decides.** Chopin stamps and judges the 15 minutes of a Planner credential on the database clock. This is true for each server process that gives out or reads the credential. As a result, a process whose own clock is late never accepts a credential after its end.
- **Never more than the credential:** These rules apply:
  - Exchanged tokens last 1 hour at most, and never longer than their source credential.
  - They are bound to the document of the credential. `/mcp` tokens match the scope of their launch (see [Pool runner `/mcp` tokens](#browser-cache-and-other-authorization-rules)). `/git` tokens get only to the repository of that document, through the [git proxy](git-proxy.md).
  - Requests with `scope` return `invalid_scope`.
  - `resource` values that are not known, are repeated, are not configured, or do not match return `invalid_target`.
- **Same as the connector route.** `POST /api/connector/mcp-token` gives the same token as an exchange for `APP_ORIGIN/mcp`, after the same checks. These rules apply:
  - A connector asks at `/oauth/token` when the authorization server metadata of the server lists `urn:ietf:params:oauth:grant-type:token-exchange`. If not, it asks at `/api/connector/mcp-token`, as older connectors always do.
  - A connector reads the metadata one time for each server. If the answer was not readable metadata, it reads it again next time.
  - If a server that it exchanged with answers `404` or `unsupported_grant_type`, for example after a rollback, it uses the route from then on.
  - A `401` `invalid_client` with no `chopin_error` comes from a server from before token exchange. The connector then asks that server at the route immediately, and reads its metadata again next time.
- **The model relay accepts either.** It accepts a `chopin_ai2_…` token in `x-chopin-launch` instead of the launch credential. It does this only while the launch runs on that machine, under the machine token that the exchange used. It never sends a request after the token expires. The `/mcp` of Chopin never accepts such a token.
- **The reason for a refusal.** Each refusal has `error` and `error_description`. These rules apply:
  - A refusal from the checks that the connector route also makes adds `chopin_error`, the code that the route would give. An example is `run-unknown`.
  - A refusal of the form of the request, for example a missing parameter, has no `chopin_error`.
  - A `503` (`temporarily_unavailable`) comes with `Retry-After`. Ask again.

### When GitHub refuses a token refresh

GitHub ends a refresh token when it is used, together with the access token issued with it. As a result, a refresh that GitHub refuses has one of two causes:

- **The person revoked the App** under **Authorized GitHub Apps**. Each token that the person gave Chopin is gone.
- **An earlier Chopin process used the refresh token** and stopped before it saved the answer from GitHub, for example because it crashed. Only the tokens of that sign-in are gone.

A check of the own access token of the refused sign-in cannot separate these causes, because GitHub ended that token in both cases. As a result, Chopin first loads the refused sign-in again from PostgreSQL. If an earlier process saved newer tokens for it, the sign-in continues with those tokens. If PostgreSQL cannot answer, or holds newer tokens that this server cannot decrypt, Chopin does not change the sign-in. It answers the request with `503`, so that a later request asks again.

If not, Chopin asks GitHub about the other sign-ins of the person on this server, the newest first, and three at most. It uses the [Check a token](https://docs.github.com/en/rest/apps/oauth-applications#check-a-token) endpoint of GitHub (`POST /applications/CLIENT_ID/token`, authenticated with the client ID and the secret of the App). Before it asks about each sign-in, it loads that sign-in again from PostgreSQL.

The following table shows what Chopin does with the answer from GitHub:

| Answer from GitHub                                                                                                                                                                                                                                                               | What Chopin does                                                                                                                                                                    |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub accepts (`200`) the access token of a different sign-in.                                                                                                                                                                                                                  | Ends only the refused sign-in. The other sign-ins of the person continue to work. Chopin records no refusal.                                                                        |
| GitHub accepts none of them (`404` for each), or the person has no other sign-in.                                                                                                                                                                                                | Records the refusal in `github_refusals`, ends all the sign-ins of the person, and revokes the active pool App tokens. It blocks new pool launches until the person signs in again. |
| GitHub or PostgreSQL does not answer within 20 seconds in total. Or, GitHub answers something else, for example `422` or `429`. Or, a different sign-in is in a refresh, or has less than 5 minutes left on its access token. Or, the person has more than three other sign-ins. | Ends only the refused sign-in, logs the reason, and records a pending refusal for the person (see [Pending refusals](#pending-refusals)).                                           |

When one Chopin process records a refusal, the sign-ins of the person on each other process end within about 30 seconds, while PostgreSQL answers. These rules apply:

- Each process reads the refusals again every 15 seconds. It ends the matching sign-ins, and does not record the refusal again.
- Each process revokes the pool App tokens that it made until the time of its read.
- PostgreSQL deletes each sign-in only while the refusal still stands, and only if Chopin recorded the refusal at or after the start of the sign-in.

A delete, or a store or restore of a sign-in at the same time, can be pending against PostgreSQL. During that time, the process does not use the sign-ins of that person. It tries the deletes again every 15 seconds. As a result, Chopin never uses a deleted sign-in. These rules apply:

- Sign-ins that started after the refusal continue to work after PostgreSQL answers.
- If the person signed in again, older sign-ins that stayed open fail at GitHub at their next use.

A sign-in removes a recorded refusal only when its GitHub code exchange started strictly after Chopin recorded the refusal. If the code exchange started earlier, or in the same millisecond, Chopin refuses the sign-in. It shows a page that asks the person to sign in again.

The clock of PostgreSQL decides which event came first. Each Chopin process reads this clock in the same way. Chopin stamps these times on it:

- When the code exchange of a sign-in started.
- When Chopin recorded a refusal or a pending refusal, or asked about it.
- When GitHub last accepted the token of a sign-in: at its sign-in, a refresh, or an admission check.

A Chopin process whose own clock is fast, late, or steps back cannot change this sequence. These rules apply:

- **Admission checks:** These checks read the clock of PostgreSQL at most every 30 seconds. Between reads, they advance on the monotonic clock of the process.
- **Pool App tokens:** A refusal revokes the tokens that the process made at its time, or within 1 second after it, on the clock of that process. It also revokes each token made before a step of the clock.
- **Timestamps in the future and timestamps from before this rule:** These rules apply:
  - When Chopin gets the writer lease, it moves back to the clock of PostgreSQL each timestamp that is ahead of that clock. This applies to refusals, pending refusals, and restored sign-ins. Chopin logs the count. The cause can be a process clock that is fast, or a rollback of the database clock.
  - Chopin does not restore sign-ins that it saved before this rule, for any person that GitHub ever refused. Each such person must sign in again one time. All such logins expire within 30 days.
  - A different server can finish the renewal of a clamped login during the takeover. Then Chopin revokes the renewed token. The user signs in again after GitHub refuses the used refresh token.
  - Existing refusal times keep their sequence.

Chopin decides for one sign-in of a person at a time. When GitHub refuses two sign-ins of a person together, the second decision finds that the first sign-in already ended. As a result, it has no other sign-in to ask about, and records the refusal. A recorded refusal covers each sign-in that GitHub refused in the decisions that led to it. As a result, a newer sign-in that ended alone does not stop the record of the refusal.

The checks count against the rate limit for client credentials of the App. This limit is 5,000 requests each hour, or 15,000 for an App that a GitHub Enterprise Cloud organization owns. Chopin checks only when GitHub refuses a refresh, and then three tokens at most.

Graceful restarts rarely leave a used refresh token behind. These rules apply:

- The process that stops waits up to 20 seconds for refreshes in progress to save. It logs each refresh that did not save (see [Zero-downtime deploys](zero-downtime-deploys.md)). Late completions can still save before the exit, and the next process loads them again.
- During a Key Vault outage under a credential retirement, the process holds some renewals in memory. These renewals try again one time at the handover. If a renewal still fails, Chopin revokes its new token at GitHub. The used refresh token stays, so the user signs in again after the access token expires.
- Before the next process ends a sign-in, it increases the stored revision. As a result, late saves fail and do not bring the sign-in back.
- A process can crash while it refreshes each sign-in that a person holds, usually their only one. The next process cannot tell this from a revocation. As a result, it records a refusal, and the person signs in again. This check runs independently of the [`github_app_authorization`](https://docs.github.com/en/webhooks/webhook-events-and-payloads#github_app_authorization) webhook of GitHub (see [End sign-ins when someone revokes the App](#end-sign-ins-when-someone-revokes-the-app)).

### Pending refusals

Chopin cannot always tell whether GitHub refused a person. Then it records a pending refusal for the person in `github_refusals`, with the start time and the reason. While the refusal is pending, these rules apply:

- Chopin makes no new token for the work of the person on machines. It refuses launch MCP tokens, GitHub tokens, and model relay tokens with `503`. The message tells that GitHub could not confirm the authorization of the person. Connectors ask again later.
- Chopin makes no new AI launch on the AI accounts of the person, for a run, a Planner turn, or a remote link. It refuses each launch with a message that GitHub did not confirm the sign-in yet, and tries again. After Chopin records the refusal from GitHub, it makes no launch until the person signs in again.
- **OAuth apps and agent links wait:** These rules apply:
  - An approval of a new app returns `temporarily_unavailable`.
  - A device approval asks the person to try again soon.
  - Device polls, agent links, `/oauth/token`, and `/mcp` return `503` with `Retry-After: 60`.
  - `/oauth/token` answers a refresh that is valid in all other respects with `503`, and does not use its refresh token. The usual validation errors still apply. An older refresh token that a client sends again after the grace period still gets `invalid_grant`, and ends the grant.
- Nothing ends while the refusal is pending. These rules apply:
  - Browser sign-ins continue to work.
  - Existing launch tokens and AI launches continue until their renewal or exit.
  - OAuth grants continue after the pending refusal clears.

Every 5 minutes, the server that holds the writer lease asks GitHub again about each person with a pending refusal. Each time that GitHub cannot say, the server waits longer, from 5 minutes up to 1 hour. To ask, Chopin refreshes a sign-in whose access token has less than 5 minutes left, as its next use would do.

These events end a pending refusal:

- **The authorization of the person stands:** GitHub accepts the access token of one of their sign-ins, GitHub refreshes one of their sign-ins, or the person signs in again. Chopin clears the pending refusal.
- **GitHub refused the person:** GitHub accepts none of their tokens. Chopin records the refusal, as [When GitHub refuses a token refresh](#when-github-refuses-a-token-refresh) tells.
- **No answer for 24 hours:** Chopin records the refusal. To continue, the person signs in again.

A refusal recorded from a pending refusal is the same as any other refusal for the sign-ins in progress. Chopin refuses a sign-in whose code exchange started before the record, and the person signs in again. In the same write, it also does what each recorded refusal does: it ends each OAuth grant of the person. After that, no login that the person has then approves an app again.

A check that GitHub answers immediately before the person revokes the App can still clear a pending refusal. Chopin then learns of the revocation at the next refresh of one of the sign-ins of the person, as for any revocation.

### The agent link and the device grant

The agent link, `/api/v1/agent`, is a second protected resource. A client can attach as the Planner of a document from the own computer of a person. The client signs in for the agent link as an MCP client signs in for `/mcp`. It presents a token issued for `APP_ORIGIN/api/v1/agent`. A token issued for `/mcp` never attaches, and an agent link token never gets to `/mcp`.

The following rules apply to the sign-in of the agent link:

- **One scope:** A grant for the agent link always holds `planner:attach` and nothing else, whatever the client asked for. Chopin never grants the scopes of `/mcp` for the agent link, and never grants `planner:attach` for `/mcp`.
- **The challenge:** An upgrade with no token gets `401` with `WWW-Authenticate: Bearer realm="…", resource_metadata="APP_ORIGIN/.well-known/oauth-protected-resource/api/v1/agent", scope="planner:attach"`. A token that names nobody here gets `error="invalid_token"`. This includes a token for a different resource.
- **The link depends on its grant:** Chopin checks the token when the link opens. After that, Chopin reads the grant and the held login of the person from storage again at these times:
  - When the client attaches a document or becomes its Planner, at each new session and turn, and every 5 minutes. Chopin then also reads the admission and the repository access of the person, and reads the grant one more time after them. As a result, the grant is the last item that it reads.
  - An attach or a takeover reads the grant again in the own queue of the document. This read is the last step before Chopin closes an earlier link, ends a different hold, or takes the Planner. The read waits 10 seconds at most. If storage does not answer, Chopin refuses that request, and does not delay the next request of the document.
  - Before a `resume` gets back what an earlier link kept. Also, after the `resume` waits for Chat to hold open a turn that was handed over. Chopin reads only the grant and the held login, with the grant last.
  - Before each host tool call, question, and catalog launch that the client asks for. Chopin reads only the grant and the held login. Frames that the client sends after one of these wait for its check, so they take effect in the sequence that the client sent them. A check that takes more than 10 seconds lets nothing through. The link ends, and the client connects again.

  These rules apply to frames that wait:
  - Frames that the client sends while a check, a takeover, or a `resume` is pending wait. At most 256 frames (8 MiB) can wait.
  - Frames that the client sends after a `resume` wait until Chopin answers the `resume`.
  - If a takeover or a `resume` still holds frames at the timeout of 30 seconds, Chopin closes the link. For a `resume`, the 30 seconds include all its checks and its wait for Chat.
  - A takeover that Chopin decides after its link ended takes nothing. What a closed earlier link kept stays for its client to resume.

  These events close the link: an ended grant, a login that is gone, or a refused person. A login can sign out or end in a different way before its expiry, or GitHub can refuse a person. If this occurs in the same Chopin process, Chopin checks the link immediately, after the grant that the login approved ended. When the grant ends in a different process, the link can stay open for up to 5 minutes. But nothing that it starts or asks for during that time takes effect.
- **Sign-ins that wait:** At most 10,000 device sign-ins can wait at the same time, across all Chopin processes that share the database. After that, Chopin answers `503` with `Retry-After`. Each process starts 600 device sign-ins each minute at most (`429`).
- **What the device code gives:** These answers are possible to a poll:
  - `authorization_pending`, until the person decides.
  - `slow_down`, for a poll that came too soon. The client must then wait 5 more seconds between polls.
  - `access_denied`, after the person cancels.
  - `expired_token`, after 10 minutes.

  After the approval, the device code redeems the grant one time. A second redemption ends the grant.
- **Protection of the code:** These rules apply:
  - Device codes are 256 random bits. Chopin stores them as SHA-256 digests. It stores user codes as keyed digests.
  - The verification page removes the code with an immediate redirect. As a result, forms, next pages, and referrers do not contain it. The first URL can stay in the browser history.
  - Each browser login can type at most five codes that do not match, in 10 minutes. Chopin counts a code when its lookup starts.
  - A decision applies only to a code that the login looked up on that page. It is tied, in one step, to that login and to the scope that the page showed. A sign-out of that login ends the grant.
  - Never approve a code that a different person sent you.

A client without a browser signs in a person with the device grant ([RFC 8628](https://www.rfc-editor.org/rfc/rfc8628)). The client does these steps:

1. Register at `POST /oauth/register` with a JSON body. Put `urn:ietf:params:oauth:grant-type:device_code` and `refresh_token` in `grant_types`. Send no `redirect_uris`, and send a `client_name`, which the person sees at the approval. Such a client cannot use `/oauth/authorize`. For example:

   ```bash
   curl -X POST "APP_ORIGIN/oauth/register" -H "content-type: application/json" \
     -d '{"client_name":"CLIENT_NAME","grant_types":["urn:ietf:params:oauth:grant-type:device_code","refresh_token"]}'
   ```

   The answer is `201`, with the `client_id` for the next step. Replace `APP_ORIGIN` with the address of Chopin. Replace `CLIENT_NAME` with the name of your app.
2. Send `client_id` and `resource=APP_ORIGIN/api/v1/agent` to `POST /oauth/device_authorization`, form-encoded, as the token endpoint also accepts them. Without `resource`, the sign-in is for `/mcp`, and its token cannot attach. For example:

   ```bash
   curl -X POST "APP_ORIGIN/oauth/device_authorization" \
     --data-urlencode "client_id=CLIENT_ID" --data-urlencode "resource=APP_ORIGIN/api/v1/agent"
   ```

   Replace `CLIENT_ID` with the `client_id` from step 1.
3. Show the person the `user_code` of the answer, for example `BCDF-GHJK`, and its `verification_uri`, `APP_ORIGIN/oauth/device`. The `verification_uri_complete` of the answer has the code in it, for a link or a QR code.
4. Every `interval` seconds, send `grant_type=urn:ietf:params:oauth:grant-type:device_code`, `client_id`, and `device_code` to `POST /oauth/token`, form-encoded. Then act on the answer. For example:

   ```bash
   curl -X POST "APP_ORIGIN/oauth/token" \
     --data-urlencode "grant_type=urn:ietf:params:oauth:grant-type:device_code" \
     --data-urlencode "client_id=CLIENT_ID" --data-urlencode "device_code=DEVICE_CODE"
   ```

   Replace `DEVICE_CODE` with the `device_code` from step 2. Act on each answer as follows:
   - `authorization_pending`: Poll again after the same interval.
   - `slow_down`: Add 5 seconds to the interval, and then poll again. The `interval` of the answer gives the new interval. A poll sent sooner than the `Retry-After` of a `503` also counts against the interval.
   - `temporarily_unavailable` (`503`, with `Retry-After`): The person approved, but GitHub did not confirm their authorization of Chopin yet (see [Pending refusals](#pending-refusals)). Or, the database of Chopin did not answer. Keep the same `device_code`, and poll again after the `Retry-After` seconds, until the code expires.
   - Tokens: Stop the polls, and use the tokens. Make sure that the answer has `token_type` `Bearer` and `scope` `planner:attach`.
   - Any other error, for example `access_denied`, `expired_token`, or `invalid_grant`: Stop the polls. The sign-in is over. To try again, start a new sign-in.

The person approves the sign-in with these steps:

1. Open `APP_ORIGIN/oauth/device` in any browser. When Chopin asks, sign in to GitHub. An approval needs a sign-in from the last 10 minutes.
2. Type the code that the device shows. Make sure that the next page shows the same code.
3. Select **Approve**. If you did not start this sign-in yourself, select **Cancel**.

### Browser cache and other authorization rules

- **Browser cache:** When you open a document, the browser keeps the Yjs state and a snapshot of the top of the screen in IndexedDB. For details, see [Documents kept in the browser](storage.md#documents-kept-in-the-browser). A sign-out, a change of account, and a server refusal clear the cached copies immediately.
- **Pool runner `/mcp` tokens:** Pool launches get short-lived `chopin_mcp2_…` tokens in `CHOPIN_MCP_TOKEN_FILE`. These rules apply:
  - Planner tokens get to the document, its direct children, and the direct `createdFrom` documents in the same repository.
  - Build and investigation tokens get to their own document for 1 hour.
  - The token of an investigation works only for the try that Chopin made it for. After a retry, the tokens and run credentials of earlier tries stop to work.
  - Neither type of token can create documents.
  - On `turn-launches` clients, Planner calls without a live launch in `x-chopin-launch` can only read. Writes and starts get `turn-required`.
- **Where the credentials of a run go:** A build or an investigation gets its `/mcp` token, its AI launch, and its database login only on the machine that its run record names. After a reassignment or a restart, it is not sufficient to be the runner of the document or to hold the run credential. These rules apply:
  - A refused machine gets credentials again only after Chopin assigns the run to it again.
  - `/mcp` tokens stop to work immediately when the run names a different machine, or no machine.
- **Launch token format:** These rules apply:
  - Chopin signs each `chopin_mcp2_…` token with Ed25519 for exactly one audience, `APP_ORIGIN/mcp`. The token names the key that signed it.
  - `/mcp` refuses a token signed for a different audience, for example the git proxy (`chopin_git_…`) or the model relay (`chopin_ai2_…`).
  - `/mcp` also accepts the earlier `chopin_mcp_…` format, until each such token expires.

  See [Rotate launch token keys](#rotate-launch-token-keys).
- **Uploaded images:** `/images/HASH.EXT` needs browser read access to a document that contains the image. If not, it answers `404`.
- **Deep links and SAML SSO:** After sign-in, a document link that a signed-out person opened goes back to the document. External paths and API paths go to `/`. Organizations that use Security Assertion Markup Language (SAML) single sign-on (SSO) need an active SAML session before the authorization.

### Rotate launch token keys

Chopin signs the launch tokens of each audience with a numbered key. `LAUNCH_KEYS` in `apps/server/src/experiments/mcp-token.ts` tells which number signs and which numbers verify. Chopin derives each key from `SESSION_ENCRYPTION_KEY`, one for each audience and number. As a result, a new number needs no new secret. For the same reason, a new number does not protect you if `SESSION_ENCRYPTION_KEY` leaks.

To change the signing key from key 1 to key 2 without a refusal of any token in use, do these steps:

1. Deploy with `LAUNCH_KEYS = { sign: 1, verify: [1, 2] }`. After this deploy, each server reads tokens signed with either key. As a result, a rollback from step 2 refuses none.
2. Deploy with `{ sign: 2, verify: [1, 2] }`. After this deploy, servers sign each new token with key 2.
3. After 1 hour, when all tokens signed with key 1 have expired, deploy with `{ sign: 2, verify: [2] }`.

## End sign-ins when someone revokes the App

A person can revoke the GitHub App under **Settings > Applications > Authorized GitHub Apps**. GitHub then delivers a `github_app_authorization` webhook event. With the webhook configured, Chopin records a confirmed refusal immediately. Then these things occur:

- In the same write, Chopin ends all connected `/mcp` app grants of the person.
- Chopin blocks new launch tokens.
- Chopin ends the sign-ins that started before the refusal.
- Chopin revokes the tracked launch tokens in the background. Tokens that stopped processes made expire without a renewal within the hour.

If Chopin cannot confirm the revocation, it holds the refusal as pending (see [How Chopin checks a revocation](#how-chopin-checks-a-revocation)). Chopin then makes no new launch credentials for the person, but existing sign-ins continue.

Without the webhook, Chopin finds the revocation at the next GitHub token refresh of the person, up to 8 hours later. Until then, connected apps continue to work under the active Chopin sign-in of the person.

Configure the webhook only on hosted deployments. GitHub cannot deliver to a loopback server. As a result, Chopin does not start with `GITHUB_APP_WEBHOOK_SECRET` under `AUTH_MODE=local`.

### Before you begin

Make sure of these conditions:

- Chopin serves `APP_ORIGIN` over HTTPS, and GitHub can get to it.
- You own or manage the GitHub App, so that you can edit its settings.
- Your ingress lets only the webhook addresses of GitHub get to `/api/github/webhook`. These addresses are the `hooks` list from `https://api.github.com/meta`. Your ingress also limits the rate on that path. Chopin itself reads 8 deliveries at the same time at most, each within 3 seconds.

<a id="set-up-the-webhook"></a>

### Configure the webhook

1. Make a webhook secret:

   ```bash
   openssl rand -hex 32
   ```

   Chopin does not start with a secret shorter than 32 characters, or with a secret that contains spaces or control characters.

2. Set `GITHUB_APP_WEBHOOK_SECRET` to that secret in the environment of Chopin.
3. Restart Chopin. It then answers `POST /api/github/webhook`. Without the secret, that route does not exist.
4. On GitHub, go to **Settings > Developer settings > GitHub Apps**. For an App that your organization owns, use the **Settings** of the organization.
5. Click **Edit** next to the App.
6. Under **Webhook**, select **Active**.
7. In **Webhook URL**, type `APP_ORIGIN/api/github/webhook`. Replace `APP_ORIGIN` with the origin of your deployment.
8. In **Webhook secret**, type the same secret.
9. Click **Save changes**.

Under **Permissions & events > Subscribe to events**, keep each event cleared. The only exception is if you want Chopin to build pool bases again after a push (see [Build bases again after a push](#build-bases-again-after-a-push)). GitHub sends `github_app_authorization` to each App with an active webhook.

### Build bases again after a push

A deployment can build pool bases (see [Build repository bases on pool builders](pool-image-bases.md)). On such a deployment, the webhook can tell Chopin about a push that changes the setup of a repository. The push goes to the default branch, and changes its `.atomic/blueprint.yaml` or a lockfile. Chopin then builds the bases of that repository again immediately, and does not wait until they are one day old.

To turn this on, configure the webhook as [Configure the webhook](#configure-the-webhook) tells you. Then do these steps:

1. On the settings page of the App, go to **Permissions & events**.
2. Under **Subscribe to events**, select **Push**. GitHub offers it because the App reads repository contents.
3. Click **Save changes**.

To make sure that it works, use a repository whose Planners ran on a pool machine this week. Push a change to `.atomic/blueprint.yaml` on its default branch. Then do these checks:

- Under **Recent deliveries**, the delivery of the push shows `202` with `{"result":"rebuilding"}`.
- The demand of the pool lists a base build for the repository.

Chopin reads only which files a push changed. These rules apply:

- Chopin ignores pushes to other branches and tags, and deleted branches. It also ignores pushes to repositories whose Planners did not request a base in the last 7 days.
- Any server process stores the push, and the holder of the writer lease builds it.
- If storage does not answer, Chopin returns `503`. GitHub does not try again automatically. As a result, redeliver it from **Recent deliveries**. Or, wait for the daily refresh after the base is 24 hours old.

### How Chopin checks a revocation

The signed webhook body from GitHub carries no timestamp, and GitHub does not sign the delivery ID and the event name. As a result, a late redelivery or a replay can come after the person authorized the App again. Before Chopin records a refusal, it checks some tokens with the [check a token](https://docs.github.com/en/rest/apps/oauth-applications#check-a-token) endpoint of GitHub. These are the 3 most recently refreshed tokens among the 10 newest sign-ins of the person, in memory or in storage. If GitHub accepts any of them, Chopin records nothing.

These rules apply to the result of the check:

- If GitHub refuses all three checked tokens, Chopin records the refusal and signs the person out. It does this even if older sign-ins exist, or sign-ins that expired after more than 8 hours without use.
- Chopin records a pending refusal (see [Pending refusals](#pending-refusals)) and returns `202 pending` in the cases that follow. Existing sign-ins continue, but Chopin makes no new launch credentials for the person.
  - GitHub or storage is not available.
  - Chopin cannot open a stored sign-in.
  - A refresh at the same time completes during the check.
- Chopin then checks again, with longer waits each time, for up to 24 hours. After that, it records a final refusal. A new sign-in that started after Chopin asked GitHub clears the pending refusal immediately.
- If storage cannot record the pending refusal, Chopin returns `503`.

### Check the deliveries

The **Advanced** page of the App lists each delivery under **Recent deliveries**, with the answer of Chopin:

| Answer                                | Meaning                                                                                                                                                                                                                                                                             |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `200`, `{"result":"refused"}`         | Chopin recorded the refusal, and ended the sign-ins of the person that started before it. It revokes the App tokens of their launches in the background.                                                                                                                            |
| `200`, `{"result":"already handled"}` | Chopin accepted this delivery before. While the refusal stands, it ended each sign-in left from before it. If the refusal does not stand, nothing changed.                                                                                                                          |
| `202`, `{"result":"stale"}`           | GitHub still accepts a token of the person, or the person signed in again while Chopin accepted the delivery. If an earlier try of the delivery left a pending refusal, that refusal ends. Nothing else changed.                                                                    |
| `202`, `{"result":"pending"}`         | Chopin could not confirm the revocation yet, and holds the refusal of the person as pending. Chopin makes nothing new for the person until GitHub answers the next check of Chopin. A redelivery checks again immediately.                                                          |
| `202`, `{"result":"rebuilding"}`      | A push to the default branch of the repository changed its setup. Chopin asked for a new build of its bases.                                                                                                                                                                        |
| `202`, `{"result":"ignored"}`         | A different event or action, a push that changes no base, a person who never signed in to Chopin, or a delivery ID that Chopin accepted for a different person. Nothing changed.                                                                                                    |
| `400`                                 | The delivery has no `X-GitHub-Event` or `X-GitHub-Delivery` header. Nothing changed.                                                                                                                                                                                                |
| `401`                                 | The signature is missing or does not match: `GITHUB_APP_WEBHOOK_SECRET` is different from the **Webhook secret** of the App. Nothing changed.                                                                                                                                       |
| `408` or `413`                        | The body took more than 3 seconds to arrive, or is larger than 1 MiB. No revocation is that large. Chopin read no more of it, and changed nothing.                                                                                                                                  |
| `500` or `503`                        | Chopin could not finish. Storage failed or could not record a pending refusal. Or, Chopin read 8 other deliveries at the same time. Or, a deploy did a handover. Or, the 10 seconds of GitHub ran out while Chopin still accepted the delivery or ended its sign-ins. Redeliver it. |

GitHub does not try a failed delivery again. Redeliver a `500` or `503` from **Recent deliveries** within 3 days. Or, redeliver failed deliveries automatically with the [script for a GitHub App webhook](https://docs.github.com/en/webhooks/using-webhooks/automatically-redelivering-failed-deliveries-for-a-github-app-webhook) of GitHub. These rules apply:

- A `503` during the handover of a deploy, or while sign-ins still ended, already recorded the refusal. As a result, the connected apps and new launch tokens of the person stop immediately.
- The redelivery ends the sign-ins of the person on the server process that serves it, or confirms that they ended.
- Without a redelivery, those sign-ins end at their next call to GitHub.

Chopin accepts each delivery ID one time, with the refusal in the same write. It remembers the delivery ID for 7 days. A redelivery of a delivery that it accepted never records a second refusal, and never ends a sign-in that started after the first one.

## Local device-flow sign-in

To evaluate Chopin on loopback without `GITHUB_APP_CLIENT_SECRET`, use local mode.

### Before you begin

Make sure that you have these items:

- Chopin that runs from source on loopback (`SERVER_HOST=127.0.0.1`), not in Docker.
- A local GitHub App with **Device flow** enabled.

When you start Chopin, set `AUTH_MODE=local`. Chopin saves your token in the vault of your OS: macOS Keychain, Windows Credential Manager, or Linux Secret Service, with a timeout of 5 seconds. These rules apply:

- If no vault is available, Chopin asks you before it writes a plaintext file with mode `0600` under `CHOPIN_LOCAL_CREDENTIALS_DIR`.
- The defaults are `~/.config/chopin`, `~/Library/Application Support/Chopin`, or `%APPDATA%\Chopin`. Chopin refuses the repository and the current working directory.
- Local mode adds no OS sandbox for `HARNESS=atomic` (see [Full Atomic Planner](hosted-agent.md#full-atomic-planner)).

### Rehearse with local collaborators

To test live cursors, attribution, Chat, and Decisions in one browser, start local mode with the demo collaborators **Lily** and **Felix**. They share your repository access:

```bash
AUTH_MODE=local DEMO_PERSONAS=on SERVER_HOST=127.0.0.1 APP_ORIGIN=http://127.0.0.1:8787 bun run dev
```

To make sure that collaborator mode works, do these steps:

1. Open a document in your browser.
2. Open the title menu of the document, and click **Open as collaborator: Lily**.
3. Make sure that a new tab opens as **Lily**, with live presence and edits.

You can also run the automated authentication suite with `bun run e2e --project auth`. For hosted development VMs, see [exe.dev remote development](exe-dev.md).

## Browser HTTP API

The following routes do sign-in, sessions, repositories, documents, and AI credentials in hosted mode. The pages of other features describe their own routes:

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

Under `AUTH_MODE=local`, these rules apply:

- The `/api/oauth/grants` routes return `404`, because no app connects with OAuth there.
- `/auth/github` and `/auth/github/callback` also return `404`. Device-flow routes replace them: `POST /auth/device`, `GET /auth/device`, `POST /auth/device/complete`, `POST /auth/device/consent`, and `POST /auth/device/cancel`.

Other routes work like this:

- Live rooms use `/ws`. With `DEMO_PERSONAS=on`, `/ws` accepts `?actor=demo:lily`.
- Sidebar updates use `/ws/sidebar` (see [Repository channels](channels.md)).
- [Hosted agent](hosted-agent.md#ai-credentials) describes the AI proxy routes.
- External agents use `/mcp`.
