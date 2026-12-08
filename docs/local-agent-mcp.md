# Connect a coding agent over MCP

This guide is for developers who want a coding agent to work with Chopin documents. When you complete it, your coding agent can use Chopin documents through the HTTP MCP server of Chopin (`/mcp`). This guide covers Claude Code, Codex CLI, GitHub Copilot CLI, and Atomic. The agent can read, create, and edit documents, answer decisions, and build documents. You do not need a local Chopin server. To run Chopin itself, see [Self-hosting](self-hosting.md).

> [!IMPORTANT]
> `/mcp` stays active when `AGENT=off`. An app that you connect can edit documents and answer decisions. With your approval, it can also start builds. Connect only apps that you trust, and always use HTTPS.

<a id="set-up-a-client"></a>

## Configure a client

Each client signs in to Chopin with OAuth, so you do not put a token in a file or an environment variable. Your MCP endpoint is the address of your Chopin server followed by `/mcp`, for example `https://chopin.example.com/mcp`.

Set the address of your Chopin server one time in your shell:

```bash
export CHOPIN_URL="https://CHOPIN_HOST"
```

Replace `CHOPIN_HOST` with the host name of your Chopin server, for example `chopin.example.com`.

Then do the steps for your client. When a client connects for the first time, Chopin opens in your browser. Do these steps:

1. Sign in with GitHub.
2. Read what the app asks for.
3. Click **Approve**.

The client keeps the sign-in and renews it. An app can identify itself with a web address and not register. In that case, the approval page also shows the site that its details came from, for example `vscode.dev`. Approve the app only if that site is the site of the app.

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

2. When the server shows that it needs authentication, run `/mcp auth chopin` in a Copilot session.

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

To make sure that the connection works, start your coding agent in a checkout of a repository. Then give it this request:

```text
Use the Chopin list_documents tool with repository set to this checkout's owner/name. Return each document's id, title, and optional description.
```

On a repository that has no documents yet, an empty list (`{"documents":[]}`) confirms that the connection works.

### Approval and scopes

The consent page of Chopin shows these items:

- The name of the app.
- The GitHub account that the app acts as.
- The address that the app sends you back to.
- What the app can do.

The following table lists what each scope lets an app do:

| Scope             | What the app can do                                                                                                                                                                                                                                                    |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `documents:read`  | List and read documents and their decisions.                                                                                                                                                                                                                           |
| `documents:write` | Create, edit, rename, archive, and restore documents. Upload images. Set the plan state and what a document needs.                                                                                                                                                     |
| `work:start`      | Give instructions to a Planner, start builds, and control the implementation lifecycle of a build. This work runs on your AI accounts. To answer a decision or to orchestrate, an app needs this scope and `documents:write`, because an answer can start the Planner. |

The following rules apply to each app that you connect:

- **Work needs its own approval.** These rules apply:
  - A client that names no scope gets `documents:read` and `documents:write`.
  - A client that names scopes gets the named scopes that Chopin knows, and `documents:read`.
  - If the grant does not include `work:start`, Chopin refuses the first call that starts work with `insufficient_scope`. A client that supports it then asks you to approve `work:start` with a new sign-in.
  - The scope alone is not sufficient. A call that starts work also needs your admission and an AI account to pay for the work, as in the browser.
