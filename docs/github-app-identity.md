# GitHub App identity

This guide explains how to configure the GitHub App identity of Chopin (`GITHUB_APP_ID` and its key). Pool runners then authenticate to GitHub as the bot of Chopin, not as personal accounts. It is for deployment operators who already registered a GitHub App. To create the App first, see [Register the GitHub App](self-hosting.md#register-the-github-app). For the sign-in of browser users, see [Authentication and authorization](authentication.md).

Builds, investigations, and remote Planners on pool runners connect to GitHub as `APP_SLUG[bot]`. Before each launch that gets an installation token, Chopin does these steps:

1. It verifies that the requester is admitted and can push to the repository.
2. It makes a 1-hour GitHub App installation token for that one repository.

Chopin revokes the token at GitHub when the run ends, when its Planner leaves, or when its runner is retired. These rules apply to the token:

- It names the repository by the GitHub ID that Chopin recorded for the document. It never uses a name that the machine sends.
- It holds only what a launch needs (see [Permissions](#permissions)).

A launch that uses the pull request tools and the git proxy does not get this token (see [Pull request tools](#pull-request-tools)). Pull requests (PRs) and commits give credit to the requester.

## Permissions

Each runner token requests only the following repository permissions. Necessary permissions must be declared on the App and accepted on the installation. Chopin omits optional permissions when they are absent:

| Permission      | Access         | Used for                                                                                                                                                                  |
| --------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contents        | Read and write | Necessary. Fetches code and pushes branches.                                                                                                                              |
| Pull requests   | Read and write | Necessary. Opens and updates PRs, and requests reviewers.                                                                                                                 |
| Metadata        | Read-only      | Automatic. Lets Chopin verify the push access of a user.                                                                                                                  |
| Workflows       | Read and write | Optional. Requested only for repositories in `GITHUB_APP_WORKFLOW_REPOSITORIES`, where it lets builds change `.github/workflows` (see [Workflow edits](#workflow-edits)). |
| Actions         | Read-only      | Optional. Lets builds read the workflow runs of a PR (`gh run list` and `gh run view`).                                                                                   |
| Checks          | Read-only      | Optional. Lets builds read the check runs of a PR (`gh pr checks`).                                                                                                       |
| Commit statuses | Read-only      | Optional. Lets builds read the commit statuses of a PR.                                                                                                                   |

Without **Actions**, **Checks**, and **Commit statuses**, GitHub refuses CI queries with `Resource not accessible by integration`. For browser permissions, see [Repository permissions](authentication.md#repository-permissions).

## Workflow edits

By default, no runner token gets the **Workflows** permission, even when the App declares it. As a result, GitHub refuses each build push with a new commit that adds or changes files under `.github/workflows`. A workflow pushed that way would run with the secrets of the repository. It could also increase the permissions of its own `GITHUB_TOKEN` through `permissions:`, and write branches that the checks of Chopin would not allow.

Builds and rebuilds get this constraint before they start. These rules apply:

- A build blocks each task that needs a workflow change.
- A rebuild reports it in `report_rebuild`, as the blocker of an outstanding task or in its summary.

The message is: `Workflow edits are off for OWNER/REPO, so Chopin's builds can't change files under .github/workflows. To allow them, a repository admin asks whoever runs this Chopin to add OWNER/REPO to GITHUB_APP_WORKFLOW_REPOSITORIES.`

To let builds edit workflows in a specific repository, add it to `GITHUB_APP_WORKFLOW_REPOSITORIES`, and restart Chopin. This variable is a list of `OWNER/REPO` names, separated by commas, and not case-sensitive. These rules apply:

- Do this only when the administrators of the repository ask for it.
- In that repository, use secrets scoped to an [environment](https://docs.github.com/en/actions/managing-workflow-runs-and-deployments/managing-deployments/managing-environments-for-deployment), and a read-only default `GITHUB_TOKEN`.
- The list matches by repository name. As a result, remove an entry if the repository is renamed, transferred, or deleted. Then a new repository that uses that name again does not get the permission to edit workflows.

GitHub checks the **Workflows** permission only on commits that are new to the repository. A launch can still point a branch at an existing workflow commit in the repository, or build on top of it. An example is a different branch or the head of a fork PR. Then its `on: push` workflows run with the secrets of the repository. To protect each repository that Chopin builds in, apply these controls:

- **Scope secrets to [environments](https://docs.github.com/en/actions/managing-workflow-runs-and-deployments/managing-deployments/managing-environments-for-deployment):** Require reviewers or deployment branch rules, not secrets for the full repository.
- **Set the default `GITHUB_TOKEN` to read-only:** Give write access only in the specific workflows that need it (see [`permissions`](https://docs.github.com/en/actions/writing-workflows/workflow-syntax-for-github-actions)).
- **Protect the default branch with a ruleset that closes both pushes and merges by `GITHUB_TOKEN`:** Do one of these things:
  - Restrict updates to bypass actors that do not include GitHub Actions.
  - Require at least one approving review, with **Allow GitHub Actions to create and approve pull requests** turned off.

  A ruleset applies to each person who is not on its bypass list.

<a id="set-it-up"></a>

## Configure the App identity

Give the Chopin server the numeric ID of the App, and a way to sign as the App. These rules apply:

- On Azure, keep the key in Key Vault. There, the server can sign with it, but can never read it ([Keep the key in Azure Key Vault](#keep-the-key-in-azure-key-vault)).
- On other hosts, install the key file on the server ([Configure the App ID and private key](#configure-the-app-id-and-private-key)).

### Before you begin

Make sure that you have these items:

- An account that is an organization owner, a GitHub App manager, or a personal App owner.
- Access to edit the environment of the Chopin server, and to restart the service.
- A registered GitHub App (see [Register the GitHub App](self-hosting.md#register-the-github-app)).

### Configure the App ID and private key

1. Open the settings of your GitHub App at `https://github.com/settings/apps/APP_SLUG`. For an organization App, use `https://github.com/organizations/ORG/settings/apps/APP_SLUG`.
2. Under **Permissions & events**, make sure of these settings: **Contents** and **Pull requests** are **Read and write**, and **Actions**, **Checks**, and **Commit statuses** are **Read-only**. If you changed a setting, save your changes. Then accept the updated permissions on each account where the App is installed.
3. Under **General > About**, copy the numeric **App ID**, not the OAuth Client ID.
4. Under **Credentials > Key pairs**, click **Generate a private key**. GitHub downloads `APP_SLUG.DATE.private-key.pem`, where `APP_SLUG` is the URL slug of your App and `DATE` is the date.
5. Verify the fingerprint of the key:

   ```bash
   openssl rsa -in DOWNLOADED_KEY.pem -pubout -outform DER \
     | openssl sha256 -binary \
     | openssl base64
   ```

   Replace `DOWNLOADED_KEY.pem` with the path to the downloaded private key file. Make sure that the output matches the fingerprint that GitHub shows.
6. Install the `.pem` file on your Chopin server with mode `0600`, and remove temporary copies. For the Docker image of Chopin, the owner is UID `1000`.

   ```bash
   sudo install -D -m 0600 -o SERVICE_USER UPLOADED_KEY.pem /etc/chopin/github-app.pem
   rm UPLOADED_KEY.pem
   ```

   Replace the following:
   - `SERVICE_USER`: the Linux user that runs Chopin (`1000` for the Docker image).
   - `UPLOADED_KEY.pem`: the temporary path where you copied the key file.
7. Add `GITHUB_APP_ID` to the environment file of Chopin. Also add either `GITHUB_APP_PRIVATE_KEY_FILE`, or an inline `GITHUB_APP_PRIVATE_KEY` with `\n` line breaks, but never both. Make sure that `GITHUB_APP_SLUG` matches the URL slug of the App.

   ```dotenv
   GITHUB_APP_ID=APP_ID
   GITHUB_APP_PRIVATE_KEY_FILE=/etc/chopin/github-app.pem
   ```

   Replace `APP_ID` with the numeric App ID from step 3. In Docker, mount `--volume /etc/chopin/github-app.pem:/run/secrets/github-app.pem:ro`, and set `GITHUB_APP_PRIVATE_KEY_FILE=/run/secrets/github-app.pem`.
8. Restart Chopin. At startup, the server validates the key format. It stops immediately in these cases:
   - `GITHUB_APP_ID` is not numeric.
   - A key is missing, or the server cannot read it.
   - More than one key variable is set.
   - The PEM data is not RSA.

To make sure that token minting works, start a pool launch. Then look in the server logs for one redacted line for each token that Chopin made:

```text
chopin: GitHub App token (run build) for machine MACHINE_ID in octo-org/score, run RUN_ID, document DOCUMENT_ID, for mona
```

In this log line:

- `MACHINE_ID` is the machine ID of the pool runner.
- `RUN_ID` is the run ID of the build or investigation.
- `DOCUMENT_ID` is the UUID of the Chopin document.

### Keep the key in Azure Key Vault

GitHub recommends that you store the private key of the App in a key vault, and make it sign-only. See the [best practices for creating a GitHub App](https://docs.github.com/en/apps/creating-github-apps/about-creating-github-apps/best-practices-for-creating-a-github-app). With `GITHUB_APP_KEY_VAULT_KEY` set, Chopin sends Key Vault the SHA-256 of each App token that it signs, and Key Vault signs it. These rules apply:

- The private key never leaves the vault. As a result, nobody can copy it from the server, its files, or its backups.
- A person who takes control of the server can still sign as the App while they control it.
- The App tokens and installation tokens that Chopin already issued continue to work until they expire or are revoked. They expire after ten minutes and one hour at most.

Before you begin, make sure that you have these items:

- The [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli), signed in with `az login`.
- A Key Vault, and the permission to import keys into it (for example, the **Key Vault Crypto Officer** role on the vault).
- The permission to create a custom role and assign it (**Owner**, **User Access Administrator**, or **Role Based Access Control Administrator** on the scope).
- A managed identity on the host that runs Chopin (an Azure VM, App Service, or Container Apps), and its object (principal) ID.

To keep the key in Key Vault, do these steps:

1. Make a private key on GitHub, and check its fingerprint. For the procedure, see steps 1 to 5 of [Configure the App ID and private key](#configure-the-app-id-and-private-key).
2. Import the key into the vault as a key that can only sign:

   ```bash
   az keyvault key import --vault-name VAULT --name github-app --pem-file DOWNLOADED_KEY.pem --ops sign
   ```

   Replace `VAULT` with the name of your vault. The command prints the `kid` of the key, which is the key identifier, for example `https://VAULT.vault.azure.net/keys/github-app/VERSION`.
3. Delete each local copy of the downloaded `.pem` file. On Linux, `shred -u DOWNLOADED_KEY.pem` writes over the file before it deletes it.
4. Let the managed identity of the server sign with that key, and do nothing more. The procedure depends on the permission model of your vault:

   - **Azure role-based access control** (the default for new vaults): Create a role with only the sign action. Then assign it on the key itself:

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

   - **Access policies:** Give only the sign permission. An access policy applies to each key in the vault, so keep the key of the App in a vault of its own:

     ```bash
     az keyvault set-policy --name VAULT --object-id PRINCIPAL_ID --key-permissions sign
     ```

   Replace `SUBSCRIPTION_ID` with the ID of your subscription. Replace `PRINCIPAL_ID` with the object (principal) ID of the managed identity.
5. Set the ID of the App and the key identifier in the environment of Chopin. Remove each `GITHUB_APP_PRIVATE_KEY` or `GITHUB_APP_PRIVATE_KEY_FILE`:

   ```dotenv
   GITHUB_APP_ID=APP_ID
   GITHUB_APP_KEY_VAULT_KEY=https://VAULT.vault.azure.net/keys/github-app/VERSION
   ```

   Replace `APP_ID` with the numeric App ID. Replace `VERSION` with the version at the end of the `kid` from step 2. If the host has more than one managed identity, also set `AZURE_CLIENT_ID` to the client ID of the identity that you gave the role.
6. Restart Chopin. When it starts, it signs one App token with the key. Then it asks GitHub which App the token belongs to (`GET /app`). These rules apply:
   - Key Vault can refuse or not have the key, or GitHub can refuse it as the key of `GITHUB_APP_ID`. Then startup stops with the reason and the correction.
   - If Key Vault or GitHub is busy, limits the rate, or is not available, Chopin starts. It logs `chopin: the GitHub App's key can't be checked now` or `chopin: GitHub can't confirm the GitHub App's key now`, and uses the key after they answer.
7. Start a pool launch. Make sure that the server logs its `chopin: GitHub App token` line. [Configure the App ID and private key](#configure-the-app-id-and-private-key) shows this line after its steps. If you admit people by organization or team, also sign in as one of them. Do these steps next:
   - If both checks pass, delete the previous key under **Credentials > Key pairs** on GitHub, and each copy of its `.pem` file.
   - If a check fails, set the previous key setting again (`GITHUB_APP_PRIVATE_KEY_FILE`, or `GITHUB_APP_KEY_VAULT_KEY` with the previous version). Restart Chopin, and read the server log for the reason.

While Key Vault cannot sign, each request that acts as the App answers as if GitHub were not available. Examples are the token of a pool launch, and organization and team admission. The server logs `chopin: could not sign the GitHub App's token` with the reason from Key Vault, one time each minute at most.

## Guest launches

Each Planner, build, and investigation on a pool VM runs as an isolated **guest launch**, under the identity of its requester. These rules apply:

- **Credited requester:** Builds and investigations give credit to the person who clicks **Build plan**, **Build**, **Retry**, or **Run**. For a Planner without a machine, Chopin gives credit to the person who first requested work from it. To open the document does not request work.
- **Checked again at each mint and renewal:** At each token mint and renewal, Chopin checks again the instance admission and the repository push access through the App. For requesters who are signed out, Chopin checks organization and team admission through the App. This needs **Members: Read-only**.
- **Live sign-in for Planners:** A pool Planner attaches through the live Chopin sign-in of its requester. These rules apply:
  - If the requester signs out of the browser while a turn runs, that turn finishes on their sign-in. The Planner starts no new turn until they sign in again.
  - A sign-out everywhere, or a loss of access, ends the Planner immediately.
  - The Planner needs AI launches for each turn (`ai-credentials` and `turn-launches`; see [Whose account each model call runs on](hosted-agent.md#whose-account-each-model-call-runs-on)).
- **Scoped to the document and revoked at exit:** Pool runners get tokens only while they serve that document (`open` or `closing`). Chopin revokes the tokens at GitHub when the work ends or moves, or when the runner becomes spent or revoked.
- **Only on the machine of the run:** A build or an investigation gets a token only on the machine that its run record names. Chopin checks this when the machine asks for the token, and again when the token goes out. These rules apply:
  - A run that waits in the line gets no token. A run that moved to a different machine while Chopin made its token also gets none.
  - Chopin refuses the request immediately, and revokes at GitHub each token that it made. It tries again in the background while GitHub does not answer.
- **Builds start from GitHub:** Each build clones from GitHub: the recorded commit of the plan, or the head of the default branch. If the recorded commit is missing on GitHub, Chopin refuses with `plan-source-unavailable` (`"Push it, or rebuild the plan."`).

## Refusals

If Chopin cannot make an App token, the launch never starts, and never uses a personal token instead. The following table lists the refusal codes:

| Code                   | Cause                                                                                                                                                                                                 | Correction                                                                                                                                                             |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `no-grant`             | `GITHUB_APP_ID` or the key of the App is missing on the server.                                                                                                                                       | Complete [Configure the App identity](#set-it-up).                                                                                                                     |
| `app-cannot-push`      | The App is not installed on the repository, is suspended, does not have the permissions, or has an incorrect slug. Or, the repository was deleted, or its name now belongs to a different repository. | Install the App, approve the permission updates, or correct `GITHUB_APP_SLUG`. For a deleted or replaced repository, start a document in the repository that you mean. |
| `starter-cannot-push`  | The requester does not have write access, changed GitHub accounts, or failed admission.                                                                                                               | Give write access to the repository, and try again.                                                                                                                    |
| `repository-forbidden` | A legacy machine that is not in the pool requested a repository check (`purpose: "check"`).                                                                                                           | Use a pool VM that the server owns.                                                                                                                                    |
| `run-unknown`          | The run ended, waits in the line, moved to a different runner, or has a different repository as its target.                                                                                           | If the run waits in the line, do nothing. Chopin puts it on a machine, which then gets its token. If the run ended, start it again.                                    |

Under `AUTH_MODE=local`, Chopin never makes machine GitHub tokens.

## Rotate the key

A GitHub App holds up to 25 private keys at the same time. Always install the replacement key before you delete the old key:

1. Make, verify, and install the replacement `.pem` file (steps 4 to 6 of [Configure the App ID and private key](#configure-the-app-id-and-private-key)). It replaces `/etc/chopin/github-app.pem`.
2. Restart Chopin. In Docker, create the container again, so that it uses the updated bind mount.
3. Start a pool launch, and make sure that the token mint log line shows.
4. Delete the old key under **Credentials > Key pairs** on GitHub.

With Key Vault, keep the old key until the new key works:

1. Make the replacement on GitHub, and import it as a new version of the same key. For the procedure, see steps 1 to 3 of [Keep the key in Azure Key Vault](#keep-the-key-in-azure-key-vault).
2. Set `GITHUB_APP_KEY_VAULT_KEY` to the identifier of the new version, and restart Chopin.
3. Start a pool launch, and make sure that its `chopin: GitHub App token` log line shows. If you admit people by organization or team, also sign in as one of them.
4. Delete the old key on GitHub, and disable the old version in the vault.

If step 3 fails, set `GITHUB_APP_KEY_VAULT_KEY` to the identifier of the old version again. Restart Chopin, and read the server log for the reason.

If a key leaks, do the same steps immediately. When you delete the leaked key, GitHub makes no new tokens with it. Existing tokens expire within 1 hour.

## Pull request attribution

Chopin gives credit for commits and PRs that the pool creates as follows:

- `APP_SLUG[bot]` (`BOT_ID+APP_SLUG[bot]@users.noreply.github.com`) is the author of commits and PRs.
- Chopin tells the agent to do these things:
  - End the PR description with `Requested by @LOGIN in DOCUMENT_URL. Built by a coding agent with Chopin's GitHub App.` When there is no requester login, it uses `a teammate` instead of `@LOGIN`.
  - Request a review from the requester.
  - Add `Co-authored-by: NAME <USER_ID+LOGIN@users.noreply.github.com>` to each commit.

In these templates:

- `APP_SLUG` and `BOT_ID` are the URL slug and the numeric bot user ID of the GitHub App.
- `LOGIN`, `NAME`, and `USER_ID` are the GitHub login, the display name, and the numeric GitHub user ID of the requester.
- `DOCUMENT_URL` is the URL of the Chopin document.

## Pull request tools

This section is for operators who let launches open and edit pull requests. It tells what each tool does, and how to enable the tools. It also tells which branches the tools act on, and what each refusal means. An agent reads the arguments of each tool in the own description of the tool on `/mcp`.

With `GITHUB_TOOLS=on`, the `/mcp` endpoint of Chopin offers launches on pool machines four tools. These tools act as the App, in the own repository of the launch:

| Tool                  | What it does                                                                                                                                                                                                                     |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `open_pull_request`   | Opens a draft pull request from a branch that the document pushed through Chopin, and asks the requester to review it.                                                                                                           |
| `update_pull_request` | Changes the title or the body of one of the own pull requests of the document. It never changes the base, the state, the draft status, or the head.                                                                              |
| `read_pull_request`   | Reads the title, body, and state of a pull request. It also reads whether its head branch is in this repository (`headInRepository`), the mergeability, and the check runs, commit statuses, and workflow runs (up to 100 each). |
| `read_branch_rules`   | Reads the rulesets and branch protection rules that apply to one branch.                                                                                                                                                         |

The tools accept the same argument names as the own MCP server of GitHub. `owner` and `repo` are optional. When you give them, they must name the repository of the launch. `GET /api/connector/version` advertises `gitPush: true` and `githubTools: true` when all these conditions are true:

- `AUTH_MODE=hosted`.
- `GIT_RELAY` is not `off`.
- The git proxy of Chopin has pushes enabled (`GIT_PROXY_SECRET` and `GIT_PROXY_PUSH=on`).
- `GITHUB_TOOLS=on`.
- The App key is configured.
- Durable machine storage is configured.

Connectors act on the `github-tools` declaration of a launch only when two conditions are true. The git relay of the launch pushes through the git proxy of Chopin, and the server advertises `githubTools: true`. Then they do not give the App token, and set `CHOPIN_GITHUB_TOOLS=1`. These rules apply to `POST /api/connector/github-token`, whatever `GITHUB_TOOLS` is:

- It refuses requests from protocol 9 or later with `github-token-forbidden` (HTTP `403`) when `uses` includes `"github-tools"`.
- Requests without `"github-tools"`, and connectors with protocol 8 or earlier, are not refused for this reason. The usual launch checks of the endpoint still apply to them.

### Before you begin

Make sure of these conditions:

- `GITHUB_APP_ID` and the key of the App are set ([Configure the App identity](#set-it-up)). The key is in Key Vault (`GITHUB_APP_KEY_VAULT_KEY`), in a private key file (`GITHUB_APP_PRIVATE_KEY_FILE`), or inline (`GITHUB_APP_PRIVATE_KEY`). Chopin does not start with `GITHUB_TOOLS=on` without them.
- The App has **Pull requests: Read and write** and **Contents: Read** on the repository. These rules apply:
  - The one signer of Chopin makes the tokens of the tools. It makes them for the repository that the document was made for, by the GitHub number of that repository. The tokens stay on the Chopin server.
  - For `read_pull_request` to report checks, also give the App read access to **Checks**, **Commit statuses**, and **Actions**. Without one of them, the tool reports that part as not available, and names the permission.
- The git proxy of Chopin runs. A branch counts as the branch of a document only after the proxy records the push of the document to it. As a result, without the proxy, `open_pull_request` refuses each branch.

<a id="turn-on-the-pull-request-tools"></a>

### Enable the pull request tools

1. Add the following line to the environment file of Chopin:

   ```dotenv
   GITHUB_TOOLS=on
   ```

2. Restart Chopin.

Make sure that Chopin started. Two values stop Chopin at startup: a value other than `on` or `off`, and `on` without the key of the App. The error names the setting. Then make sure that the agent of a launch lists `open_pull_request` among the tools on `/mcp`.

To disable the tools, set `GITHUB_TOOLS=off`, or remove the line, and restart Chopin. These things then occur:

- `/mcp` stops to list the pull request tools.
- `GET /api/connector/version` no longer advertises `githubTools: true`. As a result, connectors no longer act on the `github-tools` declaration of a launch, and launches continue to get an App token.
- Whatever that setting is, a `POST /api/connector/github-token` request from protocol 9 or later whose `uses` field includes `"github-tools"` still gets `github-token-forbidden`.

`GIT_RELAY=off` also removes `githubTools: true` from the version answer, because the tools depend on pushes through the relay ([Settings](self-hosting.md)). `/mcp` still lists the tools, and launches continue to get an App token.

### Which branches and pull requests are the document's

- **Opening:** `open_pull_request` opens a pull request only from a branch that the document pushed through Chopin. The tip of the branch must still be the last push of the document there. These rules apply:
  - Chopin refuses with `branch-moved` a branch with a commit pushed outside Chopin, or a branch that was deleted and created again at a different commit.
  - Chopin cannot tell a branch deleted and created again outside Chopin at the same commit from the own branch of the document. Its content is then still the push of the document.
- **Editing:** `update_pull_request` edits a pull request in two cases. One case is a pull request that the document opened, while its branch still holds the work of the document. The other case is a pull request whose branch and latest commit are the own push of the document. A pull request from a fork is never the pull request of the document, even when its branch has the same name.
- **Changes outside Chopin:** The branch of a document can be deleted. Or, its tip or the head of the pull request can stop to descend from the last push of the document. Then the pull request of the document is no longer its own. These rules apply:
  - The first edit that finds this change gets `branch-changed`. Chopin then drops its record of that pull request.
  - A pull request that Chopin has no record of, whose branch no longer matches the last push of the document, gets `not-this-documents`.
- **One write at a time through Chopin:** The tools hold the branch as the git proxy holds it for a push. These rules apply:
  - Pushes during a write of a tool get a refusal that you can try again.
  - Tools return `branch-busy` while a push holds the branch.
  - Immediately before each GitHub write, the tool renews its hold and checks that the launch is live. If not, it returns `hold-lapsed`, and sends nothing.
  - A lapsed hold never gets the branch again, even if the branch is free. The branch store checks the expiry on its own clock, and also on the clock of the server.
- **Time margin:** A write to GitHub starts only when its hold has at least 25 seconds left. This is the request timeout of GitHub (15 seconds), plus 10 seconds, because Chopin assumes that the clocks of its servers agree within 10 seconds. The answer from GitHub to `open_pull_request` can come after the hold ended, or the record of the branch can change during that time. Then Chopin records nothing, tries to close the pull request, and answers `hold-lapsed`. The answer tells whether the close worked.
- **Edits that people make on GitHub:** The endpoints of GitHub accept a branch name and a pull request number, not a commit SHA. As a result, Chopin cannot make its writes atomic with external pushes to GitHub. These rules apply:
  - If the response from GitHub names a pull request from a different branch, base, or repository than requested, Chopin returns `github-unavailable`. It does not close or record anything.
  - If GitHub opens the requested pull request at a commit that is different from the commit that Chopin checked, Chopin returns `branch-moved`. It tries to close the pull request, and reports whether the close succeeded. If not, close it manually on GitHub.
  - An external push between the check of Chopin and an edit of a title or a body leaves the edit on the updated pull request.

### Credit and audit

Chopin writes the attribution line itself, at the end of the body: `Requested by @LOGIN in DOCUMENT_URL. Built by a coding agent with Chopin's GitHub App.` Chopin replaces an earlier attribution line in the body, including one that the agent pasted. As a result, the body has exactly one. Each write logs one line with the run or Planner, the machine, the repository, the document, and the login of the requester. It never logs a token. An example follows:

```text
chopin: open_pull_request for run RUN_ID on machine MACHINE_ID in octo-org/score, document DOCUMENT_ID, for mona: #123 opened
```

In this line, `RUN_ID`, `MACHINE_ID`, and `DOCUMENT_ID` are the IDs of the run, the pool machine, and the Chopin document. `mona` is the login of the requester. The line of a Planner shows `planner` instead of `run RUN_ID`.

### Tool refusals

Each refusal returns a `code`, and a `message` that tells what to do.

| Code                                     | Cause                                                                                                                                                                                                                                                                             | Correction                                                                                                         |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `branch-not-owned`                       | The document never pushed the branch through Chopin, or a different document created it since then.                                                                                                                                                                               | Push the work to a new branch, and open the pull request from it.                                                  |
| `branch-moved`                           | The branch has commits that the document did not push through Chopin, or it was deleted and created again.                                                                                                                                                                        | Push the work to a new branch, and open the pull request from it.                                                  |
| `not-this-documents` / `branch-changed`  | `not-this-documents`: Chopin has no record of the pull request for the document, and its branch does not match the last push of the document. `branch-changed`: an edit found that the branch of the recorded pull request changed outside Chopin, and Chopin dropped the record. | Open a new pull request from a branch that the document pushes.                                                    |
| `branch-busy`                            | A push, or a different pull request write, to that branch is in progress.                                                                                                                                                                                                         | Try again soon.                                                                                                    |
| `hold-lapsed`                            | Nothing is recorded. One of these occurred: the hold of the tool on the branch lapsed, or the launch ended, before the tool wrote to GitHub. Or, GitHub answered after the hold ended.                                                                                            | Try again. If the answer tells that Chopin could not close a pull request, close it on GitHub.                     |
| `repository-moved`                       | The name of the repository now goes to a different repository on GitHub: it was renamed, moved, or replaced.                                                                                                                                                                      | Start a document in the repository that you mean. Chopin acts only in the repository that a document was made for. |
| `turn-required`                          | A Planner called a write tool outside a turn, so Chopin cannot give credit to anyone.                                                                                                                                                                                             | Make the call in a turn.                                                                                           |
| `read-only-run`                          | A prototype run tried to write.                                                                                                                                                                                                                                                   | Open the pull request from a build or an investigation. A prototype run only reads.                                |
| `person-cannot-push`                     | The requester does not have write access, or their GitHub login now belongs to a different person.                                                                                                                                                                                | Give the requester write access, or tell them to sign in to Chopin again.                                          |
| `app-not-installed` / `app-cannot-write` | The App is not installed on the repository, is suspended, or does not have a permission that the message names.                                                                                                                                                                   | Install or resume the App, or give the named permission.                                                           |
| `repository-mismatch`                    | `owner` and `repo` name a different repository.                                                                                                                                                                                                                                   | Omit them, or name the repository of the launch.                                                                   |
| `repository-forbidden`                   | Chopin cannot confirm that the requester of the launch has read access to the recorded repository.                                                                                                                                                                                | Make sure that the requester has read access on GitHub, and then try again.                                        |
| `invalid-branch` / `same-branch`         | `head` or `base` is not one branch name as git names it (for example, it has an `owner:` or `refs/heads/` prefix), or both name the same branch.                                                                                                                                  | Name each branch as git does, for example `chopin/my-change`, and use two different branches.                      |
| `pull-request-not-found`                 | The repository has no pull request with that number.                                                                                                                                                                                                                              | Examine the number, and then try again.                                                                            |
| `tools-unavailable`                      | The launch has no pull request tools on this server.                                                                                                                                                                                                                              | Use `gh` with the GitHub token of the launch, as the message tells.                                                |
| `launch-required`                        | The own token of a person called a tool.                                                                                                                                                                                                                                          | Use the own tools of GitHub with your own account.                                                                 |
| `github-refused` / `github-unavailable`  | GitHub refused the request (its explanation follows), or did not answer.                                                                                                                                                                                                          | Correct what the explanation of GitHub names, or try again in a minute.                                            |

<a id="whats-next"></a>

## Next steps

- To configure pool machines and runner limits, see [Hosted runner pool and `chopin` CLI](chopin-cli.md).
- To review the environment variables of the server, see [Self-hosting](self-hosting.md).
