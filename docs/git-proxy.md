# The git proxy

This page is for people who run a Chopin deployment. It explains what the git proxy of Chopin does, and how to run it next to the server. It also tells what a git client sees when the proxy refuses a request. It does not cover the launch relay on pool machines, which sends the git traffic of a launch to the proxy.

The proxy serves these requests:

- Fetches (`git-upload-pack`).
- Pushes (`git-receive-pack`), under the branch-ownership and workflow-edit policy of Chopin.
- Read-only Git LFS batch downloads (`operation: "download"`). Git LFS uploads get `403`.

These settings enable the proxy:

- `GIT_PROXY_SECRET` enables the internal routes of the proxy.
- `GIT_PROXY_PUSH=on` on the server advertises `gitPush: true` on `GET /api/connector/version`. Set it only after the proxy that can push is deployed and serves. Launch relays that declare it then push through the proxy with an exchanged `APP_ORIGIN/git` token, not directly to GitHub.

## How the proxy works

The git proxy is a separate process. It speaks the smart HTTP protocol of git, and Git LFS batch downloads, at `APP_ORIGIN/git/OWNER/REPO`. `APP_ORIGIN` is the origin of Chopin, and `OWNER/REPO` is the repository. As a result, a launch on a pool machine can fetch and push its own repository without a GitHub write credential.

For each request, the proxy does these steps:

1. It matches the request exactly. These requests match:
   - `GET …/info/refs?service=git-upload-pack`.
   - `POST …/git-upload-pack` (`application/x-git-upload-pack-request`).
   - `GET …/info/refs?service=git-receive-pack`.
   - `POST …/git-receive-pack` (`application/x-git-receive-pack-request`).
   - `POST …/info/lfs/objects/batch` (`application/vnd.git-lfs+json` or `application/json`, with `"operation": "download"` only).

   The repository name can end with `.git`, or not. A git remote URL can end with `/`, but the HTTP request path has exactly one `/` before the endpoint. Each other path is an unknown repository path.
