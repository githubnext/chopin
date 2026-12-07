# GitHub App identity

This guide explains how to configure Chopin's GitHub App identity (`GITHUB_APP_ID` and its key) so pool runners authenticate to GitHub as Chopin's bot instead of personal accounts. It is for deployment operators who have already registered a GitHub App. To create the App first, see [Register the GitHub App](self-hosting.md#register-the-github-app); for browser user sign-in, see [Authentication and authorization](authentication.md).

Builds, investigations, and remote Planners on pool runners connect to GitHub as `APP_SLUG[bot]`. Before each launch, Chopin verifies that the requester is admitted and can push to the repository, mints a 1-hour GitHub App installation token scoped to that single repository, and revokes it at GitHub when the run ends, its Planner leaves, or its runner is retired. The token names the repository by the GitHub ID Chopin recorded for the document, never by a name the machine sends, and holds only what a launch needs (see [Permissions](#permissions)). Pull requests (PRs) and commits credit the requester.

## Permissions

Every runner token requests only the following repository permissions. Required permissions must be declared on the App and accepted on the installation; optional permissions are omitted when absent:

| Permission      | Access         | Used for                                                                                                                                                                  |
| --------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contents        | Read and write | Required. Fetches code and pushes branches.                                                                                                                               |
| Pull requests   | Read and write | Required. Opens and updates PRs and requests reviewers.                                                                                                                   |
| Metadata        | Read-only      | Automatic. Lets Chopin verify user push access.                                                                                                                           |
| Workflows       | Read and write | Optional. Requested only for repositories in `GITHUB_APP_WORKFLOW_REPOSITORIES`, where it lets builds modify `.github/workflows` (see [Workflow edits](#workflow-edits)). |
| Actions         | Read-only      | Optional. Lets builds read PR workflow runs (`gh run list` and `gh run view`).                                                                                            |
| Checks          | Read-only      | Optional. Lets builds read PR check runs (`gh pr checks`).                                                                                                                |
| Commit statuses | Read-only      | Optional. Lets builds read PR commit statuses.                                                                                                                            |

Without **Actions**, **Checks**, and **Commit statuses**, GitHub refuses CI queries with `Resource not accessible by integration`. For browser permissions, see [Repository permissions](authentication.md#repository-permissions).

## Workflow edits

By default, no runner token receives the **Workflows** permission—even when the App declares it—so GitHub refuses any build push containing a new commit that adds or changes files under `.github/workflows`. A workflow pushed that way would run with the repository's secrets and could elevate its own `GITHUB_TOKEN` through `permissions:`, writing branches Chopin's checks would not allow.

Builds and rebuilds receive this constraint before they start. A build blocks any task that requires a workflow change, and a rebuild reports it in `report_rebuild` (as an outstanding task's blocker, or in its summary) with the message: `Workflow edits are off for OWNER/REPO, so Chopin's builds can't change files under .github/workflows. To allow them, a repository admin asks whoever runs this Chopin to add OWNER/REPO to GITHUB_APP_WORKFLOW_REPOSITORIES.`

To allow builds to edit workflows in a specific repository, add it to `GITHUB_APP_WORKFLOW_REPOSITORIES` (a comma-separated, case-insensitive list of `OWNER/REPO` names) and restart Chopin. Do this only at the request of the repository's administrators, and prefer [environment](https://docs.github.com/en/actions/managing-workflow-runs-and-deployments/managing-deployments/managing-environments-for-deployment)-scoped secrets and a read-only default `GITHUB_TOKEN` in that repository. Because the list matches by repository name, remove an entry if the repository is renamed, transferred, or deleted so a new repository reusing that name doesn't inherit workflow edit permissions.

GitHub checks the **Workflows** permission only on commits new to the repository. A launch can still point a branch at—or build on top of—an existing workflow commit already in the repository (such as another branch or a fork PR head), causing its `on: push` workflows to run with repository secrets. Protect every repository Chopin builds in by applying these controls:

- **Scope secrets to [environments](https://docs.github.com/en/actions/managing-workflow-runs-and-deployments/managing-deployments/managing-environments-for-deployment):** Require reviewers or deployment branch rules instead of repository-wide secrets.
- **Set the default `GITHUB_TOKEN` to read-only:** Grant write access only in the specific workflows that need it (see [`permissions`](https://docs.github.com/en/actions/writing-workflows/workflow-syntax-for-github-actions)).
- **Protect the default branch with a ruleset closing both pushes and merges by `GITHUB_TOKEN`:** Either restrict updates to bypass actors that exclude GitHub Actions, or require at least one approving review with **Allow GitHub Actions to create and approve pull requests** turned off. A ruleset applies to everyone not on its bypass list.

## Set it up

Give Chopin's server the App's numeric ID and a way to sign as the App. On Azure, keep the key in Key Vault, where the server can sign with it but never read it ([Keep the key in Azure Key Vault](#keep-the-key-in-azure-key-vault)). Elsewhere, install the key file on the server ([Configure the App ID and private key](#configure-the-app-id-and-private-key)).

### Before you begin

You need the following:

- An organization owner, GitHub App manager, or personal App owner account.
- Access to edit Chopin's server environment and restart the service.
- A registered GitHub App (see [Register the GitHub App](self-hosting.md#register-the-github-app)).

### Configure the App ID and private key

1. Open your GitHub App settings at `https://github.com/settings/apps/APP_SLUG` (or `https://github.com/organizations/ORG/settings/apps/APP_SLUG` for an organization App).
2. Under **Permissions & events**, confirm that **Contents** and **Pull requests** are set to **Read and write**, and **Actions**, **Checks**, and **Commit statuses** are set to **Read-only**. If you changed any of them, save your changes, then accept the updated permissions on each account where the App is installed.
3. Under **General > About**, copy the numeric **App ID** (not the OAuth Client ID).
4. Under **Credentials > Key pairs**, click **Generate a private key** to download `APP_SLUG.DATE.private-key.pem` (where `APP_SLUG` is your App URL slug and `DATE` is the generation date), then verify its fingerprint:

   ```bash
   openssl rsa -in DOWNLOADED_KEY.pem -pubout -outform DER \
     | openssl sha256 -binary \
     | openssl base64
   ```

   Replace `DOWNLOADED_KEY.pem` with the path to the downloaded private key file. Confirm the output matches the fingerprint shown on GitHub.
5. Install the `.pem` file on your Chopin server with mode `0600` (owned by UID `1000` for Chopin's Docker image) and remove temporary copies:

   ```bash
   sudo install -D -m 0600 -o SERVICE_USER UPLOADED_KEY.pem /etc/chopin/github-app.pem
   rm UPLOADED_KEY.pem
   ```

   Replace the following:
   - `SERVICE_USER`: the Linux user running Chopin (`1000` for the Docker image).
   - `UPLOADED_KEY.pem`: the temporary path where you copied the key file.
6. Add `GITHUB_APP_ID` and either `GITHUB_APP_PRIVATE_KEY_FILE` or inline `GITHUB_APP_PRIVATE_KEY` (with `\n` line breaks—never both) to Chopin's environment file, and confirm `GITHUB_APP_SLUG` matches the App URL slug:

   ```dotenv
   GITHUB_APP_ID=APP_ID
   GITHUB_APP_PRIVATE_KEY_FILE=/etc/chopin/github-app.pem
   ```

   Replace `APP_ID` with the numeric App ID from step 3. In Docker, mount `--volume /etc/chopin/github-app.pem:/run/secrets/github-app.pem:ro` and set `GITHUB_APP_PRIVATE_KEY_FILE=/run/secrets/github-app.pem`.
7. Restart Chopin. The server validates key format at startup, failing fast on non-numeric `GITHUB_APP_ID`, missing or unreadable keys, more than one key variable set at once, or non-RSA PEM data.

Confirm that token minting works by starting a pool launch and checking the server logs for one redacted line per minted token:

```text
chopin: GitHub App token (run build) for machine MACHINE_ID in octo-org/score, run RUN_ID, document DOCUMENT_ID, for mona
```

In this log line:

- `MACHINE_ID` is the pool runner's machine ID.
- `RUN_ID` is the build or investigation run ID.
- `DOCUMENT_ID` is the Chopin document's UUID.

### Keep the key in Azure Key Vault

GitHub recommends storing the App's private key in a key vault and making it sign-only ([best practices for creating a GitHub App](https://docs.github.com/en/apps/creating-github-apps/about-creating-github-apps/best-practices-for-creating-a-github-app)). With `GITHUB_APP_KEY_VAULT_KEY` set, Chopin sends Key Vault the SHA-256 of each App token it signs, and Key Vault signs it. The private key never leaves the vault, so nobody can copy it from the server, its files, or its backups. Someone who takes over the server can still sign as the App while they hold it, and the App tokens and installation tokens already issued keep working until they expire (ten minutes and one hour at most) or are revoked.

Before you begin, you need:

- The [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli), signed in with `az login`.
- A Key Vault, and permission to import keys into it (for example, the **Key Vault Crypto Officer** role on the vault).
- Permission to create a custom role and assign it (**Owner**, **User Access Administrator**, or **Role Based Access Control Administrator** on the scope).
- A managed identity on the host that runs Chopin (an Azure VM, App Service, or Container Apps), and its object (principal) ID.

To keep the key in Key Vault:

1. Generate a private key on GitHub and check its fingerprint, as steps 1 to 4 of [Configure the App ID and private key](#configure-the-app-id-and-private-key) describe.
2. Import the key into the vault as a key that can only sign:

   ```bash
   az keyvault key import --vault-name VAULT --name github-app --pem-file DOWNLOADED_KEY.pem --ops sign
   ```

   Replace `VAULT` with your vault's name. The command prints the key's `kid`, which is the key identifier, such as `https://VAULT.vault.azure.net/keys/github-app/VERSION`.
3. Delete every local copy of the downloaded `.pem` file. On Linux, `shred -u DOWNLOADED_KEY.pem` overwrites the file before it deletes it.
4. Let the server's managed identity sign with that key, and nothing more. How you do this depends on your vault's permission model:

   - **Azure role-based access control** (the default for new vaults): create a role with only the sign action, then assign it on the key itself:

     ```bash
     az role definition create --role-definition '{
       "Name": "GitHub App key signer",
       "Description": "Sign with a Key Vault key. Nothing else.",
       "Actions": [],
       "DataActions": ["Microsoft.KeyVault/vaults/keys/sign/action"],
       "AssignableScopes": ["/subscriptions/SUBSCRIPTION_ID"]
     }'
     az role assignment create --assignee-object-id PRINCIPAL_ID --assignee-principal-type ServicePrincipal \
       --role "GitHub App key signer" \
       --scope "$(az keyvault show --name VAULT --query id -o tsv)/keys/github-app"
     ```

   - **Access policies:** grant only the sign permission. An access policy applies to every key in the vault, so keep the App's key in a vault of its own:

     ```bash
     az keyvault set-policy --name VAULT --object-id PRINCIPAL_ID --key-permissions sign
     ```

   Replace `SUBSCRIPTION_ID` with your subscription's ID and `PRINCIPAL_ID` with the managed identity's object (principal) ID.
5. Set the App's ID and the key identifier in Chopin's environment, and remove any `GITHUB_APP_PRIVATE_KEY` or `GITHUB_APP_PRIVATE_KEY_FILE`:

   ```dotenv
   GITHUB_APP_ID=APP_ID
   GITHUB_APP_KEY_VAULT_KEY=https://VAULT.vault.azure.net/keys/github-app/VERSION
   ```

   Replace `APP_ID` with the numeric App ID, and `VERSION` with the version at the end of the `kid` from step 2. If the host has more than one managed identity, also set `AZURE_CLIENT_ID` to the client ID of the one you gave the role.
6. Restart Chopin. As it starts, it signs one App token with the key and asks GitHub which App it belongs to (`GET /app`). If Key Vault refuses or doesn't have the key, or GitHub doesn't take it as `GITHUB_APP_ID`'s, the start stops with the reason and the fix. If Key Vault or GitHub is busy, rate limited, or unreachable, Chopin starts, logs `chopin: the GitHub App's key can't be checked now` or `chopin: GitHub can't confirm the GitHub App's key now`, and uses the key once they answer.
7. Start a pool launch and confirm that the server logs its `chopin: GitHub App token` line, as [Configure the App ID and private key](#configure-the-app-id-and-private-key) shows after its steps. If you admit people by organization or team, also sign in as one of them. Only then delete the previous key under **Credentials > Key pairs** on GitHub, and any copy of its `.pem` file. If either check fails, set the previous key setting back (`GITHUB_APP_PRIVATE_KEY_FILE`, or `GITHUB_APP_KEY_VAULT_KEY` with the previous version), restart Chopin, and read the server log for the reason.

While Key Vault can't sign, every request that acts as the App (a pool launch's token, organization and team admission) answers as if GitHub were unavailable, and the server logs `chopin: could not sign the GitHub App's token` with Key Vault's reason, at most once a minute.

## Guest launches

Every Planner, build, and investigation on a pool VM runs as an isolated **guest launch** under its requester's identity:

- **Credited requester:** Builds and investigations credit whoever clicks **Build plan**, **Build**, **Retry**, or **Run**. For a Planner without a machine, Chopin credits the person who first requested work from it. Opening the document doesn't request work.
- **Rechecked on every mint and renewal:** Chopin rechecks instance admission and repository push access through the App on every token mint and renewal. For signed-out requesters, Chopin checks organization and team admission through the App (requiring **Members: Read-only**).
- **Live sign-in for Planners:** A pool Planner attaches through its requester's live Chopin sign-in. If they sign out of the browser while a turn runs, that turn finishes on their sign-in and the Planner starts no new turn until they sign in again. Signing out everywhere or losing access ends it at once. It requires per-turn AI launches (`ai-credentials` and `turn-launches`; see [Whose account each model call runs on](hosted-agent.md#whose-account-each-model-call-runs-on)).
- **Document-scoped and revoked on exit:** Pool runners receive tokens only while serving that document (`open` or `closing`). Tokens revoke at GitHub when work ends, moves, or the runner becomes spent or revoked.
- **Only on the run's machine:** A build or investigation gets a token only on the machine its run's record names when the token is asked for and again when it goes out. A run waiting in the line, or moved to another machine while its token was minted, gets none. Chopin refuses the request at once and revokes any token it minted at GitHub, retrying in the background while GitHub doesn't answer.
- **Builds start from GitHub:** Every build clones from GitHub—either the plan's recorded commit or the default branch head. If the recorded commit is missing on GitHub, Chopin refuses with `plan-source-unavailable` (`"Push it, or rebuild the plan."`).

## Refusals

If Chopin can't mint an App token, the launch never starts and never falls back to a personal token. The following table lists the refusal codes:

| Code                   | Cause                                                                                                                                                        | Fix                                                                                                                                           |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `no-grant`             | `GITHUB_APP_ID` or the App's key is missing on the server.                                                                                                   | Complete [Set it up](#set-it-up).                                                                                                             |
| `app-cannot-push`      | The App isn't installed on the repo, is suspended, lacks permissions, or has a wrong slug. Or the repo was deleted, or its name now belongs to another repo. | Install the App, approve permission updates, or fix `GITHUB_APP_SLUG`. For a deleted or replaced repo, start a document in the repo you mean. |
| `starter-cannot-push`  | The requester lacks write access, changed GitHub accounts, or failed admission.                                                                              | Grant repository write access and retry.                                                                                                      |
| `repository-forbidden` | A legacy non-pool machine requested a repository check (`purpose: "check"`).                                                                                 | Use a server-owned pool VM instead.                                                                                                           |
| `run-unknown`          | The run ended, waits in the line, moved to another runner, or targets a different repository.                                                                | If the run waits in the line, nothing: Chopin places it on a machine, which then gets its token. If it ended, start it again.                 |

Under `AUTH_MODE=local`, Chopin never mints machine GitHub tokens.

## Rotate the key

A GitHub App holds up to 25 private keys at once. Always install the replacement key before deleting the old key:

1. Generate and install the replacement `.pem` file (steps 4 and 5 of [Configure the App ID and private key](#configure-the-app-id-and-private-key)), replacing `/etc/chopin/github-app.pem`.
2. Restart Chopin (recreate the Docker container to pick up the updated bind mount).
3. Start a pool launch and confirm the token mint log line succeeds.
4. Delete the old key under **Credentials > Key pairs** on GitHub.

With Key Vault, keep the old key until the new one works:

1. Generate the replacement on GitHub and import it as a new version of the same key (steps 1 to 3 of [Keep the key in Azure Key Vault](#keep-the-key-in-azure-key-vault)).
2. Set `GITHUB_APP_KEY_VAULT_KEY` to the new version's identifier and restart Chopin.
3. Start a pool launch and confirm its `chopin: GitHub App token` log line. If you admit people by organization or team, also sign in as one of them.
4. Delete the old key on GitHub, and disable the old version in the vault.

If step 3 fails, set `GITHUB_APP_KEY_VAULT_KEY` back to the old version's identifier, restart Chopin, and read the server log for the reason.

If a key leaks, follow the same steps immediately. Deleting the leaked key blocks new tokens, and existing tokens expire within 1 hour.

## Pull request attribution

Chopin attributes pool-created commits and PRs as follows:

- Commits and PRs are authored by `APP_SLUG[bot]` (`BOT_ID+APP_SLUG[bot]@users.noreply.github.com`).
- Chopin instructs the agent to end the PR description with `Requested by @LOGIN in DOCUMENT_URL. Built by a coding agent with Chopin's GitHub App.` (using `a teammate` in place of `@LOGIN` when there's no requester login), request review from the requester, and add `Co-authored-by: NAME <USER_ID+LOGIN@users.noreply.github.com>` to every commit.

In these templates:

- `APP_SLUG` and `BOT_ID` are the GitHub App's URL slug and numeric bot user ID.
- `LOGIN`, `NAME`, and `USER_ID` are the requester's GitHub login, display name, and numeric GitHub user ID.
- `DOCUMENT_URL` is the Chopin document's URL.

## Pull request tools

This section is for operators who let launches open and edit pull requests. It covers what each tool does, how to turn the tools on, which branches they act on, and what each refusal means. An agent reads each tool's arguments in the tool's own description on `/mcp`.

With `GITHUB_TOOLS=on`, Chopin's `/mcp` endpoint offers launches on pool machines four tools that act as the App, in the launch's own repository:

| Tool                  | What it does                                                                                                                                                                                  |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `open_pull_request`   | Opens a draft pull request from a branch the document pushed through Chopin, and asks the requester to review it.                                                                             |
| `update_pull_request` | Changes the title or body of one of the document's own pull requests. It never changes the base, state, draft, or head.                                                                       |
| `read_pull_request`   | Reads a pull request's title, body, state, whether its head branch is in this repository (`headInRepository`), mergeability, check runs, commit statuses, and workflow runs (up to 100 each). |
| `read_branch_rules`   | Reads the rulesets and branch protection rules that apply to one branch.                                                                                                                      |

The tools take the same argument names as GitHub's own MCP server. `owner` and `repo` are optional; when given, they must name the launch's repository. When durable hosted machines are enabled (`AUTH_MODE=hosted`), `GIT_RELAY` is not `off`, Chopin's git proxy is configured with pushes enabled (`GIT_PROXY_SECRET` and `GIT_PROXY_PUSH=on`), `GITHUB_TOOLS=on`, and the App key is configured, `GET /api/connector/version` advertises `gitPush: true` and `githubTools: true`. Connectors act on a launch's `github-tools` declaration—withholding the App token and setting `CHOPIN_GITHUB_TOOLS=1`—only when the launch's git relay pushes through Chopin's git proxy and the server advertises `githubTools: true`. Independently of `GITHUB_TOOLS`, `POST /api/connector/github-token` refuses connectors speaking protocol 9 or later with `github-token-forbidden` (HTTP `403`) whenever the request's `uses` field includes `"github-tools"`, while requests whose `uses` omits `"github-tools"` (and connectors speaking protocol 8 or earlier) continue to receive an App token.

### Before you begin

- Set `GITHUB_APP_ID` and the App's key: in Key Vault (`GITHUB_APP_KEY_VAULT_KEY`), as a private key file (`GITHUB_APP_PRIVATE_KEY_FILE`), or inline (`GITHUB_APP_PRIVATE_KEY`) ([Set it up](#set-it-up)). Chopin refuses to start with `GITHUB_TOOLS=on` without them.
- Grant the App **Pull requests: Read and write** and **Contents: Read** on the repository. The tools' tokens are minted by Chopin's one signer, for the repository the document was made for, by GitHub's number for it, and stay on Chopin's server. For `read_pull_request` to report checks, also grant **Checks**, **Commit statuses**, and **Actions** read access; without one, the tool reports that part as unavailable and names the permission.
- Run Chopin's git proxy. A branch counts as a document's only after the proxy records the document's push to it, so without the proxy `open_pull_request` refuses every branch.

### Turn on the pull request tools

1. Add the following line to Chopin's environment file:

   ```dotenv
   GITHUB_TOOLS=on
   ```

2. Restart Chopin.

Confirm that Chopin started. A value other than `on` or `off`, or `on` without the App's key, stops Chopin at startup with an error that names the setting. Then confirm that a launch's agent lists `open_pull_request` among the tools on `/mcp`.

To turn the tools off, set `GITHUB_TOOLS=off`, or remove the line, and restart Chopin. `/mcp` then stops listing the pull request tools and `GET /api/connector/version` stops advertising `githubTools: true`, so connectors stop acting on a launch's `github-tools` declaration and launches continue receiving an App token. Independently of that switch, a protocol-9 or later `POST /api/connector/github-token` request whose `uses` field includes `"github-tools"` still receives `github-token-forbidden`.

`GIT_RELAY=off` also stops the version answer advertising `githubTools: true`, since the tools ride on pushes through the relay ([Settings](self-hosting.md)). `/mcp` still lists the tools, and launches receive an App token as above.

### Which branches and pull requests are the document's

- **Opening:** `open_pull_request` opens a pull request only from a branch the document pushed through Chopin and whose tip is still the document's last push there. A branch with a commit pushed outside Chopin, or deleted and created again at another commit, is refused with `branch-moved`. Chopin can't tell a branch deleted and created again outside Chopin at the same commit from the document's own branch; its content is then still the document's push.
- **Editing:** `update_pull_request` edits a pull request the document opened while its branch still holds the document's work, or a pull request whose branch and latest commit are the document's own push. A pull request from a fork is never the document's, even when its branch has the same name.
- **Changes outside Chopin:** When a document's branch is deleted, or its tip or the pull request's head stops descending from the document's last push, the document's pull request stops being its own. The next edit is refused with `branch-changed`.
- **One write at a time through Chopin:** The tools hold the branch the same way the git proxy holds it for a push, so no push through Chopin changes the branch while a tool checks it and writes. While a write holds the branch, a push to it gets a retryable refusal, and the tool answers `branch-busy` while a push holds it. Right before each write to GitHub, the tool renews the hold and checks the launch is still live; if the hold lapsed or the launch ended, it sends nothing and answers `hold-lapsed`. A renewal never takes the branch anew: a hold that lapsed, even if nobody holds the branch now, stays lapsed. The branch store judges a renewal by its own clock as well as the server's, so a renewal that waited past the hold's time is refused.
- **Time margin:** A write to GitHub starts only with at least 25 seconds of its hold left: GitHub's 15-second request timeout, plus 10 seconds because Chopin assumes its servers' clocks agree within 10 seconds. If GitHub's answer to `open_pull_request` comes after the hold ended, or the branch's record changed meanwhile, Chopin records nothing, tries to close the pull request, and answers `hold-lapsed`; the answer says whether the close worked.
- **Edits people make on GitHub:** GitHub's endpoints take a branch name and a pull request number, not a commit, so Chopin can't make its writes atomic with a push someone makes on GitHub. When GitHub opens a pull request at another commit than the one Chopin checked, Chopin answers `branch-moved` and tries to close it; the answer says whether the close worked, and when it didn't, close the pull request on GitHub. Chopin closes only a pull request GitHub's answer shows is the one it asked for, from that branch into that base in the document's repository: an answer naming any other gets `github-unavailable`, and nothing is closed or recorded. A push on GitHub between Chopin's check and a title or body edit leaves that edit on a pull request that now has the pushed commit.

### Credit and audit

Chopin writes the attribution line itself, at the end of the body: `Requested by @LOGIN in DOCUMENT_URL. Built by a coding agent with Chopin's GitHub App.` An earlier attribution line in the body, including one the agent pasted, is replaced, so the body has exactly one. Each write logs one line with the run or Planner, the machine, the repository, the document, and the requester's login, never a token, for example:

```text
chopin: open_pull_request for run RUN_ID on machine MACHINE_ID in octo-org/score, document DOCUMENT_ID, for mona: #123 opened
```

In this line, `RUN_ID`, `MACHINE_ID`, and `DOCUMENT_ID` are the IDs of the run, the pool machine, and the Chopin document, and `mona` is the requester's login. A Planner's line says `planner` in place of `run RUN_ID`.

### Tool refusals

Each refusal returns a `code` and a `message` that says what to do.

| Code                                     | Cause                                                                                                                                               | Fix                                                                                                      |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `branch-not-owned`                       | The document never pushed the branch through Chopin, or another document created it since.                                                          | Push the work to a new branch and open the pull request from it.                                         |
| `branch-moved`                           | The branch has commits the document didn't push through Chopin, or it was deleted and created again.                                                | Push the work to a new branch and open the pull request from it.                                         |
| `not-this-documents` / `branch-changed`  | The pull request isn't the document's, or its branch changed outside Chopin.                                                                        | Open a new pull request from a branch the document pushes.                                               |
| `branch-busy`                            | A push or another pull request write to that branch is under way.                                                                                   | Try again in a moment.                                                                                   |
| `hold-lapsed`                            | The tool's hold on the branch lapsed, or the launch ended, before it wrote to GitHub, or GitHub answered after the hold ended. Nothing is recorded. | Try again. If the answer says Chopin couldn't close a pull request, close it on GitHub.                  |
| `repository-moved`                       | The repository's name now leads to another repository on GitHub: it was renamed, moved, or replaced.                                                | Start a document in the repository you mean. Chopin acts only in the repository a document was made for. |
| `turn-required`                          | A Planner called a write tool outside a turn, so Chopin can't credit anyone.                                                                        | Make the call from within a turn.                                                                        |
| `read-only-run`                          | A prototype run tried to write.                                                                                                                     | Open the pull request from a build or an investigation; a prototype run only reads.                      |
| `person-cannot-push`                     | The requester lacks write access, or their GitHub login now belongs to someone else.                                                                | Grant the requester write access, or have them sign in to Chopin again.                                  |
| `app-not-installed` / `app-cannot-write` | The App isn't installed on the repository, is suspended, or lacks a permission the message names.                                                   | Install or resume the App, or grant the named permission.                                                |
| `repository-mismatch`                    | `owner` and `repo` name another repository.                                                                                                         | Leave them out, or name the launch's repository.                                                         |
| `repository-forbidden`                   | Chopin can't confirm that the launch's requester currently has read access to the recorded repository.                                              | Confirm the requester has read access on GitHub, then try again.                                         |
| `invalid-branch` / `same-branch`         | `head` or `base` isn't one branch name as git names it (for example, it has an `owner:` or `refs/heads/` prefix), or both name the same branch.     | Name each branch as git does, such as `chopin/my-change`, and use two different branches.                |
| `pull-request-not-found`                 | The repository has no pull request with that number.                                                                                                | Check the number, then try again.                                                                        |
| `tools-unavailable`                      | The launch has no pull request tools on this server.                                                                                                | Use `gh` with the launch's GitHub token, as the message says.                                            |
| `launch-required`                        | A person's own token called a tool.                                                                                                                 | Use GitHub's own tools with your own account.                                                            |
| `github-refused` / `github-unavailable`  | GitHub refused the request (its explanation follows) or didn't answer.                                                                              | Fix what GitHub's explanation names, or try again in a minute.                                           |

## What's next

- Configure pool machines and runner limits in [Hosted runner pool and `chopin` CLI](chopin-cli.md).
- Review server environment variables in [Self-hosting](self-hosting.md).
