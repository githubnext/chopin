# Hosted endpoints only: pool machines reach GitHub and Chopin only through Chopin

This page is for Chopin's maintainers and reviewers. It says what each hosted-endpoints phase changes, why, and how its pull request is tested. For how Chopin signs people in and authorizes apps as built, see [Authentication and authorization](authentication.md).

> **Status:** Design proposal. It contains no code. Each phase on this page lands as its own small pull request with the tests listed in its [test plan](#test-plan). Phase 1 ([A launch outlives a browser sign-out](#a-launch-outlives-a-browser-sign-out)) is built for Planners on machines. Wherever this page says **Today**, it means Chopin and its plugin before the phase it describes.
>
> **How choices were made:** each one follows [Devin](https://docs.devin.ai)'s documented behavior for its cloud machines first. Codex Cloud, GitHub Codespaces, the GitHub Copilot cloud agent, GitHub Actions, OAuth 2.1 and the MCP specification are used where Devin documents nothing, or where Devin's choice would defeat a guarantee here. Each choice is cited at its [decision](#decisions).
>
> **Design review:** an independent review shaped the sign-out, refresh-token and ref-policy rules. See [Rules](#rules).

In URLs, paths, and log lines on this page, ALL_CAPS words stand for values: `ORIGIN` is Chopin's origin, such as `https://chopin.example.com`; `OWNER/REPO` is a GitHub repository; `REF` is a git ref; `BASE_DIR` is the connector's state folder on a machine; and `LAUNCH_ID`, `RUN_ID`, `MACHINE_ID`, `DOCUMENT_ID`, and `GRANT_ID` are the IDs Chopin gives a launch, run, machine, document, and app grant.

## Summary

The owner's decision is that **the hosted Chopin is the only holder of a person's GitHub and Copilot access**. Pool machines (Planners, builds, investigations) get short-lived, document-scoped tokens and reach everything through hosted endpoints: Chopin's MCP, a git proxy, the model relay, and hosted GitHub tools.

Most of this is already true on `main`, as the following inventory shows:

- **No pool machine ever receives a person's GitHub or Copilot credential.** For GitHub, a launch gets an installation token of Chopin's GitHub App: it acts as the App's bot, is limited to one repository, lasts 1 hour, and is revoked when the work ends ([GitHub App identity](github-app-identity.md)). For models, a launch gets `chopin_ai_…` stand-ins. The launch's own secret stays in the connector's memory, and Chopin's credential proxy adds the person's key or GitHub token on the server ([Credential proxy and usage](hosted-agent.md#credential-proxy-and-usage)).
- **Chopin's tools at `/mcp` are already reached with a Chopin-signed, launch-bound token** (`chopin_mcp2_…`), never with a GitHub token.

Five things are left to make the decision hold everywhere:

1. **`/mcp` is not yet a conforming MCP protected resource.** It also accepts a person's GitHub token as its bearer and calls GitHub with it (`apps/server/src/mcp/hosted.ts:784-804`). That is the token passthrough the MCP security guidance forbids. Phase 0 makes `/mcp` conform to the [MCP authorization specification (2026-07-28)](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization), with Chopin as its own OAuth authorization server.
2. **A pool Planner rests on its requester's browser sign-in.** Its credential is issued, and its link rechecked, only while that sign-in is live (`apps/server/src/experiments/routes.ts:3456`, `apps/server/src/harness/remote/machine-planners.ts:172-219`). Signing out ends it mid-turn.
   - **Phase 1 lets the work running at a sign-out finish.** Devin works the same way: a session runs on its own machine and sleeps when idle. After that work ends, the existing idle rule applies.
   - **Some events still end it.** Sign out everywhere, Chopin learning that GitHub refused the person's authorization, and losing access to the repository end it at once. Deprovisioning a member or unlinking GitHub does the same in Devin.
3. **The tokens a launch holds are Chopin-audience tokens, but their audience is implicit.** Each becomes an audience-bound OAuth token for exactly one resource: `/mcp`, the git proxy, or the model relay. The launch obtains it by token exchange, and it is held outside the sandbox the way the relay's launch secret already is.
4. **The App installation token still reaches the agent's sandbox.** For its hour it can push any branch, create tags and releases, and edit pull requests on the repository, from anywhere. When the installation grants `workflows`, it can also push a workflow, which then runs with the repository's secrets.
   - **What replaces it:** a git proxy and hosted GitHub tools, so no GitHub credential is left on a pool machine.
   - **No launch token gets `workflows`, on the VM or in the proxy,** unless the repository's workflow edits were allowed. That stops pushes of workflow commits new to GitHub. This first step, phase W, is in [#1262](https://github.com/githubnext/chopin/pull/1262). Pointing a branch at, or building on top of, a workflow commit GitHub already has is a gap that phase W can't close and phase 3's proxy does.
   - **This is Devin's machine under a security profile that removes the GitHub CLI token:** sessions "keep working with your repositories through Devin's git integration", reach them through "the git proxy", "but cannot make direct GitHub API calls" ([Devin security profiles](https://docs.devin.ai/product-guides/security-profiles)).
5. **The server becomes the one place everything is held,** so it must be hardened against its own compromise:
   - the App key in a key vault, sign-only;
   - the git proxy in a process of its own;
   - signing keys separated by audience and version;
   - envelope-encrypted credentials.

   A stolen browser cookie must not be enough to connect a new app.

**What caused the outage.** The credentials on the VM did not cause it. Planner credentials and link rechecks needed the requester's sign-in in the server's memory, and a deploy emptied that memory. A remote MCP endpoint alone does not remove this, because whichever process acts for the person needs their login after a deploy. Restoring logins from storage is being done separately and is a prerequisite here (see [Prerequisite: durable logins](#prerequisite-durable-logins)).

**The plugin phase** moves the plugin (the Atomic package that drives Chopin's Planner and builds). Today it registers Chopin's MCP itself, using a GitHub token it picks. After the change it bundles Chopin's remote MCP in its package manifest and lets Atomic's MCP client run the OAuth flow.

## Goals and non-goals

**Goals**

- **No personal credential, and no GitHub credential at all, on any pool machine.** That covers its sandboxes, its files, and the connector's memory.
  - The VM's own machine token is the only long-lived secret it holds.
  - One exception is stated: the repository database login (decision [D6](#decisions)). It is a PostgreSQL login, usable wherever its database port can be reached.
- **Every token a launch holds is bound to one Chopin resource, one launch, and that launch's documents and repository.** It expires within an hour, and Chopin stops accepting it within 30 seconds of the launch, machine or person ending. The repository database login is again the exception: it is scoped to the repository, not the document.
- **A launch's life follows the work and the person's authorization, not their browser tab.** It is still bounded by the idle rule once its work ends.
- **`/mcp` conforms to the MCP authorization specification:**
  - it publishes Protected Resource Metadata;
  - it names an authorization server;
  - it accepts only tokens issued for it;
  - it answers 401 with a `WWW-Authenticate` challenge;
  - it never passes a client's token through to another service.
- **People's MCP clients sign in with OAuth instead of pasting a GitHub token.** That includes Atomic, Claude Code, Codex CLI, Copilot CLI and VS Code.
- **A compromise of one part doesn't hand over the rest.** A stolen cookie doesn't connect an app, and a compromised git proxy doesn't hold the App key or anyone's credentials.
- **Every step ships on its own, and old connectors and plugins keep working until they update.**
- **The design reuses Chopin's existing modules** for authentication, sessions, admission, machine tokens and App tokens rather than adding parallel ones.

**Non-goals**

- Changing which person's AI accounts pay for which call ([Whose account each model call runs on](hosted-agent.md#whose-account-each-model-call-runs-on)).
- Moving the repository sessions database login behind the relay. It is a Chopin resource, not GitHub's (D6).
- Desktop machines owned by people. Every machine that takes work is a pool machine ([AGENTS.md](../AGENTS.md)).

## Prerequisite: durable logins

Hosted browser sessions keep their GitHub credentials encrypted in PostgreSQL. Today a session is restored only when its cookie is presented, and `Sessions.forUser` finds in-memory sessions only (`apps/server/src/auth/session.ts:476`). Everything that acts for a person without their browser therefore fails after a deploy until they open Chopin again. That includes a Planner's credential, its link rechecks, its Copilot calls through the relay, and the requester checks behind builds. The pull request that makes valid logins survive a deploy, stacked on #1253, is a prerequisite. This design assumes `forUser` answers from storage after a restart.

## Today: what a pool machine holds

### Credentials a pool machine receives

| Credential                                                     | Minted by                                                                                                                                                                                                                                                  | Held on the VM                                                                                                                                                                                                                                                       | Used by                                                                                                                                                              | Lifetime and renewal                                                                                                                                          | Ended by                                                                                                                                                                                                            |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Machine token `chopin_m_…`                                     | Pairing; replaced through `POST /api/connector/machine/token` (`experiments/routes.ts:4091`, `auth/machines.ts:132-178`)                                                                                                                                   | Connector only (`machine.json`; never in a sandbox, see [Linux sandboxes](sessions/linux.md))                                                                                                                                                                        | Every `/api/connector/*` call                                                                                                                                        | Until replaced or the machine is revoked or spent                                                                                                             | Revocation; replacement ends everything handed out under the old token                                                                                                                                              |
| GitHub App installation token `ghs_…`                          | `POST /api/connector/github-token` → `launchGitHubToken` (`experiments/routes.ts:4014`, `experiments/machine-github.ts:181`)                                                                                                                               | **In the sandbox.** A 0600 token file, gh's `hosts.yml` under `GH_CONFIG_DIR`, git's credential helper (`connector/src/github-token.ts:194`, `:386-417`, `:473-496`). For Planners also in the environment as `CHOPIN_GITHUB_TOKEN` (`connector/src/planner.ts:965`) | git clone, fetch and push; `gh pr create/edit/view/checkout`; `gh api …` in prompts (`connector/src/implementation.ts:131-163`) and in the plugin's own instructions | GitHub's 1 hour; renewed 25 min before expiry (`connector/src/github-token.ts:15`)                                                                            | Revoked at GitHub on run end, Planner leaving, machine revoked or spent, or person ended (`experiments/issued-tokens.ts`, `experiments/routes.ts:4002-4006`)                                                        |
| Permissions on that token                                      | `contents: write`, `pull_requests: write`, `metadata: read`; plus `workflows: write` and CI reads when the installation grants them (`experiments/machine-github.ts:114-136`)                                                                              |                                                                                                                                                                                                                                                                      |                                                                                                                                                                      |                                                                                                                                                               |                                                                                                                                                                                                                     |
| Planner credential `chopin_p_…`                                | `POST /api/connector/planner` (`experiments/routes.ts:3439-3495`); requires the requester's live sign-in (`:3456`)                                                                                                                                         | In the sandbox: `CHOPIN_PLANNER_TOKEN` and `CHOPIN_PLANNER_TOKEN_FILE` (`connector/src/planner.ts:960-961`)                                                                                                                                                          | The Planner backend's agent link over `/api/v1/agent`                                                                                                                | 15 min to open a link (`harness/remote/machine-planners.ts:28`); renewed 5 min before expiry (`connector/src/planner-token.ts:8`)                             | Expiry; every link recheck requires the requester's live sign-in (`machine-planners.ts:172-183`, `:205-219`). A browser sign-out ends it (`main.ts:4061-4073`, tested in `harness/remote/machine-link.test.ts:266`) |
| MCP token `chopin_mcp2_…` (v1: `chopin_mcp_…`)                 | `POST /api/connector/mcp-token` → `mintMcpToken` (`experiments/mcp-token.ts`); signed with Ed25519 for `aud = ORIGIN/mcp` (`McpTokens`) with a key derived from `SESSION_ENCRYPTION_KEY`, and bound to the launch and the machine token it was minted with | In the sandbox: `CHOPIN_MCP_TOKEN_FILE` (`connector/src/planner.ts:962`, `connector/src/run.ts:608`)                                                                                                                                                                 | The plugin's and the agent's Chopin MCP client                                                                                                                       | A run's lasts 1 h (`RUN_MCP_TOKEN_MS`), renewed 10 min before it ends; a Planner's lasts as long as its credential, and is renewed along with it, 5 min early | Each use rechecks that the launch is live, and for a run at the attempt the token was minted for (stateless token; no store)                                                                                        |
| Run credential                                                 | The connector connection's run grant (`experiments/connections.ts:672-690`)                                                                                                                                                                                | In the sandbox as `CHOPIN_BRIDGE_TOKEN` for the run's MCP bridge (`connector/src/run.ts:650-654`)                                                                                                                                                                    | The run's lifecycle tools (`chopin-implementation` bridge)                                                                                                           | The run                                                                                                                                                       | Run end                                                                                                                                                                                                             |
| AI launch secret `chopin_launch_…` and stand-ins `chopin_ai_…` | `POST /api/connector/ai-launch` → `handOut` (`experiments/routes.ts:3751`, `ai/launches.ts:86`) for runs; `ai` frames for Planner sessions                                                                                                                 | **Secret in the connector's memory only** (`connector/src/ai-relay.ts:44-50`); stand-ins in the sandbox as `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `COPILOT_GITHUB_TOKEN` and `CHOPIN_AI_PROVIDERS` (`connector/src/ai-agent.ts:267-288`)                             | Model calls through the loopback relay → `ORIGIN/api/v1/ai/PROVIDER`                                                                                                 | 12 h for Planner sessions, 5 h for runs (`ai/launches.ts:10-16`); renewed 30 min before expiry                                                                | Launch end, machine revocation, archive, credential change ([Credential proxy](hosted-agent.md#credential-proxy-and-usage))                                                                                         |
| Repository database login                                      | `POST /api/connector/repository-store` (`experiments/routes.ts:4226`)                                                                                                                                                                                      | In the sandbox, the launch's Atomic session store                                                                                                                                                                                                                    | The agent's session store                                                                                                                                            | `VALID UNTIL` 30 min for Planners, 1 h for runs, renewed ([Repository sessions database](self-hosting.md#repository-sessions-database-machine_store_url))     | `…/end`, Planner end, VM revocation, 5-minute sweep                                                                                                                                                                 |

**Linux and Windows differ only in how the sandbox is sealed:**

- Linux uses an MXC sandbox whose read-only token folder is shown to the launch ([Linux sandboxes](sessions/linux.md)).
- Windows uses a Windows isolation session whose `BASE_DIR\guests\LAUNCH_ID` folder holds the clone source, the tokens and the state ([Windows sessions](sessions/windows.md)).
- On both, the sandbox's only network exit is the allow-list proxy. Host services such as the AI relay are reached only as `host.chopin.internal:PORT`. Windows reaches the proxy through the session helper's authenticated relay ([session helper](../apps/session-helper/README.md)).
- `github.com` and `api.github.com` are on the built-in allow list (`connector/src/sandbox-policy.ts:20-29`).

### What the server holds

- **Each signed-in person's GitHub App user-to-server token and refresh token**, encrypted in PostgreSQL ([Authentication](authentication.md)). GitHub's user tokens last eight hours and their refresh tokens six months ([refreshing user access tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens)).
- **Each person's AI credentials** in `ai_credentials`.
- **The GitHub App's private key**, from which installation tokens are minted.
- **`SESSION_ENCRYPTION_KEY`**, which decrypts the stored credentials. Through HKDF ([RFC 5869](https://www.rfc-editor.org/rfc/rfc5869)), a key derivation function built on hash-based message authentication codes (HMAC), it also derives the keys that sign every launch's MCP token: an Ed25519 key per audience and key number (`chopin:launch-token:v2:AUDIENCE:key-N`), and the v1 HMAC key (`chopin:mcp-token:v1`), which still verifies tokens minted before v2.

None of these leaves the server today. After this design the server holds even more: cached write installation tokens, every grant, and the git proxy that parses untrusted streams from VMs. That is why the design adds a [server hardening](#hardening-the-server) phase.

### `/mcp` against the MCP authorization specification (phase 0 gaps)

| Requirement (2026-07-28)                                                                                                                                                                                                                                                                              | Today                                                                                                                                                                                                                                                                            | Gap                                                    |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| MCP servers **MUST** implement Protected Resource Metadata ([RFC 9728](https://datatracker.ietf.org/doc/html/rfc9728)), listing at least one `authorization_servers` entry ([discovery](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/authorization-server-discovery)) | No `/.well-known/oauth-protected-resource*` route                                                                                                                                                                                                                                | Missing                                                |
| Servers **MUST** advertise metadata via `WWW-Authenticate: … resource_metadata=` on 401 or at a well-known URI                                                                                                                                                                                        | `401 "unauthorized"` with no header (`apps/server/src/mcp.ts:2341`, `mcp/routes.ts:14`). The only challenge in the server is a bare `Bearer` on the agent link (`harness/remote/endpoint.ts:187`)                                                                                | Missing; phase 0.1 adds the RFC 6750 challenge         |
| Authorization servers **MUST** implement OAuth 2.1 and RFC 8414 or OIDC Discovery metadata                                                                                                                                                                                                            | Chopin is an OAuth _client_ of GitHub (`/auth/github`, `/auth/device`, `auth/routes.ts:265-345`) but issues no OAuth tokens of its own                                                                                                                                           | Missing: no authorization server                       |
| Servers **MUST** validate that tokens were issued for them as audience ([RFC 8707](https://www.rfc-editor.org/rfc/rfc8707.html)), **MUST** only accept tokens valid for their own resources, and **MUST NOT** accept or transit any other tokens                                                      | `chopin_mcp2_…` tokens name their audience, `ORIGIN/mcp`, checked on each use; v1 tokens leave it implicit until they all expire. **A person's GitHub token is also accepted and then used to call GitHub as them** (`mcp/hosted.ts:796-804`, `auth.admission.user(oauthToken)`) | Violated: token passthrough; v1's audience is implicit |
| Invalid or expired tokens **MUST** get a 401                                                                                                                                                                                                                                                          | Yes, with no challenge                                                                                                                                                                                                                                                           | Phase 0.1                                              |
| Insufficient scope **SHOULD** get 403 with `error="insufficient_scope"` and `scope=`                                                                                                                                                                                                                  | No scopes; `AdmissionDenied` → bare 403 (`mcp/routes.ts:12`)                                                                                                                                                                                                                     | Missing scopes                                         |
| Tokens **MUST NOT** be in the query string; the Authorization header **MUST** be used                                                                                                                                                                                                                 | Header only (`mcp/hosted.ts:168`, `:785`)                                                                                                                                                                                                                                        | None                                                   |
| Clients **MUST** send `resource`; servers bind tokens to it                                                                                                                                                                                                                                           | No authorization server                                                                                                                                                                                                                                                          | Missing                                                |
| Authorization servers **SHOULD** support Client ID Metadata Documents; DCR is **MAY** and deprecated ([client registration](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration))                                                                        | None                                                                                                                                                                                                                                                                             | Missing                                                |
| Per-client consent, exact redirect URI match, single-use `state` ([confused deputy](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices#confused-deputy-problem))                                                                                              | n/a                                                                                                                                                                                                                                                                              | Missing with the authorization server                  |
| `Origin` validation against DNS rebinding                                                                                                                                                                                                                                                             | A foreign `Origin` → 403 (`mcp/routes.ts:41-43`)                                                                                                                                                                                                                                 | None                                                   |

## The doors

These entrypoints are the boundary. The names state what each door promises; everything behind them is mechanism. Doors marked **irreversible** change something outside Chopin, and each irreversible effect has one chokepoint.

| Door                                                      | Wire                                                                                              | Promise                                                                                                                                                                                          |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `describeResource`                                        | `GET /.well-known/oauth-protected-resource/mcp` (and the root form)                               | Tells any client which authorization server issues tokens for `ORIGIN/mcp` and which baseline scopes it needs.                                                                                   |
| `describeAuthorizationServer`                             | `GET /.well-known/oauth-authorization-server`                                                     | Publishes Chopin's issuer, endpoints and capabilities (RFC 8414).                                                                                                                                |
| `registerClient`                                          | `POST /oauth/register`                                                                            | Gives an MCP client a client ID for loopback or HTTPS redirect URIs (RFC 7591; deprecated by MCP, kept for clients without CIMD).                                                                |
| `authorizeClient`                                         | `GET`/`POST /oauth/authorize`                                                                     | Lets an admitted person, freshly authenticated at GitHub, approve one client acting for them at one resource with named scopes.                                                                  |
| `issueToken`                                              | `POST /oauth/token`                                                                               | Issues an access token bound to exactly one resource. It takes one of three grants: an authorization code with PKCE, a rotating refresh token, or a launch credential (RFC 8693 token exchange). |
| `revokeGrant`                                             | `POST /oauth/revoke` and the settings page                                                        | Ends a grant and every token it issued, at once.                                                                                                                                                 |
| `signOutEverywhere`                                       | `POST /auth/logout?everywhere=1`, and an operator's action on a person                            | Ends every login of a person, and every launch and grant resting on them, at once.                                                                                                               |
| `acceptToken`                                             | Internal, called by every protected route                                                         | Turns a bearer into a caller only if the token's audience is that route's resource and its launch or grant is live. This is the single untrusted-to-trusted edge.                                |
| `fetchRepository`                                         | `GET …/info/refs?service=git-upload-pack`, `POST …/git-upload-pack` under `ORIGIN/git/OWNER/REPO` | Streams the launch's own repository from GitHub, read-only.                                                                                                                                      |
| `pushBranches` (**irreversible**)                         | `POST …/git-receive-pack`                                                                         | Applies a launch's ref updates to GitHub only where the [ref policy](#the-ref-policy) allows, as the App, crediting the person.                                                                  |
| `openPullRequest`, `updatePullRequest` (**irreversible**) | `/mcp` tools                                                                                      | Opens or edits a draft pull request on the launch's repository, as the App, from a branch the document owns.                                                                                     |
| `readPullRequest`                                         | `/mcp` tool                                                                                       | Reads a pull request's state, checks, statuses and workflow runs on the launch's repository.                                                                                                     |
| `relayModelCall` (exists)                                 | `ORIGIN/api/v1/ai/PROVIDER/…`                                                                     | Forwards an allow-listed model call on the launch's payer's account.                                                                                                                             |

**One chokepoint for GitHub writes.** Every GitHub write a pool launch causes goes through one server module, `githubAsApp(launch)`.

- `pushBranches`, `openPullRequest` and `updatePullRequest` are its only callers.
- It holds no key: it asks a narrow signer for one installation token at a time (see [Hardening the server](#hardening-the-server)).
- No token it uses ever leaves the server.

## Design

### Chopin is the authorization server for its own resources

Chopin's issuer is its origin, `ORIGIN`. The live remote MCP servers we checked fall into two groups:

- **Sentry, Linear and Notion** each list their own origin in `authorization_servers` and sign people in through their own login.
- **GitHub's remote MCP server** lists `https://github.com/login/oauth`. That works only because `/mcp` there is GitHub's own API.

The live metadata is in [References](#references). GitHub's authorization server cannot mint a token whose audience is Chopin, and accepting a GitHub token at `/mcp` is token passthrough. So Chopin issues its own tokens and uses its existing GitHub App sign-in as the upstream login. This is the shape of Cloudflare's `workers-oauth-provider` with an upstream identity provider ([upstream sign-in](https://github.com/cloudflare/workers-oauth-provider/blob/main/docs/upstream-sign-in.md)).

**Authorization server metadata** (`/.well-known/oauth-authorization-server`). The authorization server lists every scope it can grant; the resource advertises only the baseline (see [below](#mcp-is-a-protected-resource)). `Ed25519` is the DPoP algorithm name since [RFC 9864](https://www.rfc-editor.org/rfc/rfc9864.html) deprecated `EdDSA`, which stays listed for older clients.

```json
{
	"issuer": "ORIGIN",
	"authorization_endpoint": "ORIGIN/oauth/authorize",
	"token_endpoint": "ORIGIN/oauth/token",
	"registration_endpoint": "ORIGIN/oauth/register",
	"revocation_endpoint": "ORIGIN/oauth/revoke",
	"response_types_supported": ["code"],
	"grant_types_supported": [
		"authorization_code",
		"refresh_token",
		"urn:ietf:params:oauth:grant-type:token-exchange"
	],
	"code_challenge_methods_supported": ["S256"],
	"token_endpoint_auth_methods_supported": ["none"],
	"client_id_metadata_document_supported": true,
	"authorization_response_iss_parameter_supported": true,
	"dpop_signing_alg_values_supported": ["ES256", "Ed25519", "EdDSA"],
	"scopes_supported": ["documents:read", "documents:write", "work:start", "offline_access"]
}
```

**Client registration.**

- **CIMD:** Chopin accepts Client ID Metadata Documents, which the specification says it **SHOULD**. The document's `client_id` must equal its URL.
- **DCR:** Chopin also accepts Dynamic Client Registration, deprecated but kept for clients that register dynamically. Atomic 0.10.24 and 0.10.31 register dynamically, as `atomic` (Atomic's [MCP servers](https://docs.bastani.ai/mcp-servers#authentication) docs).
- **Redirect URIs** are HTTPS or loopback:
  - `http://127.0.0.1:PORT/…` and `http://[::1]:PORT/…`, with any port (RFC 8252 §7.3);
  - `http://localhost:PORT/…`, which MCP allows ("localhost or HTTPS") although RFC 8252 §8.3 discourages it.

  Matching is exact apart from the loopback port. Phase 0.3's tests run each named client to confirm the form it registers.
- **Abandoned registrations cost nothing:** a registration stores nothing, because the client ID carries the registered name and redirect URIs, signed. A client is stored when a person first approves it, and a stored client is forgotten after 90 days unused, the TTL sliding on use as in `workers-oauth-provider`. Anyone may register, so this keeps the database bounded; each process still bounds how many registrations it takes a minute and how many request bodies it reads at once.
- **CIMD fetches:** against SSRF, a document is fetched only when every address its host resolves to is public, and over a connection to one of those addresses, so DNS rebinding can't move it. No redirect is followed, which the current draft requires (draft-ietf-oauth-client-id-metadata-document-03 §6). A fetch reads at most 5 KiB within 5 seconds, and a valid document is cached only as long as its HTTP cache headers allow, a day at most.

**Authorize.** `/oauth/authorize` reuses the browser session, but a cookie alone is not enough to approve a client (decision [D12](#decisions)):

- **Fresh authentication.** Consent needs a GitHub authorization round trip completed within the last 10 minutes (`auth_time`). If the session's last one is older, Chopin first sends the person through the existing `/auth/github` sign-in, which already uses PKCE with GitHub and a single-use `state` cookie (`OAuthAttempts`, `auth/session.ts:988`). GitHub asks for authentication again before "authorizing third-party applications" ([sudo mode](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/sudo-mode)).
  - **The round trip must return the session's own GitHub user ID.** If it returns another account, the consent is refused, and the person can sign in afresh as that account, with a session and a consent of its own. Stamping "authenticated at _t_" on the existing session without that check would let a stolen-cookie holder refresh it with their own GitHub account.
  - **What it proves.** GitHub authorizes an app that is already authorized silently, so the round trip proves a live GitHub session for that account, not a password typed again. That is enough against a stolen Chopin cookie, and not against a fully compromised browser.
- **Admission:** Chopin then checks admission the way every sign-in is checked.
- **Consent page.**
  - It names the client, the redirect URI's host (with a warning that a loopback redirect means "an app on this computer"), the resource and the scopes.
  - Consent is stored per person and client ID, as the confused-deputy mitigation requires.
  - The page cannot be framed (`frame-ancestors 'none'`).
  - The grant records the browser session that approved it.
- **Response:** every response carries `iss` (RFC 9207), on success and on error. Atomic rejects a response without it once the metadata says it is supported. An unknown `resource` is answered with `invalid_target` (RFC 8707 §2).
- **Notice:** a "new connected app" notice is shown in every other browser session of the person until they acknowledge it in one of them, and the grant appears under "Connected apps". The approving session showed the consent page, so it shows no notice and can't acknowledge it for the others: whoever approved an app can't also silence the notice where the person would see it.

**Token.**

- **Authorization code:** requires PKCE S256 and `resource=ORIGIN/mcp`, the same `resource` as at authorize. It issues an access token for that resource only, plus a refresh token.
- **Refresh tokens** rotate as OAuth 2.1 requires of public clients (draft-17 §4.3.1 and §4.3.3; decision [D11](#decisions)), with one bounded deviation, the 60-second grace below. §4.3.1 says "the previous refresh token is invalidated" outright.
  - **Rotation.** A refresh token rotates on every use.
  - **A short grace for lost answers.** A client that lost its answer may redeem the predecessor again, but only within 60 seconds of the successor being issued, and only while the successor is unused. It then gets the same successor back. The successor is kept encrypted for that window, rather than minted again. Minting it again, as `workers-oauth-provider` does, revokes the grant of a client that sends two refreshes with one token.
  - **Reuse revokes the grant.** Any other redemption of a predecessor, or of anything older, revokes the grant. That covers a predecessor after the 60 seconds, or after the successor's first use. This is reuse detection ([RFC 9700 §4.14.2](https://datatracker.ietf.org/doc/html/rfc9700#section-4.14.2)): when a thief and the client both hold a token, one of them presents an invalidated token and ends the grant. The length of the grace decides how well this works:
    - An open-ended grace lets the two alternate forever without the grant ever being revoked.
    - With the 60-second grace, a thief escapes detection only if its refresh lands within 60 seconds of the client's rotation, which it can't see. With one-hour access tokens that is about 3% for one rotation, and it falls with each further rotation (_Theft is detected, up to chance_ in [Rules](#rules)).
  - **The cost.** A client that retries after the grace loses the grant and signs in again. OAuth 2.1 draft-17 §4.3.3 names this failure mode and recommends sender-constrained refresh tokens for clients that want to avoid it.
  - **DPoP.** A client that sends DPoP proofs ([RFC 9449](https://datatracker.ietf.org/doc/html/rfc9449)) gets refresh tokens bound to its key, so a stolen refresh token is useless without that key. DPoP binds refresh tokens only: access tokens stay `token_type: Bearer`, which RFC 9449 §5 allows, so `/mcp` needs no DPoP proofs or `DPoP` challenge. DPoP is optional.
    - **The key is set once.** It is the key whose proof came with the code, and it never changes. A grant that starts without a proof stays unbound, as in `node-oidc-provider`, which copies a refresh token's key to each rotation. Binding a grant at a later refresh would let a thief holding an unbound token bind it to its own key and lock the client out without a reuse ever ending the grant.
    - **The key is checked before the rotation rule.** A refresh, or a revocation by refresh token, without a proof by the grant's key changes nothing. So a stolen bound token, even an old one, can neither refresh nor end the grant. A reuse with the key still ends it. A second redemption of the code is the exception: it ends the grant with or without the key, because whoever redeemed the code first chose the key and may have been a thief holding the code and its verifier. `node-oidc-provider` also revokes on any reuse of a consumed code.
    - **Each proof works once.** Accepted proofs are kept in shared storage, by key and `jti`, for the whole time window, so two server processes never both accept one. The window is five minutes either side of the server's clock, as in `node-oidc-provider`. Chopin sends no nonce.
  - **What a client must do.** It never sends a refresh token older than the last answer it received, and applies an answer only to the token it sent. A request delayed past two rotations looks the same as a replay under any scheme. Atomic refreshes tokens "proactively 30 seconds before expiry (with cross-process refresh locking)" ([Atomic MCP servers](https://docs.bastani.ai/mcp-servers#authentication)), so it meets this.
- **Lifetimes:**
  - an access token lasts 1 hour;
  - a grant expires after 30 days without use;
  - a grant expires 90 days after consent in any case, and the person consents again.
- **Token exchange:** see [Launch tokens](#launch-tokens).

**What a grant holds.** A grant names a person (by user ID), a client, a resource, scopes, and the browser session that approved it. It holds **no GitHub token of its own**.

- **The pattern we avoid:** Cloudflare's template keeps an upstream token in each grant. A Chopin grant minting its own GitHub user-to-server token would count against GitHub's per-user cap on an app's tokens. Beyond that cap the oldest token is revoked ([token expiration and revocation](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/token-expiration-and-revocation)). An MCP auth proxy that did this was observed revoking its users' other logins ([write-up](https://dev.to/scott_raisbeck_24ea5fbc1e/githubs-secret-10-token-limit-was-killing-my-mcp-server-3e3f)).
- **What Chopin does instead:** when a call needs the person's GitHub authority, it uses the person's durable login (`forUser`). Otherwise it uses the App, exactly as admission already does for a signed-out requester (`experiments/routes.ts:3948-3977`).
- **How a grant learns of a refusal** (decision [D14](#decisions)). If a grant leans on the App, it can't see GitHub refusing the person's authorization by itself. So the authorization server requires the App's [`github_app_authorization`](https://docs.github.com/en/webhooks/webhook-events-and-payloads#github_app_authorization) webhook. With it, a revocation ends the person's grants at once.
- **Deployments without the webhook.** A grant there works only while the person has a durable login, which learns of a refusal at its next refresh (GitHub user tokens last eight hours).
- **Where it is served.** `POST /api/github/webhook` exists only where `GITHUB_APP_WEBHOOK_SECRET` is set. It checks `X-Hub-Signature-256` over the raw body, at most 1 MiB, before it parses anything. A `revoked` delivery is taken once per delivery ID, with the refusal in the same write, which ends the person's grants; then the sign-ins that began before it end. The signed body carries no time, so a delivery refuses nothing while GitHub still takes a token of the person's that Chopin holds (Check a token). Grants still need a durable login with the webhook: none leans on the App yet.

**A grant ends** on any of:

- its revocation;
- sign out everywhere;
- Chopin learning of a refusal;
- its lifetimes running out;
- the deployment moving to another origin, at the grant's next refresh, since its resource is the old `/mcp`;
- the sign-out of the browser session that approved it (decision [D8](#decisions)), or any other end of that session but its expiry: Chopin no longer admitting the person through it, or GitHub refusing its token but still accepting another of the person's sign-ins. That session's own 30-day expiry does not end the grant: an expiry is not the person's act, and the grant's own lifetimes bound it.

**Storage.**

- **Migration:** one migration adds `oauth_clients` (DCR clients and cached CIMD documents) and `oauth_grants` (grant, approving session, scopes, refresh-token hashes, timestamps).
- **Hashes only:** codes and tokens are stored only as hashes. The one exception is a successor refresh token during its 60-second grace, which is kept envelope-encrypted until its first use or the grace ends.

**Settings.** "Connected apps", a page reached from the account menu, lists each grant (app, scopes, when and from which session it was approved, last use) with **Disconnect**.

### `/mcp` is a protected resource

**Protected Resource Metadata.**

- **Where:** it is served at `ORIGIN/.well-known/oauth-protected-resource/mcp`, by path insertion. That is the first URL clients try, the form RFC 9728 §3.3 validates, and the one `/chopin doctor` checks.
- **The root form:** the same document is also served at `/.well-known/oauth-protected-resource` for clients that try only the root, which MCP allows. Strict RFC 9728 clients discard it, because its `resource` isn't the origin.
- **Scopes:** it advertises only the baseline scopes (decision [D1](#decisions)):

```json
{
	"resource": "ORIGIN/mcp",
	"authorization_servers": ["ORIGIN"],
	"scopes_supported": ["documents:read", "documents:write"],
	"bearer_methods_supported": ["header"],
	"resource_name": "Chopin"
}
```

`resource` matches the URL clients connect to exactly, with no trailing slash. GitHub's server shows why this matters. Its documented URL (`https://api.githubcopilot.com/mcp/`) and the `resource` its metadata named differed, and OAuth failed in VS Code until the two matched exactly ([github-mcp-server#804](https://github.com/github/github-mcp-server/issues/804)). Its metadata now names `https://api.githubcopilot.com/mcp/`.

**The challenge.** One helper in `mcp/routes.ts` builds it:

- **No token:** `401` with `WWW-Authenticate: Bearer realm="ORIGIN", resource_metadata="ORIGIN/.well-known/oauth-protected-resource/mcp", scope="documents:read documents:write"`. RFC 6750 §3.1 says this case carries no `error`.
- **Unknown, expired or withdrawn token:** `401` with `error="invalid_token"`.
- **Token lacking a tool's scope:** `403` with `error="insufficient_scope", scope="…"`, naming every scope the call needs at once.
- **`error_description`:** ASCII only and never echoes the token.
- **Admission and repository-role refusals** stay `403` without a challenge, because they are not about the token.

**Scopes and tools.**

| Scope             | Implies          | What it lets the tools do                                                                                                                                                                                                                                    |
| ----------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `documents:read`  |                  | List and read documents, read decisions                                                                                                                                                                                                                      |
| `documents:write` | `documents:read` | Create, update, rename, archive and restore documents; upload images; set the plan state, the document's needs and the plan source                                                                                                                           |
| `work:start`      | `documents:read` | Instruct a Planner, start or rebuild builds, orchestrate, and drive the implementation lifecycle: anything that spends someone's AI accounts. Answering a decision and orchestrating need it with `documents:write`, because an answer can start the Planner |

**Step-up for `work:start`.** Atomic handles the step-up challenge, as checked in the installed 0.10.24 and in 0.10.31:

- A `403` with `insufficient_scope` makes it ask the person to sign in again (`McpOAuthAuthorizationRequiredError`).
- Its sign-in then requests the challenged scope (`signInMcpServer`'s step-up).

The plugin avoids that second sign-in by asking for `work:start` at its first sign-in (see [The plugin phase](#the-plugin-phase)).

**`work:start` is decided at use time.** A token's claim is never enough: MCP lists "treating claimed scopes in token as sufficient" as a mistake.

- **For a person:** the call also needs their admission and the AI accounts that pay for it.
- **For a launch:** the call needs the session's live turn, as `unpaid` decides today (_`work:start` is decided at use time_ in [Rules](#rules)).

**`acceptToken`** replaces the bearer branch in `mcp/hosted.ts:784-804`:

| Token                                              | Becomes                                                                                                          | Live while                                                                                                   |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Chopin person token (`chopin_at_…`)                | A person caller (user ID, scopes)                                                                                | Its grant is live and the person is admitted. Admission reuses `vouched` (`experiments/routes.ts:455`, 30 s) |
| Launch token (`chopin_mcp2_…`, `aud = ORIGIN/mcp`) | A launch caller (`launchCaller`, as today)                                                                       | Its launch is live, as today                                                                                 |
| Launch token v1 (`chopin_mcp_…`)                   | A launch caller, until phase 7                                                                                   | Its launch is live                                                                                           |
| GitHub token                                       | Nobody, once phase 7 retires it. Until then it is accepted behind `GITHUB_BEARER=allow` and logged as deprecated | n/a                                                                                                          |

**Repository permissions for a person caller.**

- **Where they come from:** the person's durable login when one is live, otherwise the App's view of the repository. With the App, `/mcp` needs the App installed on the repository (decision [D3](#decisions)).
- **Bound to IDs:** checks and claims use the repository ID and user ID, never names. A name is resolved from its ID at check time, so a renamed account or repository never matches another. The one exception is phase W's `GITHUB_APP_WORKFLOW_REPOSITORIES`, which is keyed by name (see [The git proxy](#the-git-proxy)).

### A launch outlives a browser sign-out

This is decision [D9](#decisions), shipped in phase 1.

**Today:** signing out of the browser (`POST /auth/logout` → `Sessions.revoke` → `sessionRevoked`, `main.ts:4061-4073`) calls `MachinePlanners.signInEnded`.

- **Planners:** that ends a pool Planner held through a login delegated from that sign-in, even in the middle of a turn. The test `harness/remote/machine-link.test.ts:266` ("ends when its requester signs out of the browser") pins this.
- **Builds and investigations** already survive a sign-out. Only GitHub refusing the person's authorization, or Chopin no longer admitting them, ends what was minted on their word (`main.ts:4064-4065`).

**After:** work runs the way it does in Devin. Devin documents what ends a person's access and how a session sleeps, but says nothing about a browser sign-out:

- **Work outlives the client, and sleeps when idle.** A Devin session runs on Devin's machine, which "goes to sleep when the session is idle" and wakes when used ([Devin browser previews, sleeping sessions](https://docs.devin.ai/work-with-devin/browser-previews)). Chopin's pool runner follows Devin here: it releases after its idle time (with `SNAPSHOT_IMAGES` on, 5 minutes on Linux and 30 on Windows; 30 minutes without it) counted from the end of the last turn, and "no timer cuts work under way" ([runner lifecycle](chopin-cli.md)).
- **What ends access, at once:**
  - SCIM deprovisioning: "deprovisioned users lose enterprise membership immediately" ([Devin SCIM](https://docs.devin.ai/enterprise/security-access/scim)).
  - Leaving the account: a personal API key is "revoked automatically if you leave the account" ([Devin API authentication](https://docs.devin.ai/api-reference/authentication)).
  - Unlinking GitHub: "Devin revokes the OAuth token with GitHub when you unlink" ([Devin GitHub integration](https://docs.devin.ai/integrations/gh#user-linking)).
- **Where Devin is silent (the sign-out itself), the same rule holds elsewhere:**
  - A Codex Cloud task "can keep working while your computer is asleep" ([Codex Cloud](https://learn.chatgpt.com/docs/cloud)).
  - You "can disconnect and reconnect to an active codespace without affecting its running processes", and an idle codespace times out ([codespace lifecycle](https://docs.github.com/en/codespaces/about-codespaces/understanding-the-codespace-lifecycle)).

So a pool launch's document-scoped credential rests on the person's **login**, which is Chopin's server-held GitHub authorization for them. It no longer rests on a **browser session**, the cookie that reaches a login.

**A held login is bounded by the work that was running.** At a browser sign-out, the login is kept ("held"), without a cookie, only for the work running at that moment: a turn, build or investigation in progress.

- **No new turns.** A held login admits no new turn, whoever asks.
- **A teammate's message** moves the Planner to that teammate after the running work ends, as an idle Planner moves today ([Idle Planners and saved turns](agent-connection.md#idle-planners-and-saved-turns)). So teammates' turns can't extend a held login.
- **When the work ends,** the held login is deleted after the work and its save end. The Planner then follows the idle rule as any Planner does: its runner releases after its idle time (5 minutes on Linux and 30 on Windows with `SNAPSHOT_IMAGES` on; 30 minutes without it), and the next message moves it, as a signed-in person's Planner.
- **A build the running turn asks for** is a new launch, so a held login refuses it with "sign in again at APP_ORIGIN to start new work".

| Event                                                                                              | Planner, build or investigation                                                                                                                                                                                                                  | Running turn            |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------- |
| Browser sign-out (one session)                                                                     | The work running at that moment finishes on the held login, and the login is deleted when that work and its save end; the Planner then follows the idle rule. A build that work asks for is refused. Grants approved in that session are revoked | Finishes                |
| **Sign out everywhere** (the person in settings, or an operator for a person: `signOutEverywhere`) | Ends at once: every login of the person, held or not, and every launch and grant resting on them                                                                                                                                                 | Cancelled               |
| GitHub revokes the person's authorization                                                          | Ends once Chopin learns of it: at once from the `github_app_authorization` webhook, or at the person's next token refresh (at most eight hours). Learning runs the existing `ended.because = "refused"` path (`userEnded`)                       | Cancelled               |
| The person loses write access to the repository, or is no longer admitted                          | Ends at the next check: every turn, every token use (`vouched`, 30 s), and the link's 5-minute recheck                                                                                                                                           | Cancelled at that check |
| Machine revoked or spent; Planner reset, moved or archived                                         | Ends at once (unchanged)                                                                                                                                                                                                                         | Cancelled               |

Chopin learns of a repository-access change only by asking GitHub, so "at once" there means "at the next check, at most 30 seconds for any token use".

New work after a sign-out, such as a new Planner or a new turn asked for by that person, needs them signed in again, as starting a new Devin session does.

**The change.**

- **A sign-out is one write.** `Sessions.revoke` ends the cookie and, in the same transaction, does three things:
  - it revokes the grants that session approved;
  - it keeps the login as held, if work is running on it;
  - otherwise it deletes the login.

  Done as two writes, a deploy between them restores a cookie-less login that nothing rests on.
- **Resting on a login is a conditional write.** A launch that starts records "rests on login _l_" only if _l_ still has its cookie, in the same transaction; otherwise the start is refused as signed out. A held login takes no new launch. Without that, a start racing a sign-out records itself on a login the sign-out has just deleted, and that launch can never renew.
- **Restoring after a deploy deletes** any cookie-less login with no running work, as a second guard.
- **A rest names its turn.** Each rest records the agent session, the turn it was written for, and the AI launch the session held as the turn started. A held login serves only that launch, or the one the session renewed it to, and only while that very turn runs or its files are unsaved. The session's next turn, on any login, lets go of the earlier turn's rests in its own write.
- **Sign out everywhere is durable.** Its write deletes every login of the person, ends their grants, and keeps the sign-out pending, which refuses every launch of theirs. Once their logins are out of storage and of the server process, and what ran on their word has been told, it is finished as of then, so a launch whose sign-in check still passed while the write was under way is covered too. One a stopped writer left pending is finished by the next writer's sweep. Each launch also keeps the person's sign-out generation, read with its start before its last sign-in check, and is refused once that has grown, so no clock decides it. PostgreSQL grows the generation at every write of the person's sign-out, whichever release makes it. A build that MCP's `build_plan` or an orchestrated plan starts reads both as the call begins, before its caller's grant or launch is read again; a kept build is recorded only in a write that reads the person's sign-out everywhere itself. Every launch of theirs that started at or before that time is refused from then on: builds by when they were asked for, investigations by when their latest attempt's Run was asked for, Planner credentials and AI launches by when they were handed out (a Planner credential by when its requester's sign-in was found), and every token exchanged for them through those checks. A restart or a new sign-in changes none of this; work started after a new sign-in runs.
- **`MachinePlanners`** counts a held login as the requester's login, for the running work only.
- **`signInEnded`** is called only for sign-out everywhere and for refusals.
- **Delegated logins** (`Sessions.delegate`) keep reading their GitHub token through their source, which now resolves held logins too.

**The tests:**

- `machine-link.test.ts:266` becomes "outlives its requester's browser sign-out, finishing the turn it is running".
- New tests:
  - "ends at once when its requester signs out everywhere";
  - "ends once Chopin learns that GitHub refused its requester's authorization, by webhook or at the next refresh";
  - "a held login admits no new turn, and a teammate's message moves the Planner to the teammate";
  - "a held login is deleted when the work it was kept for, and its save, end";
  - "a build the running turn asks for on a held login is refused with 'sign in again at APP_ORIGIN to start new work'";
  - "a start that races a sign-out is refused, or rests on a login that still has its cookie, never on a deleted one";
  - "a deploy between a sign-out and its end keeps no cookie-less login without running work";
  - "a sign-out revokes the grants that session approved, and only those".

**Why both writes are needed.** With these two writes, these [rules](#rules) hold: _Revocation_, _A sign-out is not a revocation_, _Held logins are bounded_, _A deploy changes no decision_ and _Work keeps its tokens across a deploy_. Each simpler design breaks one of them:

- **Today's `signInEnded`:** _A sign-out is not a revocation_ breaks.
- **Held logins kept only in memory:** _Work keeps its tokens across a deploy_ breaks, which is the outage again.
- **A held login never deleted:** _Held logins are bounded_ breaks.
- **A start racing a sign-out, or a sign-out in two writes:** _Work keeps its tokens across a deploy_ and _Held logins are bounded_ break.

The same rule also gives:

- **Teammates' turns (_No turn extends a held login_):** a held login admits no new turn and takes no new launch, including a build its running turn asks for.
- **Grants (_Grants end, with and without the webhook_):** a refusal that GitHub makes and Chopin learns later ends them, with and without the webhook.
- **Work keeps its tokens across a deploy:** it holds under the held-login rule, provided every renewal that can succeed does happen.

**Deploys under the current rule.** That rule holds a login only while the work running at sign-out runs. With the held state and the work resting on each held login stored durably, as this design does, these hold across a deploy:

- a launch's end, a sign-out everywhere and a refusal ending its tokens (_Revocation_, and for launches the second point of _A sign-out is not a revocation_). These follow from how acceptance is decided, which a deploy leaves unchanged (_A deploy changes no decision_);
- a sign-out ending no running work (the first point of _A sign-out is not a revocation_);
- _A deploy changes no decision_ and _Work keeps its tokens across a deploy_.

Keeping the held state only in memory would break this: a deploy then loses a held login while its turn runs, and that turn's token renewal goes from allowed to refused. That breaks _A deploy changes no decision_, and it is the outage again.

### Launch tokens

Each launch token is an OAuth access token minted by token exchange ([RFC 8693](https://datatracker.ietf.org/doc/html/rfc8693)) at `/oauth/token`.

| Parameter                             | Value                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `subject_token`, `subject_token_type` | The launch's own credential: its Planner credential (`urn:chopin:params:oauth:token-type:planner-credential`) or its run credential (`urn:chopin:params:oauth:token-type:run-credential`); for `ORIGIN/api/v1/ai`, the AI launch's own credential (`urn:chopin:params:oauth:token-type:ai-launch-credential`), which names the AI launch the relay serves |
| `actor_token`, `actor_token_type`     | The machine token (`urn:chopin:params:oauth:token-type:machine-token`). **Required:** it is the client authentication RFC 8693 §2.1 says the endpoint should have                                                                                                                                                                                         |
| `resource`                            | One of `ORIGIN/mcp`, `ORIGIN/git` or `ORIGIN/api/v1/ai`. An unknown one is `invalid_target`                                                                                                                                                                                                                                                               |
| Answer                                | `access_token`, `issued_token_type` (`urn:ietf:params:oauth:token-type:access_token`), `token_type: "Bearer"`, `expires_in`                                                                                                                                                                                                                               |

This generalizes `mintMcpToken`, which already does exactly this for one resource. `POST /api/connector/mcp-token` stays as an alias until old connectors are gone.

**Claims.** Each token is signed with Ed25519, so a restart verifies it without storage. Each audience and version has its own key pair, named by a key ID, rather than today's single HMAC key (`chopin:mcp-token:v1`). The private keys stay with the token endpoint, in the key vault where there is one; everything that only verifies tokens, such as the git proxy and the signer, holds the public keys alone, so it can't forge a token (decision [D13](#decisions)).

| Claim         | Value                                                                                                                                                                                           |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kid`         | The key ID, so keys rotate: a new key signs, and the previous one verifies until its tokens expire                                                                                              |
| `aud`         | Exactly one resource. A token is never multi-audience, as in `workers-oauth-provider`'s resources model                                                                                         |
| `sub`         | The user ID of the person the launch acts for: the requester of a Planner or the starter of a run                                                                                               |
| `act.sub`     | The machine ID, plus the hash of the machine token it was minted with (an existing binding)                                                                                                     |
| `launch`      | Planner credential digest or run ID                                                                                                                                                             |
| `doc`, `repo` | The launch's document(s), and the repository's ID                                                                                                                                               |
| `scope`       | For a Planner: `documents:read documents:write`, plus `work:start`, which is honoured only within a live turn (decided at use time). For a run: `documents:read` plus the run's lifecycle tools |
| `exp`         | At most 1 hour, and never later than the subject credential's own validity                                                                                                                      |

**Key separation.** Each audience's token also has its own prefix: `chopin_mcp2_`, `chopin_git_` and `chopin_ai2_`. With separate key pairs, a token for one audience never verifies as another's, and never as a v1 `/mcp` token.

**Renewal** stays as it is today: 10 minutes before expiry, with a refused renewal retried after 5 minutes (`connector/src/mcp-token.ts`).

**Revocation** works on every use, as now. Each use rechecks that:

- the launch is live;
- the machine is neither revoked nor spent;
- the machine token is unchanged;
- the document is not archived;
- the person is still admitted.

Ending a launch or a machine therefore refuses its next request; removing a person takes effect within `VOUCHED_MS` (30 s). The token itself is never stored, so there is nothing to purge.

**Where tokens live.** The connector holds launch tokens in memory, as it holds the AI launch secret today. Its loopback relay (`connector/src/ai-relay.ts`) becomes a **launch relay** that adds the right token to requests under a launch's random path:

- `…/ai/…` (exists);
- `…/git/…`;
- `…/mcp`;
- `…/bridge`, for the run's lifecycle tools, so `CHOPIN_BRIDGE_TOKEN` leaves the sandbox.

The sandbox holds only the relay URL and stand-ins, which reach nothing outside the VM. That is the AI relay's guarantee, applied to every resource. Devin's machine reaches connected repositories through Devin's git proxy, and a security profile can take the GitHub CLI token off the machine ([Devin security profiles](https://docs.devin.ai/product-guides/security-profiles)). Chopin takes both as the only mode. The repository database login is the stated exception (D6).

### The git proxy

`ORIGIN/git/OWNER/REPO` speaks git's smart HTTP protocol and accepts only tokens with `aud = ORIGIN/git` whose `repo` names this repository's ID.

**URLs.**

- **Suffixes.** The proxy accepts the repository path with the suffix `""`, `".git"` or `"/"`, and refuses any other clearly ("unknown repository path").
- **The rewrite on the VM** is `url.RELAY/git/OWNER/REPO.insteadOf = https://github.com/OWNER/REPO`, without `.git`. git rewrites by prefix ("any URL that starts with this value will be rewritten", [git-config](https://git-scm.com/docs/git-config)), so:
  - `…/REPO.git` and `…/REPO` both map;
  - a neighbouring repository such as `REPO-tools` is caught by the same prefix. The relay knows its launch's repository: for any path that isn't exactly that repository with `""`, `.git` or `/`, it answers the first request with a redirect to `https://github.com/PATH_ON_GITHUB`. git follows a redirect on its first request by default (`http.followRedirects`, default `initial`), so a sibling repository is fetched from GitHub as today, with no credentials. The proxy itself never serves another path as this repository.
- **Git LFS:** batch _downloads_ (`POST …/info/lfs/objects/batch` with `"operation": "download"`) pass through read-only. LFS uploads are refused ([LFS batch API](https://github.com/git-lfs/git-lfs/blob/main/docs/api/batch.md)).

**Which checks still run.** Before any token is used for a launch, `launchGitHubToken` keeps every check it makes today:

- the requester is admitted and can push;
- the App can push;
- the run or Planner is live on the machine;
- `machineMay` allows it.

What changes is where the token goes. The signer mints it per installation, repository and permission set, and the server caches it until 5 minutes before it expires, instead of handing it to the machine. A person's end is enforced at `acceptToken`, not by revoking a shared token (see [Rate limits](#rate-limits)).

**Fetch (`fetchRepository`).** `info/refs?service=git-upload-pack` and `git-upload-pack` are streamed to `https://github.com/OWNER/REPO.git` with a read-only App installation token. `Git-Protocol: version=2` is forwarded, so partial clone and ref filtering work. Request and response bodies stream without buffering.

**Push (`pushBranches`).** The proxy reads `git-receive-pack`'s pkt-line command list (`OLD NEW REF` per line) and decides each command by the [ref policy](#the-ref-policy). It never forwards the client's pack straight to a branch:

1. **Stage.** It pushes the pack to GitHub under a non-branch ref, `refs/chopin/staging/LAUNCH_ID/N`. That ref runs no workflow.
2. **Check workflows.** For each command, it compares the tree object ID of `.github/workflows` at `new` with a few accepted trees. It reads them through the Git trees API, which is exact and has no cap. A command whose tree matches none is refused unless the repository's workflow edits were allowed. The accepted trees are:
   - the default branch's tip;
   - the launch's **base branch**, if it is the default branch or a branch GitHub reports as protected. The base is the branch Chopin recorded when the launch started (the build's or the Planner's base), never a value the client sends, and always resolved as `refs/heads/NAME`. A client can't make a fork pull request's head (`refs/pull/N/head`) or a person's unprotected branch count. Nor can it re-push a tree that a lower-privileged actor, such as Dependabot, pushed with lesser secrets, so that it runs with the App's;
   - the ref's own current tip, but only for a ref the document owns or one in its `prBranches`, whose tip is the document's own commit or a person's.

   This keeps legitimate work on a long-lived release branch, which is normally protected and whose workflows differ from the default branch's.
3. **Forward.** It sends the client's own commands to GitHub as a push with no pack, so GitHub's compare-and-swap on `old` still applies. A `prBranches` fast-forward goes as the `force: false` PATCH instead.
4. **Clean up.** It deletes the staging ref, reads GitHub's report-status, and answers the client for the refs the client named.

- **The write token has no `workflows`** unless the repository's workflow edits were allowed. Phase W does this for every launch token, on the VM too. Without it, GitHub refuses a push that brings a new commit changing `.github/workflows/`. Its docs put it as "if your app specifically needs to access or edit Actions files in the `.github/workflows` directory, request the 'Workflows' repository permission" ([choosing permissions](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app)).
- **Workflow commits GitHub already has.** GitHub's check covers only commits new to it. We probed it on a throwaway repository with a GitHub App installation token that lacks `workflows` (GitHub Actions' own token):
  - pushing a new commit that adds a workflow was refused ("refusing to allow a GitHub App to create or update workflow … without `workflows` permission");
  - creating a branch at an existing commit that adds a workflow was accepted;
  - fast-forwarding a branch to such a commit was accepted;
  - a new commit stacked on such a commit, pushed as a new branch, was accepted, since it changes no workflow file relative to its parent.

  So a launch could point a branch at, or build on top of, a workflow commit the repository already holds, such as another branch's or a fork pull request's head. That commit's workflows would then run on the push, with the repository's secrets.
  - **How the proxy closes it:** it stages every push and compares the `.github/workflows` tree at `new` before any branch moves (above). That one check covers new commits, existing commits and commits stacked on them alike.
  - **Why not GitHub's compare API:** it lists "up to 300 changed files for the entire comparison", so a workflow change can hide behind 300 other files.
  - **Staging was probed too:**
    - a push to `refs/chopin/staging/*` was accepted from the same token;
    - a new workflow commit pushed there was refused, as anywhere else;
    - a commit carrying an `on: push` workflow, pushed there with a person's token, started no workflow run, while the same commit pushed to a branch did.

  Until phase 3, this is a [remaining risk](#remaining-risks).
- **Allowing workflow edits.** Flows that legitimately edit `.github/workflows`, such as an agent wiring up CI, need the repository's admin to opt in.
  - **How, today:** Chopin has no per-repository settings surface yet, so whoever runs Chopin lists the repository in `GITHUB_APP_WORKFLOW_REPOSITORIES`, at the repository admin's request ([#1262](https://github.com/githubnext/chopin/pull/1262)). The list starts empty, and a repository is added only when its owner asks. A per-repository setting, editable by the repository's admins, can replace that list later.
  - **Keyed by name.** Unlike the rest of this design, which binds to IDs, this list names repositories. A listed repository that is renamed loses workflow edits, which is safe. A new repository that takes a listed name gains them, so an entry is removed when its repository is renamed, transferred or deleted. Keying it by repository ID needs that ID bound when the entry is added, which is the per-repository setting's job.
  - **The refusal says how.** A build of a repository that isn't listed is told before it starts to leave those files unchanged, and to block a task that needs a change with these words: "Workflow edits are off for `OWNER/REPO`, so Chopin's builds can't change files under .github/workflows. To allow them, a repository admin asks whoever runs this Chopin to add `OWNER/REPO` to GITHUB_APP_WORKFLOW_REPOSITORIES." From phase 3, the proxy also prints that line (`remote:`) when GitHub refuses such a push.
  - **Where edits are allowed,** the token includes `workflows: write`, and the [residual risk](#remaining-risks) applies (decision [D4](#decisions)).
- **Identity.** Commits are already made as the App's bot and credit the person (`Co-authored-by`, "Requested by"; see [Pull request attribution](github-app-identity.md#pull-request-attribution)). The proxy changes nothing there: the server applies the App's identity, and the token that carries it never leaves the server.
- **On the VM.** Git's environment (`gitCredentials`, `connector/src/github-token.ts:473`) gains the `insteadOf` rules from [The git proxy](#the-git-proxy), for the HTTPS form and the SSH forms that `githubUrlRules` already maps. Remotes, `gh pr checkout` URLs and the plugin's plan-source push keep naming GitHub. The credential helper for `github.com` is removed, and the relay adds the git token.
- **Clients that bring their own git configuration.** A git client on the VM that replaces the launch's git configuration bypasses the relay: for example one with its own `GIT_CONFIG_COUNT`, `GIT_CONFIG_GLOBAL=/dev/null`, or `protocol.http.allow=never` (the relay is plain HTTP on the VM's loopback). Phase 4 therefore narrows the machine's token only for launches whose clients declare that they use the relay; see [Rollout](#rollout).

#### The ref policy

The policy is decided from the command list, plus two records Chopin keeps. Each record is keyed by repository ID and ref.

- **`owned(doc, ref)`** is the commit this document last pushed to `ref`.
  - It is recorded only when GitHub's report-status says `ok` for that ref, and removed when the document deletes the ref.
  - A creation the proxy sees succeed ends every other document's record of that ref. A recreation at the same commit, which is common when branches start at the same base, therefore never leaves an older owner able to delete or rewind the new branch.
  - A push whose outcome is unknown (its answer was lost) records nothing, whatever the command. The document's next push to that ref is refused as "not this document's branch", and it pushes under a new branch name. Re-reading the ref can't tell whose push set it: a person, or another document whose answer was also lost, may have put the same commit there.
- **`prBranches(doc)`** is the head branches of pull requests that `open_pull_request` opened for the document, plus pull requests whose head the document owns. A creation of a ref takes it out of every other document's `prBranches`, and a document's own delete takes it out of its own. `report_pr` no longer feeds it: today it checks only that the URL is in the run's repository (`tasks/lifecycle.ts:152-155`, `:359`), so it could name anyone's pull request.

| Command                                                          | Forwarded when                                                                                                                                                                                                                                                                                                                                                                  | Otherwise                                    |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| Anything outside `refs/heads/` (tags, notes, `refs/pull/…`)      | Never                                                                                                                                                                                                                                                                                                                                                                           | `ng REF refused: not a branch`               |
| The default branch, or a branch GitHub reports as protected      | Never                                                                                                                                                                                                                                                                                                                                                                           | `ng REF refused: protected`                  |
| Create (`old = 0`)                                               | Always. GitHub refuses it if the branch exists, and then nothing is recorded                                                                                                                                                                                                                                                                                                    |                                              |
| Update or delete with `old = owned(doc, ref)` (compare-and-swap) | Always: nobody else has moved the ref since this document's last push, so a rewind or delete loses nobody's work                                                                                                                                                                                                                                                                |                                              |
| Update of `ref ∈ prBranches(doc)` with `old ≠ owned(doc, ref)`   | Only as a fast-forward. After staging, the proxy calls `PATCH /repos/{o}/{r}/git/refs/heads/REF` with the client's `new` and `force: false`. That call "will make sure you're not overwriting work" ([Git references API](https://docs.github.com/en/rest/git/refs)). A fast-forward made this way records no ownership, so the branch stays fast-forward-only for the document | `ng REF non-fast-forward`                    |
| Any other update or delete                                       | Never                                                                                                                                                                                                                                                                                                                                                                           | `ng REF refused: not this document's branch` |

Why the policy is built this way:

- **Fast-forwards can't be seen in the command list.** Whether a push fast-forwards depends on the pack that follows the list ([gitprotocol-pack](https://git-scm.com/docs/gitprotocol-pack)), and GitHub doesn't refuse a non-fast-forward without branch protection. So the proxy decides from compare-and-swap ownership, which the list alone carries, and leaves fast-forward checks on other branches to GitHub's `force: false`.
- **Staging refs.** `refs/chopin/` is outside `refs/heads/`, so a client can't push there: the first row refuses it. The `PATCH` always moves the client's ref to the client's own `new`.
  - **Swept.** A staging ref lives for one push, and the proxy deletes it at the end. A sweep deletes any left behind by a crash: those older than 10 minutes, and all of them when the proxy starts.
  - **Still visible while it lives.** GitHub Actions starts no run for it (probed), but the ref is advertised to `git ls-remote` and to mirror fetches (`+refs/*:refs/*`). A `push` webhook may still reach integrations outside Actions; most CI systems build only branches and tags, but Chopin can't check every integration. This is stated as a [remaining risk](#remaining-risks), and the namespace is documented so an integration can ignore `refs/chopin/`.
- **The cases this covers** (the ref policy in [Rules](#rules)):
  - A document that deletes its branch loses it.
  - A person or another document that recreates or moves the branch makes the document's `old` stale, so the document can't rewind it.
  - A rebuild can still fast-forward a pull request a person pushed to.
  - A branch that another document recreates, even at the same commit, belongs only to that document. A person's recreation at the same commit is invisible to the proxy, so the document keeps its record, but the branch's tip is still the document's own commit: no commit anyone else pushed is dropped.
  - A lost answer gives no document anything: it records nothing.
- **GitHub's own rules still apply on top:** rulesets, branch protection, and the token's missing `workflows`.

### GitHub API access

These are the calls the agents make today, from Chopin's prompts and the plugin's instructions:

- `gh pr create --draft [--reviewer]`, `gh pr edit --body-file`, `gh pr view --json state`;
- `gh pr checkout`, which is git;
- `gh api repos/OWNER/REPO/rules/branches/BASE_BRANCH` and `gh api user`;
- `gh pr checks` and `gh run list/view`.

**Hosted tools (chosen).** These are `/mcp` tools on the launch's repository, acting through `githubAsApp(launch)`:

- `open_pull_request`: draft only; the head is a branch the document owns; reviewers allowed;
- `update_pull_request`: title and body only, and only on the document's own pull requests (`prBranches`). Base and state can't be changed;
- `read_pull_request`: state, mergeability, checks, statuses, workflow runs;
- `read_branch_rules`.

The names and arguments follow [github-mcp-server](https://github.com/github/github-mcp-server)'s `create_pull_request`, `update_pull_request` and `pull_request_read`, so agents already know their shape. The tools are typed, document-scoped and audited, and they keep the bot identity and the "Requested by" line server-side. `gh api user` is no longer needed, because the tool answers with the identity.

This matches Devin:

- **Pull requests:** Devin opens them itself, as Devin or, where an admin sets **Open PRs as: User**, as the linked person ([Devin GitHub integration, user linking](https://docs.devin.ai/integrations/gh#user-linking)).
- **No GitHub CLI token:** under a profile that removes it, sessions keep working through Devin's git integration without direct API calls ([Devin security profiles](https://docs.devin.ai/product-guides/security-profiles)).

Chopin opens pull requests as its App, crediting the person (decision [D10](#decisions)).

**Scoped REST proxy (rejected).** `gh` can point at another host as a GitHub Enterprise Server (`GH_HOST`). But `gh pr create` and `gh pr view` use GraphQL mutations and queries that a proxy would have to parse and allow-list. That is brittle, and every new `gh` release is a new surface.

**Interim (phases 4 and 5).** Before the tools ship, git moves behind the proxy first.

- **The machine's token narrows.** For launches that opt in, the App token the machine still gets drops `contents: write`. It keeps `pull_requests: write` and the CI reads, so `gh` keeps working for pull requests while no token on the VM can push code.
- **What it can still do.** `pull_requests: write` reaches _every_ pull request in the repository: editing, retargeting, closing and reviewing them, and `PUT …/pulls/{n}/update-branch`, which merges the base into any pull request's head branch, other documents' and people's included.
- **Keep the window short.** Phase 5 ships right after phase 4, and the threat model lists this.

### The model relay

The model relay exists and already meets the goal:

- the sandbox holds stand-ins;
- the connector holds the launch secret;
- Chopin's proxy adds the person's key or GitHub token for Copilot;
- it rechecks the launch, the machine, the archive state, the credential revision and the writer lease on every request ([Credential proxy](hosted-agent.md#credential-proxy-and-usage)).

Nothing is missing for Copilot inference without the person's token on the VM. Copilot calls already go to `https://api.githubcopilot.com` from the server with the person's GitHub token.

Three changes remain:

- **Durable logins:** the relay's Copilot calls need the person's durable login after a deploy (see [Prerequisite](#prerequisite-durable-logins)).
- **Held logins:** with phase 1, those calls read a held login after a browser sign-out, so the work that was running finishes on the account that started it.
- **Audience (phase 2, [#1361](https://github.com/githubnext/chopin/pull/1361)):** the launch secret is exchanged for a token with `aud = ORIGIN/api/v1/ai`, so all three resources accept tokens the same way. The wire stays the same: the relay already sends `x-chopin-launch`, which takes either the secret or the exchanged token.

### Hardening the server

After this design the server alone holds everything a stranger would want:

- every person's GitHub user token and six-month refresh token;
- their AI keys;
- the App's private key;
- `SESSION_ENCRYPTION_KEY`;
- cached write installation tokens.

It also parses untrusted git streams from VMs. Phase H separates these so one compromise doesn't reach the rest (decision [D13](#decisions)).

| Measure                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | What it stops                                                                              | Source                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **The App's private key in a key vault, sign-only.** A small signer, the only holder of that permission, mints an installation token only for the repository named in a presented git launch token. The token must verify, and its launch, machine and person must be live, checked through the same internal endpoint the proxy uses. The installation token gets the ref policy's permission set (`contents: write`, `metadata: read`, and `workflows` only where allowed) | Reading the key, which "grants access to every account that the app is installed on"       | GitHub's [best practices for GitHub Apps](https://docs.github.com/en/apps/creating-github-apps/about-creating-github-apps/best-practices-for-creating-a-github-app): "Consider storing your GitHub App's private key in a key vault, such as Azure Key Vault, and making it sign-only" |
| **The git proxy in its own process** (phase 3). It has no access to the session store, `SESSION_ENCRYPTION_KEY`, the App key or any signing key. It verifies git launch tokens with the git audience's public key, and checks that each one's launch and machine are live and its person admitted through an internal endpoint of the main server, reading no database table itself                                                                                          | A parser bug in pkt-line or pack handling reaching people's credentials, or forging tokens | Least privilege: each process holds only what its job needs                                                                                                                                                                                                                            |
| **Per-audience, per-version signing keys with key IDs and rotation**                                                                                                                                                                                                                                                                                                                                                                                                         | A key or token for one audience serving another; rotation without a flag day               | RFC 8693 tokens with one audience each; `workers-oauth-provider`'s one-resource-per-token model                                                                                                                                                                                        |
| **Envelope encryption of stored credentials.** Each record has its own data key, wrapped by a key-vault key; refresh tokens are stored apart from access tokens                                                                                                                                                                                                                                                                                                              | A database dump, or `SESSION_ENCRYPTION_KEY` alone, decrypting every stored credential     | GitHub's best practices: "encrypt the tokens on your back end", and "consider storing refresh tokens in a separate place from active access tokens"                                                                                                                                    |

A self-hosted deployment without a key vault keeps a file key. The signer and the proxy's own process still apply there.

### Linux and Windows

Both platforms already reach host services through `host.chopin.internal:PORT` and give git its configuration through `GIT_CONFIG_COUNT` environment variables, which need Git 2.31 or later. The launch relay is the same Node process on both. On Windows it is reached through the session helper's relay to the allow-list proxy.

What changes on the VM:

- **Linux:** the read-only token folder no longer holds a GitHub token, gh configuration, MCP token or bridge token. It keeps only the repository database login (D6).
- **Windows:** `BASE_DIR\guests\LAUNCH_ID` likewise drops its tokens.

`CHOPIN_GITHUB_TOKEN`, `CHOPIN_PLANNER_TOKEN`, `CHOPIN_MCP_TOKEN_FILE` and `CHOPIN_BRIDGE_TOKEN` leave the launch environment once their phases land.

### Offline and failure modes

| Failure                                                            | Today                                                                  | After                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chopin restarting (zero-downtime deploy)                           | git works directly against GitHub with the App token for up to an hour | git needs Chopin. The outgoing process finishes the git requests it accepted, up to a drain deadline of 5 minutes, while the incoming one takes new ones ([Deploys nobody can see](zero-downtime-deploys.md)). The relay retries a refused fetch once. Agents retry a failed push |
| Chopin down for longer                                             | git works until the App token lapses; MCP and models fail              | git, MCP and models all fail and resume when Chopin returns. Nothing on the VM can act on GitHub meanwhile, by design                                                                                                                                                             |
| GitHub down or rate limiting                                       | git fails at GitHub                                                    | The proxy answers `503` with git-readable text; `Retry-After` is forwarded                                                                                                                                                                                                        |
| Token expired mid-launch                                           | The connector renews ahead                                             | Same; the relay retries once with the renewed token after a `401`                                                                                                                                                                                                                 |
| A person's MCP client loses a refresh answer                       | n/a                                                                    | A retry within 60 s gets the same token; a later one revokes the grant, and the person signs in again (D11)                                                                                                                                                                       |
| Person signs out of the browser                                    | Their Planner ends mid-turn                                            | The work running at that moment finishes; then the idle rule ([above](#a-launch-outlives-a-browser-sign-out))                                                                                                                                                                     |
| Person signs out everywhere, is refused by GitHub, or loses access | Their Planner ends; App tokens are revoked                             | Same; launch tokens stop being accepted within 30 s of Chopin learning                                                                                                                                                                                                            |
| Machine revoked or spent                                           | Tokens revoked                                                         | Same; the machine token's hash in every launch token ends them on the next use                                                                                                                                                                                                    |
| VM partitioned from Chopin                                         | MCP and models fail; git to GitHub may still work                      | Everything fails until the partition heals                                                                                                                                                                                                                                        |

### Performance

Builds clone from GitHub on every run ([Guest launches](github-app-identity.md#guest-launches)), so the proxy carries a full fetch per build. It also costs server egress. Measures, in order:

- **Stream.** No buffering in Chopin; one `fetch` piped to the response.
- **Partial clone.** `--filter=blob:none` for build clones, which GitHub serves, so only the blobs a build checks out cross the proxy.
- **Keep what already persists.** Planner disks (`BASE_DIR/guests/planners/DOCUMENT_ID.disk`) already keep a clone across launches, so a Planner fetches only what is new.
- **Measure in phase 4.** Record P50 and P95 clone and fetch time and bytes for the five largest repositories the pool serves, direct and through the proxy. If the proxy costs more than 20% at P95, pre-clone each repository into the pool image, as Devin's snapshots do, and fetch only the change (decision [D5](#decisions)).

### Rate limits

- **GitHub REST.** The tools spend the same installation's budget that `gh` spends today: 5,000 requests an hour per installation, more on larger organizations ([rate limits for GitHub Apps](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#primary-rate-limit-for-github-app-installations)). One cached installation token per repository and permission set replaces one mint per launch, so token mints fall.
- **Shared tokens aren't revoked per person.** A person's end is enforced at `acceptToken`, which refuses their launches' tokens. Revoking a shared token would cut off other people's pushes, so a cached token is revoked only on key rotation or a suspected compromise.
- **Git.** Git over HTTPS has no primary rate limit but is subject to GitHub's secondary limits.
- **Chopin's own caps per launch:**
  - 4 concurrent git requests;
  - 30 pushes a minute;
  - 50 branches created per launch;
  - pushes up to 2 GiB, GitHub's own push limit.

### Audit

Every mint and every forwarded write logs one line with IDs only, never a secret, alongside the existing `GitHub App token (run build) …` line:

```text
chopin: git push for run RUN_ID on machine MACHINE_ID in octo-org/score, document DOCUMENT_ID, for mona: refs/heads/chopin/x 1a2b3c..4d5e6f accepted
chopin: git push for run RUN_ID on machine MACHINE_ID in octo-org/score, document DOCUMENT_ID, for mona: refs/heads/main refused (protected)
chopin: open_pull_request for planner on machine MACHINE_ID in octo-org/score, document DOCUMENT_ID, for mona: #123 opened
chopin: token for ORIGIN/git (key 2) minted for run RUN_ID on machine MACHINE_ID, expires in 60 min
chopin: login of mona held for 1 running turn after a browser sign-out
chopin: grant GRANT_ID revoked: refresh token reused
```

GitHub's audit log shows the App's bot, and Chopin's lines tie each bot action to a person, a document, a launch and a machine. Grants carry their last-used time, shown in "Connected apps".

### Modules that change

| Module                                                                                                         | Change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server/src/auth/routes.ts`                                                                               | Adds `/oauth/*`, the two well-known routes and sign out everywhere next to `/auth/github*` and `/auth/logout`. Reuses `OAuthAttempts` and the browser session for the identity step, with the 10-minute freshness check                                                                                                                                                                                                                                                                |
| `apps/server/src/auth/session.ts`                                                                              | A sign-out is one write: cookie ended, the session's grants revoked, the login held while work runs on it or deleted. No new session kind otherwise. Grants name a user and read their durable login through `forUser`                                                                                                                                                                                                                                                                 |
| `apps/server/src/main.ts` (`sessionRevoked`), `harness/remote/machine-planners.ts`                             | `signInEnded` only for sign out everywhere and refusals; a held login counts as the requester's login for the running work only                                                                                                                                                                                                                                                                                                                                                        |
| `apps/server/src/auth/admission.ts` and `experiments/routes.ts` (`standing`, `vouched`)                        | `standing` and `vouched` move into `auth/`, so `/mcp`, the git proxy and the connector routes share one admission recheck                                                                                                                                                                                                                                                                                                                                                              |
| `apps/server/src/experiments/mcp-token.ts`                                                                     | Becomes `auth/tokens.ts`: per-audience, per-version Ed25519 key pairs with key IDs, token exchange, and verification with public keys alone                                                                                                                                                                                                                                                                                                                                            |
| `apps/server/src/mcp/routes.ts`, `mcp/hosted.ts`, `mcp.ts`                                                     | Challenge helper, Protected Resource Metadata, `acceptToken`, scope checks per tool with `work:start` decided at use time, the GitHub tools                                                                                                                                                                                                                                                                                                                                            |
| `apps/server/src/experiments/machine-github.ts`, `issued-tokens.ts`                                            | `workflows` only where the repository's workflow edits were allowed (phase W, [#1262](https://github.com/githubnext/chopin/pull/1262)). Ask the signer for installation tokens; cache them on the server for the proxy and tools; stop handing them to machines from phase 5                                                                                                                                                                                                           |
| `apps/server/src/tasks/lifecycle.ts`                                                                           | `report_pr` no longer feeds `prBranches`                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| new `apps/server/src/git-proxy/`                                                                               | Smart HTTP proxy with the ref policy, run as its own process ([The git proxy](git-proxy.md))                                                                                                                                                                                                                                                                                                                                                                                           |
| new signer                                                                                                     | Mints launches' installation tokens with the key-vault key (`apps/server/src/github/app-signer.ts`), by the repository's GitHub ID, within each kind's ceiling. A paired machine's token (`/api/connector/github-token`), the git proxy's tokens (`git`, through `AppInstallationTokens` in `experiments/git-access.ts`) and the hosted pull request tools' tokens (`mcp`) come from it. It checks no launch token: each caller checks the launch, and the person, at that call, first |
| `apps/server/src/storage/*`                                                                                    | Migration: `oauth_clients`, `oauth_grants`, `document_refs` (ownership), a held mark on stored sessions; envelope-encrypted credential columns                                                                                                                                                                                                                                                                                                                                         |
| `apps/web`                                                                                                     | "Connected apps", the new-app notice and "Sign out everywhere" in settings; the consent page; the repository's workflow-edit opt-in                                                                                                                                                                                                                                                                                                                                                    |
| `apps/connector/src/ai-relay.ts`                                                                               | Becomes the launch relay (`ai`, `git`, `mcp`, `bridge`)                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `apps/connector/src/github-token.ts`, `mcp-token.ts`, `planner.ts`, `run.ts`, `implementation.ts`              | Token exchange, `insteadOf` rules, no GitHub token in the launch, prompts that use the tools                                                                                                                                                                                                                                                                                                                                                                                           |
| `docs/local-agent-mcp.md`, `authentication.md`, `github-app-identity.md`, `hosted-agent.md`, `self-hosting.md` | Rewritten for OAuth sign-in, the proxy, the webhook requirement, the key vault, and work that outlives a sign-out                                                                                                                                                                                                                                                                                                                                                                      |

## How comparable products do it

Devin comes first because it is the reference for hosted machines. The others fill in what Devin does not document, and the Copilot cloud agent sets the workflow default (D4), where Devin's would defeat the proxy's ref policy.

| Product                                                     | What its cloud machine holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Scope and lifetime                                                                                                                                                                                                                                                                                                                                                                                                                                                    | What Chopin takes from it                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Devin**                                                   | **GitHub:** an organization-wide GitHub App connection ([Devin GitHub integration](https://docs.devin.ai/integrations/gh)). The machine reaches connected repositories through Devin's git proxy. **`gh` token:** one sits on the machine by default, and a security profile can remove it; sessions then keep working "through Devin's git integration" with no direct API calls. **Git access:** a profile sets it to read-only or full, and can allowlist the network ([Devin security profiles](https://docs.devin.ai/product-guides/security-profiles)) | **Permissions:** the App's organization-level permissions, "not the permissions of the individual user running a session". **Pull requests:** opened as Devin, or as a linked user when an admin chooses **Open PRs as: User**; unlinking revokes the user's token with GitHub. **Lifetime:** a session's machine sleeps when idle and wakes when used. Deprovisioned members lose access immediately ([SCIM](https://docs.devin.ai/enterprise/security-access/scim)) | The git proxy, a machine without a GitHub API token, the App identity crediting the person, work that outlives the browser, and the plugin's bundled MCP server that each member signs in to ([Devin plugin MCP servers](https://docs.devin.ai/product-guides/plugin-mcp-setups)) |
| Codex Cloud                                                 | No GitHub credential reaches the agent. Secrets are available to setup scripts only and "removed before the agent phase starts". Agent internet access is off by default, with a "Common dependencies" allow list when on ([Codex Cloud environments](https://learn.chatgpt.com/docs/environments/cloud-environment), [internet access](https://learn.chatgpt.com/docs/cloud/internet-access))                                                                                                                                                               | The service checks out the repository and opens the pull request from the diff. Tasks keep working while your computer sleeps ([Codex Cloud](https://learn.chatgpt.com/docs/cloud))                                                                                                                                                                                                                                                                                   | Confirms Devin's pattern where Devin is silent: work outlives the client                                                                                                                                                                                                          |
| GitHub Actions `GITHUB_TOKEN`                               | An installation token per job ([automatic token authentication](https://docs.github.com/en/actions/security-for-github-actions/security-guides/automatic-token-authentication))                                                                                                                                                                                                                                                                                                                                                                              | Repository-scoped; `permissions:` per workflow; expires at job end or after 24 h                                                                                                                                                                                                                                                                                                                                                                                      | Today's App token is this model. The proxy goes further, because no token is on the machine                                                                                                                                                                                       |
| GitHub Copilot cloud agent                                  | Runs in Actions behind a firewall ([risks and mitigations](https://docs.github.com/en/copilot/concepts/security-governance-and-network-settings/risks-and-mitigations))                                                                                                                                                                                                                                                                                                                                                                                      | Pushes only to its own branch; branch protection applies. "By default, workflows are not triggered until Copilot cloud agent's code is reviewed and a user with write access to the repository clicks the **Approve and run workflows** button"                                                                                                                                                                                                                       | No workflow edits by default (D4), and a server-enforced branch rule                                                                                                                                                                                                              |
| GitHub Codespaces                                           | A `GITHUB_TOKEN` scoped to the codespace's repository ([managing repository access](https://docs.github.com/en/codespaces/managing-your-codespaces/managing-repository-access-for-your-codespaces))                                                                                                                                                                                                                                                                                                                                                          | Read or write on that repository. It keeps running when you disconnect, until it is stopped or times out ([lifecycle](https://docs.github.com/en/codespaces/about-codespaces/understanding-the-codespace-lifecycle))                                                                                                                                                                                                                                                  | Confirms work outlives the client                                                                                                                                                                                                                                                 |
| Coder                                                       | Workspace git asks the control plane for the person's external-auth token on each operation through `GIT_ASKPASS` ([external auth](https://coder.com/docs/admin/external-auth/), [coder#26883](https://github.com/coder/coder/pull/26883))                                                                                                                                                                                                                                                                                                                   | The person's OAuth token, refreshed by the control plane                                                                                                                                                                                                                                                                                                                                                                                                              | A control-plane-mediated git credential. Coder still hands the token to the workspace; Chopin keeps it on the server                                                                                                                                                              |
| GitHub remote MCP server                                    | OAuth with GitHub as authorization server; Protected Resource Metadata at `/.well-known/oauth-protected-resource/mcp/` ([remote server](https://github.com/github/github-mcp-server/blob/main/docs/remote-server.md), [host integration](https://github.com/github/github-mcp-server/blob/main/docs/host-integration.md))                                                                                                                                                                                                                                    | GitHub OAuth scopes                                                                                                                                                                                                                                                                                                                                                                                                                                                   | The resource string must equal the connected URL ([#804](https://github.com/github/github-mcp-server/issues/804))                                                                                                                                                                 |
| Cloudflare `workers-oauth-provider` and remote MCP template | Its own authorization server, an upstream identity provider, CIMD and DCR, token exchange, tokens stored only as hashes ([README](https://github.com/cloudflare/workers-oauth-provider))                                                                                                                                                                                                                                                                                                                                                                     | One resource per token; rotating refresh tokens                                                                                                                                                                                                                                                                                                                                                                                                                       | The shape of Chopin's authorization server, almost rule for rule                                                                                                                                                                                                                  |
| Sentry, Linear and Notion remote MCP                        | Their own origin as authorization server; `401` with `resource_metadata` (Linear and Notion add `scope=`)                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Their own scopes                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Chopin as its own authorization server                                                                                                                                                                                                                                            |

## Threat model

### A compromised sandbox (an agent running an attacker's code, for example through prompt injection)

| Asset in reach               | Today                                                                                                                                                                                                                                                                                                                                                                                                                                     | After                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub                       | The App token, from anywhere, for up to an hour. It can push any branch (an unprotected default branch included), delete branches, create tags and releases, and open, edit and close pull requests. Until phase W ([#1262](https://github.com/githubnext/chopin/pull/1262)), with `workflows: write` it could also push a workflow that then runs with the repository's secrets and raises its own `GITHUB_TOKEN` through `permissions:` | Nothing usable outside the VM. Through the relay, while the launch lives, it can create branches, update or delete the document's own branches (compare-and-swap), fast-forward the document's pull-request branches, and open or edit the document's pull requests. It can never write the default branch, a protected branch or a tag, and never push a workflow unless the repository's workflow edits were allowed (D4). Existing workflows still run on its pushes: see [Remaining risks](#remaining-risks) |
| GitHub, phases 4–5 only      | n/a                                                                                                                                                                                                                                                                                                                                                                                                                                       | For launches that declared `relay-git`, the narrowed App token: no code push, but `pull_requests: write` on every pull request in the repository (edit, retarget, close, review, `update-branch`)                                                                                                                                                                                                                                                                                                                |
| GitHub, phase 4 as shipped   | n/a                                                                                                                                                                                                                                                                                                                                                                                                                                       | Until phase 3b ([#1729](https://github.com/githubnext/chopin/issues/1729)), the relay's upstream is GitHub. The full App token stays in the connector's memory, never in the launch's environment, files, argv or logs, so the launch can't take it off the VM. Through the relay, while the launch lives, it can push and fetch its own repository as today's token can, since the ref policy comes with phase 3b                                                                                               |
| Chopin's tools               | The MCP token, from anywhere, for the launch's documents while the launch lives                                                                                                                                                                                                                                                                                                                                                           | The same tools only through the relay. A copied stand-in reaches nothing                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| The Planner's link           | `chopin_p_…` from the environment, from anywhere, renewable by nobody but the connector                                                                                                                                                                                                                                                                                                                                                   | For launches declaring `relay-credentials`, the launch relay holds `chopin_p_…` in connector memory, `CHOPIN_PLANNER_TOKEN` leaves the environment, and `CHOPIN_PLANNER_TOKEN_FILE` holds a per-launch JSON stand-in usable only through the relay while live                                                                                                                                                                                                                                                    |
| The run's lifecycle tools    | `CHOPIN_BRIDGE_TOKEN`, from anywhere, while the run lives                                                                                                                                                                                                                                                                                                                                                                                 | The launch relay holds the run credential in connector memory and injects it on `/connector/mcp`; `CHOPIN_BRIDGE_TOKEN` leaves the sandbox environment. `/bridge` authenticates by its 256-bit per-launch path key alone (one factor) because the connector's own bundled bridge binary is the client and the key never sits in a file the agent reads                                                                                                                                                           |
| AI accounts                  | Stand-ins only: nothing outside the VM                                                                                                                                                                                                                                                                                                                                                                                                    | Same                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Repository sessions database | The launch's login reads and writes every Atomic session stored for the **repository**, other documents' included, wherever the database port is reachable                                                                                                                                                                                                                                                                                | Unchanged (D6)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

### A compromised VM (root on the pool machine)

| Asset in reach                     | Today                                                                                                       | After                                                                                      |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Machine token                      | Can ask for credentials for documents placed on this machine only (`machineMay`), until revoked or replaced | Same                                                                                       |
| GitHub                             | Every live launch's App token, as above                                                                     | **None.** No GitHub credential exists on the VM                                            |
| GitHub, phase 4 as shipped         | n/a                                                                                                         | Every live launch's full App token, as today, held in the connector's relay until phase 3b |
| Chopin's tools, git and models     | Every live launch's tokens: document-scoped, ending with the launch                                         | The same, now audience-bound per resource and bound to this machine's token                |
| A person's GitHub or AI credential | None                                                                                                        | None                                                                                       |

### A compromised server process

| Part compromised                                          | Without phase H                                                                                                                                                                   | With phase H                                                                                                                                                                                                                                                                                                                        |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The git proxy (parsing a crafted pack or pkt-line stream) | Runs in the main process, so it reaches everything below                                                                                                                          | Its own process, holding public keys only, so it can't forge a launch token. What it keeps: write access, past its own ref policy, to the repositories of launches whose git tokens reach it during the compromise, while those tokens live (at most an hour). It reaches no session, no AI key, no App key and no other repository |
| The main server                                           | Every person's GitHub user and refresh tokens, AI keys, the App's private key, `SESSION_ENCRYPTION_KEY` (which forges every launch token for every audience), cached write tokens | The App key stays in the key vault, sign-only: the attacker can mint tokens while they hold the process, but can't carry the key away. Stored credentials need the key vault to unwrap, which is logged. Rotating the signing keys by key ID ends every forged token                                                                |
| A database dump                                           | Credentials readable with `SESSION_ENCRYPTION_KEY`                                                                                                                                | Envelope-encrypted: unreadable without the key vault                                                                                                                                                                                                                                                                                |

### A stolen browser cookie (`__Host-chopin_session`)

| What the attacker tries                                      | Today                                  | After                                                                                                                                                                                                                  |
| ------------------------------------------------------------ | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Approve an MCP client of their own                           | n/a                                    | Refused without a GitHub authorization from the last 10 minutes, which needs the victim's GitHub session (D12). A grant that does get approved shows a "new connected app" notice in every other session of the victim |
| Keep a grant after the victim signs out                      | n/a                                    | Grants approved in the signed-out session are revoked with it (D8). Every grant ends 90 days after consent at most                                                                                                     |
| Start a Planner or build that outlives the victim's sign-out | n/a; today a sign-out ends the Planner | Work running at the sign-out finishes and then idles out (D9). Only **sign out everywhere** cuts it at once, and the settings page puts that next to the list of running work                                          |

### Against the new authorization server

| Threat                                                         | Mitigation                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Confused deputy through DCR and a consent cookie               | Consent per person and client ID is stored server-side and checked before any GitHub redirect. Redirect URIs match exactly. `state` is single-use and set only after consent                                                                                                                                                                                                                                                                       |
| A local process impersonating a CIMD client on a loopback port | The consent page shows the redirect host and warns for loopback-only redirects ([localhost redirect URI risks](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices#localhost-redirect-uri-impersonation))                                                                                                                                                                                                   |
| CIMD fetches as SSRF                                           | Fetched only when every address the host resolves to is public, over a connection to one of them (no DNS rebinding), with no redirect followed, at most 5 KiB and 5 seconds                                                                                                                                                                                                                                                                        |
| Stolen refresh token                                           | Rotation with reuse detection and a 60-second grace (D11). When a thief and the client both redeem, a later redemption revokes the grant. The exception is one that lands within 60 s of the other's rotation, which neither can see: about 3% per rotation with one-hour access tokens, falling with each further rotation (_Theft is detected, up to chance_ in [Rules](#rules)). DPoP-bound refresh tokens are useless without the client's key |
| Mix-up across authorization servers                            | `iss` in every authorization response, on success and on error                                                                                                                                                                                                                                                                                                                                                                                     |
| Token passthrough                                              | No incoming token is ever sent upstream. Upstream calls use the App's installation token or the person's server-held login                                                                                                                                                                                                                                                                                                                         |
| DCR spam                                                       | A registration stores nothing (signed client IDs); each process reads at most 32 request bodies at once, each for at most 10 seconds and 16 KiB, and takes at most 600 registrations a minute. Fairness between sources belongs to a trusted ingress, since Chopin reads no forwarded address                                                                                                                                                      |

### Remaining risks

- **Poisoned pipeline (D4).** A launch can't push a new workflow commit, but the repository's existing `on: push` workflows run on the branches it pushes. They may run build scripts the agent changed, with the secrets and the `GITHUB_TOKEN` permissions those workflows have, and a workflow whose token can write `contents` could then write the default branch. Worse, until phase 3's staging check, a launch can point a branch at, or build on top of, a workflow commit the repository already holds, such as a fork pull request's head. GitHub's Workflows check doesn't cover that case, as our probe showed (see [The git proxy](#the-git-proxy)), so that commit's own workflows run with the repository's push-time secrets. Repository owners should:
  - scope secrets to [environments](https://docs.github.com/en/actions/managing-workflow-runs-and-deployments/managing-deployments/managing-environments-for-deployment) with required reviewers, not repository-wide;
  - set the default `GITHUB_TOKEN` to read-only, raising it in a workflow only where needed ([`permissions`](https://docs.github.com/en/actions/writing-workflows/workflow-syntax-for-github-actions));
  - follow GitHub's [security hardening for GitHub Actions](https://docs.github.com/en/actions/security-for-github-actions/security-guides/security-hardening-for-github-actions);
  - add a ruleset on the default branch that closes both of `GITHUB_TOKEN`'s paths, its pushes and its merges. The strongest form restricts updates to bypass actors that exclude GitHub Actions. Requiring an approving review works only with the repository's "Allow GitHub Actions to create and approve pull requests" setting off, and Chopin's own App holds `pull_requests: write` through phase 5. GitHub doesn't document that an App's approval is excluded from the required count, so prefer the restrict route, or require a code owner's review, since code owners are people and teams. A ruleset can't target one actor: it applies to everyone not on its bypass list. Refusing pushes alone isn't enough, because a workflow's token with `contents: write` and `pull-requests: write` can still merge a pull request. This closes the default branch only.
  - for the other branches, optionally add a ruleset on every branch that restricts updates to bypass actors, and not GitHub Actions. The bypass list must hold Chopin's App, the people who work there (by repository role), and every other automation that pushes branches, such as Dependabot and release bots, or the ruleset blocks them too. A triggered workflow then can't write another document's branch either.

  `/chopin doctor` and Chopin's repository warnings check for it. They flag a default `GITHUB_TOKEN` that can write, and any workflow on the default branch that a push to another branch, a `pull_request` or a `pull_request_target` triggers with write permissions or write secrets. The Copilot cloud agent avoids this by not running workflows until a person approves; GitHub offers that only to its own agent.
- **Code that existing workflows run, outside `.github/workflows`.** The staging check compares only the `.github/workflows` tree. Existing workflows also run:
  - build scripts;
  - local composite actions (`.github/actions/**`, or any `uses: ./path`);
  - reusable workflows referenced from outside `.github/workflows`.

  A launch may change any of these, and an existing workflow then runs the change with its own secrets. That is part of the poisoned-pipeline residual above, and the same advice applies.
- **Staging refs seen outside Actions.** For the seconds a staging ref lives, it is visible to `git ls-remote` and mirror fetches, and a `push` webhook may reach integrations outside GitHub Actions. An integration that builds every ref would build the staged commit. Most build only branches and tags, and the namespace (`refs/chopin/`) is documented so others can ignore it.
- **Workflow edits where a repository's edits were allowed (D4).** A pushed workflow raises its own `GITHUB_TOKEN` through `permissions:`, up to what the organization allows, and reads every repository-level secret. Only whoever runs Chopin can allow it today (`GITHUB_APP_WORKFLOW_REPOSITORIES`), at a repository admin's request, and the docs say what it allows.
- **The interim pull-request token (phases 4–5).** It reaches every pull request in the repository, as listed above, until phase 5.
- **Phase 4's relay pushes to GitHub until phase 3b.** Phase 4 ships as a stepping stone: the connector's relay holds the launch's full App token and pushes and fetches the launch's own repository on GitHub with it. A compromised sandbox can't take that token, but a compromised VM still can, and no ref policy or workflow check applies to those pushes yet. Phase 3b ([#1729](https://github.com/githubnext/chopin/issues/1729)) moves the relay's upstream to the git proxy, with no change to the declarations.
- **`github.com` on the sandbox allow list (D7).** A host allow list can't enforce reads only, and `github.com` accepts writes from any token. An agent could still copy data to _an attacker's_ repository with the attacker's own token, as `sandbox-policy.ts` already says. Devin accepts the same exposure: its machines have no network policy unless a security profile sets one.
- **Repository sessions database (D6).** A launch's login reaches every document's Atomic sessions in the repository, wherever the database port is reachable. Fixing it needs per-document roles or row security in `machine-store/repositories.ts`.
- **A kernel escape across concurrent launches of the same document** reaches those launches' relay. This is unchanged ([Linux sandboxes](sessions/linux.md)).

## Rollout

Each phase is a small pull request, or a short series, that ships on its own with the tests in its [test plan](#test-plan). The server keeps accepting what released connectors and plugins send until they update and the minimum protocol moves. Server-only phases need no pool image roll.

| Phase   | What ships                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Where                                  | Old connectors and plugins                                                                     |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------- |
| **W**   | **In [#1262](https://github.com/githubnext/chopin/pull/1262).** No launch token gets `workflows` unless the repository is listed in `GITHUB_APP_WORKFLOW_REPOSITORIES`. Builds of other repositories are told to leave `.github/workflows` unchanged, and how an admin allows edits. This stops workflow commits new to GitHub, not a branch pointed at, or built on top of, one GitHub already has (see [Remaining risks](#remaining-risks))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Server                                 | Unaffected, except that pushes of new workflow commits are refused where edits weren't allowed |
| **0.1** | The RFC 6750 challenge on `/mcp` 401s, in one helper (in flight, with durable logins)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Server                                 | Unaffected                                                                                     |
| **0.2** | **Shipped in [#1285](https://github.com/githubnext/chopin/pull/1285).** Protected Resource Metadata (baseline scopes); `resource_metadata` and `scope` in the challenge. Ships together with 0.3, so the metadata never names an authorization server that doesn't exist yet                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Server                                 | Unaffected                                                                                     |
| **0.3** | **Shipped in [#1285](https://github.com/githubnext/chopin/pull/1285), with the new-app notice and "Connected apps" in [#1308](https://github.com/githubnext/chopin/pull/1308), DPoP-bound refresh tokens in [#1297](https://github.com/githubnext/chopin/pull/1297), and CIMD in [#1304](https://github.com/githubnext/chopin/pull/1304); the webhook requirement follows in its own pull request.** The authorization server: metadata, `/oauth/register` (DCR), CIMD, `/oauth/authorize` with fresh authentication and consent, `/oauth/token` (code; refresh with the 60-second grace; optional DPoP), `/oauth/revoke`; `iss` everywhere; `invalid_target`; lifetimes; the new-app notice; sign-out revoking the session's grants; the webhook requirement; migration; "Connected apps"                                                                                                                                                                  | Server, web                            | Unaffected                                                                                     |
| **0.4** | **Shipped in [#1285](https://github.com/githubnext/chopin/pull/1285).** `acceptToken` at `/mcp`: Chopin person tokens, with scopes checked per tool and `work:start` decided at use time. The GitHub bearer stays behind `GITHUB_BEARER=allow` (default), logged as deprecated. [Connect a coding agent](local-agent-mcp.md) rewritten for OAuth sign-in in Claude Code, Codex CLI, Copilot CLI and Atomic                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Server, docs                           | Unaffected                                                                                     |
| **0.5** | **In [#1281](https://github.com/githubnext/chopin/pull/1281), which accepts v2, and [#1284](https://github.com/githubnext/chopin/pull/1284), which mints it.** Launch MCP tokens v2: `aud`, a key per audience and version, a key ID. v1 is still accepted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Server                                 | Unaffected                                                                                     |
| **1**   | **Launch credentials stop depending on the browser login:** held logins bounded by the running work; sign-out as one write; conditional resting; `signInEnded` only for sign out everywhere and refusals; "Sign out everywhere" in settings and for operators                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Server, web                            | Unaffected: the connector already renews its credentials                                       |
| **H**   | **Server hardening:** the App key in a key vault, sign-only, behind the signer; envelope encryption of stored credentials. The signer lands before phase 3's proxy serves production pushes, and the rest before phase 5                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Server, deployment                     | Unaffected                                                                                     |
| **P**   | **The plugin bundles Chopin's remote MCP** (see [The plugin phase](#the-plugin-phase)). Depends on phase 0 only, and runs in parallel with phases 1–5. The plugin falls back to its old registration on a server whose Protected Resource Metadata or authorization server metadata is missing or invalid, such as a self-hosted Chopin from before 0.2                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Plugin                                 | The old registration stays for old servers                                                     |
| **2**   | **The server side is in [#1361](https://github.com/githubnext/chopin/pull/1361).** Token exchange at `/oauth/token` for `ORIGIN/mcp` and `ORIGIN/api/v1/ai`, with the RFC 8693 token types and a required actor token; `/api/connector/mcp-token` becomes an alias                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Server, then connector (image roll)    | Keep the old routes                                                                            |
| **3**   | The git proxy, in its own process, behind `GIT_PROXY_SECRET`. Its write token has no `workflows` unless the repository's workflow edits were allowed, and it prints how an admin allows them when GitHub refuses such a push. It stages every push under `refs/chopin/staging/`, and checks the `.github/workflows` tree before any branch moves. It carries the ref policy: `document_refs` with compare-and-swap ownership, ended by another document's creation, and nothing recorded after a lost answer; `force: false` fast-forwards; and `prBranches` from the document's own pull requests. It also carries the URL suffix rules, LFS downloads, the audit lines, and Ed25519 git tokens checked with the public key alone                                                                                                                                                                                                                          | Server                                 | Unaffected                                                                                     |
| **4**   | The launch relay serves `/git` with an exchanged `ORIGIN/git` token, `insteadOf` rules, sibling repositories redirected to GitHub, and no `github.com` credential helper. Which hosted services a launch uses is known before it is spawned ([declarations](#declarations-before-spawn)), and a declaring launch never gets a `contents: write` token in its environment or files. The App token drops `contents: write` **only for launches that declare `relay-git`**; the plugin's git adopts the relay in the same phase. Clone timings are measured (D5). **As shipped:** until phase 3b ([#1729](https://github.com/githubnext/chopin/issues/1729)), the relay's upstream is GitHub. Its full App token stays in the connector's memory, never in the launch's environment or files, which protects against a compromised sandbox taking it, but not against a compromised VM, and there's no ref policy until 3b moves the upstream to the git proxy | Connector (image roll), plugin, server | Launches without the declaration keep full App tokens                                          |
| **5**   | `open_pull_request`, `update_pull_request`, `read_pull_request` and `read_branch_rules` on `/mcp`. Chopin's prompts and the plugin's builder instructions use them. **Compatibility both ways, with phase 4's declaration:** the connector withholds the App token only from launches that declare `github-tools`, and gives every other launch the narrowed token, so an older plugin on a newer connector keeps working. It also tells a launch (`CHOPIN_GITHUB_TOOLS=1`) that the tools exist, and a newer plugin keeps `gh` until it sees that, so it keeps working on an older connector. `/api/connector/github-token` refuses connectors at or above this protocol only for launches that declared `github-tools`                                                                                                                                                                                                                                    | Server, connector (image roll), plugin | Old connectors keep the narrowed App token; old plugins keep `gh`                              |
| **6**   | **Shipped in part of [#1729](https://github.com/githubnext/chopin/issues/1729).** The launch relay holds the MCP token, the Planner credential, and the bridge token in connector memory, so declaring sandboxes hold stand-ins only, except the repository database login (D6). `CHOPIN_BRIDGE_TOKEN` leaves every run's environment, and `CHOPIN_PLANNER_TOKEN` leaves the environment for launches declaring `relay-credentials`. **Compatibility:** `CHOPIN_MCP_TOKEN_FILE` and `CHOPIN_PLANNER_TOKEN_FILE` carry JSON stand-ins (`{"url":…,"token":…}`) for launches declaring `relay-credentials` and keep plain tokens for older plugins until the minimum plugin reads stand-ins                                                                                                                                                                                                                                                                    | Connector (image roll), plugin         | Older plugins keep plain token files; every run drops `CHOPIN_BRIDGE_TOKEN`                    |
| **7**   | Retire the old paths. `GITHUB_BEARER=deny` by default, flipped only after 14 days with no GitHub bearer at `/mcp` or `/api/v1/agent` in the deployment's logs; its 401's description says to update the client. v1 MCP tokens are refused. `/api/connector/github-token` is removed once the minimum protocol passes phase 5                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Server                                 | Raised minimum protocol; old plugins told to update                                            |
| **8**   | **Server side in [#1345](https://github.com/githubnext/chopin/pull/1345).** The agent link (`/api/v1/agent`) becomes a second protected resource. The plugin's Planner attach from a person's own session gets a Chopin token from a browser sign-in, or from the device authorization grant ([RFC 8628](https://datatracker.ietf.org/doc/html/rfc8628)) without a browser, instead of a GitHub bearer (D2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Server, plugin                         | The GitHub bearer stays accepted until retired like phase 7                                    |

### Declarations before spawn

Phases 4 and 5 depend on which of Chopin's hosted services a launch uses: `relay-git`, and later `github-tools`. The connector has to know this before it spawns the launch, because a token placed in the launch's environment at spawn can't be taken back.

- **A run's agent:** the declaration comes from the connector's cached probe of the agent's ACP `initialize` answer. `checkAgent` in `connector/src/acp.ts` keeps that answer beside the agent's name and version in `config.json`. The answer gains the services the agent declares, under `_meta`.
- **The Planner command,** which the connector doesn't probe over ACP: the declaration comes from a repeatable connect setting beside `--planner-command` (`--planner-uses relay-git --planner-uses github-tools`, one service per flag). The pool image sets it, because the image pins the plugin's version.

A launch that declares nothing is handled as today. The connector probes an agent again when its binary changes. A stale `relay-git` only breaks pushes, and a stale "nothing" just gives today's token.

The names on the wire:

- **An agent's declaration:** its ACP `initialize` answer carries `_meta: { "chopin/uses": ["relay-git"] }`.
- **The server says it takes declarations:** `GET /api/connector/version` answers `gitRelay: true`. A connector sends a declaration only to a server that says so, since an older server refuses a field it doesn't know. An operator takes the relay out of use with `GIT_RELAY=off`: the answer then has no `gitRelay`, nor anything that rides on the relay (`githubTools`), and each machine's next launch takes the path before the relay, with no new image.
- **A declaring launch's token:** `POST /api/connector/github-token` with `uses: ["relay-git"]` answers a token that reads contents only, with no `workflows`. Its pull requests and CI reads stay, and every check the route makes today still runs. The relay's own token is asked for as today, without `uses`.
- **A git token for phase 3b:** `/oauth/token` exchanges a Planner's or a run's credential for `resource=ORIGIN/git` where the server runs its git proxy.

## Test plan

Each phase's pull request includes at least these tests. They exercise the public routes and tools, not internals.

**W** (in [#1262](https://github.com/githubnext/chopin/pull/1262))

- A token for a repository that isn't listed lacks `workflows`, even where the App has it, for builds, investigations and Planners.
- A listed repository's token has it.
- The words a build reads when edits are off, and none when they're allowed.

**0.1**

- The three challenge shapes: no token (no `error`), an invalid token (`invalid_token`), and insufficient scope (`403`).
- `error_description` is ASCII only and never contains the token.
- An admission refusal is a `403` with no challenge.

**0.2**

- The metadata is served at the path form and at the root.
- `resource` equals the connected URL exactly, with no trailing slash.
- `scopes_supported` is the baseline only.

**0.3**

- **PKCE and redirects:**
  - PKCE S256 is required, and `plain` is refused;
  - redirects match exactly, with any loopback port;
  - `127.0.0.1`, `[::1]` and `localhost` all work, run against each named client;
  - a changed redirect is refused.
- **`iss`, `resource` and `state`:**
  - `iss` is present on success and on error;
  - an unknown `resource` gets `invalid_target`;
  - `resource` at the token endpoint must equal `resource` at authorize;
  - `state` is single-use and set only after consent.
- **Consent:**
  - it is stored per client before any GitHub redirect;
  - it is refused without a GitHub authorization in the last 10 minutes;
  - it is refused when that authorization returns a GitHub user ID other than the session's own.
- **CIMD:**
  - `client_id` must equal the document's URL;
  - the fetch is refused for private ranges, for a redirect to a private address, and for DNS rebinding.
- **Lifetimes and revocation:**
  - the DCR TTL is 90 days and slides on use;
  - grants have a 30-day idle and a 90-day absolute lifetime;
  - revoke ends every token of the grant;
  - a sign-out revokes the grants its session approved, and only those;
  - a webhook revocation ends the person's grants;
  - without the webhook, a grant works only while the person has a login.
- **Refresh:**
  - rotation;
  - a retry within 60 s gets the same token;
  - a retry after 60 s revokes the grant;
  - redeeming an older token revokes the grant;
  - two parallel refreshes within 60 s both succeed;
  - a DPoP-bound refresh fails without its key.

**0.4**

- Each tool refuses a token without its scope, with an `insufficient_scope` challenge naming all of them.
- Step-up with Atomic: the second sign-in gets the challenged scope.
- `work:start` is refused outside a live turn, even with the scope.
- `GITHUB_BEARER=allow` and `deny`.
- No incoming token ever reaches GitHub: a fake GitHub records every `Authorization` header it sees.

**0.5**

- A v2 token for `/git` or `/api/v1/ai` is refused at `/mcp`.
- A v2 token never parses as v1.
- v1 tokens are still accepted.
- A rotated key ID still verifies tokens until they expire.

**1** The tests listed in [A launch outlives a browser sign-out](#a-launch-outlives-a-browser-sign-out).

**H**

- The server's process holds no App key.
- The signer mints only for the repository named in a presented, valid git launch token whose launch, machine and person are live, and refuses any other repository or permission set, and a revoked launch's token.
- The git proxy's process holds no signing key: a launch token it makes up doesn't verify.
- A stored credential can't be decrypted without the key vault.
- The git proxy's process can't open the session store.

**P**

- The bundled entry runs OAuth.
- On a pool machine the extension's override wins, and its `!command` header is re-run after a 401.
- A file-configured self-hosted entry wins over both.
- A server whose Protected Resource Metadata or authorization server metadata is missing or invalid gets the old registration.
- `/chopin doctor`'s new checks.

**2**

- Exchange never widens a token: `exp`, `doc` and `scope` never exceed the subject's.
- The actor token is required.
- A token minted with a stale machine-token hash is refused.
- `subject_token_type`, `actor_token_type` and `issued_token_type` are the right URIs.
- The alias route answers the same as the exchange.

**3**

- Every row of the [ref policy](#the-ref-policy):
  - ownership is recorded only on report-status `ok`;
  - a rewind or delete with a stale `old` is refused;
  - a `prBranches` fast-forward through staging and `force: false` succeeds, a non-fast-forward is refused, and the staging ref is deleted either way;
  - GitHub accepts the staging namespace from the App, and a staged push starts no workflow run;
  - `prBranches` ignores `report_pr` for another document's pull request;
  - the default branch, protected branches and tags are refused;
  - a delete releases ownership, and a recreation by someone else isn't owned.
- Workflows:
  - a push touching `.github/workflows/` is refused without the opt-in, and accepted with it.
- URLs:
  - the suffixes `""`, `.git` and `/` are accepted, and `REPO-tools` is never served as this repository;
  - a client's push to anything outside `refs/heads/`, `refs/chopin/` included, is refused;
  - a recreation at the same commit ends the earlier owner's record and `prBranches` entry;
  - a push whose answer is lost records nothing, and the document's next push to that ref is refused as not its branch;
  - a command whose `new` has a `.github/workflows` tree different from the default branch's tip, the ref's tip and the base branch's is refused unless edits are allowed. That holds whether `new` is a new commit, an existing one, or a new one stacked on an existing workflow commit;
  - a long-lived release branch's own workflows are accepted when it is the launch's recorded base and protected;
  - a base branch that isn't the default branch or protected adds no accepted tree;
  - a base named by the client, or outside `refs/heads/`, is ignored: Chopin's recorded base is used;
  - a ref's own tip counts only for a ref the document owns or one in its `prBranches`;
  - a staging ref older than 10 minutes is swept;
  - a push that GitHub refuses for a workflow file prints the line that says how an admin allows it;
  - LFS downloads pass and LFS uploads are refused.
- Limits and transport:
  - the per-launch caps;
  - a `503` with `Retry-After` when GitHub limits;
  - a large pack streams without buffering, with bounded memory.

**4**

- `insteadOf` for the HTTPS form and the SSH forms, with and without `.git`.
- A sibling repository (`REPO-tools`) is fetched from github.com through the relay's redirect.
- LFS fetches work.
- No `github.com` credential helper is left.
- The narrowed token can't push.
- A launch that doesn't declare `relay-git` keeps a full token.
- A declaring launch, a Planner included, never has a `contents: write` token in its environment or files, from its first instruction.

**5**

- `open_pull_request` refuses a head the document doesn't own.
- `update_pull_request` refuses another document's pull request and changes to base or state.
- The "Requested by" line and the bot identity are set.
- `/api/connector/github-token` is refused at the new protocol.
- The plugin keeps `gh` without `CHOPIN_GITHUB_TOOLS`.
- A launch that doesn't declare `github-tools` on a phase-5 connector still gets the narrowed token.

**6** A scan of every launch's environment and files finds nothing but stand-ins and the repository database login.

**7**

- `deny` by default.
- v1 tokens are refused.
- The minimum-protocol refusal text and the "update" description.

**8**

- The agent link's resource metadata.
- The device grant.
- A GitHub bearer at the agent link, under `allow` and `deny`.

## The plugin phase

The plugin stops registering Chopin's MCP with a GitHub token it picks. Today it chooses `GITHUB_TOKEN`, `gh`'s token or its own device sign-in, checks the account's admission, and calls `registerMcpServer("chopin", …)` with that token in the header. Its `/chopin doctor` then checks those tokens.

Instead, the plugin's package manifest bundles Chopin the way it already bundles a read-only research server:

```json
"atomic": {
	"mcpServers": {
		"chopin": {
			"url": "https://<hosted origin>/mcp",
			"description": "Chopin: shared plan documents whose questions appear in Decisions, and the document's Planner",
			"oauth": { "scope": "documents:read documents:write work:start" },
			"exposure": "direct",
			"toolExposure": {
				"*": "hidden",
				"list_documents": "direct",
				"read_document": "direct",
				"create_document": "direct",
				"update_document": "direct",
				"invoke_planner": "direct",
				"answer_decision": "direct",
				"build_plan": "direct",
				"orchestrate": "direct",
				"set_document_needs": "direct"
			}
		}
	}
}
```

**How sign-in works.** The entry has no `headers` and no `auth`, so Atomic's MCP client runs OAuth for it. Atomic applies OAuth to any HTTP server without an `Authorization` header or `auth.provider`. It signs in with `/mcp login chopin` in a session (the `atomic mcp` subcommands manage only file-configured servers), registers dynamically as `atomic`, and refreshes tokens 30 seconds before they expire ([Atomic: MCP servers, Authentication](https://docs.bastani.ai/mcp-servers#authentication)).

**Why the entry names `work:start`.** `oauth.scope` asks for `work:start` at the first sign-in, because the plugin starts builds and instructs Planners. Without it, the first such call would need a second sign-in through step-up. The server still advertises only the baseline scopes.

**Devin's plugins work this way.** A Devin plugin declares its MCP servers, and with `"tokenScope": "user"` "each member signs in" with OAuth. Devin sends the server URL as the RFC 8707 `resource` by default ([Devin plugin MCP servers](https://docs.devin.ai/product-guides/plugin-mcp-setups)).

The owner asked for four questions to be settled:

**1. What `/mcp` must offer for this flow.**

- **Discovery:** Protected Resource Metadata naming `ORIGIN` as the authorization server, and authorization server metadata.
- **Client registration:** Chopin's own authorization server, not GitHub's (see [Chopin is the authorization server for its own resources](#chopin-is-the-authorization-server-for-its-own-resources)). It offers **both** DCR and CIMD. The 2026-07-28 specification deprecates DCR, but Atomic 0.10.24 and 0.10.31 register dynamically, so Chopin keeps a `registration_endpoint` and also advertises `client_id_metadata_document_supported`. When Atomic adopts CIMD, it moves over without any change on Chopin's side.
- **Not needed:** `oauth.authServerMetadataUrl` is needed only for a deployment whose proxy hides `/.well-known`. `auth.provider` does not apply: Chopin is not an Atomic provider, and package manifests may not use it.

**2. How a hosted Planner on a pool VM authenticates.**

- **No interactive login:** it cannot sign in interactively and must not. On a pool machine the plugin overrides the bundled entry. An extension registration takes precedence over a package's entry of the same name.
- **The override:** it registers `chopin` at the same URL with `headers: { "Authorization": "!<print Bearer and the launch token from CHOPIN_MCP_TOKEN_FILE>" }`. Because a header is set, Atomic does not attempt OAuth. A `!command` header keeps the token out of the environment that the agent's shell inherits, and Atomic re-runs it after a `401`, so the connector's renewals are picked up without registering again (Atomic 0.10.31's "Rotate a header credential").
- **The token:** a server-minted, audience-bound launch token (`aud = ORIGIN/mcp`, the launch's documents only). The plugin never reads a GitHub token on a pool machine. After phase 6 the header carries a stand-in, and the URL is the launch relay's.

**3. How `/chopin doctor` and setup change.**

- **Doctor drops the GitHub-token path:** the checks of `GITHUB_TOKEN`, `gh` and the device sign-in, and the account choice and admission refusal tied to them.
- **Doctor checks instead:**
  - that `ORIGIN/.well-known/oauth-protected-resource/mcp` (the path form) answers, that its `resource` equals the configured URL exactly, and that its authorization server's metadata validates;
  - that Atomic holds a sign-in for `chopin`, and if not, fixes it with `/mcp login chopin`;
  - that an MCP initialize through that connection succeeds;
  - that `CHOPIN_URL`, when set, matches the `chopin` entry's URL, and if not, prints the one-line override below;
  - for a server whose metadata is missing or invalid, that the old registration is in use.
- **Doctor on a pool machine:** it checks only that the launch token file exists and that `/mcp` accepts it.
- **Setup:** "sign in to Chopin" becomes `/mcp login chopin`. The person chooses the GitHub account on Chopin's own sign-in and consent page, which replaces the plugin's account picker for MCP.

**4. The URL for deployments other than the hosted one.** The bundled entry names the hosted origin.

- **A self-hosted Chopin** overrides it by name with a file-configured entry, which takes precedence over package and extension entries:

  ```bash
  atomic mcp add chopin --url https://chopin.example/mcp
  ```

  Atomic keys sign-ins by server name and URL, so switching between deployments never mixes their tokens.
- **The plugin's local mode** (Chopin on loopback) keeps registering `chopin` by extension at the loopback URL.

**What stays on GitHub tokens until phase 8.** Attaching a Planner from a person's own session over `/api/v1/agent`.

## Rules

The following rules cover these events:

- minting a token (by exchange, code or refresh), and using a token at a resource for an operation;
- a launch ending, a machine revoked, a person removed, a grant revoked, a sign-out of one browser session, and a sign-out everywhere for a person;
- GitHub revoking a person's authorization, and Chopin learning of it;
- a turn starting, whoever starts it;
- a push of a ref from `old` to `new`, with GitHub's answer;
- a deploy, which clears memory and keeps storage.

Where a rule lists what would break it, those are the simpler designs it rules out. Every rule is covered by the tests in each phase.

- **No personal credential on a VM.** No message to a machine ever carries a person's GitHub token, refresh token or AI provider secret. From phase 5, none carries an App installation token either.
  - **Nothing on a VM works off it, except two credentials.** From phase 6, every credential a VM holds is a stand-in usable only through its relay. The two exceptions are the machine token and the repository database login (D6).
- **Audience.** A token is accepted at a resource only if its audience (`aud`) is that resource. No token is accepted at two resources.
- **Confinement.** An MCP operation on a document is accepted only if the token covers that document. A git or GitHub tool operation on a repository is accepted only if it is the token's repository, compared by repository ID.
- **Ref policy.** A forwarded command has its ref under `refs/heads/`, not the default branch and not protected, and is one of:
  - a creation;
  - an update or delete whose `old` equals `owned(doc, ref)`;
  - a fast-forward of a branch in `prBranches(doc)`, made through GitHub's `force: false`.
  - **No commit anyone else pushed is dropped.** `owned(doc, ref)` is recorded only on GitHub's `ok` for that ref, never after a lost answer. It is removed by the document's own delete and by any other document's creation of that ref. A rewind or delete is forwarded only when the ref's tip is the document's own last push, so whatever a person or another document pushed on top of it is never dropped.
    - **The cases:** two documents and a person's own commits; deletes, recreations and force-pushes; lost answers on every row, the fast-forward path included.
    - **What it needs:** nothing is recorded after a lost answer, and a creation ends every other document's record of that ref.
    - **What would break it:**
      - allowing a rewind or delete because the document once created the branch;
      - a `PATCH` with `force: true`;
      - re-reading the ref after any lost answer;
      - re-reading only after a lost Create or compare-and-swap.
  - **`prBranches(doc)` grows only from the document's own pull requests:** those `open_pull_request` opened for it, or whose head it owns. Another document's creation of the ref, or the document's own delete, takes it out; the design has both. What would break it: `open_pull_request` on any head, which would let a launch write another document's branch.
  - **No workflow change through a launch** unless the repository's workflow edits were allowed: no workflow commit new to GitHub reaches it, and no existing or stacked workflow commit reaches a branch or runs.
    - **New workflow commits** are covered by a write token without `workflows`: the VM's from phase W, and the proxy's.
    - **Existing commits and commits stacked on them** are covered by the proxy's staging check with the base-branch rule from phase 3. Before phase 3, this case is a remaining risk.
    - **What would break it:**
      - a token with `workflows`;
      - GitHub's commit-level check alone, which accepts a commit stacked on an existing workflow edit;
      - the staging check without the base-branch rule, under which a launch based on a person's unprotected branch runs that person's workflow edit.
  - **End to end, a launch never causes a write to the default branch or to another document's branch.** That includes writes through workflows it triggers. It has two halves.
    - **The default branch.**
      - It holds under the assumption that no workflow triggered by a push to a non-default branch, or by a same-repository pull request, has write permissions or write secrets.
      - It also holds without that assumption when a ruleset on the default branch closes both of `GITHUB_TOKEN`'s paths, its pushes and its merges. Both forms of that ruleset hold, with merges by `GITHUB_TOKEN`, and approvals only by people: restricting updates to bypass actors without GitHub Actions, and requiring an approval with GitHub Actions unable to give one. The approval form assumes Chopin's App can't approve, which is why [Remaining risks](#remaining-risks) prefers the restrict form.
      - What would break it: no ruleset with a workflow that merges; and, without the assumption, a new branch at an older commit whose push workflow writes the default branch.
    - **Another document's branch.**
      - With only the default-branch ruleset it does not hold: a workflow triggered by one document's push sets another document's branch. So this half needs the assumption.
      - With a ruleset on every branch that Chopin's App and people bypass and GitHub Actions doesn't, it holds without the assumption, and _No commit anyone else pushed is dropped_ still holds.
      - See [Remaining risks](#remaining-risks).
- **Revocation.**
  - Once a launch's end or a machine's revocation commits, no use of a token of that launch or machine is accepted.
  - Once a person is removed, no use of a token for that person (`sub`) is accepted more than 30 s later.
  - Once a grant is revoked, none of its tokens is accepted.

  A launch's end, a sign-out everywhere and a refusal hold because of how acceptance is decided, which a deploy leaves unchanged (_A deploy changes no decision_). Non-atomic starts and racing sign-outs would break them.
- **A sign-out is not a revocation.** The first point holds under the current held-login rule and across a deploy. The second, for launches, holds because of how acceptance is decided, which a deploy leaves unchanged (_A deploy changes no decision_).
  - A sign-out of one session alone ends no running work, and a turn running at that moment completes.
  - Once a sign-out everywhere for a person commits, or once Chopin learns that GitHub revoked the person's authorization, no launch or grant resting on that person is live, and none of their tokens is accepted.
- **Held logins are bounded.** A login with no cookie is kept only while work that was running at its sign-out is still running.
  - **No turn extends a held login, whoever starts it** (teammates included), **and no new launch rests on it**, including a build its running turn asks for. A held login is kept only while the work running at sign-out runs, and then it goes.
- **No passthrough.** Every upstream request carries a server-held credential, and no incoming token is ever forwarded.
- **Exchange never widens a token.** A token minted from another token expires no later than it, and covers no document and no scope that the other token doesn't.
- **A legitimate client is never revoked.** This assumes the client never sends a refresh token older than the last answer it received, and applies an answer only to the token it sent. Then:
  - a refresh token is redeemed at most once;
  - the exception is its predecessor, redeemed again within 60 s of the successor's issue while the successor is unused, which returns that same successor;
  - such a client is never revoked when it retries within 60 s, even when it sends two refreshes at once.

  A retry after 60 s revokes the grant. That is the stated cost.

  - **Theft is detected, up to chance.** After a refresh token is stolen, the thief and the client can't each refresh twice without the grant being revoked. The one exception is a refresh that lands within 60 s of the other party's rotation, which neither can see.
    - **The limit, plainly:** a thief who redeems the old refresh token inside that window, right after the client's own refresh, shares the token chain undetected. Without seeing the client's refreshes, it hits that window about 3% of the time per rotation with one-hour access tokens (2 × 60 s / 1 h), and the chance falls by that factor with each further rotation. An open-ended grace fails outright: the thief and the client alternate forever.
    - **What would close it, for a later phase (not this design):**
      - sender-constrained refresh tokens (DPoP, [RFC 9449](https://datatracker.ietf.org/doc/html/rfc9449)) for every client, so a stolen token is useless without the client's key;
      - or a shorter grace, with reuse allowed only from the same client instance, for example one bound to a per-installation key.
- **A deploy changes no decision, beyond the admission cache, under the current held-login rule.** A deploy never turns a refusal into an acceptance. It turns an acceptance into a refusal only inside the 30-second grace that _Revocation_ gives a removed person.
- **Work keeps its tokens across a deploy, provided every renewal that can succeed does happen.** A launch that stays live on a live machine for an admitted person, whose authorization GitHub keeps, keeps obtaining tokens across a deploy, and across sign-outs while the work running at the sign-out runs. After that work, and its save, end, a launch resting on a held login stops renewing (_Held logins are bounded_). The deploy side and the held-login side hold together. This is the outage, stated as a rule.
- **Consent binds the code.** A code is issued only after consent for the exact person, client, redirect, resource and scopes, given within 10 minutes of a GitHub authorization. A code is single-use and PKCE-bound, and the token endpoint's `resource` equals the one at authorize.
- **`work:start` is decided at use time,** from a live turn or the person's admission and paying accounts, never from a token's claim alone.
- **Grants end, with and without the webhook.** A grant ends on revoke, on sign out everywhere, on the sign-out of the session that approved it or any other end of that session but its expiry, at 90 days, and once Chopin has learned of a refusal. It is never used after any of these. Learning of a refusal is a step of its own: the webhook, or the person's next login refresh.
- **Key separation.** A token signed for audience A, or for version 1, never verifies as audience B or version 2. A rotated key ID verifies only until its tokens expire, and nothing that only verifies tokens holds a key that can sign one.

## Decisions

Each decision follows Devin's documented behavior first. Where Devin documents nothing, or where Devin's choice would defeat a guarantee here, it follows the MCP specification, OAuth 2.1, Codex Cloud, Codespaces, the Copilot cloud agent or GitHub Actions, and says so.

| #   | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Taken because                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | **Three scopes:** `documents:read`, `documents:write`, `work:start`. Write implies read, and so does `work:start`. The resource advertises only `documents:read documents:write`, and challenges for `work:start` by step-up. `work:start` is decided at use time                                                                                                                                                                                                                                                                                                                                                                                                                                   | Devin splits its own MCP into read and write: a security profile can make it "read-only" ([Devin security profiles](https://docs.devin.ai/product-guides/security-profiles)). MCP calls `scopes_supported` "the minimal set … for basic functionality", and lists "publishing all possible scopes", "returning entire scope catalog in every challenge" and "treating claimed scopes in token as sufficient" as mistakes ([scope minimization](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices#scope-minimization)). Atomic's step-up was checked in the installed 0.10.24 and in 0.10.31                                                                                                                                                                                                                                  |
| D2  | **The plugin's Planner attach from a person's own session moves to a Chopin-issued token (phase 8).** The plugin gets it with a browser sign-in to Chopin, falling back to the device grant (RFC 8628) without a browser                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Devin's CLI signs in to Devin with `devin auth login` and holds a Devin-issued token, never a GitHub token ([Devin Auth](https://docs.devin.ai/cli/enterprise/devin-auth)). The MCP specification forbids accepting tokens not issued for the resource                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| D3  | **For a person with no durable login, `/mcp` checks repository access through the App, so it needs the App installed on the repository.** Checks and claims use repository and user IDs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Devin acts on a repository only through its GitHub App connection, and "uses the permissions granted at the organization level, not the permissions of the individual user" ([Devin GitHub integration](https://docs.devin.ai/integrations/gh#security-considerations))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| D4  | **No launch token, on the VM or in the proxy, gets `workflows`** unless the repository's workflow edits were allowed. Phase W does it for the VM's token ([#1262](https://github.com/githubnext/chopin/pull/1262)). GitHub then refuses any launch's push that touches `.github/workflows/`. Flows that legitimately edit workflows, such as an agent wiring up CI, need the opt-in, and a refused push says plainly how a repository admin gets it. The residual poisoned-pipeline risk is stated, with advice: environment-scoped secrets, a read-only default `GITHUB_TOKEN`, and a ruleset on the default branch that closes `GITHUB_TOKEN`'s pushes and merges, optionally one on every branch | This follows the Copilot cloud agent: "By default, workflows are not triggered until Copilot cloud agent's code is reviewed and a user with write access to the repository clicks the **Approve and run workflows** button" ([risks and mitigations](https://docs.github.com/en/copilot/concepts/security-governance-and-network-settings/risks-and-mitigations)). Devin's App asks for `workflows` write "to help configure CI/CD" ([Devin GitHub integration](https://docs.devin.ai/integrations/gh)). Chopin doesn't follow Devin here, because a pushed workflow could raise its own `GITHUB_TOKEN` and write the default branch, defeating the proxy's ref policy. Without the permission, GitHub refuses the push ([choosing permissions](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app)) |
| D5  | **Measure in phase 4. If the proxy costs more than 20% at P95, pre-clone each repository into the pool image and fetch only the change through the proxy**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Devin boots every session from a snapshot with "your repositories cloned" ([Devin environment](https://docs.devin.ai/onboard-devin/environment)). Chopin's planned blueprints and snapshots are the same idea                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| D6  | **The repository sessions database login stays in the sandbox, stated as the one exception to "stand-ins only"; per-document isolation is a separate design**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | It is a PostgreSQL login to a Chopin resource, not a GitHub credential. Relaying it means a PostgreSQL-aware proxy, which is its own design. Neither Devin nor the other products document an equivalent, so this is a stated exception rather than a borrowed rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| D7  | **`github.com` stays on the sandbox allow list.** A host allow list can't enforce reads only, so copying data to an attacker's repository with the attacker's own token remains possible, and is stated                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Devin's machines have no network policy unless a security profile sets one, and the git proxy is always allowed ([Devin security profiles](https://docs.devin.ai/product-guides/security-profiles)). Chopin keeps its stricter allow list. Builds fetch git dependencies from GitHub, and no credential worth exfiltrating remains in the sandbox                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| D8  | **A browser sign-out revokes the grants approved in that session. Grants approved in other sessions continue, and are listed and revoked in "Connected apps"**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | A Devin member's own connection to a plugin's MCP server belongs to that member and is managed from Customize → MCPs ([Devin plugin MCP servers](https://docs.devin.ai/product-guides/plugin-mcp-setups)); Devin documents nothing about sign-out. OAuth 2.1 allows an authorization server to "revoke refresh tokens automatically in case of a security event, such as … logout at the authorization server" (draft-17 §4.3.3), which bounds a stolen cookie's grant. GitHub keeps the apps you authorized across sign-outs ([reviewing and revoking authorization](https://docs.github.com/en/apps/using-github-apps/reviewing-and-revoking-authorization-of-github-apps))                                                                                                                                                                                         |
| D9  | **A launch outlives a browser sign-out: the work running at that moment finishes, then the idle rule applies (the runner releases after its idle time: 5 minutes on Linux and 30 on Windows with `SNAPSHOT_IMAGES` on, or 30 minutes without it).** A held login admits no new turn. Sign out everywhere, Chopin learning of a GitHub refusal, or losing access ends the launch (phase 1)                                                                                                                                                                                                                                                                                                           | **What Devin documents:** a session runs on Devin's machine and sleeps when idle ([sleeping sessions](https://docs.devin.ai/work-with-devin/browser-previews)), which Chopin's runner already follows ([runner lifecycle](chopin-cli.md)). Deprovisioned members "lose enterprise membership immediately" ([SCIM](https://docs.devin.ai/enterprise/security-access/scim)). Unlinking GitHub revokes the token ([user linking](https://docs.devin.ai/integrations/gh#user-linking)). **Where Devin is silent (sign-out itself):** a Codex Cloud task "can keep working while your computer is asleep" ([Codex Cloud](https://learn.chatgpt.com/docs/cloud)), and a codespace keeps running when you disconnect, until it times out idle ([lifecycle](https://docs.github.com/en/codespaces/about-codespaces/understanding-the-codespace-lifecycle))                    |
| D10 | **Pull requests are opened as Chopin's App, crediting the person, as today**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | This is Devin's default, **Open PRs as: Devin** ([user linking](https://docs.devin.ai/integrations/gh#user-linking)). Devin's **User** mode could follow later, because the person's token stays on the server and the hosted tools could use it there                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| D11 | **Refresh tokens rotate, with a 60-second grace for a lost answer, a bounded deviation from OAuth 2.1's "the previous refresh token is invalidated". Any later redemption of a predecessor revokes the grant. DPoP binds refresh tokens, not access tokens, for clients that support it**                                                                                                                                                                                                                                                                                                                                                                                                           | OAuth 2.1 requires rotation or sender-constrained refresh tokens for public clients (draft-17 §4.3.1). It names the lost-answer failure of rotation and recommends sender-constraining for it (§4.3.3; [RFC 9449](https://datatracker.ietf.org/doc/html/rfc9449), whose §5 allows binding refresh tokens alone). [RFC 9700 §4.14.2](https://datatracker.ietf.org/doc/html/rfc9700#section-4.14.2) requires reuse detection. MCP requires rotation for public clients. Devin documents nothing on refresh tokens: its CLI's token "does not expire" ([Devin Auth](https://docs.devin.ai/cli/enterprise/devin-auth)), which Chopin doesn't copy                                                                                                                                                                                                                         |
| D12 | **Approving a connected app needs a GitHub authorization from the last 10 minutes that returns the session's own GitHub user ID, not the cookie alone, and shows a "new connected app" notice**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | GitHub asks for authentication again before "authorizing third-party applications", even when you are signed in ([sudo mode](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/sudo-mode)). GitHub's re-authorization of an app already authorized is silent, so this proves a live GitHub session, enough against a stolen Chopin cookie but not against a fully compromised browser. Devin documents nothing on this                                                                                                                                                                                                                                                                                                                                                                                                                   |
| D13 | **Server hardening:** the App key in a key vault, sign-only, behind a signer that mints only for a presented launch token's repository; the git proxy in its own process; per-audience, per-version Ed25519 signing keys with key IDs and rotation, whose verifiers hold public keys only; envelope-encrypted stored credentials                                                                                                                                                                                                                                                                                                                                                                    | GitHub: "Consider storing your GitHub App's private key in a key vault, such as Azure Key Vault, and making it sign-only", and "encrypt the tokens on your back end" ([best practices for GitHub Apps](https://docs.github.com/en/apps/creating-github-apps/about-creating-github-apps/best-practices-for-creating-a-github-app)). Separate keys per audience follow MCP's rule that a server accepts only tokens issued for it; asymmetric keys follow least privilege                                                                                                                                                                                                                                                                                                                                                                                               |
| D14 | **The authorization server requires the App's `github_app_authorization` webhook. Without it, a grant works only while the person has a durable login, which learns of a refusal at its next refresh**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | A grant holds no GitHub token, so it can't see a refusal by itself. Devin learns of a deprovisioning "immediately" through SCIM pushes ([SCIM](https://docs.devin.ai/enterprise/security-access/scim)); the webhook is GitHub's push for the same event ([webhook events](https://docs.github.com/en/webhooks/webhook-events-and-payloads#github_app_authorization))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| D15 | **A grant expires 30 days after its last use, and 90 days after consent in any case**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | OAuth 2.1: refresh tokens "SHOULD expire if the client has been inactive for some time" (draft-17 §4.3.3). GitHub's own user refresh tokens expire after six months whatever their use ([refreshing user access tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens)); Chopin's absolute bound is shorter, because its grants can start paid work                                                                                                                                                                                                                                                                                                                                                                                                                                             |

## References

- **MCP:**
  - [Authorization (2026-07-28)](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization);
  - [Authorization server discovery](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/authorization-server-discovery);
  - [Client registration](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration);
  - [Security best practices](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices): token passthrough, confused deputy, scope minimization.
- **OAuth:**
  - RFC [6750](https://datatracker.ietf.org/doc/html/rfc6750), [7009](https://datatracker.ietf.org/doc/html/rfc7009), [7591](https://datatracker.ietf.org/doc/html/rfc7591), [8252](https://datatracker.ietf.org/doc/html/rfc8252), [8414](https://datatracker.ietf.org/doc/html/rfc8414), [8628](https://datatracker.ietf.org/doc/html/rfc8628), [8693](https://datatracker.ietf.org/doc/html/rfc8693), [8707](https://www.rfc-editor.org/rfc/rfc8707.html), [9207](https://datatracker.ietf.org/doc/html/rfc9207), [9449](https://datatracker.ietf.org/doc/html/rfc9449), [9700](https://datatracker.ietf.org/doc/html/rfc9700) and [9728](https://datatracker.ietf.org/doc/html/rfc9728);
  - OAuth 2.1, [draft-13](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-1-13) and [draft-17](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-1-17) (§4.3.1 and §4.3.3);
  - [Client ID Metadata Documents](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-client-id-metadata-document-00).
- **Further security guidance:** [OWASP MCP Security cheat sheet](https://cheatsheetseries.owasp.org/cheatsheets/MCP_Security_Cheat_Sheet.html); [MCP Azure security guide, MCP07](https://microsoft.github.io/mcp-azure-security-guide/).
- **git and GitHub:**
  - [gitprotocol-pack](https://git-scm.com/docs/gitprotocol-pack);
  - [git-config, `url.<base>.insteadOf`](https://git-scm.com/docs/git-config);
  - [Git LFS batch API](https://github.com/git-lfs/git-lfs/blob/main/docs/api/batch.md);
  - [Git references API](https://docs.github.com/en/rest/git/refs);
  - [choosing permissions for a GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app);
  - [best practices for GitHub Apps](https://docs.github.com/en/apps/creating-github-apps/about-creating-github-apps/best-practices-for-creating-a-github-app);
  - [sudo mode](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/sudo-mode);
  - [workflow syntax, `permissions`](https://docs.github.com/en/actions/writing-workflows/workflow-syntax-for-github-actions);
  - [security hardening for GitHub Actions](https://docs.github.com/en/actions/security-for-github-actions/security-guides/security-hardening-for-github-actions);
  - [environments](https://docs.github.com/en/actions/managing-workflow-runs-and-deployments/managing-deployments/managing-environments-for-deployment).
- **Live metadata (fetched while writing this):**
  - `https://api.githubcopilot.com/.well-known/oauth-protected-resource/mcp/` names `"resource": "https://api.githubcopilot.com/mcp/"` and `"authorization_servers": ["https://github.com/login/oauth"]`;
  - Sentry's names `https://mcp.sentry.dev` as its authorization server;
  - Linear's names `https://mcp.linear.app`, and its 401 adds `scope="read write"`;
  - Notion's 401 points at `https://mcp.notion.com/.well-known/oauth-protected-resource/mcp` with `scope="default"`.
- **Implementations:** [github/github-mcp-server](https://github.com/github/github-mcp-server) (`docs/remote-server.md`, `docs/host-integration.md`); [cloudflare/workers-oauth-provider](https://github.com/cloudflare/workers-oauth-provider) (`docs/authorization-server.md`, `docs/upstream-sign-in.md`, `docs/advanced-configuration.md`; its refresh rotation in `src/oauth-provider.ts` at `d2949f3`).
- **Devin** (the reference):
  - [GitHub integration](https://docs.devin.ai/integrations/gh) (user linking, permissions, security considerations);
  - [security profiles](https://docs.devin.ai/product-guides/security-profiles) (git proxy, git access level, GitHub CLI token, network policy);
  - [plugin MCP servers](https://docs.devin.ai/product-guides/plugin-mcp-setups);
  - [environment](https://docs.devin.ai/onboard-devin/environment);
  - [sleeping sessions](https://docs.devin.ai/work-with-devin/browser-previews);
  - [SCIM](https://docs.devin.ai/enterprise/security-access/scim);
  - [API authentication](https://docs.devin.ai/api-reference/authentication);
  - [Devin Auth](https://docs.devin.ai/cli/enterprise/devin-auth).
- **Other products:**
  - [Codex Cloud](https://learn.chatgpt.com/docs/cloud), [Codex Cloud environments](https://learn.chatgpt.com/docs/environments/cloud-environment) and [agent internet access](https://learn.chatgpt.com/docs/cloud/internet-access);
  - [GitHub Codespaces lifecycle](https://docs.github.com/en/codespaces/about-codespaces/understanding-the-codespace-lifecycle);
  - [Copilot cloud agent risks and mitigations](https://docs.github.com/en/copilot/concepts/security-governance-and-network-settings/risks-and-mitigations);
  - [GitHub Actions automatic token authentication](https://docs.github.com/en/actions/security-for-github-actions/security-guides/automatic-token-authentication).
- **Atomic:** [MCP servers](https://docs.bastani.ai/mcp-servers) (Authentication, Rotate a header credential, Servers from packages and extensions) and [extension API, `registerMcpServer`](https://docs.bastani.ai/extensions/api-reference#atomic-registermcpserver-name-config).
