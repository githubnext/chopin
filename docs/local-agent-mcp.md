# Connect a coding agent over MCP

This guide is for developers who want a coding agent to work with Chopin documents. After it, Claude Code, Codex CLI, GitHub Copilot CLI, or Atomic can read, create, edit, decide, and build Chopin documents through Chopin's HTTP MCP server (`/mcp`). You don't need a local Chopin server. To run Chopin itself, see [Self-hosting](self-hosting.md) instead.

> [!IMPORTANT]
> `/mcp` stays active even when `AGENT=off`. An app you connect can edit documents, answer decisions, and, with your approval, start builds. Connect only apps you trust, and always use HTTPS.

## Set up a client

Each client signs in to Chopin with OAuth, so no token goes in a file or an environment variable. Your MCP endpoint is your Chopin's address followed by `/mcp`, for example `https://chopin.example.com/mcp`.

Set your Chopin's address once in your shell:

```bash
export CHOPIN_URL="https://CHOPIN_HOST"
```

Replace `CHOPIN_HOST` with your Chopin's host name, for example `chopin.example.com`.

Then follow the steps for your client. When a client first connects, Chopin opens in your browser: sign in with GitHub, check what the app asks for, and click **Approve**. The client keeps the sign-in and renews it. If the app names itself by a web address instead of registering, the approval page also shows the site its details came from, such as `vscode.dev`: approve only if that's the app's own site.

### Claude Code

1. Add the server:

   ```bash
   claude mcp add --scope user --transport http chopin "${CHOPIN_URL%/}/mcp"
   ```

2. In a Claude Code session, run `/mcp`, select `chopin`, and authenticate.

### Codex CLI

1. Add the server:

   ```bash
   codex mcp add chopin --url "${CHOPIN_URL%/}/mcp"
   ```

2. Sign in:

   ```bash
   codex mcp login chopin
   ```

### GitHub Copilot CLI

1. Add the server:

   ```bash
   copilot mcp add --transport http chopin "${CHOPIN_URL%/}/mcp"
   ```

2. When the server shows as needing authentication, run `/mcp auth chopin` in a Copilot session.

### Atomic

1. Add the server:

   ```bash
   atomic mcp add chopin --url "${CHOPIN_URL%/}/mcp"
   ```

2. Sign in:

   ```bash
   atomic mcp login chopin
   ```

### Verify the connection

To confirm the connection, start your coding agent inside a repository checkout and ask:

```text
Use the Chopin list_documents tool with repository set to this checkout's owner/name. Return each document's id, title, and optional description.
```

An empty list (`{"documents":[]}`) confirms the connection works on a repository with no documents yet.

### Approval and scopes

Chopin's consent page names the app, the GitHub account it acts as, the address it sends you back to, and what it can do. The following table lists what each scope lets an app do:

| Scope             | What the app can do                                                                                                                                                                                                                     |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `documents:read`  | List and read documents and their decisions                                                                                                                                                                                             |
| `documents:write` | Create, edit, rename, archive, and restore documents, upload images, and set the plan state and what a document needs                                                                                                                   |
| `work:start`      | Instruct a Planner, start builds, and drive a build's implementation lifecycle: work that runs on your AI accounts. Answering a decision and orchestrating need it too, with `documents:write`, because an answer can start the Planner |

The following rules apply to every app you connect:

