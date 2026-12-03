# Chopin

Chopin is a GitHub Next research prototype where people and a repository-aware AI agent write technical documents together. You can use it for implementation plans, technical specs, RFCs, proposals, or decision records.

People guide the document and own every decision. The built-in agent, called the Planner, reads your GitHub repository, proposes edits to the document, and asks the team when the codebase does not settle a choice. Read the [GitHub Next project post](https://githubnext.com/projects/chopin/) for the background behind the project.

> [!IMPORTANT]
> Chopin is experimental research software, not a supported GitHub product or a production service. Expect incomplete workflows, operational limits, and breaking changes.

> [!TIP]
> There is no public Chopin server for general use. Run Chopin on your own machine with the steps below, or host your own server by following [Self-hosting](docs/self-hosting.md).

https://github.com/user-attachments/assets/9ebf0901-6255-47c3-adb3-e905e8f6cab4

## What Chopin does

Each document connects to one GitHub repository and brings three views together.

- **Document.** People and the Planner edit one shared rich-text document saved as Markdown. You see live cursors, who is in the document, and temporary highlights on recent agent edits.
- **Chat.** The team shares a conversation alongside the document. Messages are saved into the Planner's context and help keep untitled documents named. When you are alone in a document, every message goes straight to `@chopin`. In a group conversation, [automatic participation](docs/conversation-initiative.md) waits for a natural opening, while mentioning `@chopin` calls the Planner immediately.
- **Decisions.** Answers to open questions and accepted comments are stored as attributed records separate from the document text. Later edits cannot quietly overwrite what the team agreed on.

https://github.com/user-attachments/assets/9f429bf0-762d-4d8b-871b-493dbb14c03c

**Research.** Type `/research` in a document to start a background research task from your brief. Chopin places a live progress card inline in the document. When the research finishes, Chopin publishes it as a child document under the current document, with its own Document and Decisions views. Child documents do not have their own Chat; the parent document's Chat and Planner read them directly. Pending, failed, and cancelled research tasks stay out of the sidebar navigation.

https://github.com/user-attachments/assets/72a85be8-685f-4d60-9937-b3855b46cebe

**Planner and coding agents.** By default (`HARNESS=copilot-sdk`), the Planner uses GitHub Copilot with read-only repository tools and can edit only the Chopin document. It cannot push to GitHub, edit local files, or run commands. You have two other options:

- Set `HARNESS=atomic` to run each Planner session as a full Atomic session with shell and file access as the server user. See [Self-hosting](docs/self-hosting.md#choose-and-trust-a-harness) before enabling this.
- Set `HARNESS=remote` to run Planner turns in an external client connected to `/api/v1/agent`. See [Agent connection](docs/agent-connection.md).

External coding agents can also connect over MCP (`/mcp`) to create or update documents and implement an approved task plan.

The document format supports any repository-connected technical writing, while the built-in Planner prompts focus on planning.

## Run locally

Install these prerequisites first:

- Bun 1.4.5 (`mise.toml` selects it automatically if you use [mise](https://mise.jdx.dev))
- Docker Engine with Docker Compose (for the local PostgreSQL database)
- A GitHub App you register for your local instance
- A GitHub account with push or admin access to a test repository, plus a GitHub Copilot seat for the default Planner
- An `OPENAI_API_KEY` or `JEV_API_KEY` for the helper model that decides when to reply in Chat (required when `AGENT=on`)

### 1. Register a GitHub App

Create a GitHub App with these local URLs:

```text
Homepage:  http://127.0.0.1:8787
Callback:  http://127.0.0.1:8787/auth/github/callback
Setup URL: http://127.0.0.1:8787/auth/github/setup
```

Configure these settings on the App:

1. Enable expiring user authorization tokens.
2. Disable OAuth during installation.
3. Disable webhooks.
4. Grant these repository permissions, explained in [Authentication](docs/authentication.md#repository-permissions):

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

If you restrict sign-in with `GITHUB_ALLOWED_ORGANIZATIONS`, also grant **Organization permissions > Members: Read-only**, install the App on each allowed organization, and have an owner accept it (see [Organization admission](docs/authentication.md#organization-admission)).

### 2. Install dependencies and configure `.env`

```bash
bun install
cp .env.example .env
openssl rand -hex 32
```

Open `.env` and fill in `GITHUB_APP_SLUG`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `SESSION_ENCRYPTION_KEY` (paste the random hex string from `openssl`), and either `OPENAI_API_KEY` or `JEV_API_KEY`.

To run Chopin without the Planner, background jobs, or a helper-model key, set `AGENT=off`. External coding agents can still use `/mcp`.

### 3. Start PostgreSQL and Chopin

```bash
bun run db:up
bun run migrate
bun run dev
```

`compose.local.yaml` exposes PostgreSQL on port 5432 of your machine, so use it only on a trusted development computer. If port 5432 is already in use, start PostgreSQL on another loopback port (for example `docker run -d --name chopin-db -e POSTGRES_USER=chopin -e POSTGRES_PASSWORD=chopin -e POSTGRES_DB=chopin -p 127.0.0.1:5439:5432 postgres:17`) and update the port in `DATABASE_URL` inside `.env`; note that `bun run test:postgres` hard-codes `127.0.0.1:5432` in `package.json` and `bun run db:down` will not remove a container started by hand. For a network-facing deployment, follow [Self-hosting](docs/self-hosting.md).

Press `Ctrl-C` to stop the local server. Run `bun run db:down` to stop and remove the Docker containers.

### 4. Sign in and create a document

1. Open [http://127.0.0.1:8787](http://127.0.0.1:8787) and sign in with GitHub.
2. Install or update the GitHub App on a test repository when prompted.
3. Pick that repository, create a document, and start writing.

Open the same document in a second browser profile to test real-time collaboration. To try collaboration inside a single browser, [enable local collaborators](docs/authentication.md#rehearse-with-local-collaborators) to open demo accounts (Lily or Felix) in another tab using your own sign-in.

Public web search for `/research` calls GitHub's Copilot MCP endpoint with your GitHub App token. Self-registered Apps may not be accepted by that endpoint. If a web search fails, the research card and server log explain why, and [Self-hosting troubleshooting](docs/self-hosting.md#troubleshooting) lists what to check.

## Collaborate with the Planner

Write in Chat as a team, or mention `@chopin` directly when you want the Planner to respond right away.

| Message                              | What happens                                                                                                                                                 |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `should we cover the export format?` | Chopin saves the message in Chat and includes it in the Planner's context. Alone in a document, `@chopin` replies right away; in a group, it waits its turn. |
| `@chopin`                            | Calls the Planner immediately to respond to recent Chat messages.                                                                                            |
| `@chopin draft the export section`   | Calls the Planner immediately with that specific request.                                                                                                    |
| `@chopin compare #Release plan`      | The Planner reads the referenced document at its latest revision, then replies in the current document.                                                      |

Type `#` in Chat to link other documents in the same repository, published research child documents, headings, Decisions, or repository files. Document links stay intact if you rename a document, and they never change which document the Planner edits. To start research, type `/research` inside the document rather than in Chat.

Chat messages also keep blank or auto-generated document titles up to date without overwriting a title a person set. Under `copilot-sdk`, the first eligible writer to trigger a title update, Planner turn, or research task supplies the document's GitHub App token and Copilot quota until their session ends or the server restarts. There is no manual transfer button. See [Hosted agent](docs/hosted-agent.md#ownership) for ownership and title details.

## Use your own machine

The `chopin` CLI connects a computer or VM you control to your Chopin server. Builds, local investigations, and remote Planner sessions then run on your machine for any repository you can push to.

Your machine needs Linux on x86_64 with KVM or MSHV, or Windows 11 26H2 or later. `chopin` runs every agent, Planner, and build apart, with the agent installed for it, so you do not need to install or sign in to the agent on the host machine: on Linux, inside its own lightweight Linux virtual machine (an [NVX](https://github.com/microsoft/nvx) microVM); on Windows, in a Windows session of its own, never a microVM (see [Agents in Windows sessions](docs/windows-sessions.md)). Install `chopin` and connect from any folder, pointing `CHOPIN_URL` at your server:

```bash
curl -fsSL https://github.com/githubnext/chopin/releases/latest/download/install.sh | sh
CHOPIN_URL=https://your-chopin-instance.example chopin connect --agent copilot
```

On the first run, `chopin connect` pairs your machine, remembers the server URL, and clones repositories on demand when work arrives. Pass `--checkout <path>` if you want it to use an existing local folder instead. By default it runs in your terminal and stops when you close it. On a server or VM, add `--install-service` so it keeps running in the background after you log out.

Pick a built-in coding agent with `--agent`:

| Agent                                                                                               | In its microVMs                                | Connect with      | Tested with Chopin |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------- | ----------------- | ------------------ |
| [GitHub Copilot CLI](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server) | `@github/copilot@1.0.114`                      | `--agent copilot` | Yes                |
| [Atomic](https://github.com/bastani-inc/atomic-acp)                                                 | `atomic@0.10.28`, `@bastani/atomic-acp@0.0.27` | `--agent atomic`  | Yes                |

For any other agent that supports the Agent Client Protocol (ACP), pass its command after `--`, such as `chopin connect -- my-agent --acp`. If you also use Atomic directly on your own machine, install it with Atomic's standalone installer (`curl -fsSL https://raw.githubusercontent.com/bastani-inc/atomic/main/install.sh | sh`, or `install.ps1` on Windows) and keep it up to date with `atomic update`.

The **Machines** page (`/machines`) on your Chopin server generates a ready-to-run install-and-connect command with your server URL filled in. Local computers pair through a browser approval link, and remote servers pair over SSH with a single-use key. See [Add a machine](docs/chopin-cli.md#add-a-machine) and [Use your own machine with Chopin](docs/chopin-cli.md) for Windows setup, background services, and the full CLI guide.

## Current boundaries

- **GitHub.com only.** GitHub Enterprise Server is not supported.
- **Repository reads.** Under `copilot-sdk`, the Planner reads the repository's default branch as it stood when the session started, unless a local investigation supplies a specific commit. Code search stays inside that one repository. The Planner never sees local files or uncommitted edits unless you use `HARNESS=atomic` or a remote Planner on a paired machine.
- **Authentication and access.** Every browser user signs in with GitHub, must pass any server allowlist, and needs repository access through the GitHub App installation. Public repositories do not make their Chopin documents public. Read access lets you view documents; push or admin access lets you create documents, edit them, and call the Planner. External MCP callers must pass the server allowlist and authorize repositories with their own bearer token without needing an App installation. See [Authentication](docs/authentication.md) and [Repository channels](docs/channels.md).
- **Data sent to model providers.** Document text, Chat messages, and repository excerpts selected by the Planner are sent to the configured model provider. That provider is GitHub Copilot under `copilot-sdk`, the configured `HARNESS_AUTH` provider under `HARNESS=atomic`, or the connected client under `HARNESS=remote`. Background jobs send only the data needed for that job. Public web research sends only your submitted brief, though the worker may refine search queries.
- **Credentials and storage.** Hosted GitHub tokens are stored encrypted in PostgreSQL using `SESSION_ENCRYPTION_KEY`, which stays outside the database. [Local device mode](docs/authentication.md#local-device-flow-sign-in) stores credentials in your OS keychain or a local file you approve. Documents, Chat history, Decisions, research data, background jobs, and sessions live in PostgreSQL. See [Storage](docs/storage.md) and [Hosted agent](docs/hosted-agent.md).
- **Helper model and optional features.** When `AGENT=on`, Chopin needs a helper model (`OPENAI_API_KEY`, `JEV_API_KEY`, or `DECISIONS_MODEL`) for Chat turn-taking and Planner reply checks. Automatic decision cards from Chat and [research offers](docs/conversation-research.md) are off by default; set `CONVERSATION_PLAN=on` to enable them (even if `AGENT=off`). See [Self-hosting](docs/self-hosting.md#runtime-configuration).
- **Single active writer.** Only one Chopin server process can write to a database at a time, so horizontal scaling is not supported. During a deployment, you can overlap an incoming process with the current one using `HANDOVER=wait`. See [Deploys nobody can see](docs/zero-downtime-deploys.md).

## Documentation

### Using Chopin

| Topic                                      | Document                                                     |
| ------------------------------------------ | ------------------------------------------------------------ |
| Connect your own machine (`chopin` CLI)    | [Use your own machine with Chopin](docs/chopin-cli.md)       |
| CLI file layout, service, and JSON output  | [chopin CLI reference](docs/chopin-cli-reference.md)         |
| Capture and settle open decisions          | [Decisions](docs/decisions.md)                               |
| Automatic participation in Chat            | [Automatic participation](docs/conversation-initiative.md)   |
| Research offers from Chat                  | [Research offers from Chat](docs/conversation-research.md)   |
| Run local codebase investigations & spikes | [Local investigations](docs/local-experiments.md)            |
| Connect an external coding agent over MCP  | [Connect a local coding agent](docs/local-agent-mcp.md)      |
| Turn plans into tracked builds             | [Implementation lifecycle](docs/implementation-lifecycle.md) |

### Operating and deploying

| Topic                                    | Document                                                |
| ---------------------------------------- | ------------------------------------------------------- |
| Deploy and operate a Chopin server       | [Self-hosting](docs/self-hosting.md)                    |
| Overlap restarts with zero downtime      | [Deploys nobody can see](docs/zero-downtime-deploys.md) |
| Configure GitHub sign-in and access      | [Authentication](docs/authentication.md)                |
| Let paired machines push as Chopin's App | [GitHub App identity](docs/github-app-identity.md)      |

### Architecture and reference

| Topic                                       | Document                                               |
| ------------------------------------------- | ------------------------------------------------------ |
| System overview and trust boundaries        | [Architecture](docs/architecture.md)                   |
| Channel identity, HTTP routes, and inbox    | [Repository channels](docs/channels.md)                |
| PostgreSQL persistence and migrations       | [Storage and persistence](docs/storage.md)             |
| Hosted Planner harnesses and AI credentials | [Hosted agent (Planner)](docs/hosted-agent.md)         |
| Remote Planner WebSocket protocol           | [Agent connection](docs/agent-connection.md)           |
| NVX microVM sandboxes and machine resources | [Agents in NVX microVMs](docs/nvx-sandbox.md)          |
| Planned machine runner roadmap              | [Machine runner design](docs/machine-runner-design.md) |
| Durable background jobs and workers         | [Background jobs and workers](docs/background-jobs.md) |

### Contributing

| Topic                                       | Document                                                    |
| ------------------------------------------- | ----------------------------------------------------------- |
| Repository layout, conventions, and testing | [Maintainer guide](AGENTS.md)                               |
| Design tokens, contrast, and exceptions     | [Working with the design contract](docs/design-contract.md) |
| Reusing standalone assistant-ui components  | [Adding an assistant-ui element](docs/assistant-ui.md)      |
| Develop on a remote exe.dev VM              | [exe.dev remote development](docs/exe-dev.md)               |
| Test authenticated PR previews              | [PR preview testing](docs/preview-testing.md)               |
| Release the `chopin` CLI                    | [Releasing the chopin CLI](docs/releasing-cli.md)           |

## Development

Follow [Run locally](#run-locally) above to install prerequisites, register a local GitHub App, configure `.env`, and start PostgreSQL. Then use these verification commands:

```bash
bun test                 # unit and in-memory adapter tests
bun run test:postgres    # PostgreSQL storage contract and lifecycle tests
bun run e2e              # browser and system integration suite
bun run design:behavior  # Playwright design behavior and contrast suite
bun run types            # TypeScript checks across the workspace
bun run build            # build web client and chopin connector
bun run ci               # formatting, lint, token, and design-contract checks
```

Run `bun run e2e:browsers` once to install Chromium. The browser suite builds the web app and starts temporary PostgreSQL databases and Chopin servers automatically. See [AGENTS.md](AGENTS.md) for the full command reference, repository map, testing strategy, and engineering invariants.

Report security issues through [SECURITY.md](SECURITY.md). Participation follows the [Code of Conduct](CODE_OF_CONDUCT.md), and the source is under the [MIT License](LICENSE.md).