2. It reads the git token of the launch from the `Authorization` header. The token is a bearer token, or the password of Basic credentials. The proxy verifies the signature with the public keys of the git audience. The machine of the launch exchanges the credential of the launch for that token, for `APP_ORIGIN/git`. See [Launch tokens by token exchange](authentication.md#launch-tokens-by-token-exchange).
3. It asks the Chopin server whether the launch of the token is still live. These rules apply:
   - The server checks the Planner or run, the machine and its token, and the document.
   - It also checks the person that the launch acts for, and the push access of that person to the repository.
   - The server answers from its own records on each request.
   - It names the repository of the launch by its GitHub node ID.
   - It reports whether the run is read-only (prototype `spike` runs cannot push), and its recorded base branch.
   - It reports whether workflow edits are allowed (`GITHUB_APP_WORKFLOW_REPOSITORIES`).
4. It requests a repository installation token from the signer of Chopin. These rules apply:
   - The token is read-only for fetches and LFS downloads.
   - For pushes, the token has `contents: write`. It also has `workflows: write` when `GITHUB_APP_WORKFLOW_REPOSITORIES` lists the canonical repository name and the installation grants it.
   - The signer makes a token by GitHub repository ID, and refuses responses that do not match.
   - The proxy caches the token for that person until 5 minutes before its expiry, or until GitHub refuses it.
   - After GitHub makes a token, Chopin checks the launch records again. If the launch, the machine, or the user ended, it revokes the token immediately. It also does this if the same server process ended one of them after its first check.
5. For pushes (`git-receive-pack`), it does these steps:
   - It parses the pkt-line commands, and does not buffer the packfile.
   - It enforces branch protection (`branches/BRANCH` + `rules/branches/BRANCH`, which need only `contents`/`metadata` read). It also enforces the compare-and-swap ownership of Chopin (`document_refs` and `prBranches`). A document can also fast-forward a branch named for it, whose last path component is its ID (such as `plans/DOCUMENT_ID`), unless another document owns it.
   - It gets hold tokens that the server signs.
   - It streams the pack to a staging ref under `refs/chopin/staging/`, unique for each generation.
   - Unless workflow edits are allowed, it verifies `.github/workflows` through the non-recursive Git Trees API.
   - It sends compare-and-swap commands, or `PATCH force: false` fast-forwards, to GitHub.
   - It settles ownership only from the `report-status` of GitHub.
   - It deletes the staging ref. A sweep at startup and at intervals removes orphaned staging refs, and skips active holds.
6. Immediately before it calls GitHub, it asks the Chopin server the same launch-access question again. As a result, a kept token or a slow request body cannot replace the answer.
7. It sends requests to GitHub at the name that GitHub now gives that node ID. It never sends the `Authorization` or `Cookie` headers of the client, and never follows redirects.
8. It streams the answer from GitHub to the client, and does not buffer large packs.

Each check reads the records of Chopin as they are at that moment, within these limits:

- A fetch that already streams when its launch ends finishes. Chopin refuses the next request of the launch.
- A Git LFS batch download checks launch access again immediately before it returns the object-scoped download URLs of GitHub. It refuses each reply that contains an installation token. After the proxy returns them, those pre-signed URLs stay valid until their expiry at GitHub.
- When Chopin removes a person from its admission, the proxy refuses that person within 30 seconds, as at `/mcp`.
- When a person can no longer push to the repository on GitHub, the proxy refuses that person within 30 seconds. Chopin keeps the answer of GitHub about their access for that time.

The proxy holds the public keys of the git audience, and the installation tokens that it uses to fetch. It does not hold `SESSION_ENCRYPTION_KEY`, the database URL, the private key of the GitHub App, the pool signing key, or any key that signs tokens. It does not start if any of these is in its environment.

## Before you begin

Make sure of these conditions:

- The Chopin server runs with durable machine storage (`STORAGE_DRIVER=postgres`, where machines hold their own GitHub authorization). It also has the key of the GitHub App: `GITHUB_APP_ID`, and one of `GITHUB_APP_KEY_VAULT_KEY`, `GITHUB_APP_PRIVATE_KEY_FILE`, or `GITHUB_APP_PRIVATE_KEY`. Its signer uses this key to make the installation tokens of the proxy.
- Your reverse proxy can send `/git/` paths to an upstream that is different from the rest of `APP_ORIGIN`.
- `openssl` is installed, or you have a different way to make 32 random bytes.

## Run the proxy

1. Make a secret that the server and the proxy share:

   ```sh
   openssl rand -hex 32
   ```

2. Set these variables on the Chopin server, and then restart it:

   ```sh
   GIT_PROXY_SECRET=SHARED_SECRET
   ```

   Replace `SHARED_SECRET` with the value from step 1. It must have at least 32 characters, and must not be equal to `SESSION_ENCRYPTION_KEY`. If Chopin runs in Docker, remove its container and run it again with the new settings. `docker restart` keeps the environment that the container started with. The startup log of the server shows `git proxy: on`.

3. Start the proxy from the same image, with only its own settings:

   ```sh
   APP_ORIGIN=https://chopin.example.com \
   GIT_PROXY_SERVER=http://CHOPIN_SERVER:8787 \
   GIT_PROXY_SECRET=SHARED_SECRET \
   GIT_PROXY_HOST=0.0.0.0 \
   bun apps/server/src/git-proxy/main.ts
   ```

   Replace `CHOPIN_SERVER` with the address where the proxy gets to the Chopin server. Under a zero-downtime deploy, use the internal address of the reverse proxy. As a result, the proxy always gets to the slot that holds the writer lease.

   To run the proxy in Docker from the image of the server, run this command:

   ```sh
   docker run --detach --name chopin-git-proxy --restart unless-stopped \
     --network NETWORK --no-healthcheck --stop-timeout 300 \
     -e APP_ORIGIN=https://chopin.example.com \
     -e GIT_PROXY_SERVER=http://CHOPIN_SERVER:8787 \
     -e GIT_PROXY_SECRET=SHARED_SECRET \
     -e GIT_PROXY_HOST=0.0.0.0 \
     --publish 127.0.0.1:8788:8788 \
     IMAGE bun apps/server/src/git-proxy/main.ts
   ```

   Replace the following:
   - `IMAGE`: the image of the server.
   - `NETWORK`: a Docker network that the container of the server is on. Then `CHOPIN_SERVER` can be the name of that container.

   These rules apply:
   - The default network of Docker gives containers no names that they can use to find each other. `127.0.0.1` in the container of the proxy is the proxy itself.
   - If the container of the server is on no such network yet, create one and connect it: `docker network create chopin`, and then `docker network connect chopin CHOPIN_SERVER`.
   - `--no-healthcheck` disables the health check of the image, which asks the port of the server, not of the proxy.
   - `--stop-timeout 300` gives the proxy the 5 minutes that it needs to finish the requests that it accepted when it stops. The default of Docker is 10 seconds.

   If the proxy cannot start, its log tells what to change:
   - A server that does not serve the routes of the proxy needs `GIT_PROXY_SECRET`.
   - A refusal means that the two `GIT_PROXY_SECRET` values are different.
   - An address that it cannot get to names `GIT_PROXY_SERVER`.

4. In your reverse proxy, send `/git/` to the proxy. In Caddy, add this before the `reverse_proxy` block of the server:

   ```caddyfile
   handle /git/* {
       reverse_proxy GIT_PROXY_ADDRESS:8788
   }
   ```

   Replace `GIT_PROXY_ADDRESS` with the address of the proxy.

5. Make sure that the proxy answers. Request the refs of a repository without a token:

   ```sh
   curl -i 'https://chopin.example.com/git/OWNER/REPO/info/refs?service=git-upload-pack'
   ```

   Any `OWNER/REPO` works, because the proxy asks for the token before it reads the repository of the path. The answer is `401` with the text `Chopin's git proxy needs this launch's git token.`

6. After the proxy that can push runs and you can get to it at `/git/`, enable proxy pushes. Set `GIT_PROXY_PUSH=on` on the Chopin server, with `GIT_PROXY_SECRET` and the key of the GitHub App, and then restart it:

   ```sh
   GIT_PROXY_PUSH=on
   ```

   These rules apply:
   - The startup log of the server shows `git proxy pushes: on`.
   - `GET /api/connector/version` includes `"gitPush": true` when durable machines are configured and `GIT_RELAY` is not `off`. `GIT_RELAY=off` removes `gitPush` together with `gitRelay`.
   - New launches that declare it then send fetches, pushes, and LFS downloads through `/git/OWNER/REPO`, with an exchanged `APP_ORIGIN/git` token. They do not hold a full GitHub App token on the VM.

   Do not set `GIT_PROXY_PUSH=on` while an older proxy that can only fetch still serves `/git/`. Launches that declare it would change to the proxy, and pushes would fail closed (`403` from the old proxy). To roll back, use the opposite sequence:
   1. On the Chopin server, set `GIT_PROXY_PUSH=off`, or unset it, and restart the server. (`GIT_RELAY=off` also removes `gitPush` together with the relay.)
   2. Wait for the active launches to finish.
   3. Roll back or stop the proxy that can push.

## Settings

The proxy reads these environment variables:

| Variable             | Default              | What it controls                                                                                                    |
| -------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `APP_ORIGIN`         | required             | The public origin of Chopin, the same value that the server has. A git token is valid for `APP_ORIGIN` plus `/git`. |
| `GIT_PROXY_SERVER`   | required             | The HTTP address where the proxy gets to the Chopin server, with no user name, password, query, or fragment.        |
| `GIT_PROXY_SECRET`   | required             | The secret that the server also has, with at least 32 characters.                                                   |
| `GIT_PROXY_SIGNER`   | `GIT_PROXY_SERVER`   | The address that makes installation tokens, if a separate signer runs, in the same form.                            |
| `GIT_PROXY_HOST`     | `127.0.0.1`          | The address that the proxy listens on. Set `0.0.0.0` in a container.                                                |
| `GIT_PROXY_PORT`     | `8788`               | The port that the proxy listens on.                                                                                 |
| `GIT_PROXY_DRAIN_MS` | `300000` (5 minutes) | How long the proxy continues to serve requests that it accepted, after it gets `SIGTERM`.                           |

The proxy reads the public keys from the Chopin server when it starts, and every 5 minutes after that. As a result, a rotated key verifies without a restart.

## What a git client sees

When the proxy refuses a git request, it answers with plain text. Refusals from the Git LFS batch handler are JSON, with the text in `message`. git shows the text to its user when it sent credentials. The relay of a launch sends the git token as the password, so git shows the text. With no credentials, git asks for a user name. The following table lists the answers:

| Status | Text starts with                                                      | What to do                                                                |
| ------ | --------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `401`  | `Chopin's git proxy needs this launch's git token.`                   | Send the git token of the launch.                                         |
| `401`  | `This git token isn't one Chopin gave, or it has expired.`            | Renew the token, and try again.                                           |
| `403`  | `Chopin no longer runs the launch this git token is for.`             | Nothing. The launch ended.                                                |
| `403`  | `This launch's machine is no longer Chopin's.`                        | Nothing. The machine was revoked, spent, or paired again.                 |
| `403`  | `This launch's document is archived`                                  | Restore the document to start its work again.                             |
| `403`  | The login of the person, and then why they are not admitted           | The person signs in to Chopin again, or an operator admits them.          |
| `403`  | `A prototype run only reads its repository, so it can't push.`        | To push branches, start an implementation build or a Planner.             |
| `403`  | `Chopin's git proxy serves Git LFS downloads only; LFS uploads`       | Push ordinary git objects. LFS uploads are not allowed.                   |
| `404`  | `unknown repository path`                                             | Fetch or push the own repository of the launch, which the text names.     |
| `405`  | `Only GET reads info/refs.`, or `Only POST reaches`                   | Use the method that git uses for that path.                               |
| `413`  | `This push is larger than Chopin's git proxy allows.` (or LFS body)   | Push less than 2 GiB, or keep LFS batch requests less than 2 MiB.         |
| `415`  | `A fetch is sent as application/x-git-upload-pack-request.` (or push) | Send the smart HTTP content type that git uses for a fetch or a push.     |
| `429`  | `This launch already has its most git requests in flight.`            | Wait until one of the 4 requests of the launch ends.                      |
| `429`  | `This launch reached its push rate limit.`                            | Wait the number of seconds that `Retry-After` gives, and then push again. |
| `503`  | `GitHub is limiting or not answering requests`                        | Wait the number of seconds that `Retry-After` gives, and then try again.  |
| `503`  | `Chopin's git proxy is restarting.`                                   | Try again after a second.                                                 |

## Limits

The proxy applies these limits:

- The proxy accepts 256 requests at the same time at most, across all launches. It checks this before it asks the Chopin server or GitHub anything. Above this limit, it answers `503`.
- After the Chopin server admits a request, its launch has 4 git requests in progress at most.
- GitHub has 60 seconds to answer the headers of a request. A full request to GitHub ends after 60 minutes. After either limit, the client gets `504`, or its answer stops where it is.
- A client that disconnects cancels its request to GitHub, whether or not GitHub answered yet.
- The body of a fetch request is 64 MiB at most after decoding, and 16 MiB at most as gzip.
- The body of a push request is 2 GiB at most after decoding (512 MiB as gzip). A launch can do 30 pushes each minute at most, and create 50 branches at most.
- A Git LFS batch request is 2 MiB of JSON at most, and allows only `"operation": "download"`.
- A client has 2 minutes to send the body of a fetch request.
- A fetch request with protocol version 2 must start with one of the read-only commands `ls-refs`, `fetch`, `object-info`, or `bundle-uri`. The proxy checks the command before GitHub sees any part of the request.

## Audit lines

The proxy logs one line for each fetch, push, or Git LFS batch download, with IDs only:

```text
chopin: git fetch for planner on machine MACHINE_ID in OWNER/REPO (repository NODE_ID), document DOCUMENT_ID, for user USER_ID: sent, BYTES bytes
chopin: git push for run RUN_ID on machine MACHINE_ID in OWNER/REPO (repository NODE_ID), document DOCUMENT_ID, for user USER_ID: OK/TOTAL refs updated
chopin: git lfs download for planner on machine MACHINE_ID in OWNER/REPO (repository NODE_ID), document DOCUMENT_ID, for user USER_ID: COUNT objects
```

It also logs one line for each request that the Chopin server refuses, with the reason. The Chopin server logs each installation token that it makes for the proxy, with the launch, the machine, the repository, the document, and the person.
