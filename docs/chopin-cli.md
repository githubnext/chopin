# Run a machine for Chopin's pool

The `chopin` CLI runs a computer or VM as one of your Chopin server's pool machines. The server owns every machine that runs its work: an operator pairs the machine once, and it runs the Planners, builds, and investigations of everyone the server admits, for any GitHub repository the requester can push to. Each launch runs in a sandbox of its own, with its requester's own GitHub token and AI accounts. Nobody pairs a machine of their own.

The machine makes only outbound requests to Chopin. The Chopin server never connects inward to it, and the browser never reads its files.

## Terminal or service?

Run `chopin connect` in a terminal to try a machine out, or install the background service so the machine stays connected after you close your terminal or SSH session.

| Mode               | How it behaves                                                                                                                                                       | Best for                    |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `chopin connect`   | Runs in the foreground and stops when you close the terminal or SSH session.                                                                                         | Trying a machine out        |
| Background service | Runs in the background and restarts after reboots. Closing SSH does not stop it. On Linux it keeps running after logout; on Windows it runs while you are signed in. | Pool machines and their VMs |

`chopin service install` copies settings from your last `chopin connect`. Passing `--install-service` to `chopin connect` connects once and installs the service automatically. See [Keep it running](#keep-it-running) for OS details.

## Add a machine

Chopin runs every Planner, build, and investigation on its server's pool (see [The pool](#the-pool)), so its **Runners** page (`/runners`) shows the pool's runners and offers no way to pair a machine of your own. An operator adds machines to the pool (see [Run a pool machine](#run-a-pool-machine)).

**Supported machines:** **Linux on x86_64**, or **Windows 11 26H2 or later** (x64 or Arm64). You do not need to install or sign in to a coding agent on the host, because `chopin` isolates every agent, Planner, and build:

- **Linux:** Runs each launch in its own [MXC sandbox](sessions/linux.md). It needs no hardware virtualization, but the machine's image needs bubblewrap and two AppArmor profiles (see [What a pool machine's image needs](sessions/linux.md#what-a-pool-machines-image-needs)).
- **Windows:** Runs each launch in its own [Windows isolation session](sessions/windows.md) with its own temporary account, desktop, and network (requires a one-time `chopin windows setup --for <user>` by an administrator).
- **macOS and Linux on Arm:** Can install `chopin`, but cannot run Chopin's work.

See [Isolated agent sessions](sessions/README.md), [Coding agents](#coding-agents), and [Sandbox](#sandbox).

## Install

To install `chopin` on its own first:

On Linux or macOS:

```sh
curl -fsSL https://github.com/githubnext/chopin/releases/latest/download/install.sh | sh
```

On Windows (x64) in PowerShell:

```powershell
irm https://github.com/githubnext/chopin/releases/latest/download/install.ps1 | iex
```

The installer verifies the checksum, places `chopin` in `~/.local/bin` (or `%LOCALAPPDATA%\chopin\bin` on Windows, adding it to your user `PATH`), and needs no administrator privileges. If `~/.local/bin` is not yet on your `PATH`, add the line the installer prints to your shell profile, then check:

```sh
chopin --version
```

## Connect

An operator of your Chopin server (`CHOPIN_OPERATORS`) mints a one-time pool pairing key for the machine's label. Run `chopin connect` from any folder with your server URL in `CHOPIN_URL`, the key in `CHOPIN_POOL_KEY`, the pool size the machine was made for, and your chosen agent in `--agent`:

```sh
CHOPIN_URL=https://your-chopin-instance.example CHOPIN_POOL_KEY=chopin_pk_… \
  chopin connect --capability size:8 --agent copilot
```

Once connected, `chopin` saves `CHOPIN_URL` so later commands reuse it automatically (defaulting to `https://chopin.githubnext.com` if unset). The key pairs the machine once and is never saved; later connects use the machine token it was given (see [Run a pool machine](#run-a-pool-machine)).

Pairing lasts until the machine is [disconnected](#disconnect) and survives server restarts and deploys. Running builds also survive server restarts because the connector keeps the agent running and reattaches its heartbeat when Chopin returns (see [Trouble connecting](local-experiments.md#trouble-connecting)).

Once connected, you see:

```text
✓ Connected.
  Chopin places the launches of the people it admits here, each cloning its own repository. Ctrl-C disconnects.
```

One connection serves every GitHub repository a requester can push to (Chopin checks push access each time work starts):

- Choose `--agent copilot`, `--agent atomic`, or pass any other Agent Client Protocol (ACP) agent command after `--` (such as `chopin connect -- my-agent --acp`).
- Press `Ctrl-C` to stop active work and disconnect (press a second time to exit immediately). If something inside `chopin` fails and nothing handles it, it stops the same way, then says what failed.
- Pass `--env KEY=VALUE` (repeatable) to set extra environment variables for every launch's agent and Planner. Because they save in `config.json` (mode `0600`) and reach every launch, do not put secrets in `--env`. `PATH` and `CHOPIN_*` cannot be overridden.

### Where a document's work runs

Chopin's pool machines pull from one line. You do not choose a machine, and the document's header shows none: just its title, Chat and **Build plan**.

- **Chat status:** While waiting in the line, Chat's Planner status shows `"Waiting for a machine, Nth in line"` (naming no machine), or, where the pool has no machine of the document's OS at all, `"No Windows machines are available in this pool yet"` (or Linux). For a pool machine, it shows `"Connecting to the pool"` or `"Can't connect to the pool"`.
- **Document needs:** The composer's OS chip sets the document's OS; `GET /api/documents/<id>/machine` reads every capability label it needs, with where its Planner runs.
- **Status and fixes:** When chopin can't take a message, its note says why, with failure details and copyable fix steps under **How to fix**.

Builds waiting in the line show `"Starts when a machine has room (N ahead)"` in the **Build** tab. See [The pool](#the-pool) for how placement and eligibility work.

### Coding agents

`chopin` offers two built-in agents. **Connect with** shows the `--agent` flag, and **Runs** shows what starts inside each session:

| Agent                                                                                               | In its sandboxes                               | Connect with      | Runs                               | Tested with Chopin |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------- | ----------------- | ---------------------------------- | ------------------ |
| [GitHub Copilot CLI](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server) | `@github/copilot@1.0.114`                      | `--agent copilot` | `copilot --acp --allow-all`        | Yes                |
| [Atomic](https://github.com/bastani-inc/atomic-acp)                                                 | `atomic@0.10.30`, `@bastani/atomic-acp@0.0.29` | `--agent atomic`  | `ATOMIC_ACP_HEADLESS=1 atomic-acp` | Yes                |

You do not need Node.js or these agents installed on the host. `chopin` builds an isolated runtime once with pinned versions:

- **Copilot:** `@github/copilot@1.0.114`.
- **Atomic:** On Linux, native `atomic@0.10.30` via `https://raw.githubusercontent.com/bastani-inc/atomic/main/install.sh` plus `@bastani/atomic-acp@0.0.29`; on Windows, `@bastani/atomic@0.10.30` and `@bastani/atomic-acp@0.0.29` installed with npm into the tools directory. (If you also use Atomic directly on your computer, install it with Atomic's standalone installer and update with `atomic update`.)

Agents use the AI accounts connected in Chopin, so no host sign-in is needed. Extra arguments after `--` pass through to the agent: `chopin connect --agent atomic -- --model openai/gpt-5.5` runs `atomic-acp -- --model openai/gpt-5.5` as the agent's default model. Builds use the model chosen in the document's Chat wherever the agent offers it ([Which model a build runs](implementation-lifecycle.md#which-model-a-build-runs)). Any `--env` value overrides built-in agent defaults.

#### Custom ACP agents and `--install`

To run another ACP-compatible agent, pass its command after `--` (including any unattended approval flag) and specify install commands with `--install` (repeatable):

```sh
chopin connect --install 'npm install -g my-agent' -- my-agent --acp
```

- Each `--install` must be one complete command (trailing `\`, `&&`, `||`, or `|` is refused before building). Commands run in order and stop at the first failure.
- On Linux, commands run in POSIX `sh` once, as `chopin`'s user, into the agent's own tools folder, with the pinned Node.js and npm. Launches use the machine's own program folders read-only, so what the image installs there (such as a C/C++ toolchain) is there for them. On Windows, commands run in Windows PowerShell 5.1 inside a tools build session.
- Install a custom Planner command the same way with `--planner-install`. `chopin connect` builds all required tools up front before reporting **Connected** (sharing one build when `--install` and `--planner-install` match).

Tools builds get no host credentials. For private packages, download or pack them on the host first and share that folder read-only at `/install-from` during the build (never given to running jobs):

```sh
npm pack @my-org/my-agent@1.2.3 --pack-destination ~/agent-packages
chopin connect --install-from ~/agent-packages \
  --install 'npm install -g /install-from/my-org-my-agent-1.2.3.tgz' -- my-agent --acp
```

Changes inside `--install-from` trigger an automatic rebuild. Keep the folder on disk because the service checks it at startup (regular files and folders only; symlinks are refused). On Linux, global npm packages install into the agent's tools folder and are automatically on a launch's `PATH`.

## Keep it running

`chopin service install` runs your connection in the background and restarts it after reboots, using a saved copy of your last `chopin connect` settings.

Fastest one-command setup:

```sh
chopin connect --install-service --agent copilot
```

Or install in two steps:

1. Run `chopin connect`, wait for `✓ Connected.`, then press `Ctrl-C`.
2. Run `chopin service install`.

Before installing the service, `chopin` builds any missing tools and runs a 10-second startup check against the agent inside its isolated session (pass `--skip-check` if a custom agent requires a terminal).

To change service settings later, run `chopin connect` with the new options (which saves them without starting a second connection), then re-run `chopin service install`:

```sh
chopin connect --capability size:8 --agent atomic
chopin service install
```

OS service behavior:

- **Linux:** Installs a delegated `systemd` user service and enables user lingering so it runs after logout. Never run `chopin` with `sudo`; if lingering requires an admin, `chopin` prints the `sudo loginctl enable-linger` command.
- **Windows:** Installs a Task Scheduler task that runs while you are signed in (required for Windows isolation sessions; see [The Windows task runs in your sign-in](chopin-cli-reference.md#the-windows-task-runs-in-your-sign-in)).
- **macOS:** Cannot run Chopin jobs (`chopin service uninstall` can still remove an older LaunchAgent).

## Check on it

The **Runners** page (`/runners`, which `/machines`, its former address, still opens) shows the server's runners to everyone: a **Linux** | **Windows** switch over one card for that OS, with the size each new runner is made at (vCPUs and memory, on a slider an operator moves; one **Save** keeps both OSes' changes), and how many runners are **Running** a launch, how many are **Idle** and ready for the next, and how many launches are **Queued** for one. Where the connected VMs were made at another size than new ones get, the card says so under its figures until the next pool deploy. A server with no pool says it has no runners yet, and who can add some.

On the machine itself, run:

```sh
chopin status
```

Example output:

```text
chopin 0.0.68 (connector protocol 8)
Server:     https://your-chopin-instance.example (saved by chopin connect)
Machine:    paired as pool-linux-1; Chopin accepts it
Connector:  running (pid 4242, chopin 0.0.68, the service)
              Runs up to 2 builds at once (Auto)
              A pool machine: it runs the work Chopin places here, for anyone it lets in
              Can run the Planners Chopin asks for
Service:    running (systemd, pid 4242)
            definition: /home/pool/.config/systemd/user/chopin.service
            runs --agent atomic (/usr/local/bin/atomic-acp) and the Planners Chopin asks for, on https://your-chopin-instance.example
Agents:     Each agent in its own MXC sandbox, with its own folders and network
Log:        /home/pool/.local/state/chopin/connector/chopin.log
Base dir:   /home/pool/.local/state/chopin/connector
```

**Parallel builds:** A machine runs as many builds at once as Chopin saved for it, or, **Auto** by default, as many as its CPU and memory limits hold. Builds beyond current capacity wait in Chopin's single line and start in turn by person as eligible machines free up (see [The pool](#the-pool), [Linux CPU and memory share](sessions/linux.md#its-cpu-and-memory-share), and [Windows CPU and memory share](sessions/windows.md#its-cpu-and-memory-share)). Investigations always run alone. When multiple builds run at once, each connector terminal line starts with its document's name.

`chopin status` also checks whether Chopin still accepts the machine, flags saved `connect` settings not yet applied to the running service, and prints recent startup failures (with tokens and `--env` values redacted).

When a remote Planner fails to start twice in a row, Chat says so (**Can't connect to `<machine>`**, or **Can't start on the pool**) with fix steps while retrying. Chopin shows only the classified failure kind and how the backend ended (for example, `"Its program wasn't found (exit 127)"`). The raw line the backend printed can echo a credential, so it stays on the machine in the connector's terminal and `chopin.log`.

## Run a Planner on this machine

On Chopin servers running `HARNESS=remote` (not `AUTH_MODE=local`), a pool machine can host document Planners. Pass `--planner-command`:

```sh
chopin connect --capability size:8 --planner-command "my-planner --flag" --agent copilot
```

When Chopin places a document's Planner on the machine from the line, it asks the machine to start that Planner over the [agent connection](agent-connection.md). A Planner is placed for whoever opened or asked for it first while it had no host. See [Planner backend commands](agent-connection.md#planner-backend-commands) for the backend contract.

Chopin starts a document's Planner as soon as someone creates or opens the document and stops it after 30 minutes idle (never while replying or holding an open Decision). While starting, Chat says it is connecting and holds `@chopin` messages until ready. One machine can host Planners across many repositories at once.

### Can't connect to a machine

If Chat says **Can't connect to `<machine>`** (or **Can't start on the pool** for a pool machine), the Planner command exited repeatedly before attaching. **How to fix**, under chopin's note when it can't take a message, shows the summary, **Show details** for the classified failure kind, how the backend ended, and when it was last tried, plus copyable fix steps. `chopin status` on the machine shows the last lines the launch printed, its sandbox launcher's own first (such as `bwrap:` or `lxc-exec`'s errors), scrubbed of the launch's secrets, and the connector sends them with the failure to a Chopin that takes them. Nothing the launch printed goes to the connector terminal or `chopin.log`.

Chopin retries automatically with backoff, so the warning clears once fixed. Run `chopin status` on the machine and check the **Log** file it prints (common causes: a missing program or an invalid `--env`).

## The pool

Chopin's server-owned pool machines run all work; people's own machines take none. A machine of a person's own that was paired before is revoked, so it can't connect. All Planners, builds, and investigations wait in **one line**, and each eligible pool machine pulls work from it automatically. Nobody picks a machine for a document.

- **One line, in turn:** While machines have room, eligible work starts immediately. When more waits than fits, Chopin serves people in turn: whoever was served longest ago goes next, with each person's own oldest item first (per kind). There are no preferences beyond a document's runner (below). Optional server caps (`POOL_PLANNERS_PER_USER` and `POOL_RUNS_PER_USER`, unset by default) apply to a person's work from the line across the pool; cap-held work waits behind everyone else who can start.
- **What decides where work runs (eligibility and safety only):**
  - **Server-owned machines only:** Work runs only on pool machines (see [Pool machines](self-hosting.md#pool-machines)), each launch as a **guest launch** with its requester's identity. Every GitHub token a launch gets is minted for its requester and rechecks that they can push, renewals included (see [Guest launches](github-app-identity.md#guest-launches)).
  - **Isolation:** A pool machine takes work only while its connector isolates each launch from the others and sends `chopin-connector-guests: 1`.
  - **GitHub App read access and build source:** A build or investigation starts from what the GitHub App reads on GitHub for its requester—the plan's pushed commit, or else the default branch head, never a local unpushed `HEAD`—so any pool machine can take it, and runs only where the App can read the repository for the requester. If the plan's commit is not on GitHub, Chopin refuses the build (`"Push it, or rebuild the plan."`) and never falls back to the branch head.
  - **Document needs:** A document can require capability labels such as `os:windows` or `tool:verus` (set via `PUT /api/documents/<id>/needs` or MCP `set_document_needs`, and read with `GET /api/documents/<id>/machine`). Where the server runs a pool, the Chat composer shows the document's OS beside the model picker: **Linux** or **Windows**. Choosing **Windows** adds `os:windows` to the document's needs and choosing **Linux** removes it, keeping every other label (`PUT /api/documents/<id>/needs` with `{ "os": "windows" }`). Everyone in the document sees the change. A pool machine must have every label the document needs, and its default OS (`os:linux`) unless the document names another OS. If no pool machine has what a document needs, Chopin refuses at once (`no-capable-machine`, naming what none has) rather than queuing; waiting work tracks updated needs immediately.
  - **Draining and machine limits:** A draining machine takes no new work; work it took from the line that it had not started returns to the line for another pool machine, claimed work finishes, and idle Planners move. Each machine enforces its own CPU, memory, and build limits.
  - **One VM per document on the pool:** On the pool, a document's Planner, builds and investigations all run on one VM, its **runner**, leased by its first launch there and never shared with another document. It is released after 10 minutes with nothing of the document to do (its next turn takes a fresh one) and replaced after 24 hours or when the document's OS changes, once what runs there ends. See [Pool machines](self-hosting.md#pool-machines).
- **One host per Planner:** Each Planner runs on one host at a time, and its old copy's credentials end before it starts elsewhere. After a server restart, a Planner that a pool machine was running starts nowhere else until that machine reconnects and keeps it, or until 2 minutes (`POOL_RECOVERY_MS`) pass and Chopin ends its copy there. A Planner holding a reply, an open question, or kept work still counts as in use after a restart even before anyone opens its document.
- **GitHub identity and AI accounts:** Every Planner, build, or investigation runs with its requester's GitHub App token (crediting them) and each turn's payer's AI accounts. A Planner attaches through its requester's live Chopin sign-in. A Planner backend that does not accept per-turn AI launches (`ai-credentials` and `turn-launches` in [Agent connection](agent-connection.md#models-through-chopin)) is refused. See [Guest launches](github-app-identity.md#guest-launches) and [Whose account each model call runs on](hosted-agent.md#whose-account-each-model-call-runs-on).
- **No room, disconnects, and idle Planners:** A build a machine took but lacked room to start (`NO_ROOM`) returns to the line at its place. When a pool machine disconnects, is revoked, or is removed, work it took from the line that it had not started returns to the line at its place; a running build stops with `"The machine running this build stopped. Its branch may have commits; press Retry to continue."`, an investigation stops with `"The machine running this stopped. Propose a new attempt to retry."`, and a Planner moves to another pool machine (resuming from its repository session database). A Planner idle for 5 minutes whose last turn's files are saved gives its room to waiting work and restarts the next time it is used, on any machine. One whose Planner client can't say whether they are saved gives its room only after 4 hours idle, to work no other machine can take, and its document is told that what it hadn't saved was dropped.

### What a launch gets on a pool machine

Every launch on a server-owned pool machine is a **guest launch**. Chopin marks each one `guest: true`, and `chopin` isolates it:

- **Its own clone:** `chopin` clones from GitHub with that launch's short-lived token into `<base>/guests/<launch>/` (`0700`). Its sandbox reads only that clone. Host Git for a launch ignores the machine's Git config (headers, URL rewrites, and filters) and the connector's Git environment variables.
- **Its own state:** Tokens and agent state live in `<base>/guests/<launch>/`. The connector's own environment never reaches it; the operator's `--env` values and built-in agent defaults like `ATOMIC_ACP_HEADLESS=1` do.
- **Its own sessions:** Atomic sessions use a temporary login to that repository's database; the machine has no database login of its own. If Chopin keeps repository databases and cannot issue a login, the launch stops and asks to retry; if Chopin keeps none, sessions stay in the launch folder and delete with it.
- **Nothing left behind:** `<base>/guests/<launch>/` deletes when the launch ends. A guest Planner's disk (`guests/planners/<document>.disk`) deletes as soon as Chopin moves it, the machine is revoked, or `chopin` stops (its sessions remain in the repository database, with the uncommitted and unpushed work their snapshots hold; [what a move doesn't carry](agent-connection.md#when-a-planner-moves-to-another-machine) deletes with the disk). Anything left in `guests/` after a crash deletes at the next `chopin connect` before work starts. No finished run is kept.
- **Metadata only in the terminal and log:** `chopin` identifies runs and Planner documents only by ID, never by title, and never prints agent or Planner output or asks anyone to approve its agent's tool prompts.

## Run a pool machine

Every machine `chopin` runs is a pool machine, owned by your Chopin server rather than an individual user. It runs Planners, builds, and investigations for any admitted user, each with that person's own GitHub token and AI accounts. A server operator (`CHOPIN_OPERATORS`) mints a one-time pool pairing key for the machine's label, and the machine pairs once:

```sh
CHOPIN_POOL_KEY=chopin_pk_… chopin connect --capability size:8 --agent atomic --install-service
```

`--pool`, which every connect and pair is, is still accepted and changes nothing.

- **Pairing key:** `chopin` reads `CHOPIN_POOL_KEY` only from the environment (never command-line flags), sends it once with the machine's label (hostname or `--name`), and never saves it. Reconnects use the saved machine token. `chopin pair` pairs without connecting.
- **Azure VM identity (`--attest`):** On an Azure VM with a user-assigned managed identity, `--attest <audience>` pairs using that identity's token for the server's configured audience, Azure Resource Manager's (fetched directly from the VM's instance metadata service without a proxy, sent once, and never stored). `--attest-client-id <client ID>` names the identity, for a VM with more than one. Chopin names the machine after the VM. Only that initial connect pairs it: a pool machine Chopin revoked or retired stops and stays stopped (including the service) and never re-pairs itself; a VM's first boot or an operator's key pairs it. Pass either `--attest` or `CHOPIN_POOL_KEY`, never both.
- **Every launch is a guest launch:** Every launch runs isolated (see [What a launch gets on a pool machine](#what-a-launch-gets-on-a-pool-machine)), regardless of Chopin's response: private folder, clone made with its own token, and nothing kept afterward.
- **Nothing of anyone's own:** a machine takes no checkout and shares no folder of its own with launches, and has no session database login of its own (each launch uses its own login to its repository's database). Operator `--env` values apply to every launch, so never store secrets in `--env`.
- **Its size:** a pool machine names the pool size it was made for with exactly one `--capability size:<cores>` (such as `size:8`), and refuses to start without one, before it asks Chopin anything.
- **On Linux, MXC sandboxes:** a Linux pool machine runs each launch in an MXC sandbox of its own, and needs no hardware virtualization. It runs on x86_64 only. Its image needs bubblewrap, slirp4netns, uidmap and two AppArmor profiles; a machine that finds them missing starts nothing, and `chopin pair` pairs nothing (see [Agents in Linux MXC sandboxes](sessions/linux.md)).
- **Images:** `chopin connect --prepare <settings>` stages a pool machine's image: MXC, the start check, the agents' tools and the settings, with nothing paired. Its boot, `chopin connect --attest <audience> --name <name> --install-service --capability size:<cores>`, runs on them with the size it was made for added, and installs nothing (see [Preparing a pool machine's image](sessions/linux.md#preparing-a-pool-machines-image), and [on Windows](sessions/windows.md#pool-machines)).
- **Capabilities:** Pass repeatable `--capability <label>` flags (such as `--capability tool:verus`) to advertise what the machine provides. `chopin` adds its OS and architecture (`os:linux`, `arch:x64`) automatically and sends all capabilities on every request. Chopin places a document's work only on machines that cover its needs.
- **Updates:** A pool machine's `chopin` never updates itself: a machine of a new image takes its place (see [Update](#update)).

`chopin status` displays `A pool machine` under its connector, and `chopin status --json` includes `pool`, `draining`, and `capabilities`.

## Where things live on this machine

`chopin connect` keeps all runtime data inside its state folder (`~/.local/state/chopin/connector` by default). See [Where chopin keeps its files](chopin-cli-reference.md#where-chopin-keeps-its-files) for the full list.

| Path                                 | What it holds                                                                                                          | When it is cleaned up                                                |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `guests/<launch>/`                   | A run's or Planner's launch: its own clone, tokens, agent state, and run journal                                       | When it ends, or on the next `chopin connect` after a crash          |
| `guests/planners/<document id>.disk` | A Planner's folder while it runs on this machine                                                                       | When the Planner stops running here, or on the next `chopin connect` |
| `mxc/` (Linux)                       | The pinned MXC, the pinned Node.js, each agent's tools (`mxc/tools/`), and each run's working folder (`mxc/launches/`) | A run's folder when it ends; older MXC releases on connector start   |
| `images/cache/`                      | Downloads the tools are built from, each checked against its SHA-256                                                   | Kept for the next build                                              |
| `git/<process>/`                     | Temporary copy of Git settings used by `chopin`'s own Git commands                                                     | Removed on exit or on next `chopin connect`                          |
| `agent-store/`                       | The storage adapter for Atomic sessions in repository databases (when the server provides them)                        | Kept across runs                                                     |

Windows keeps its launch, Planner, and tools folders under `C:\ProgramData\chopin-<id>\` (see [Agents in Windows sessions](sessions/windows.md)).

## Sandbox

`chopin` always isolates every coding agent and Planner:

- **Linux:** Runs each launch in its own [MXC sandbox](sessions/linux.md). A mistaken or malicious prompt can touch only what that sandbox was given; the machine's home folder, `chopin`'s state, and other launches' folders are absent from it.
- **Windows:** Runs each launch in its own [Windows isolation session](sessions/windows.md) with its own temporary account, desktop, and network compartment. `chopin` seals its launch, Planner, and tools folders under `C:\ProgramData\chopin-<id>`, while Windows' default profile ACL protects your user profile and `chopin`'s state folder (while under `%USERPROFILE%`). Other folders follow standard Windows ACLs, so keep checkouts and any custom `--base-dir` or `CHOPIN_HOME` inside `%USERPROFILE%` (see [Known limits](sessions/windows.md#known-limits)).

See [Isolated agent sessions](sessions/README.md) for a side-by-side Linux-vs-Windows comparison.

Isolation is mandatory with no unsandboxed fallback. On unsupported machines (macOS, Linux on Arm, Windows older than 11 26H2, or a Linux machine whose MXC can't hold a launch apart), `chopin` refuses to pair or connect and says why, for example:

```text
This pool machine can't run Chopin's work: Chopin runs each of its agents in an MXC sandbox of
its own, which this machine can't make. This machine is arm64; a Linux pool machine runs on x86_64.
```

`chopin status` shows the active isolation engine (`MXC sandbox` or `Windows session`) or the reason and fix if unavailable.

On first connect, `chopin` installs the pinned MXC and builds each agent's read-only tools once (a Linux pool machine's image does this at `--prepare`).

### What an agent can and can't do

| Boundary    | Inside its isolated session                                                                                                                                                                                                                                                                                                      |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workspace   | Its own fresh Git clone, in its own working folder (a Planner's lasts between its launches on the machine). Pushes kept work to GitHub.                                                                                                                                                                                          |
| Writes      | **Linux:** Only its working folder, its agent state folder, and its own `/tmp`. **Windows:** Its sealed launch/Planner folder, agent state, and any host path writable by all signed-in Windows users.                                                                                                                           |
| Reads       | **Linux:** The machine's program folders, its own tools, its token folder, and its own folders. **Windows:** Its projected repository source and tokens plus any host path readable by all signed-in Windows users (Windows' default profile ACL protects the profile, and `chopin`'s state folder while under `%USERPROFILE%`). |
| Network     | Outbound HTTPS/HTTP only through `chopin`'s allow-list proxy. Direct internet egress, DNS, IPv6, and unrelated local services are blocked.                                                                                                                                                                                       |
| Environment | Only an explicit allowlist: run tokens, `--env` values, proxy settings, and AI stand-in variables.                                                                                                                                                                                                                               |
| Software    | Pinned Node.js 24 and the pinned agent in read-only tools (plus the machine's own programs, read-only, on Linux; Git for Windows on Windows).                                                                                                                                                                                    |

**Default allowed hosts:** Your Chopin server's origin, GitHub (including raw files, releases, and Git LFS), major AI providers (OpenAI, Anthropic, Google Gemini, GitHub Copilot, OpenRouter, Azure OpenAI), TLS certificate revocation servers, and standard public package registries and toolchain hosts for JS/TS, Python, Rust, Go, JVM, .NET, Ruby, PHP, Perl, Lua, Haskell, OCaml, Elixir, Swift, Dart, Julia, R, Zig, C/C++, Bazel, and Nix.

General upload/paste sites (`storage.googleapis.com`, Azure Blob, Amazon S3, gists, paste sites) are blocked by default to reduce data-exfiltration risk. When the proxy blocks a host, `chopin` logs which host was blocked and how to allow it.

Add custom hosts when connecting (then re-run `chopin service install` if using the service):

```sh
chopin connect --capability size:8 --agent atomic \
  --sandbox-host registry.corp.example \
  --sandbox-host '*.corp.example:8443'
```

Host entries accept `host`, `*.host` (subdomains only), or `host:port` (defaulting to ports 80 and 443). Built-in public domains reach public unicast addresses only, while your Chopin origin and `--sandbox-host` entries may target private corporate networks. No entry, yours included, reaches a cloud's metadata or host service: link-local addresses (`169.254.0.0/16`, `fe80::/10`), `fd00:ec2::/32`, and Azure's `168.63.129.16`, which hand out the machine's own identity. The proxy reads every address with `ipaddr.js`, an IPv4 address mapped into IPv6 in any form as the IPv4 address it is, and checks both the addresses a name resolves to and the address each connection actually reaches.

**The machine's loopback vs. the sandbox's loopback:** A launch's `localhost` and `127.0.0.1` are private to its sandbox (test servers and WebDrivers answer without hitting the proxy). The proxy refuses all loopback literals, and `--sandbox-host` rejects them. To let launches reach a service on the machine's loopback, allow it as `--sandbox-host host.chopin.internal:<port>` (see [The sandbox's loopback and the machine's](sessions/linux.md#the-sandboxs-loopback-and-the-machines)).

| Option                        | What it does                                                                                        |
| ----------------------------- | --------------------------------------------------------------------------------------------------- |
| `--sandbox-host <host>`       | Allow outbound access to an extra host or `host:port` (repeatable).                                 |
| `--install <command>`         | Custom command to install a non-built-in agent into its tools (repeatable).                         |
| `--planner-install <command>` | Custom command to install a Planner backend into its tools (repeatable).                            |
| `--install-from <dir>`        | Local folder copied read-only to `/install-from` during tools builds (never given to running jobs). |

Passing a removed flag such as `--require-sandbox`, `--no-sandbox`, `--sandbox-write`, or `--sandbox-hide` fails with `Unknown option`.

### AI accounts through Chopin

Jobs run using the AI accounts that the requesting person connected in Chopin (see [AI credentials](hosted-agent.md#ai-credentials)), never keys or logins of the machine's:

- **Stand-in tokens via local relay:** Provider variables (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `COPILOT_GITHUB_TOKEN`, `CHATGPT_ACCESS_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`) hold random stand-ins pointing at `chopin`'s local loopback relay (`OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`), reached as `host.chopin.internal`. The relay attaches the real launch secret in host memory and forwards to Chopin's AI proxy. A stand-in copied out of a launch is useless.
- **Provider manifest (`CHOPIN_AI_PROVIDERS`):** A JSON list of all granted providers (`provider`, `baseUrl`, `apiKey`, `keyVariable`, and optional `headers`) so coding agents can call every connected provider through the relay without hard-coding URLs.
- **Isolated agent state:** Each launch gets its own private state folder (`guests/<launch>/launch.agent`, see [What a launch gets](#what-a-launch-gets-on-a-pool-machine)), setting `ATOMIC_CODING_AGENT_DIR`, `ATOMIC_ACP_DIR`, `COPILOT_HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`). For Atomic, `chopin` generates `models.json` pointing at the relay and sets `ATOMIC_MODEL_CATALOG_URL` to Chopin. Host config folders (`~/.atomic`, `~/.copilot`, `~/.claude`) are never exposed.
- **Fail-closed with no AI account:** If the requester has no Copilot seat or API key connected in Chopin, the job stops with `chopin needs an AI account to run this, so it didn't start. Add one, then start it again.` Host credentials are never substituted.
- **Automatic cleanup and renewal:** Grants end when a job finishes, expires, or the machine is revoked. Long runs renew launches automatically before each deadline, swapping stand-ins inside the relay transparently with a 2-minute grace window for in-flight requests. Transient renewal errors retry with backoff (`503 launch-renewing` with `Retry-After` if the old launch lapses); permanently removing a provider ends the run only if its current launch expires before reconnection.

Example `CHOPIN_AI_PROVIDERS` value:

```json
[
	{
		"provider": "github-copilot",
		"baseUrl": "http://host.chopin.internal:43123/…/github-copilot",
		"apiKey": "chopin_ai_…",
		"keyVariable": "COPILOT_GITHUB_TOKEN",
		"headers": { "Copilot-Integration-Id": "vscode-chat" }
	},
	{
		"provider": "anthropic",
		"baseUrl": "http://host.chopin.internal:43123/…/anthropic",
		"apiKey": "chopin_ai_…",
		"keyVariable": "ANTHROPIC_API_KEY"
	}
]
```

Remote Planner backends receive per-session AI grants the same way over the [agent connection](agent-connection.md#models-through-chopin), started with `CHOPIN_AI=chopin` and an allowlisted environment.

### Agent sessions in Chopin's database

When your Chopin server keeps agent sessions in each repository's PostgreSQL database, `chopin connect` sets them up automatically:

1. `chopin` installs the storage adapter `@bastani/atomic-storage-postgres` (`^0.10.30`) once, under `agent-store/`. The machine has no database login of its own.
2. Each Planner and run asks Chopin (with its own launch credential) for a temporary login to its repository's database so later Planners or builds on any machine can resume earlier sessions. It gets the adapter, its `storage-password` file, and a generated `settings.json` inside its private agent state folder. The login renews while active and ends on stop. If Chopin keeps repository databases and can't issue a login, the launch doesn't start.
3. `chopin`'s proxy allows connections to that database host and port automatically.

If database setup fails, `chopin` prints why, reports it to Chopin, and continues with sessions kept in each launch's folder until a later connect succeeds.

### Repositories in its session

Every launch clones its repository with its own token, and nothing an agent writes reaches anything of the machine's:

- **Builds and investigations:** Clone into the launch's own working folder, check out the exact commit, and push kept work to GitHub. The working folder disappears when the launch ends.
- **Planners:** Keep a clone (`CHOPIN_WORKTREE`) in a folder of their document's (`guests/planners/<document id>.disk` on Linux, a Planner folder under `C:\ProgramData\chopin-<id>\planners\` on Windows), with their launch's own clone read-only at `CHOPIN_CHECKOUT`.

Planner storage is removed when Chopin moves the idle Planner to another machine, where it continues from its sessions in its repository database (see [what a move doesn't carry](agent-connection.md#when-a-planner-moves-to-another-machine)), when the Planner stops running on the machine, or when the machine is unpaired.

### What each system needs

- **Linux (x86_64):** An image with `bubblewrap`, `slirp4netns`, `uidmap`, and MXC's two AppArmor profiles, installed as root. No hardware virtualization is needed. See [What a pool machine's image needs](sessions/linux.md#what-a-pool-machines-image-needs).
- **Windows (x64 or Arm64):** Windows 11 26H2 (build 26300.9550) or later. An administrator runs `chopin windows setup --for <local user>` once, from an elevated shell or as `SYSTEM`, for the non-admin local user `chopin` runs as, to install the session helper and enable the Host Networking Service (where Windows lacks it) and the Projected File System. When Windows must restart to finish, setup says so and exits `3010`; restart, then run it again. Add `--block-ntlm` to prevent launches from writing to NTLM file shares (`chopin windows allow-ntlm` restores the setting). Re-run setup to repair; run `chopin windows uninstall` to remove. See [Agents in Windows sessions](sessions/windows.md).
- **macOS and Linux on Arm:** Can install `chopin`, but cannot pair or connect to run Chopin's work.

### Things to know

- **HTTPS Git only:** Git inside launches uses HTTPS with Chopin's short-lived token (SSH cannot leave the session).
- **Machine resources:** A machine's agents share one pool of its CPU and memory, each agent at its own size. On Linux, the delegated `systemd` service caps all agents in one cgroup. On Windows, the session helper holds each session to its size with a Windows job object and scales launches' jobs together to hold the pool limits. Launches wait up to 10 minutes if headroom drops below ~1 GiB. See [Linux CPU and memory share](sessions/linux.md#its-cpu-and-memory-share) and [Windows CPU and memory share](sessions/windows.md#its-cpu-and-memory-share).
- **Proxy-aware tools:** `git`, `npm`, `curl`, and Node's `fetch` honor the proxy automatically; tools ignoring `HTTP_PROXY`/`HTTPS_PROXY` cannot reach the network.

## Which GitHub account pushes

All Git pushes and pull requests from pool machines use Chopin's GitHub App bot (`<app>[bot]`), never anyone's personal GitHub login. Before every job or Planner starts, Chopin verifies push access for the requester (whoever started the run, or whoever first opened or asked for the Planner while it had no host) and mints a 1-hour, single-repository App token. See [GitHub App identity](github-app-identity.md#set-it-up) for server setup.

Variables provided inside each launch:

| Variable                                                              | Purpose                                                                                   |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `GH_CONFIG_DIR`                                                       | Isolated `gh` config holding the current token (`gh` never reads a host login).           |
| `CHOPIN_GITHUB_TOKEN_FILE`                                            | Mode `0600` file holding the current GitHub token, refreshed automatically before expiry. |
| `CHOPIN_MCP_TOKEN_FILE`                                               | File holding a scoped Chopin `/mcp` token (not a GitHub token).                           |
| `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, and committer equivalents      | Set to the GitHub App bot identity (host Git identity and signing settings are not used). |
| `CHOPIN_STARTER_LOGIN`, `CHOPIN_STARTER_NAME`, `CHOPIN_STARTER_EMAIL` | Identifies the requester for "Requested by" lines and `Co-authored-by` commit trailers.   |

Personal GitHub environment variables (`GH_TOKEN`, `GITHUB_TOKEN`, `GH_*`, `GIT_ASKPASS`, `SSH_AUTH_SOCK`, `GIT_SSH*`, `GIT_CONFIG_*`) are stripped from the host environment and `--env`, and SSH is disabled (`GIT_SSH_COMMAND=false`).

**Run lifetimes and token renewal:**

- **Waiting on a model provider:** On Chopin's AI accounts, an unattended Atomic agent waits out a provider rate limit for up to 10 minutes; a longer wait ends the run. Chopin receives only the classified reason, HTTP status, provider/model, and retry time. The provider's raw words stay in the connector terminal and run journal.
- **No time limit on builds:** Builds and rebuilds run until finished, stopped, failed, or unreachable past `CHOPIN_BUILD_RESUME_MS` (default 10 minutes). Unlimited duration requires `chopin` 0.0.56+ with a supporting server (older `chopin` stops builds after 4 hours; older servers end builds ~1 minute after heartbeats stop). Investigations time out after 1 hour.
- **Automatic renewal and revocation:** The connector renews GitHub tokens, MCP tokens, and AI launches before expiry throughout the run. Expired tokens delete immediately; transient renewal errors retry without ending the run, while permanent refusals (such as lost push access) end it. When a run exits, `chopin` revokes unexpired GitHub tokens (`DELETE /installation/token`), and Chopin's server revokes them on run end or machine revocation (retrying until GitHub answers or expiry). Because issued tokens live only in server memory, tokens minted before a server restart that `chopin` cannot revoke expire within 1 hour. Planner GitHub tokens are revoked on machine revocation or expire within 1 hour.

If Chopin refuses a token, the job never starts and prints why (see [Refusals](github-app-identity.md#refusals)).

### Your Git configuration

`chopin` always fetches and pushes over `https://github.com/` using Chopin's token, ignoring the machine's `url.<base>.insteadOf`, SSH remotes, and Git credential helpers without modifying its Git config.

## Update

A pool machine's `chopin` never updates itself. To update the pool, make its image again with the new `chopin` release: machines of the new image take the old ones' places. When Chopin needs a newer `chopin` than a machine runs, it refuses that machine's connection and says which release to make the image with.

Before a machine is retired, drain it so it doesn't cut short active work. Draining lets running builds, investigations, and Planners finish while starting nothing new; Chopin places new work elsewhere and moves idle Planners off the machine:

```sh
chopin service drain --wait 3600
```

`--wait` exits `0` once nothing runs, or `75` if the timeout (in seconds; omitted waits indefinitely) expires while draining continues. Draining lasts until the service restarts (such as via `chopin service restart`). `chopin status` shows `Draining since …` along with active work.

## Disconnect

```sh
chopin unpair
```

Revokes the machine in Chopin and deletes its local token. Any running `chopin connect` stops immediately. Run `chopin service uninstall` as well to remove the background service.

## Commands

| Command                                                     | What it does                                                                                                                                                                                                   |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `chopin connect --capability size:<cores> --agent <id>`     | Connect this machine to the pool with a built-in agent (`copilot` or `atomic`), pairing first with `CHOPIN_POOL_KEY` if needed.                                                                                |
| `chopin connect … -- <command>`                             | Connect using a custom ACP agent command instead of `--agent`.                                                                                                                                                 |
| `chopin connect … --name <label>`                           | Name the machine during first-time pairing.                                                                                                                                                                    |
| `chopin connect … --attest <audience>`                      | Pair an Azure VM by its managed identity rather than a pool pairing key.                                                                                                                                       |
| `chopin connect … --install-service`                        | Connect once, then install and start the background service with those settings.                                                                                                                               |
| `chopin connect … --planner-command <command>`              | Let Chopin start the Planners of its documents on this machine.                                                                                                                                                |
| `chopin connect … --install <command>`                      | Install command for a custom agent in its [sandbox](#sandbox) tools (repeatable).                                                                                                                              |
| `chopin connect … --planner-install <command>`              | Install command for a custom Planner in its sandbox tools (repeatable).                                                                                                                                        |
| `chopin connect … --install-from <dir>`                     | Local folder given read-only at `/install-from` during tools builds.                                                                                                                                           |
| `chopin connect … --sandbox-host <host>`                    | Allow an extra host or `host:port` through the allow-list proxy (repeatable).                                                                                                                                  |
| `chopin connect … --capability <label>`                     | Advertise a capability a document may need, such as `tool:verus` (repeatable).                                                                                                                                 |
| `chopin connect … --prepare`                                | Stage a pool machine's image with the settings given, pairing nothing.                                                                                                                                         |
| `chopin pair [--label <name>] [--attest <audience>]`        | Pair this machine into the pool using `CHOPIN_POOL_KEY` or its Azure VM identity, without connecting.                                                                                                          |
| `chopin service drain [--wait [<seconds>]]`                 | Finish active work and accept nothing new until the service restarts (such as before retiring the machine).                                                                                                    |
| `chopin status [--json]`                                    | Show server, pairing, connector, service, sandbox, and log path.                                                                                                                                               |
| `chopin service install [--allow-downgrade] [--skip-check]` | Install or update the background service using your last `chopin connect` settings.                                                                                                                            |
| `chopin service status`                                     | Print `running`, `stopped`, `restart-pending`, or `not-installed`.                                                                                                                                             |
| `chopin service restart`                                    | Restart the background service with its current settings.                                                                                                                                                      |
| `chopin service uninstall`                                  | Remove the background service (keeps pairing and saved settings).                                                                                                                                              |
| `chopin unpair`                                             | Revoke this machine in Chopin and delete its saved token.                                                                                                                                                      |
| `chopin windows setup --for <local user> [--block-ntlm]`    | Windows: install the session helper, checkout projection, `Containers-HNS` and `Client-ProjFS` for the non-admin local user `chopin` runs as, from an elevated shell (exits `3010` when Windows must restart). |
| `chopin windows allow-ntlm [--force]`                       | Windows: restore the pre-Chopin NTLM file-share setting.                                                                                                                                                       |
| `chopin windows smb-exception add\|remove <server> \| list` | Windows: manage file-share servers exempted from NTLM blocking.                                                                                                                                                |
| `chopin windows uninstall`                                  | Windows: remove the session helper and checkout projection.                                                                                                                                                    |

Every command accepts `--base-dir <dir>` (or `CHOPIN_HOME`) to choose a custom state folder (on Windows, keep it inside `%USERPROFILE%` so Windows' default profile ACL protects the machine token). Symlinks in the path resolve automatically.

## Troubleshooting

Start with `chopin status` and read the **Log** file it prints. For browser-side errors, see [Trouble connecting](local-experiments.md#trouble-connecting).

Quick reference by error message:

| Message starts with                                           | What to do                                                                                                                                                                      |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `curl or wget is required`                                    | Install `curl` (for example `sudo apt install curl`), then rerun the command.                                                                                                   |
| `could not download`                                          | Check your internet connection and proxy settings (`HTTPS_PROXY`), then retry.                                                                                                  |
| `… isn't writable by you`                                     | Fix ownership (`sudo chown -R "$(id -un)" "$HOME/.local"`), then retry.                                                                                                         |
| `… is not on your PATH`                                       | Add the printed `PATH` line to your shell profile.                                                                                                                              |
| `… can't run Chopin's work`                                   | Read the reason it prints. A Linux pool machine runs on x86_64 with MXC; a Windows one on Windows 11 26H2 or later. macOS can't be one of Chopin's machines.                    |
| `chopin runs … of its own and doesn't know how to install it` | Add `--install '<install command>'` (or `--planner-install` for a Planner command), then retry.                                                                                 |
| `Can't reach Chopin at …`                                     | Check `CHOPIN_URL`, network connectivity, and any proxy, then retry.                                                                                                            |
| `… pool pairing key in CHOPIN_POOL_KEY, which isn't set`      | Have an operator of this Chopin make a pool pairing key for this machine's label, then rerun with it in `CHOPIN_POOL_KEY`, or pair an Azure VM by its identity with `--attest`. |
| `Chopin refused the pool pairing key`                         | The key was used, expired, or made for another label. Have an operator make a new one for this machine's label.                                                                 |
| `… speaks connector protocol …`                               | Install the chopin release the message names on the pool machine's image, then make the image again.                                                                            |
| `… didn't answer ACP initialize`                              | The agent failed to start inside its isolated session. Check its `--install` commands and printed error line, then retry.                                                       |
| `Couldn't build …`                                            | The tools install command failed. Fix your `--install`, `--planner-install`, or `--install-from` folder and retry.                                                              |
| `… has no …`                                                  | Your install command did not put the expected binary on `PATH` inside the runtime. Fix `--install` or `--planner-install` and retry.                                            |
| `This machine is already paired with …`                       | `--name` names a machine only as it pairs; it keeps the name it paired with.                                                                                                    |
| `This machine is no longer paired with Chopin`                | Run `chopin pair` with a new pool pairing key, then connect again.                                                                                                              |
| `The service has to keep running after you log out`           | Have an admin run `sudo loginctl enable-linger "$(id -un)"`, then retry.                                                                                                        |

Other common messages:

- **"CHOPIN_URL is …, but chopin connect saved …":** Run `chopin connect` with the new `CHOPIN_URL`, then run `chopin service install`.
- **"Run chopin connect once first, then chopin service install.":** Run `chopin connect`, wait for `✓ Connected.`, press `Ctrl-C`, then run `chopin service install`.
- **"This machine is not paired with …":** Pair it again with a new pool pairing key (`chopin pair`), then reconnect.
- **"… didn't answer ACP initialize when started as the service would start it.":** Fix the agent startup error printed in the message, or pass `--skip-check` if your custom agent needs a terminal.
- **"chopin can't reach your systemd user manager.":** Run `chopin` inside a real login session for that user, not through `su` or `sudo -u`.
- **"… is already locked by a running connector.":** Only one connector runs per state folder. Stop the other process, or if `chopin status` shows nothing running, delete the `.lock` file named in the error.

For file layouts, version flags, service details, the Windows task, and `chopin status --json` fields, see the [chopin CLI reference](chopin-cli-reference.md).