- **Starting work needs its own approval.** A client that names no scope gets `documents:read` and `documents:write`; one that names scopes gets those it names that Chopin knows, plus `documents:read`. The first call that starts work is refused with `insufficient_scope`, and a client that supports it asks you to approve `work:start` with a new sign-in. The scope alone isn't enough: a call that starts work also needs your admission and an AI account to pay for it, as in the browser.
- **Approving needs a recent GitHub sign-in.** If your Chopin sign-in is older than 10 minutes, Chopin sends you through GitHub first, and the GitHub account must be the one you're signed in to Chopin with. A stolen Chopin cookie alone can't connect an app.
- **What an app holds.** An app gets a Chopin token for `/mcp` alone, never your GitHub token. It lasts an hour and the app renews it. Chopin's own reads of GitHub for you use your Chopin sign-in. An app that supports DPoP (Demonstrating Proof of Possession) binds its renewals to a key it keeps, so a copy of its refresh token is useless without that key ([DPoP-bound refresh tokens](authentication.md#dpop-bound-refresh-tokens)).
- **How long a connection lasts.** It ends after 30 days unused, or 90 days after you approved it, and then you approve again.
- **Disconnecting an app.** You can disconnect an app at any time under **Connected apps** (see [Disconnect an app](#disconnect-an-app)). Signing out of the browser session you approved it from also disconnects every app approved there, and the sign-in page names them. An app can also revoke its own connection.
- **Losing Chopin sign-ins or revoking the GitHub App.** A connection works only while you have a Chopin sign-in; if all your sign-ins end, calls are refused with the sign-in address and resume after you sign back in. If you revoke Chopin's GitHub App (or GitHub refuses your authorization), Chopin ends every app connection you approved, and you re-approve each app after signing in. While Chopin waits for GitHub to confirm your authorization, calls return `503` with `Retry-After: 60` and work again after GitHub confirms it (see [Pending refusals](authentication.md#pending-refusals)).
- **A notice in your other browsers.** After you approve an app, every other browser you're signed in to Chopin with shows a notice naming it, such as **atomic was connected to your Chopin account**, until you click **Review** or **Dismiss** in one of them. A Chopin tab you're looking at shows it within a minute, and one in the background shows it when you come back to it. The browser you approved it from shows no notice, because it showed you the consent page. An app chooses its own name, so check when and where it was approved too. If you don't recognize the app, click **Review** and disconnect it.
- **Access rules.** Your GitHub account must pass the server's allowlist. Chopin asks GitHub for your repository permissions with your own sign-in.
- **`Origin` header.** CLI clients normally omit `Origin`, which Chopin allows. Any sent `Origin` must match the server's configured origin.

### Disconnect an app

**Connected apps** lists every app that can use Chopin as you: what it can do, when and from which browser you approved it, and when it last renewed its access. An app at work renews its access at least once an hour.

To disconnect an app:

1. In Chopin, click your GitHub handle at the bottom of the sidebar. If the **Add project** picker is open over the sidebar, close it first. On a phone, tap **Documents**, then tap your handle.
2. Click **Connected apps**.
3. Next to the app, click **Disconnect**.
4. In the dialog, click **Disconnect** to confirm.

The app disappears from the list. Its next call to `/mcp` is refused, and so is its next attempt to renew its access. To use the app again, connect it again from the app.

### Use a GitHub token instead (deprecated)

Chopin still accepts a GitHub token as `/mcp`'s bearer for clients that can't sign in with OAuth, unless the server's operator turned that off with `GITHUB_BEARER=deny`. Chopin logs each person who still uses it. If your client can't sign in with OAuth, pass the token from your environment, never written in a file. For example, with Codex CLI:

```bash
codex mcp add chopin --url "${CHOPIN_URL%/}/mcp" --bearer-token-env-var GITHUB_TOKEN
```

With a token, an organization allowlist needs `read:org` (classic token or `gh auth login`) or **Members: Read-only** (fine-grained), plus SAML SSO approval where the organization uses SSO.

## What a connected agent can do

After connecting, a coding agent can list, read, create, and edit documents, upload images, read and answer decisions, hand instructions to a document's Planner, mark a plan ready, and start and drive builds. For every tool, what it takes and how it refuses, see [Chopin MCP tool reference](mcp-tools.md).

<a id="troubleshooting"></a>

## Troubleshoot connection errors

- **HTTP `401` with "Sign in at …":** The app hasn't signed in, or its sign-in ended. Sign in again from the client (`/mcp` in Claude Code, `codex mcp login chopin`, `/mcp auth chopin`, `atomic mcp login chopin`). If the message says the app's sign-in "has ended or expired", all your Chopin sign-ins might have ended: open Chopin in a browser and sign in.
- **HTTP `403` with `insufficient_scope`:** The call needs a scope the app wasn't given, usually `work:start`. Sign in again from the client and approve it.
- **HTTP `403` without a challenge:** Your account failed the server allowlist, or the client sent a foreign `Origin` header.
- **HTTP `503`:** GitHub was unreachable or rate-limited while Chopin checked your identity, membership, or role, or Chopin's database didn't answer while it checked the app's sign-in or ran the call, as during a database failover. Try again after the `Retry-After` seconds. A call that changes something might already have made part or all of its change, so check what it changes before you send it again. A `503` doesn't mean the app's sign-in ended, so keep it rather than signing in again.
- **The consent page says you signed in to GitHub as someone else:** Your browser's GitHub session belongs to another account than your Chopin sign-in. Sign out of Chopin, then start again from the app.
- **`repository-forbidden`:** Your account can't reach the repository or lacks the required role (read for `list`, `read`, and decisions; write for changes). `invoke_planner` also needs a Planner owner or a live browser sign-in.

## What's next

- For each tool's parameters, answers, and refusal codes, see [Chopin MCP tool reference](mcp-tools.md).
- To turn a conversation into a document, or build from an approved plan, use the [creating-chopin-plans](../skills/creating-chopin-plans/SKILL.md) and [implementing-chopin-plans](../skills/implementing-chopin-plans/SKILL.md) skills.
- For how each client handles MCP servers and OAuth, see [Claude Code MCP servers](https://docs.anthropic.com/en/docs/claude-code/mcp), [Codex CLI MCP servers](https://developers.openai.com/codex/mcp/), [GitHub Copilot CLI MCP servers](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers), and the [MCP authorization specification](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization).