- **Approval needs a recent GitHub sign-in.** If your Chopin sign-in is older than 10 minutes, Chopin sends you through GitHub first. The GitHub account must be the account that you use for your Chopin sign-in. A stolen Chopin cookie alone cannot connect an app.
- **What an app keeps.** An app gets a Chopin token only for `/mcp`, and never your GitHub token. The token is valid for one hour, and the app renews it. When Chopin reads GitHub for you, it uses your Chopin sign-in. An app that supports DPoP (Demonstrating Proof of Possession) binds its renewals to a key that it keeps. Thus, a copy of its refresh token is not usable without that key ([DPoP-bound refresh tokens](authentication.md#dpop-bound-refresh-tokens)).
- **How long a connection lasts.** A connection ends after 30 days without use, or 90 days after you approved it. Then you must approve it again.
- **Disconnect an app.** You can disconnect an app at any time under **Connected apps** (see [Disconnect an app](#disconnect-an-app)). When you sign out of the browser session where you approved apps, Chopin also disconnects all those apps. The sign-in page shows their names. An app can also revoke its own connection.
- **Loss of Chopin sign-ins or a revoked GitHub App.** These rules apply:
  - A connection works only while you have a Chopin sign-in. If all your sign-ins end, Chopin refuses calls and gives the sign-in address. The calls work again after you sign in again.
  - If you revoke the GitHub App of Chopin, or if GitHub refuses your authorization, Chopin ends each app connection that you approved. After you sign in again, approve each app again.
  - While Chopin waits for GitHub to confirm your authorization, calls return `503` with `Retry-After: 60`. The calls work again after GitHub confirms it (see [Pending refusals](authentication.md#pending-refusals)).
- **A notice in your other browsers.** After you approve an app, each of your other signed-in browsers shows a notice with the name of the app. An example is **atomic was connected to your Chopin account**. The notice stays until you click **Review** or **Dismiss** in one of these browsers.
  - A Chopin tab that you look at shows the notice within one minute. A tab in the background shows it when you go back to that tab.
  - The browser where you approved the app shows no notice, because it showed you the consent page.
  - An app chooses its own name, so also check when and where you approved it. If you do not know the app, click **Review** and disconnect it.
- **Access rules.** Your GitHub account must pass the allowlist of the server. Chopin asks GitHub for your repository permissions with your own sign-in.
- **`Origin` header.** CLI clients usually do not send `Origin`, and Chopin allows this. If a client sends `Origin`, it must match the configured origin of the server.

### Disconnect an app

**Connected apps** lists each app that can use Chopin as you. For each app, it shows what the app can do, when and from which browser you approved it, and when it last renewed its access. An app that works renews its access at least one time each hour.

To disconnect an app:

1. In Chopin, click your GitHub handle at the bottom of the sidebar. If the **Add project** picker is open over the sidebar, close it first. On a phone, tap **Documents**, and then tap your handle.
2. Click **Connected apps**.
3. Next to the app, click **Disconnect**.
4. In the dialog, click **Disconnect** to confirm.

The app goes away from the list. Chopin refuses its next call to `/mcp` and its next try to renew its access. To use the app again, connect it again from the app.

### Use a GitHub token instead (deprecated)

For clients that cannot sign in with OAuth, Chopin still accepts a GitHub token as the bearer for `/mcp`. The operator of the server can disable this with `GITHUB_BEARER=deny`. Chopin logs each person who still uses a token. If your client cannot sign in with OAuth, pass the token from your environment. Never write the token in a file. For example, with Codex CLI:

```bash
codex mcp add chopin --url "${CHOPIN_URL%/}/mcp" --bearer-token-env-var GITHUB_TOKEN
```

With a token, an organization allowlist needs one of these permissions:

- `read:org`, for a classic token or `gh auth login`.
- **Members: Read-only**, for a fine-grained token.

If the organization uses SAML SSO, the token also needs SAML SSO approval.

## What a connected agent can do

After you connect it, a coding agent can do these tasks:

- List, read, create, and edit documents.
- Upload images.
- Read and answer decisions.
- Give instructions to the Planner of a document.
- Mark a plan as ready.
- Start builds and control them.

For the input of each tool and how each tool refuses a call, see [Chopin MCP tool reference](mcp-tools.md).

<a id="troubleshooting"></a>

## Troubleshoot connection errors

- **HTTP `401` with "Sign in at …":** The app did not sign in, or its sign-in ended. Sign in again from the client (`/mcp` in Claude Code, `codex mcp login chopin`, `/mcp auth chopin`, `atomic mcp login chopin`). The message can say that the sign-in of the app "has ended or expired". Then all your Chopin sign-ins possibly ended. Open Chopin in a browser and sign in.
- **HTTP `403` with `insufficient_scope`:** The call needs a scope that the app does not have, usually `work:start`. Sign in again from the client and approve the scope.
- **HTTP `403` without a challenge:** Your account failed the allowlist of the server, or the client sent an `Origin` header from a different site.
- **HTTP `503`:** One of these conditions occurred:
  - GitHub was not available or limited the rate of calls while Chopin checked your identity, membership, or role.
  - The database of Chopin did not answer while Chopin checked the sign-in of the app or ran the call. This can occur during a database failover.
  - The server waits for a handover, and the server that takes over does not serve yet. This `503` has `Retry-After: 1`, and its error says that nothing in the request ran.

  Try again after the number of seconds in `Retry-After`. After a storage failure, a call that changes something possibly made part or all of its change already. Check what it changes before you send it again. A `503` does not mean that the sign-in of the app ended. Keep the sign-in, and do not sign in again.
- **The consent page says that you signed in to GitHub as a different person:** The GitHub session in your browser is for a different account than your Chopin sign-in. Sign out of Chopin, and then start again from the app.
- **`repository-forbidden`:** Your account cannot get to the repository, or it does not have the necessary role. `list`, `read`, and decisions need read access. Changes need write access. `invoke_planner` also needs a Planner owner or a live browser sign-in.

<a id="whats-next"></a>

## Next steps

- For the parameters, answers, and refusal codes of each tool, see [Chopin MCP tool reference](mcp-tools.md).
- To make a document from a conversation, or to build from an approved plan, use the [creating-chopin-plans](../skills/creating-chopin-plans/SKILL.md) and [implementing-chopin-plans](../skills/implementing-chopin-plans/SKILL.md) skills.
- For how each client uses MCP servers and OAuth, see [Claude Code MCP servers](https://docs.anthropic.com/en/docs/claude-code/mcp), [Codex CLI MCP servers](https://developers.openai.com/codex/mcp/), [GitHub Copilot CLI MCP servers](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers), and the [MCP authorization specification](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization).
