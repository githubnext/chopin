# Use your own machine with Chopin

The `chopin` CLI connects a computer or VM you control to your Chopin server. Connected machines and server-owned pool machines form one pool that runs builds, codebase investigations, and remote Planners for any GitHub repository the machine's owner can push to.

Your machine makes only outbound requests to Chopin. The Chopin server never connects inward to your machine, and the browser never reads your local files directly.

## Terminal or service?

Run `chopin connect` in your terminal to try it out, or install the background service so your machine stays connected after you close your terminal or SSH session. The **Machines** page sets up the background service by default.

| Mode               | How it behaves                                                                                                                                                       | Best for                    |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `chopin connect`   | Runs in the foreground and stops when you close the terminal or SSH session.                                                                                         | Trying it out locally       |
| Background service | Runs in the background and restarts after reboots. Closing SSH does not stop it. On Linux it keeps running after logout; on Windows it runs while you are signed in. | Remote machines and servers |

`chopin service install` copies settings from your last `chopin connect`. Passing `--install-service` to `chopin connect` connects once and installs the service automatically. See [Keep it running](#keep-it-running) for OS details.

## Add a machine

Open **Machines** in Chopin and click **Add machine**. Choose one of two pairing paths:

- **Local:** A computer you sit at, approved through your signed-in browser.
- **Cloud:** A remote server or VM over SSH, paired with a single-use key without needing a browser on it.

Copy the generated command and run it from any folder on that machine. It installs `chopin` and starts `chopin connect` immediately; if installation fails, it stops and prints why.

**Supported machines:** **Linux on x86_64 with KVM or MSHV**, or **Windows 11 26H2 or later** (x64 or Arm64). You do not need to install or sign in to a coding agent on the host, because `chopin` isolates every agent, Planner, and build:

- **Linux:** Runs each launch inside a lightweight Linux virtual machine (an [NVX microVM](sessions/linux.md)).
- **Windows:** Runs each launch in its own [Windows isolation session](sessions/windows.md) with its own temporary account, desktop, and network (requires one-time `chopin windows setup`).
- **macOS and Linux on Arm:** Can install `chopin`, but cannot run Chopin jobs.

See [Isolated agent sessions](sessions/README.md), [Coding agents](#coding-agents), and [Sandbox](#sandbox). Your server may also display custom [setup agents](self-hosting.md#setup-agents) with their own install steps.

### Local

Pick your operating system and coding agent. On Linux, the generated command looks like this:

```sh
curl -fsSL https://github.com/githubnext/chopin/releases/latest/download/install.sh | \
  CHOPIN_URL=https://your-chopin-instance.example sh -s -- connect --install-service --agent copilot
```

In Windows PowerShell:

```powershell
$env:CHOPIN_URL = 'https://your-chopin-instance.example'
& ([scriptblock]::Create((irm https://github.com/githubnext/chopin/releases/latest/download/install.ps1))) connect --install-service --agent copilot
```

The command prints a pairing link and an 8-character code. Open the link in your browser, confirm the code matches, and click **Add machine**. The machine connects, installs the background service, and appears on **Machines**.

### Cloud

Choose **Add machine** > **Cloud** to open **Add a cloud machine**:

1. Optionally enter a machine name (otherwise Chopin uses its hostname).
2. Choose the coding agent and keep **Stay connected** on for the background service.
3. Leave **Build and prototype automatically** off unless you want Chopin to rebuild what you built when its document changes and prototype passages you write (see [Connect](#connect)).
4. Click **Generate install script** to get a command carrying a single-use pairing key:

```sh
curl -fsSL https://github.com/githubnext/chopin/releases/latest/download/install.sh | \
  CHOPIN_URL=https://your-chopin-instance.example CHOPIN_PAIRING_KEY=chopin_k_… sh -s -- connect --install-service --agent copilot
```

Adding a name inserts `--name <name>` after `connect`. Pairing finishes over SSH without a browser. The key travels in an environment variable rather than command-line arguments (on PowerShell, `install.ps1` clears it afterward and avoids saving it to PSReadLine 2.0.4+ history).

Each pairing key works once, expires after 10 minutes, and belongs only to your account. Clicking **Re-generate install script** invalidates the previous key, and signing out cancels pending keys. You can also pass a key directly:

```sh
chopin pair --key chopin_k_…
chopin connect --key chopin_k_… --agent copilot
```

Over SSH, always use `--install-service`: a foreground `chopin connect` can stop when your SSH session disconnects, even under `nohup` or `setsid`.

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

Run `chopin connect` from any folder with your server URL in `CHOPIN_URL` and your chosen agent in `--agent`:

```sh
CHOPIN_URL=https://your-chopin-instance.example chopin connect --agent copilot
```

Once connected, `chopin` saves `CHOPIN_URL` so later commands reuse it automatically (defaulting to `https://chopin.githubnext.com` if unset).

On first run without a pairing key, `chopin connect` pairs through your browser:

1. Open the printed link and sign in to Chopin.
2. Confirm the 8-character code matches your terminal.
3. Leave **Let Chopin build and prototype automatically on this machine** unchecked unless you want Chopin to rebuild what you built when its document changes and prototype passages you write. Off means Chopin starts nothing here by itself. Manual **Build plan** and **Run** buttons work without it.
4. Click **Add machine**.

Pairing lasts until you [disconnect the machine](#disconnect) and survives server restarts, deploys, and browser logouts. Running builds also survive server restarts because the connector keeps the agent running and reattaches its heartbeat when Chopin returns (see [Trouble connecting](local-experiments.md#trouble-connecting)).

Once connected, you see:

```text
✓ Connected.
  Work you start in documents of any repository you can push to runs here. Ctrl-C disconnects.
  It clones each repository the first time work needs it.
```

One connection serves every GitHub repository you can push to (Chopin checks push access each time work starts):

- Choose `--agent copilot`, `--agent atomic`, or pass any other Agent Client Protocol (ACP) agent command after `--` (such as `chopin connect -- my-agent --acp`).
- Set `CHOPIN_DEBUG=1` to stream verbose agent logs.
- Press `Ctrl-C` to stop active work and disconnect (press a second time to exit immediately). If something inside `chopin` fails and nothing handles it, it stops the same way, then says what failed.
- Pass `--env KEY=VALUE` (repeatable) to set extra environment variables for your agent and Planner. Because they save in `config.json` (mode `0600`), do not put secrets in `--env`. `PATH` and `CHOPIN_*` cannot be overridden.

### Your checkouts and clones

By default, `chopin` clones each repository on demand into `~/.local/state/chopin/connector/repos/<owner>/<repo>` over HTTPS using a short-lived GitHub App token and fetches updates before each job.

To use existing local clones instead (including their branches and dependencies), pass `--checkout` for each repository:

```sh
chopin connect --checkout ~/src/score --checkout ~/src/site --agent copilot
```

Each folder must be a `github.com` Git clone with at least one commit (one checkout per repository). A bare path like `chopin connect ~/src/score` works as shorthand for `--checkout`. Other repositories still clone on demand. Run `chopin status` to list both checkouts and clones.

On servers running `AUTH_MODE=local`, Chopin issues no GitHub clone tokens, so pass `--checkout` for every repository you want to use.

### Where a document's work runs

Every connected machine and every server-owned pool machine pulls from one line. You do not choose, share, or favorite a machine.

Each document's machine button (a cloud or laptop icon with a status dot) is read-only. Open it to see where Chopin placed the document's Planner and what the document needs:

- **Placement:** Shows `"Replies come from your <label>."`, `"Replies come from @<owner>'s <label>."` (naming the machine's owner), `"Replies come from the pool."`, or `"Replies wait for a machine, N ahead."` while queued. It names the host while the Planner starts, runs, is held by someone else, or has dropped there; the button reads **Runs on `<label>`** or **Runs on the pool**.
- **Chat status:** While waiting in the line, Chat's Planner status shows `"Waiting for a machine, Nth in line"` (naming no machine), or, where the pool has no machine of the document's OS at all, `"No Windows machines are available in this pool yet"` (or Linux). For a pool machine, it shows `"Connecting to the pool"` or `"Can't connect to the pool"`.
- **Document needs:** Lists any capability labels the document requires (`Needs os:windows, tool:verus`).
- **Status and fixes:** Shows connection status, failure details, copyable fix steps, and **Add machine**.

Builds waiting in the line show `"Starts when a machine has room (N ahead)"` in the **Build** tab. See [The pool](#the-pool) for how placement and eligibility work.

### Coding agents

The **Machines** page offers two built-in agents. **Connect with** shows the `--agent` flag, and **Runs** shows what starts inside each session:

| Agent                                                                                               | In its microVMs                                | Connect with      | Runs                               | Tested with Chopin |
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
- On Linux, commands run in POSIX `sh` inside the image build microVM (the C/C++ toolchain `gcc`, `g++`, `binutils`, `libc6-dev`, `make`, `pkg-config` is unpacked for runtime use after `--install`, and Python is not included). On Windows, commands run in Windows PowerShell 5.1 inside a tools build session.
- Install a custom Planner command the same way with `--planner-install`. `chopin connect` builds all required runtimes up front before reporting **Connected** (sharing one build when `--install` and `--planner-install` match).

Image and tools builds reach the network only through Chopin's proxy with no host credentials. For private packages, download or pack them on the host first and share that folder read-only at `/install-from` during the build (never mounted in running jobs):

```sh
npm pack @my-org/my-agent@1.2.3 --pack-destination ~/agent-packages
chopin connect --install-from ~/agent-packages \
  --install 'npm install -g /install-from/my-org-my-agent-1.2.3.tgz' -- my-agent --acp
```

Changes inside `--install-from` trigger an automatic rebuild. Keep the folder on disk because the service checks it at startup (regular files and folders only; symlinks are refused). On Linux, global npm packages install under `/opt/chopin/agent/lib/node_modules/<name>` and are automatically on the guest's `PATH`.

## Keep it running

`chopin service install` runs your connection in the background and restarts it after reboots, using a saved copy of your last `chopin connect` settings.

Fastest one-command setup:

```sh
chopin connect --install-service --agent copilot
```

Or install in two steps:

1. Run `chopin connect`, wait for `✓ Connected.`, then press `Ctrl-C`.
2. Run `chopin service install`.

Before installing the service, `chopin` builds any missing images or tools directories and runs a 10-second startup check against the agent inside its isolated session (pass `--skip-check` if a custom agent requires a terminal).

To change service settings later, run `chopin connect` with the new options (which saves them without starting a second connection), then re-run `chopin service install`:

```sh
chopin connect --checkout ~/src/other-project --agent copilot
chopin service install
```

OS service behavior:

- **Linux:** Installs a delegated `systemd` user service and enables user lingering so it runs after logout. Never run `chopin` with `sudo`; if lingering requires an admin, `chopin` prints the `sudo loginctl enable-linger` command.
- **Windows:** Installs a Task Scheduler task that runs while you are signed in (required for Windows isolation sessions; see [The Windows task runs in your sign-in](chopin-cli-reference.md#the-windows-task-runs-in-your-sign-in)).
- **macOS:** Cannot run Chopin jobs (`chopin service uninstall` can still remove an older LaunchAgent).

## Check on it

The **Machines** page lists only your own machines (name, owner, host, `chopin` version, agent, and last-seen status). Where the server runs a pool, the page shows it first: a **Linux** | **Windows** switch over one card for that OS, with the size each new runner is made at (vCPUs and memory, on a slider an operator moves; one **Save** keeps both OSes' changes), and how many runners are active, ready as spares, and how many documents wait for one. Click a machine's row to open its page, rename it, set its CPU, memory, and build limits, see who runs what on it, copy update or re-pair commands, or disconnect it.

A machine's page no longer shows **Sandbox**, **Sessions database**, or **Runs** rows. It still surfaces a sessions-database setup failure and any microVM startup error (with the fix command) under **Status**, whether the machine is connected or not.

On the machine itself, run:

```sh
chopin status
```

Example output:

```text
chopin 0.0.67 (connector protocol 8)
Server:     https://your-chopin-instance.example (saved by chopin connect)
Machine:    paired as build-box (octocat); Chopin accepts it
Connector:  running (pid 4242, chopin 0.0.67, the service)
              Runs up to 2 builds at once (Auto)
Service:    running (systemd, pid 4242)
            definition: /home/me/.config/systemd/user/chopin.service
            runs --agent copilot (/home/me/.local/bin/copilot --acp --allow-all) with checkouts /home/me/src/score, on https://your-chopin-instance.example
Checkouts:  octo-org/score at /home/me/src/score
Clones:     octo-org/site at /home/me/.local/state/chopin/connector/repos/octo-org/site
Runs:       4 finished runs kept (1.2 GB), 2 running
Planners:   /home/me/.local/state/chopin/connector/planners/octo-org/score/5f0c…e21 (octo-org/score, document 5f0c…e21)
Log:        /home/me/.local/state/chopin/connector/chopin.log
Base dir:   /home/me/.local/state/chopin/connector
```

**Parallel builds:** A machine runs up to its **Builds at once** setting (**Auto** by default, sized to CPU and memory limits, or `1`–`16`). Builds beyond current capacity wait in Chopin's single line and start in turn by person as eligible machines free up (see [The pool](#the-pool), [Linux CPU and memory share](sessions/linux.md#its-cpu-and-memory-share), and [Windows CPU and memory share](sessions/windows.md#its-cpu-and-memory-share)). Investigations and prototypes always run alone. When multiple builds run at once, each connector terminal line starts with its document's name.

`chopin status` also checks whether Chopin still accepts your machine, flags saved `connect` settings not yet applied to the running service, and prints recent startup failures (with tokens and `--env` values redacted).

When a remote Planner fails to start twice in a row, Chopin shows a warning badge on the document's machine button (**Can't connect to `<machine>`**) with fix steps while retrying. Chopin shows only the classified failure kind and how the backend ended (for example, `"Its program wasn't found (exit 127)"`). The raw line the backend printed can echo a credential, so it stays on the machine in the connector's terminal and `chopin.log`. On releases older than `0.0.23`, run `chopin update` and restart the service so failure details appear in Chopin.

## Run a Planner on this machine

On Chopin servers running `HARNESS=remote` (not `AUTH_MODE=local`), your machine can host document Planners. Pass `--planner-command` (and optionally one or more `--planner <url>` flags to attach specific documents immediately):

```sh
chopin connect --planner-command "my-planner --flag" --agent copilot
```

When Chopin places a document's Planner on your machine from the line, it asks your machine to start that Planner over the [agent connection](agent-connection.md). A Planner is placed for whoever opened or asked for it first while it had no host. See [Planner backend commands](agent-connection.md#planner-backend-commands) for the backend contract.

Chopin starts a document's Planner as soon as someone creates or opens the document and stops it after 30 minutes idle (never while replying or holding an open Decision). While starting, the machine button shows **Connecting to `<machine>`** and holds `@chopin` messages until ready. One machine can host Planners across many repositories at once.

### Spare Planners

Because booting a cold Planner takes a few seconds, `chopin connect` keeps warm spare Planners ready for recently used repositories so new documents attach in under a second (see [Invariants and measurements](sessions/linux.md#invariants-and-measurements)):

- **Coverage:** Every registered `--checkout` and any repository that ran a Planner in the last 7 days.
- **Resource cap:** Up to 4 spares total, bounded to 10% of the machine's memory limit (~300 MB each), started only while at least 1 GB stays free and no other launch waits for room (ready spares stop immediately when another launch waits).
- **Permission check:** Verified before starting and every 10 minutes; lost push access stops the spare right away.
- **Bursts:** Opening several documents at once scales spares up to 4 per repository and runs cold boots in parallel (2–8 at a time based on CPU cores).
- **Clean isolation:** Spares boot with only a read-only checkout and zero document credentials until assigned to one document.

Planner commands must support spare mode (`CHOPIN_PLANNER_SPARE`); unsupported commands fall back to cold starts. Pass `--no-planner-spare` (or set `CHOPIN_PLANNER_SPARE=0`) to disable spares.

### Can't connect to a machine

If a document's machine button shows a warning dot and **Can't connect to `<machine>`** (or **Can't connect to the pool** for a pool machine), the Planner command exited repeatedly before attaching. Open the read-only panel to see the summary, **Show details** for the classified failure kind, how the backend ended, and when it was last tried, plus copyable fix steps. The raw `stderr` line stays on the machine—in the connector terminal (foreground) or `chopin.log` (background service)—so credentials never leave the host. Teammates without a machine button see **How to fix** when messaging Chopin, naming only the owner's GitHub username.

Chopin retries automatically with backoff, so the warning clears once fixed. Run `chopin status` on the machine and check the **Log** file it prints (common causes: missing program, invalid `--env`, or missing checkout).

## The pool

Every connected machine and every server-owned pool machine forms one pool. All Planners, builds, and investigations wait in **one line**, and each eligible machine pulls work from it automatically. Nobody shares a machine, stars a favorite, sets a Default machine, or picks a machine for a document.

- **One line, in turn:** While machines have room, eligible work starts immediately. When more waits than fits, Chopin serves people in turn: whoever was served longest ago goes next, with each person's own oldest item first (per kind). There are no preferences—a machine's owner waits their turn on their own machine like anyone else, and builds do not prefer a document's Planner host. Optional server caps (`POOL_PLANNERS_PER_USER` and `POOL_RUNS_PER_USER`, unset by default) apply to a person's work from the line on any machine, their own included; cap-held work waits behind everyone else who can start.
- **What decides where work runs (eligibility and safety only):**
  - **Repository push access:** Someone else's work runs on a user's machine only when that machine's owner can push to the repository (checked with the machine's token and rechecked for active and kept work), or on a server-owned pool machine (see [Pool machines](self-hosting.md#pool-machines)). If a fresh GitHub check on a guest token renewal, run call, build claim, or Planner credential renewal finds the owner can no longer push, Chopin drops the cached check at once and moves the machine's guest work off at its next poll. A teammate's Planner kept for a machine that went quiet returns there only while its owner can still push; otherwise its copy there ends and another eligible machine takes it.
  - **Current `chopin` and OS isolation:** Someone else's work (a **guest launch**) runs only on connectors that isolate it apart from the owner's files and send `chopin-connector-guests: 1` (`chopin` 0.0.64+ on Linux microVMs). A Windows machine takes nobody else's work, whatever its connector sends (enforced by Chopin's server). An older Linux connector shows `"Your chopin is too old to take the team's work; update chopin."` on **Machines** with `chopin update` to copy.
  - **Automatic work stays yours:** Rebuilds and prototype spikes Chopin starts by itself (`LIVE_BUILD`, `LIVE_SPIKES`) run only on the requester's own machines, and only when the owner opted in during pairing.
  - **GitHub App read access and build source:** With the GitHub App configured, a build starts from what is on GitHub—the plan's pushed commit, or else the default branch head, never a local unpushed `HEAD`—so any eligible machine can take it. If the plan's commit is not on GitHub, Chopin refuses the build (`"Push it, or rebuild the plan."`) and never falls back to the branch head. A build or investigation runs on someone else's machine only when the App can read the repository for the requester. Without the App (or when it cannot read the repository), a build starts from the requester's own checkout on their own machines only.
  - **Document needs:** A document can require capability labels such as `os:windows` or `tool:verus` (set via `PUT /api/documents/<id>/needs` or MCP `set_document_needs` and shown in the document's read-only machine panel). Where the server runs a pool, the Chat composer shows the document's OS beside the model picker: **Linux** or **Windows**. Choosing **Windows** adds `os:windows` to the document's needs and choosing **Linux** removes it, keeping every other label (`PUT /api/documents/<id>/needs` with `{ "os": "windows" }`). Everyone in the document sees the change. A machine must have every label the document needs, and a pool machine requires its default OS (`os:linux`) unless the document names another OS. If no machine has what a document needs, Chopin refuses at once (`no-capable-machine`, naming the pool's default OS only when pool machines exist) rather than queuing; waiting work tracks updated needs immediately.
  - **Draining and machine limits:** A draining machine takes no new work from anyone (you included); work it took from the line that it had not started returns to the line for another eligible machine, claimed work finishes, and idle Planners move. Each machine enforces its own CPU, memory, and build limits.
  - **One VM per document on the pool:** On the pool, a document's Planner, builds and investigations all run on one VM, its **runner**, leased by its first launch there and never shared with another document. It is released after 10 minutes with nothing of the document to do (its next turn takes a fresh one) and replaced after 24 hours or when the document's OS changes, once what runs there ends. While a document has a runner, nobody's own machine takes its work; while its Planner lives on someone's own machine, it takes no runner. See [Pool machines](self-hosting.md#pool-machines).
- **One host per Planner:** Each Planner runs on one host at a time, and its old copy's credentials end before it starts elsewhere. After a server restart, a Planner that any machine (yours or a pool machine) was running starts nowhere else until that machine reconnects and keeps it, or until 2 minutes (`POOL_RECOVERY_MS`) pass and Chopin ends its copy there. A Planner holding a reply, an open question, or kept work still counts as in use after a restart even before anyone opens its document.
- **GitHub identity and AI accounts:** Someone else's Planner, build, or investigation runs with their GitHub App token (crediting them) and each turn's payer's AI accounts, never the machine owner's. A guest Planner attaches through its requester's live Chopin sign-in. A Planner backend that does not accept per-turn AI launches (`ai-credentials` and `turn-launches` in [Agent connection](agent-connection.md#models-through-chopin)) serves only its owner's turns and is refused for guest Planners. See [Guest launches](github-app-identity.md#guest-launches) and [Whose account each model call runs on](hosted-agent.md#whose-account-each-model-call-runs-on).
- **What runs for whom:** Open your machine on **Machines** to see every active build, investigation, and Planner—who requested it, its document, and its queue position while waiting. A document in a repository you can no longer push to shows only as `"A teammate's document"`.
- **No room, disconnects, and idle Planners:** A build a machine took but lacked room to start (`NO_ROOM`)—or gave back when its build limit lowered—returns to the line at its place. When any machine disconnects, is revoked, loses GitHub authorization, or is removed, work it took from the line that it had not started returns to the line at its place; a running build stops with `"The machine running this build stopped. Its branch may have commits; press Retry to continue."`, an investigation stops with `"The machine running this stopped. Propose a new attempt to retry."`, and a Planner moves to another eligible machine (resuming from its repository session database). A Planner idle for 5 minutes whose last turn's files are saved gives its room to waiting work and restarts the next time it is used, on any machine. One whose Planner client can't say whether they are saved gives its room only after 4 hours idle, to work no other machine can take, and its document is told that what it hadn't saved was dropped.

### What a teammate's work gets on your machine

Any launch whose requester is not the machine's owner—a teammate's work on your machine, or any launch on a server-owned pool machine—is a **guest launch**. Chopin marks each one `guest: true`, and `chopin` isolates it:

- **Its own clone:** `chopin` clones from GitHub with that launch's short-lived token into `<base>/guests/<launch>/` (`0700`). The microVM reads only that clone—never your `--checkout` folders, their `.git`, or `repos/`. Host Git for guest launches ignores your Git config (headers, URL rewrites, and filters) and connector Git env variables.
- **Its own state:** Tokens and agent state live in `<base>/guests/<launch>/`. Your `--env` values, `--sandbox-write` folders, and connector environment never reach it (built-in agent defaults like `ATOMIC_ACP_HEADLESS=1` still apply).
- **Its own sessions:** Atomic sessions use a temporary login to that repository's database, never your machine's own database. If Chopin keeps repository databases and cannot issue a login, the launch stops and asks to retry; if Chopin keeps none, sessions stay in the launch folder and delete with it.
- **Nothing left behind:** `<base>/guests/<launch>/` deletes when the launch ends. A guest Planner's disk (`guests/planners/<document>.disk`) deletes as soon as Chopin moves it, the machine is revoked, or `chopin` stops (its sessions remain in the repository database, with the uncommitted and unpushed work their snapshots hold; [what a move doesn't carry](agent-connection.md#when-a-planner-moves-to-another-machine) deletes with the disk). Anything left in `guests/` after a crash deletes at the next `chopin connect` before work starts. No guest run stays in your finished runs.
- **Metadata only in your terminal and log:** `chopin` identifies guest runs and Planner documents only by ID—never by title—and never prints agent or Planner output (even with `CHOPIN_DEBUG=1`) or asks you to approve its agent's tool prompts.

## Run a pool machine

A pool machine is owned by your Chopin server rather than an individual user. It runs Planners, builds, and investigations for any admitted user, each with that person's own GitHub token and AI accounts. A server operator (`CHOPIN_OPERATORS`) mints a one-time pool pairing key for the machine's label, and the machine pairs once:

```sh
CHOPIN_POOL_KEY=chopin_pk_… chopin connect --pool --agent atomic --install-service
```

- **Pairing key:** `chopin` reads `CHOPIN_POOL_KEY` only from the environment (never command-line flags), sends it once with the machine's label (hostname or `--name`), and never saves it. Reconnects use the saved machine token. `chopin pair --pool` pairs without connecting; once paired as a pool machine, later `chopin connect` runs stay in pool mode.
- **Azure VM identity (`--attest`):** On an Azure VM with a user-assigned managed identity, `--pool --attest <audience>` pairs using that identity's token for the server's configured audience, Azure Resource Manager's (fetched directly from the VM's instance metadata service without a proxy, sent once, and never stored). `--attest-client-id <client ID>` names the identity, for a VM with more than one. Chopin names the machine after the VM. Only that initial connect pairs it: a pool machine Chopin revoked or retired stops and stays stopped (including the service) and never re-pairs itself; a VM's first boot or an operator's key pairs it. Pass either `--attest` or `CHOPIN_POOL_KEY`, never both.
- **Every launch is a guest launch:** Every launch runs isolated like [a teammate's work on your machine](#what-a-teammates-work-gets-on-your-machine), regardless of Chopin's response: private folder, clone made with its own token, and nothing kept afterward.
- **Nothing user-owned:** `--pool` refuses `--checkout` and `--sandbox-write`, keeps no spare Planners, and uses no machine session database (each launch uses its own login to its repository's database). Operator `--env` values apply to every launch, so never store secrets in `--env`.
- **Its size:** a pool machine names the pool size it was made for with exactly one `--capability size:<cores>` (such as `size:8`), and refuses to start without one, before it asks Chopin anything.
- **On Linux, MXC sandboxes:** a Linux pool machine runs each launch in an MXC sandbox of its own rather than a microVM, and needs no hardware virtualization. It runs on x86_64 only. Its image needs bubblewrap, slirp4netns, uidmap and two AppArmor profiles; a pool machine that finds them missing starts nothing, and `chopin pair --pool` pairs nothing (see [On a pool machine: MXC sandboxes](sessions/linux.md#on-a-pool-machine-mxc-sandboxes)).
- **Images:** `chopin connect --pool --prepare <settings>` stages a pool machine's image: MXC, the start check, the agents' tools and the settings, with nothing paired. Its boot, `chopin connect --pool --attest <audience> --name <name> --install-service --capability size:<cores>`, runs on them with the size it was made for added, and installs nothing (see [Preparing a pool machine's image](sessions/linux.md#preparing-a-pool-machines-image), and [on Windows](sessions/windows.md#pool-machines)).
- **Capabilities:** Pass repeatable `--capability <label>` flags (such as `--capability tool:verus`) to advertise what the machine provides. `chopin` adds its OS and architecture (`os:linux`, `arch:x64`) automatically and sends all capabilities on every request. Chopin places a document's work only on machines that cover its needs.
- **Updates:** Drain the service before updating (`chopin service drain --wait`; see [Update](#update)).

`chopin status` displays `A pool machine` under its connector, and `chopin status --json` includes `pool`, `draining`, and `capabilities`.

## Where things live on this machine

`chopin connect` keeps all runtime data inside its state folder (`~/.local/state/chopin/connector` by default), never inside your repository checkouts. See [Where chopin keeps its files](chopin-cli-reference.md#where-chopin-keeps-its-files) for the full list.

| Path                                         | What it holds                                                                                                            | When it is cleaned up                                                         |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `runs/<run id>.json`, `runs/<run id>.agent/` | Job journal and per-run agent state                                                                                      | After 15 newer runs finish (`--keep-runs <n>`, or `0` to keep all)            |
| `planners/<owner>/<repo>/<document id>.disk` | Persistent sparse disk holding a Planner's repository clone (Linux; Windows uses `C:\ProgramData\chopin-<id>\planners\`) | When archived/deleted, Planner reset, unused for 30 days, or machine unpaired |
| `repos/<owner>/<repo>`                       | On-demand clone for a repository with no `--checkout`                                                                    | Kept across runs                                                              |
| `guests/<launch>/`                           | A teammate's run or Planner launch: its own clone, tokens, and agent state                                               | When it ends, or on the next `chopin connect` after a crash                   |
| `guests/planners/<document id>.disk`         | A teammate's Planner disk while it runs on this machine                                                                  | When the Planner stops running here, or on the next `chopin connect`          |
| `images/`                                    | Built Linux microVM root images (Windows stores tools in `C:\ProgramData\chopin-<id>\tools\`)                            | Unused images pruned on connector start                                       |
| `nvx/` (Linux) / `mxc/` (Windows)            | Pinned isolation runtime and active launch records                                                                       | Older releases pruned automatically                                           |
| `git/<process>/`                             | Temporary copy of Git settings used by `chopin`'s own Git commands                                                       | Removed on exit or on next `chopin connect`                                   |
| `agent-store/`                               | Machine database credentials and storage adapter for Atomic sessions (when server provides one)                          | Password deleted by `chopin unpair`                                           |

No extra worktree folders or leftover temp directories remain in your checkouts after a run ends.

## Sandbox

`chopin` always isolates every coding agent and Planner:

- **Linux:** Runs each launch in its own [NVX microVM](sessions/linux.md) over KVM or MSHV. A mistaken or malicious prompt can touch only what that single microVM was mounted; your home folder, SSH keys, other checkouts, and personal agent logins are never exposed.
- **Windows:** Runs each launch in its own [Windows isolation session](sessions/windows.md) with its own temporary account, desktop, and network compartment. `chopin` seals its launch, Planner, and tools folders under `C:\ProgramData\chopin-<id>`, while Windows' default profile ACL protects your user profile and `chopin`'s state folder (while under `%USERPROFILE%`). Other folders follow standard Windows ACLs, so keep checkouts and any custom `--base-dir` or `CHOPIN_HOME` inside `%USERPROFILE%` (see [Known limits](sessions/windows.md#known-limits)).

See [Isolated agent sessions](sessions/README.md) for a side-by-side Linux-vs-Windows comparison.

Isolation is mandatory with no unsandboxed fallback. On unsupported machines (macOS, Linux on Arm, Windows older than 11 26H2, or missing hypervisor permissions), `chopin` refuses to pair or connect and prints the exact fix:

```text
This machine can't run Chopin's work: Chopin runs each agent apart, which needs
Linux on x86_64 with hardware virtualization, or Windows 11 26H2 or later. Your user
can't read and write /dev/kvm.
Fix: sudo usermod -aG kvm $USER, then log out and back in (for the chopin service,
restart the machine). Or have an administrator add a udev rule, such as
KERNEL=="kvm", GROUP="kvm", MODE="0660", RUN+="/usr/bin/setfacl -m u:<user>:rw /dev/kvm"
(logind may drop that ACL)
```

`chopin status` and **Machines** show the active isolation engine (such as `NVX on KVM` or `Windows sessions`) or the reason and fix if unavailable. If hypervisor access drops while connected on Linux, `chopin` disconnects, reports why, and reconnects automatically once access returns (polling every 30 seconds).

On first connect, Linux downloads NVX (~275 MB, SHA-256 verified) and builds your EROFS images once (a minute or two; microVMs then boot in under a second). Windows downloads MXC and builds your read-only tools directories once.

### What an agent can and can't do

| Boundary    | Inside its isolated session                                                                                                                                                                                                                                                                                                               |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workspace   | Its own fresh Git clone (in RAM for Linux runs, on a persistent disk/folder for Planners, or in a sealed launch folder on Windows). Pushes kept work to GitHub.                                                                                                                                                                           |
| Writes      | **Linux:** Only inside the microVM filesystem, its per-run agent state folder, and `--sandbox-write` folders—never your checkouts or `.git`. **Windows:** Its sealed launch/Planner folder, agent state, `--sandbox-write` folders, and any host path writable by all signed-in Windows users (keep checkouts under your user profile).   |
| Reads       | **Linux:** Only your checkout's `.git` (read-only), a Planner's checkout (read-only), and its token folder. **Windows:** Its projected checkout/tokens plus any host path readable by all signed-in Windows users (Windows' default profile ACL protects your profile, and protects `chopin`'s state folder while under `%USERPROFILE%`). |
| Network     | Outbound HTTPS/HTTP only through `chopin`'s allow-list proxy. Direct internet egress, DNS, IPv6, and unrelated local services are blocked.                                                                                                                                                                                                |
| Environment | Only an explicit allowlist: run tokens, `--env` values, proxy settings, and AI stand-in variables (delivered via a `0600` file on Linux rather than command-line arguments).                                                                                                                                                              |
| Software    | Pinned Node.js 24, `git`, and the pinned agent (plus Ubuntu 26.04, `curl`, and C/C++ toolchain on Linux; Git for Windows on Windows). Host package changes never affect launches.                                                                                                                                                         |

**Default allowed hosts:** Your Chopin server's origin, GitHub (including raw files, releases, and Git LFS), major AI providers (OpenAI, Anthropic, Google Gemini, GitHub Copilot, OpenRouter, Azure OpenAI), TLS certificate revocation servers, and standard public package registries and toolchain hosts for JS/TS, Python, Rust, Go, JVM, .NET, Ruby, PHP, Perl, Lua, Haskell, OCaml, Elixir, Swift, Dart, Julia, R, Zig, C/C++, Bazel, and Nix.

General upload/paste sites (`storage.googleapis.com`, Azure Blob, Amazon S3, gists, paste sites) are blocked by default to reduce data-exfiltration risk. When the proxy blocks a host, `chopin` logs which host was blocked and how to allow it.

Add custom hosts, writable folders, or hidden paths when connecting (then re-run `chopin service install` if using the service):

```sh
chopin connect --agent atomic \
  --sandbox-host registry.corp.example \
  --sandbox-host '*.corp.example:8443' \
  --sandbox-write ~/.npm
```

Host entries accept `host`, `*.host` (subdomains only), or `host:port` (defaulting to ports 80 and 443). Built-in public domains reach public unicast addresses only, while your Chopin origin and `--sandbox-host` entries may target private corporate networks. No entry, yours included, reaches a cloud's metadata or host service: link-local addresses (`169.254.0.0/16`, `fe80::/10`), `fd00:ec2::/32`, and Azure's `168.63.129.16`, which hand out the machine's own identity. The proxy reads every address with `ipaddr.js`, an IPv4 address mapped into IPv6 in any form as the IPv4 address it is, and checks both the addresses a name resolves to and the address each connection actually reaches.

**Your loopback vs. the session's loopback:** A launch's `localhost` and `127.0.0.1` are private to that session (test servers and WebDrivers answer without hitting the proxy). The proxy refuses all loopback literals, and `--sandbox-host` rejects them. To let launches reach a service on your machine's loopback, allow it as `--sandbox-host host.chopin.internal:<port>` (see [The guest's loopback and the host's](sessions/linux.md#the-guests-loopback-and-the-hosts)).

| Option                        | What it does                                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `--sandbox-host <host>`       | Allow outbound access to an extra host or `host:port` (repeatable).                                          |
| `--sandbox-write <dir>`       | Share an extra host folder writable with launches, such as a package cache (never a checkout; repeatable).   |
| `--sandbox-hide <path>`       | **Linux only:** Hide a file or subfolder inside a shared microVM mount (`--mount-deny`; ignored on Windows). |
| `--install <command>`         | Custom command to install a non-built-in agent into its image or tools directory (repeatable).               |
| `--planner-install <command>` | Custom command to install a Planner backend into its image or tools directory (repeatable).                  |
| `--install-from <dir>`        | Local folder copied read-only to `/install-from` during image/tools builds (never mounted in running jobs).  |

Passing the removed `--require-sandbox` or `--no-sandbox` flags on the command line fails with `Unknown option` (existing saved `config.json` files containing them still load cleanly).

### AI accounts through Chopin

Jobs run using the AI accounts that the requesting person connected in Chopin (see [AI credentials](hosted-agent.md#ai-credentials)), never the machine owner's personal keys or logins:

- **Stand-in tokens via local relay:** Provider variables (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `COPILOT_GITHUB_TOKEN`, `CHATGPT_ACCESS_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`) hold random stand-ins pointing at `chopin`'s local loopback relay (`OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`), reached as `host.chopin.internal`. The relay attaches the real launch secret in host memory and forwards to Chopin's AI proxy. A stand-in copied out of a launch is useless.
- **Provider manifest (`CHOPIN_AI_PROVIDERS`):** A JSON list of all granted providers (`provider`, `baseUrl`, `apiKey`, `keyVariable`, and optional `headers`) so coding agents can call every connected provider through the relay without hard-coding URLs.
- **Isolated agent state:** Each run gets its own private state folder (`runs/<run>.agent`, or `guests/<launch>/launch.agent` for a [teammate's](#what-a-teammates-work-gets-on-your-machine), setting `ATOMIC_CODING_AGENT_DIR`, `ATOMIC_ACP_DIR`, `COPILOT_HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`). For Atomic, `chopin` generates `models.json` pointing at the relay and sets `ATOMIC_MODEL_CATALOG_URL` to Chopin. Host config folders (`~/.atomic`, `~/.copilot`, `~/.claude`) are never exposed.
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

When your Chopin server provides a PostgreSQL database for machine agent sessions, pairing and `chopin connect` configure it automatically:

1. `chopin` fetches a machine database login, saves it under `agent-store/` (password at mode `0600`), and installs `@bastani/atomic-storage-postgres` (`^0.10.30`) once.
2. Each Planner, spare Planner, and run asks Chopin (with its own launch credential) for a temporary login to its repository's database so later Planners or builds on any machine can resume earlier sessions. It gets the adapter, its `storage-password` file, and a generated `settings.json` inside its private agent state folder (never modifying `~/.atomic`). The login renews while active and ends on stop. Servers without repository databases use the machine's own database for your launches instead; a [teammate's launch](#what-a-teammates-work-gets-on-your-machine) never gets it.
3. `chopin`'s proxy allows connections to that database host and port automatically.

If database setup fails, `chopin` prints why, reports it on **Machines**, and continues with local session storage until a later connect succeeds. `chopin unpair` deletes the saved password and disables the database login.

### Repositories in its session

Agents never modify your local host checkouts:

- **Builds, investigations, and prototypes:** Clone from your checkout's read-only `.git` into guest RAM (Linux) or a sealed launch folder (Windows), check out the exact commit, and push kept work to GitHub. The workspace disappears when the launch ends.
- **Planners:** Keep a persistent clone (`CHOPIN_WORKTREE`) on a sparse 32 GiB disk on Linux (`planners/<owner>/<repo>/<document id>.disk`) or a Planner folder on Windows (`C:\ProgramData\chopin-<id>\planners\<id>`), while exposing your checkout read-only at `CHOPIN_CHECKOUT` so they can inspect uncommitted edits.
- **Teammate launches:** A teammate's build, investigation, or Planner clones from its own folder in `guests/<launch>/` (made with its own token and read as `CHOPIN_CHECKOUT`), never from your checkout (see [What a teammate's work gets on your machine](#what-a-teammates-work-gets-on-your-machine)).

Key effects:

- Branches pushed by a build or Planner appear in your local checkout only after `git fetch`.
- On Linux, nothing an agent writes can change your host checkout or `.git`. On Windows, keep checkouts under your user profile so standard Windows ACLs protect them from launch accounts (see [Known limits](sessions/windows.md#known-limits)).
- Planner storage removes automatically when the document is archived, deleted, or reset, after 30 days unused, when you unpair, or when Chopin moves the idle Planner to another machine, where it continues from its sessions in its repository database (see [what a move doesn't carry](agent-connection.md#when-a-planner-moves-to-another-machine)). On archive or delete (never on reset, 30-day expiry, or unpair), `chopin` first runs `--planner-command` for up to 2 minutes with `CHOPIN_FORGOTTEN_DOCUMENT=<id>` so the backend can clean up external state.
- On Linux, reading a large host checkout over the read-only virtio-fs mount is slower than reading the guest's local clone, so Planners work primarily inside `CHOPIN_WORKTREE`.

### What each system needs

- **Linux (x86_64):** Read/write access to `/dev/kvm` or `/dev/mshv`. Run `sudo usermod -aG kvm $USER`, then log out and back in (reboot for a lingering `systemd` user service; avoid `systemctl restart user@$(id -u).service`, which closes all active sessions). On cloud VMs, pick an instance type supporting nested virtualization. See [Agents in Linux microVMs](sessions/linux.md).
- **Windows (x64 or Arm64):** Windows 11 26H2 (build 26300.9550) or later. Run `chopin windows setup` once from your normal shell (Windows asks an administrator to approve it) to install the session helper and enable the Host Networking Service (where Windows lacks it) and the Projected File System. When Windows must restart to finish, setup says so and exits `3010`; restart, then run it again. Add `--block-ntlm` to prevent launches from writing to NTLM file shares (`chopin windows allow-ntlm` restores the setting). Re-run setup to repair; run `chopin windows uninstall` to remove. On headless machines no person signs in to, an administrator runs `chopin windows setup --for <local user>` from an elevated shell with no prompt for the non-admin local user `chopin` runs as. See [Agents in Windows sessions](sessions/windows.md).
- **macOS and Linux on Arm:** Can install `chopin`, but cannot pair or connect to run Chopin jobs.

### Things to know

- **Package caches:** Launches start without host package caches. Pass `--sandbox-write ~/.npm` (or another cache folder) to share one across runs; never share a folder writable by other local users.
- **HTTPS Git only:** Git inside launches uses HTTPS with Chopin's short-lived token (SSH cannot leave the session). Local `file://` remotes require `--sandbox-write`.
- **Machine resources:** Configure **CPU limit**, **Memory limit**, **Each Planner** / **Each build** sizes (**Auto** or Small–2X-Large), and **Builds at once** on the machine's page in Chopin. On Linux, the delegated `systemd` service caps all agents in one cgroup. On Windows, the session helper holds each session to its size with a Windows job object and scales launches' jobs together to hold the pool limits. Launches wait up to 10 minutes if headroom drops below ~1 GiB (warm spares stop first). See [Linux CPU and memory share](sessions/linux.md#its-cpu-and-memory-share) and [Windows CPU and memory share](sessions/windows.md#its-cpu-and-memory-share).
- **Busy Linux hosts:** If OpenVMM hits a transient `failed to set up io-uring` boot error under heavy load, `chopin` retries up to 3 times automatically.
- **Credentials in `.git/config`:** Because runs read your checkout's `.git` directory, avoid storing plaintext tokens inside Git remote URLs or `.git` credential files.
- **Proxy-aware tools:** `git`, `npm`, `curl`, and Node's `fetch` honor the proxy automatically; tools ignoring `HTTP_PROXY`/`HTTPS_PROXY` cannot reach the network.

## Which GitHub account pushes

All Git pushes and pull requests from paired machines use Chopin's GitHub App bot (`<app>[bot]`), never your personal GitHub login. Before every job or Planner starts, Chopin verifies push access for the requester (whoever started the run, or whoever first opened or asked for the Planner while it had no host) and mints a 1-hour, single-repository App token. Prototypes get a read-only token deleted before the agent starts. See [GitHub App identity](github-app-identity.md#set-it-up) for server setup.

Variables provided inside each launch:

| Variable                                                              | Purpose                                                                                   |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `GH_CONFIG_DIR`                                                       | Isolated `gh` config holding the current token (`gh` never reads your host login).        |
| `CHOPIN_GITHUB_TOKEN_FILE`                                            | Mode `0600` file holding the current GitHub token, refreshed automatically before expiry. |
| `CHOPIN_MCP_TOKEN_FILE`                                               | File holding a scoped Chopin `/mcp` token (not a GitHub token).                           |
| `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, and committer equivalents      | Set to the GitHub App bot identity (host Git identity and signing settings are not used). |
| `CHOPIN_STARTER_LOGIN`, `CHOPIN_STARTER_NAME`, `CHOPIN_STARTER_EMAIL` | Identifies the requester for "Requested by" lines and `Co-authored-by` commit trailers.   |

Personal GitHub environment variables (`GH_TOKEN`, `GITHUB_TOKEN`, `GH_*`, `GIT_ASKPASS`, `SSH_AUTH_SOCK`, `GIT_SSH*`, `GIT_CONFIG_*`) are stripped from the host environment and `--env`, and SSH is disabled (`GIT_SSH_COMMAND=false`).

**Run lifetimes and token renewal:**

- **Waiting on a model provider:** On Chopin's AI accounts, an unattended Atomic agent waits out a provider rate limit for up to 10 minutes; a longer wait ends the run. Chopin receives only the classified reason, HTTP status, provider/model, and retry time. The provider's raw words stay in the connector terminal and run journal.
- **No time limit on builds:** Builds and rebuilds run until finished, stopped, failed, or unreachable past `CHOPIN_BUILD_RESUME_MS` (default 10 minutes). Unlimited duration requires `chopin` 0.0.56+ with a supporting server (older `chopin` stops builds after 4 hours; older servers end builds ~1 minute after heartbeats stop). Investigations time out after 1 hour; prototypes after 20 minutes.
- **Automatic renewal and revocation:** The connector renews GitHub tokens, MCP tokens, and AI launches before expiry throughout the run. Expired tokens delete immediately; transient renewal errors retry without ending the run, while permanent refusals (such as lost push access) end it. When a run exits, `chopin` revokes unexpired GitHub tokens (`DELETE /installation/token`), and Chopin's server revokes them on run end or machine revocation (retrying until GitHub answers or expiry). Because issued tokens live only in server memory, tokens minted before a server restart that `chopin` cannot revoke expire within 1 hour. Planner GitHub tokens are revoked on machine revocation or expire within 1 hour.

If Chopin refuses a token, the job never starts and prints why (see [Refusals](github-app-identity.md#refusals)). `chopin status` checks access for every registered checkout without minting tokens:

```text
Checkouts:  octo-org/score at /work/score; Chopin's GitHub App can't write to octo-org/score; it needs Contents and Pull requests write, which an admin of the repository must grant. This machine won't use its own GitHub login, so nothing runs there.
```

### Your Git configuration

`chopin` always fetches and pushes over `https://github.com/` using Chopin's token, ignoring `url.<base>.insteadOf`, SSH remotes, and host Git credential helpers without modifying your Git config.

## Update

```sh
chopin update
```

Installs the release recommended by your Chopin server (verifying checksums and attestations) and restarts the background service automatically if running.

To update without cutting short active work, drain the service first. Draining lets running builds, investigations, and Planners finish while starting nothing new; Chopin places new work elsewhere and moves idle Planners off the machine:

```sh
chopin service drain --wait 3600 && chopin update
```

`--wait` exits `0` once nothing runs, or `75` if the timeout (in seconds; omitted waits indefinitely) expires while draining continues. Draining lasts until the service restarts (including via `chopin update` or `chopin service restart`). `chopin status` shows `Draining since …` along with active work.

## Disconnect

```sh
chopin unpair
```

Revokes the machine in Chopin and deletes its local token (you can also click **Disconnect machine…** from the machine's **…** menu on `/machines`). Any running `chopin connect` stops immediately. Run `chopin service uninstall` as well to remove the background service.

## Commands

| Command                                                     | What it does                                                                                                                                                                      |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `chopin connect [--key <key>] --agent <id>`                 | Connect this machine with a built-in agent (`copilot` or `atomic`), pairing first if needed.                                                                                      |
| `chopin connect … -- <command>`                             | Connect using a custom ACP agent command instead of `--agent`.                                                                                                                    |
| `chopin connect … --checkout <path>`                        | Use an existing local checkout for its repository instead of cloning on demand (repeatable).                                                                                      |
| `chopin connect … --name <label>`                           | Name the machine during first-time pairing (rename already-paired machines on **Machines**).                                                                                      |
| `chopin connect … --install-service`                        | Connect once, then install and start the background service with those settings.                                                                                                  |
| `chopin connect … --keep-runs <n>`                          | Keep the last `n` finished runs (default `15`; `0` keeps all).                                                                                                                    |
| `chopin connect … --no-planner-spare`                       | Disable [spare Planners](#spare-planners); start each Planner on demand instead.                                                                                                  |
| `chopin connect … --install <command>`                      | Install command for a custom agent in its [sandbox](#sandbox) runtime (repeatable).                                                                                               |
| `chopin connect … --planner-install <command>`              | Install command for a custom Planner in its sandbox runtime (repeatable).                                                                                                         |
| `chopin connect … --install-from <dir>`                     | Local folder mounted read-only at `/install-from` during image/tools builds.                                                                                                      |
| `chopin connect … --sandbox-host <host>`                    | Allow an extra host or `host:port` through the allow-list proxy (repeatable).                                                                                                     |
| `chopin connect … --sandbox-write <dir>`                    | Share an extra host folder writable with launches (repeatable).                                                                                                                   |
| `chopin connect … --sandbox-hide <path>`                    | **Linux only:** Hide a file or subfolder inside a shared microVM mount (repeatable; ignored on Windows).                                                                          |
| `chopin pair [--label <name>] [--key <key>]`                | Pair (or re-pair) this machine without staying connected.                                                                                                                         |
| `chopin pair --pool [--attest <audience>]`                  | Pair this machine into the server's pool using `CHOPIN_POOL_KEY` or its Azure VM identity.                                                                                        |
| `chopin connect … --pool`                                   | Connect a [pool machine](#run-a-pool-machine), pairing with `CHOPIN_POOL_KEY` if needed.                                                                                          |
| `chopin connect … --capability <label>`                     | Advertise a capability a document may need, such as `tool:verus` (repeatable).                                                                                                    |
| `chopin service drain [--wait [<seconds>]]`                 | Finish active work and accept nothing new until the service restarts (such as before updating).                                                                                   |
| `chopin status [--json]`                                    | Show server, pairing, connector, service, sandbox, checkouts, clones, and log path.                                                                                               |
| `chopin service install [--allow-downgrade] [--skip-check]` | Install or update the background service using your last `chopin connect` settings.                                                                                               |
| `chopin service status`                                     | Print `running`, `stopped`, `restart-pending`, or `not-installed`.                                                                                                                |
| `chopin service restart`                                    | Restart the background service with its current settings.                                                                                                                         |
| `chopin service uninstall`                                  | Remove the background service (keeps pairing, saved settings, and past runs).                                                                                                     |
| `chopin update [version] [--allow-downgrade] [--yes]`       | Update `chopin` to the server's recommended version or a specific version.                                                                                                        |
| `chopin unpair`                                             | Revoke this machine in Chopin and delete its saved token.                                                                                                                         |
| `chopin windows setup [--block-ntlm] [--for <local user>]`  | Windows: install the session helper, checkout projection, `Containers-HNS` and `Client-ProjFS` (`--for` sets up headless non-admin user; exits `3010` when Windows must restart). |
| `chopin windows allow-ntlm [--force]`                       | Windows: restore the pre-Chopin NTLM file-share setting.                                                                                                                          |
| `chopin windows smb-exception add\|remove <server> \| list` | Windows: manage file-share servers exempted from NTLM blocking.                                                                                                                   |
| `chopin windows uninstall`                                  | Windows: remove the session helper and checkout projection.                                                                                                                       |

Every command accepts `--base-dir <dir>` (or `CHOPIN_HOME`) to choose a custom state folder (on Windows, keep it inside `%USERPROFILE%` so Windows' default profile ACL protects the machine token). Symlinks in the path resolve automatically.

## Troubleshooting

Start with `chopin status` and read the **Log** file it prints. For browser-side errors, see [Trouble connecting](local-experiments.md#trouble-connecting).

Quick reference by error message:

| Message starts with                                 | What to do                                                                                                                                                           |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `curl or wget is required`                          | Install `curl` (for example `sudo apt install curl`), then rerun the command.                                                                                        |
| `could not download`                                | Check your internet connection and proxy settings (`HTTPS_PROXY`), then retry.                                                                                       |
| `… isn't writable by you`                           | Fix ownership (`sudo chown -R "$(id -un)" "$HOME/.local"`), then retry.                                                                                              |
| `… is not on your PATH`                             | Add the printed `PATH` line to your shell profile.                                                                                                                   |
| `This machine can't run Chopin's work`              | Follow the printed `Fix:` line (such as joining the `kvm` group), then retry. macOS and Linux on Arm cannot run Chopin jobs; use Linux on x86_64 or Windows 11 26H2. |
| `chopin runs … in a microVM of its own`             | Add `--install '<install command>'` (or `--planner-install` for a Planner command), then retry.                                                                      |
| `… isn't inside a git checkout`                     | Pass a GitHub clone folder to `--checkout`, or omit `--checkout` to clone on demand.                                                                                 |
| `… isn't a github.com repository`                   | Check `git remote -v`; Chopin connects only `github.com` repositories.                                                                                               |
| `Can't reach Chopin at …`                           | Check `CHOPIN_URL`, network connectivity, and any proxy, then retry.                                                                                                 |
| `Chopin refused the pairing key`                    | Generate a fresh script from **Machines** > **Add machine** > **Cloud** and run it.                                                                                  |
| `… pairing key isn't allowed to use this Chopin`    | Ask your Chopin administrator to add your GitHub user or organization to the allowlist, then generate a new script.                                                  |
| `You can't push to … on GitHub`                     | Ask a repository admin for write access, or drop that `--checkout`.                                                                                                  |
| `This machine has no checkout of …`                 | Your server does not issue GitHub clone tokens; rerun with `--checkout <path>` pointing to a local clone.                                                            |
| `… speaks connector protocol …`                     | Run the `chopin update` command shown in the message.                                                                                                                |
| `… didn't answer ACP initialize`                    | The agent failed to start inside its isolated session. Check its `--install` commands and printed error line, then retry.                                            |
| `The microVM didn't start`                          | Fix the issue named in OpenVMM's log and retry. `after 3 tries` means the host was overloaded.                                                                       |
| `Couldn't build …`                                  | The image/tools install command failed. Fix your `--install`, `--planner-install`, or `--install-from` folder and retry.                                             |
| `… has no …`                                        | Your install command did not put the expected binary on `PATH` inside the runtime. Fix `--install` or `--planner-install` and retry.                                 |
| `… asks for permission in the terminal`             | Run without `--install-service` and keep the terminal open, or pass your agent's auto-approval flag.                                                                 |
| `This machine is already paired with …`             | Run `chopin unpair` to switch accounts, then pair again.                                                                                                             |
| `This machine is no longer paired with Chopin`      | Run `chopin pair`, then connect again.                                                                                                                               |
| `The service has to keep running after you log out` | Have an admin run `sudo loginctl enable-linger "$(id -un)"`, then retry.                                                                                             |

Other common messages:

- **"CHOPIN_URL is …, but chopin connect saved …":** Run `chopin connect` with the new `CHOPIN_URL`, then run `chopin service install`.
- **"Run chopin connect once first, then chopin service install.":** Run `chopin connect`, wait for `✓ Connected.`, press `Ctrl-C`, then run `chopin service install`.
- **"This machine is not paired with …"** or **"GitHub no longer accepts this machine's authorization.":** Run `chopin pair` in a terminal, then reconnect.
- **"… didn't answer ACP initialize when started as the service would start it.":** Fix the agent startup error printed in the message, or pass `--skip-check` if your custom agent needs a terminal.
- **"chopin can't reach your systemd user manager.":** Run `chopin` inside a real login session for that user, not through `su` or `sudo -u`.
- **"… is already locked by a running connector.":** Only one connector runs per state folder. Stop the other process, or if `chopin status` shows nothing running, delete the `.lock` file named in the error.

For file layouts, version flags, service details, the Windows task, and `chopin status --json` fields, see the [chopin CLI reference](chopin-cli-reference.md).
