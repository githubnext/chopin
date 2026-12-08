# Chopin

Chopin is a GitHub Next research prototype where teams and an AI **Planner** write technical documents together. Use it for technical specifications, implementation plans, Requests for Comments (RFCs), and decision records linked to a GitHub repository.

People own the document and every decision. The Planner reads your repository and proposes edits to the document. When the codebase cannot settle a choice, the Planner opens a Decision card. For background on the project, see the [GitHub Next project post](https://githubnext.com/projects/chopin/).

> [!IMPORTANT]
> Chopin is experimental research software, not a supported GitHub product or production service. Expect incomplete workflows, operational limits, and breaking changes.

There is no public Chopin server. To run Chopin on your computer, see [Run locally](#run-locally). To deploy your own server, see [Self-hosting](docs/self-hosting.md).

https://github.com/user-attachments/assets/9ebf0901-6255-47c3-adb3-e905e8f6cab4

## What Chopin does

Each document links to one GitHub repository and has three views:

- **Document:** People and the Planner edit one shared rich-text document. Chopin saves the document as Markdown. Live cursors show who edits the document, and Chopin highlights recent Planner edits for a short time.
- **Chat:** The team writes messages next to the document, and the Planner reads these messages. When you are the only person in a document, each message goes directly to `@chopin`. When more people are in the document, [Chat](docs/chat.md) waits for a natural pause. If a person mentions `@chopin`, Chat does not wait.
- **Decisions:** Chopin saves answers to open questions and accepted comments as records. Each record shows who made it, and the records are separate from the document text. Later edits cannot change what the team decided.

https://github.com/user-attachments/assets/9f429bf0-762d-4d8b-871b-493dbb14c03c

**Research and investigations:** To start background web research from a brief, type `/research` in a document. Chopin publishes each finished report as a child document with its own Document and Decisions views. To run a codebase investigation on the hosted runner pool, type `/investigate`. The investigation reads one fixed Git commit, and Chopin publishes the results with interactive tables and charts.

https://github.com/user-attachments/assets/72a85be8-685f-4d60-9937-b3855b46cebe

**Builds from a plan:** Select **Build plan**. The Planner then writes a task graph and starts a coding agent on the hosted runner pool. The coding agent clones the repository in an isolated session and does the tasks. Then it opens pull requests that credit you. External coding agents can also connect through Model Context Protocol (MCP) at `/mcp`. They can read and edit documents, answer Decisions, and build plans.

**Planner backends:** The default backend is `HARNESS=copilot-sdk`. With this backend, the Planner runs on GitHub Copilot inside the server and has read-only repository tools. It edits only the Chopin document. It cannot run shell commands or push to GitHub. Two other backends are available:

- **`HARNESS=remote`:** Runs the Planner on the hosted runner pool, or on an external client through `/api/v1/agent`. See [Hosted runner pool](docs/chopin-cli.md) and [Agent connection](docs/agent-connection.md).
- **`HARNESS=atomic`:** Runs an Atomic session without a sandbox, as the server user. Chopin blocks the shell tools and the tools that write files. Local reads, extensions, and MCP servers use the access of the server user. Before you enable this backend, read [Choose and trust a harness](docs/self-hosting.md#choose-and-trust-a-harness).

## Hosted runner pool

If a server has a runner pool, Chopin runs remote Planners, codebase investigations, and builds on Linux and Windows virtual machines (VMs). The server manages these VMs. You do not install a command-line interface (CLI), and you do not connect your own computer. The pool gives these capabilities:

- **One VM per document:** The first launch for a document claims a ready VM from the pool. Each Planner turn, investigation, and build runs on that VM in its own sandbox. On Linux, the sandbox is a Microsoft eXecution Container (MXC). On Windows, the sandbox is a Windows isolation session. When the work is complete, Chopin retires the VM and replaces it with a new VM.
- **One operating system (OS) per document:** Before the document's Planner starts, you can choose **Linux** or **Windows** in the Chat composer. The Planner starts at the first message to the Planner or at its first turn, whichever comes first. After that, all work for the document runs on that OS. To work on the other OS, choose **New document on Windows** (or **Linux**) from the same menu.
- **Runner sizes that operators set:** Operators choose the runner size for each OS on the **Runners** page (`/runners`). The default size is 8 vCPU and 32 GB RAM. The page shows the **Running**, **Idle**, and **Queued** counts for Linux and Windows.
- **Your AI accounts:** Connect your AI accounts one time on `/ai-accounts`. Chopin sends model calls through its own proxy, so your API keys never leave the server.

To configure and operate a runner pool, see [Hosted runner pool and `chopin` CLI](docs/chopin-cli.md) and [Isolated agent sessions](docs/sessions/README.md).

## Collaborate with the Planner

Write your messages in Chat. To get an immediate reply, mention `@chopin`. The following table shows how Chopin responds to common messages:

| Message                              | What happens                                                                                                                                      |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `should we cover the export format?` | Chopin saves the message in Chat as context for the Planner. If you are alone, the Planner replies immediately. In a group, it waits for a pause. |
| `@chopin`                            | Chopin starts the Planner immediately. The Planner replies to the recent messages.                                                                |
| `@chopin draft the export section`   | Chopin starts the Planner immediately with that request.                                                                                          |
| `@chopin compare #Release plan`      | The Planner reads the linked document at its latest revision. Then it replies in this Chat.                                                       |

To link an item, type `#` in Chat. You can link documents in the same repository, research child documents, headings, Decisions, and repository files. A link stays correct after you rename its target. Chat messages also give a title to an untitled document. They do not change a title that a person set.

Each Planner turn and each background worker uses the AI account of the person who started it. Under `copilot-sdk`, it uses that person's GitHub Copilot seat. For more information, see [Chat, the Planner, and research](docs/chat.md) and [Hosted agent (Planner)](docs/hosted-agent.md).

## Run locally

Do these steps to run Chopin on your development machine.

### Before you begin

Make sure that you have these items:

- **Bun 1.4.5.** If you use [mise](https://mise.jdx.dev), `mise.toml` selects this version automatically.
- **Docker Engine** with Docker Compose, for local PostgreSQL.
- **A GitHub App** that you register for your local instance.
- **A GitHub account** with push or admin access to a test repository. The account also needs a GitHub Copilot seat for the default Planner.
- **An `OPENAI_API_KEY` or `JEV_API_KEY`** for the helper model. The helper model controls the turns in Chat and finds decisions. You need it when `AGENT=on`.

### 1. Register a GitHub App

Create a GitHub App with these URLs:

```text
Homepage:  http://127.0.0.1:8787
Callback:  http://127.0.0.1:8787/auth/github/callback
Setup URL: http://127.0.0.1:8787/auth/github/setup
```

Configure these settings on the App:

1. Enable expiring user authorization tokens.
2. Disable OAuth during installation.
3. Disable webhooks.
4. Grant these repository permissions:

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

   To learn why Chopin needs each permission, see [Repository permissions](docs/authentication.md#repository-permissions).

If you limit sign-in with `GITHUB_ALLOWED_ORGANIZATIONS` or `GITHUB_ALLOWED_TEAMS`, also grant this permission:

```text
Members:         Read-only
```

Then install the App on each organization. For more information, see [Organization admission](docs/authentication.md#organization-admission).

### 2. Install dependencies and configure `.env`

Run these commands to install the workspace dependencies, copy the sample environment file, and make a session encryption key:

```bash
bun install
cp .env.example .env
openssl rand -hex 32
```

Set these values in `.env`:

- `GITHUB_APP_SLUG`, `GITHUB_APP_CLIENT_ID`, and `GITHUB_APP_CLIENT_SECRET`
- `SESSION_ENCRYPTION_KEY`: the 64-character hex string from `openssl`
- `OPENAI_API_KEY` or `JEV_API_KEY`

To run without the Planner, background jobs, or a key for the helper model, set `AGENT=off`. External coding agents can still use `/mcp`.

### 3. Start PostgreSQL and Chopin

Run these commands to start PostgreSQL, apply the migrations, and start the development server:

```bash
bun run db:up
bun run migrate
bun run dev
```

`compose.local.yaml` opens PostgreSQL on port `5432`. Use it only on a development machine that you trust. For a server that the network can reach, see [Self-hosting](docs/self-hosting.md).

If port `5432` is in use, start PostgreSQL on a different loopback port. For example, this command uses port `5439`:

```bash
docker run -d --name chopin-db \
  -e POSTGRES_USER=chopin -e POSTGRES_PASSWORD=chopin -e POSTGRES_DB=chopin \
  -p 127.0.0.1:5439:5432 postgres:17
```

Then set `DATABASE_URL` in `.env` to use that port. A custom container has two limits:

- `bun run test:postgres` always connects to `127.0.0.1:5432`, because `package.json` sets that address.
- `bun run db:down` does not remove the custom container.

To stop Chopin, press `Ctrl-C`. To stop and remove the Compose containers, run `bun run db:down`.

### 4. Sign in and create a document

Do these steps to verify the local server and create your first document:

1. Open [http://127.0.0.1:8787](http://127.0.0.1:8787).
2. Sign in with GitHub.
3. When Chopin asks, install the GitHub App on a test repository.
4. Select that repository.
5. Create a document. You can now write in it.

To test live collaboration, open the document in a second browser profile. To test with demo accounts (Lily and Felix) in one browser, [enable local collaborators](docs/authentication.md#rehearse-with-local-collaborators).

For public web search, `/research` calls the Copilot MCP endpoint of GitHub with your GitHub App token. That endpoint might refuse an App that you registered yourself. If the search fails, see [Self-hosting troubleshooting](docs/self-hosting.md#troubleshooting).

## Boundaries and limits

Chopin has these boundaries and limits:

- **GitHub.com only:** Chopin does not support GitHub Enterprise Server.
- **Repository reads:** Under `copilot-sdk`, the Planner reads only the repository of the document. It reads the default branch as it was when the session started.
- **Access and authentication:** Browser users sign in with GitHub and must pass the server allowlist, if there is one. They also need access to the repository through the App installation. A public repository does not make its Chopin documents public. Read access lets a person see documents. Push or admin access lets a person edit documents and run the Planner. See [Authentication and authorization](docs/authentication.md).
- **MCP callers:** MCP callers sign in to Chopin with OAuth and must pass the server allowlist. Chopin reads their repository role with their own sign-in. Older clients can still send a GitHub bearer token, unless the server sets `GITHUB_BEARER=deny`.
- **Data sent to model providers:** Chopin sends document text, Chat messages, and repository excerpts to the active provider. The provider is `copilot-sdk`, `atomic`, or your connected accounts under `remote`. Background workers get only the inputs for their task. Public web research sends only the brief that you submit.
- **Credentials and storage:** Chopin keeps documents, Chat, Decisions, research, jobs, and encrypted credentials in PostgreSQL. `SESSION_ENCRYPTION_KEY` stays outside the database. See [Storage and persistence](docs/storage.md).
- **Helper model and optional features:** When `AGENT=on`, Chopin needs a helper model to pace Chat and to check replies. Set `OPENAI_API_KEY`, `JEV_API_KEY`, or `DECISIONS_MODEL`. Decision cards and research offers from Chat are off by default. To enable them, set `CONVERSATION_PLAN=on`.
- **Single active writer:** One Chopin server process writes to a database at a time. For restarts with zero downtime, run two processes at the same time with `HANDOVER=wait`. See [Deploys nobody can see](docs/zero-downtime-deploys.md).

## Documentation

The guides are grouped by role.

### Use Chopin

The following table lists guides for people who work in Chopin or who connect a coding agent:

| Topic                                                                        | Document                                                   |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Chat, Planner pacing, `/research`, and offers                                | [Chat, the Planner, and research](docs/chat.md)            |
| Raise, compare, and settle Decisions                                         | [Decisions](docs/decisions.md)                             |
| Run codebase investigations on the pool                                      | [Codebase investigations](docs/investigations.md)          |
| Make tracked builds from approved plans                                      | [Build from a plan](docs/implementation-lifecycle.md)      |
| Connect a coding agent (Claude Code, Codex, Copilot CLI, or Atomic) over MCP | [Connect a coding agent over MCP](docs/local-agent-mcp.md) |
| Find what each MCP tool takes, returns, and refuses                          | [Chopin MCP tool reference](docs/mcp-tools.md)             |

### Operate Chopin

The following table lists guides to deploy, secure, and operate a Chopin server and runner pool:

| Topic                                                 | Document                                                                   |
| ----------------------------------------------------- | -------------------------------------------------------------------------- |
| Deploy and operate a Chopin server                    | [Self-hosting](docs/self-hosting.md)                                       |
| Configure GitHub sign-in and allowlists               | [Authentication and authorization](docs/authentication.md)                 |
| Let pool runners push as Chopin's GitHub App          | [GitHub App identity](docs/github-app-identity.md)                         |
| Operate the hosted runner pool (`chopin` CLI)         | [Hosted runner pool and `chopin` CLI](docs/chopin-cli.md)                  |
| Pair Azure pool machines for snapshot images          | [Pair Azure pool machines for snapshot images](docs/pool-image-pairing.md) |
| Build repository bases on pool builders               | [Build repository bases on pool builders](docs/pool-image-bases.md)        |
| Sign or verify pool signed objects                    | [Pool signed objects](docs/pool-signed-objects.md)                         |
| Pool VM isolation (Linux MXC versus Windows sessions) | [Isolated agent sessions](docs/sessions/README.md)                         |
| Linux pool sandboxes (MXC and AppArmor)               | [Linux pool sandboxes (MXC)](docs/sessions/linux.md)                       |
| Windows pool sessions (MXC and session helper)        | [Windows pool sessions (MXC)](docs/sessions/windows.md)                    |
| Overlap restarts with zero downtime                   | [Deploys nobody can see](docs/zero-downtime-deploys.md)                    |
| Serve the git traffic of pool launches through Chopin | [The git proxy](docs/git-proxy.md)                                         |

### Architecture and contribution

The following table lists guides for contributors who work on the codebase, design system, and releases of Chopin:

| Topic                                                | Document                                                                |
| ---------------------------------------------------- | ----------------------------------------------------------------------- |
| Repository map, commands, and engineering rules      | [Working on Chopin](AGENTS.md)                                          |
| System architecture, packages, and trust boundaries  | [Architecture](docs/architecture.md)                                    |
| Channel identity, HTTP routes, and Decisions inbox   | [Repository channels](docs/channels.md)                                 |
| PostgreSQL schema, browser cache, and writer lease   | [Storage and persistence](docs/storage.md)                              |
| Planner harnesses, AI accounts, and credential proxy | [Hosted agent (Planner)](docs/hosted-agent.md)                          |
| Remote Planner WebSocket wire protocol               | [Agent connection](docs/agent-connection.md)                            |
| Durable background jobs and isolated workers         | [Background jobs and workers](docs/background-jobs.md)                  |
| Design tokens, contrast checks, and exceptions       | [Design contract](docs/design-contract.md)                              |
| Copy and patch assistant-ui components               | [Add an assistant-ui element](docs/assistant-ui.md)                     |
| Develop on a remote exe.dev VM                       | [Develop Chopin remotely on exe.dev](docs/exe-dev.md)                   |
| Verify authenticated PR previews with Playwright     | [Test GitHub Next PR previews with Playwright](docs/preview-testing.md) |
| Release the `chopin` CLI                             | [Release the chopin CLI](docs/releasing-cli.md)                         |

## Development

To install the prerequisites, configure `.env`, and start PostgreSQL, follow [Run locally](#run-locally). To verify your changes, run these commands:

```bash
bun test                 # unit and in-memory adapter tests
bun run test:postgres    # PostgreSQL storage contract, lifecycle and OAuth server tests
bun run e2e              # browser and system integration suite
bun run design:behavior  # Playwright design behavior and contrast suite
bun run types            # TypeScript checks across the workspace
bun run build            # build web client and chopin connector
bun run ci               # formatting, lint, token, and design-contract checks
```

To install Chromium, run `bun run e2e:browsers` one time.

On Linux, Chromium also needs system libraries that a new machine does not have. Without them, the first `bun run e2e` fails. Its long output includes `libatk-1.0.so.0: cannot open shared object file`. To find this line, search the output for `libatk`.

Do not use `sudo` for the next command. Playwright asks for your `sudo` password when it runs the package manager. To install the libraries, run this command one time as your normal user:

```bash
bun run e2e:deps
```

To see the packages that it installs, without a change to your system, run `bun run e2e:deps -- --dry-run`. If packages are missing, this command lists them and exits with `1`. When all the packages are installed, it prints `All system dependencies are installed.` and exits with `0`.

The end-to-end (E2E) suite builds the web app. It also starts temporary PostgreSQL databases and Chopin servers automatically. For the full contributor guide, see [Working on Chopin](AGENTS.md).

Report security issues through [SECURITY.md](SECURITY.md). All participation follows the [Code of Conduct](CODE_OF_CONDUCT.md). The source code uses the [MIT License](LICENSE.md).
