# Use your own machine with Chopin

The `chopin` CLI connects a computer or VM you control to your Chopin server. Builds, codebase investigations, and remote Planner sessions that you start in Chopin then run on your machine for any GitHub repository you can push to.

Your machine makes only outbound requests to Chopin. The Chopin server never connects inward to your machine, and the browser never reads your local files directly.

## Terminal or service?

`chopin connect` runs in your open terminal. Installing the background service runs the same connection automatically in the background so you do not need to keep a terminal or SSH session open. The **Machines** page sets up the service by default, which is the best choice for remote VMs and servers.

| Mode               | How it behaves                                                                                                                                                       | Best for                    |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `chopin connect`   | Runs in the foreground and stops when you close the terminal or SSH session.                                                                                         | Trying it out locally       |
| Background service | Runs in the background and restarts after reboots. Closing SSH does not stop it. On Linux it keeps running after logout; on Windows it runs while you are signed in. | Remote machines and servers |

`chopin service install` copies the settings from your last `chopin connect`. Passing `--install-service` to `chopin connect` connects once and installs the service automatically. See [Keep it running](#keep-it-running) for OS details.

## Add a machine

In Chopin, open **Machines** and click **Add machine**. You have two options:

- **Local**: a computer you sit at, approved in your browser.
- **Cloud**: a server or VM over SSH, paired with a single-use key so you do not need a browser on it.

Copy the generated command and run it from any folder on that machine. The command downloads and installs `chopin`, then immediately runs `chopin connect`. If installation fails, it stops and prints why without running anything further.

Your machine needs **Linux on x86_64 with hardware virtualization** (KVM or MSHV), or **Windows 11 26H2 or later**. You do not need to install or sign in to a coding agent on the host machine because `chopin` runs every agent, Planner, and build apart: on Linux, inside its own lightweight Linux virtual machine (an NVX microVM); on Windows, in a Windows session of its own, with its own account, desktop and network (see [Agents in Windows sessions](windows-sessions.md)). See [Coding agents](#coding-agents) and [Sandbox](#sandbox). A Mac, and Linux on Arm, can install `chopin`, but they cannot run Chopin jobs. Your server may also display custom [setup agents](self-hosting.md#setup-agents) with their own install steps.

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

The command prints a pairing link and a short code. Open the link in your signed-in browser, confirm the code matches, and approve. The machine connects, installs the background service, and appears on **Machines**.

### Cloud

Choose **Add machine** > **Cloud** to open **Add a cloud machine**. Optionally name the machine (otherwise Chopin uses its hostname), choose the coding agent, keep **Stay connected** on if you want the background service, and leave automatic builds/prototypes off unless you want them (see [Connect](#connect)). Click **Generate install script** to produce a command with a single-use pairing key:

```sh
curl -fsSL https://github.com/githubnext/chopin/releases/latest/download/install.sh | \
  CHOPIN_URL=https://your-chopin-instance.example CHOPIN_PAIRING_KEY=chopin_k_… sh -s -- connect --install-service --agent copilot
```

Adding a name inserts `--name <name>` after `connect`. Pairing happens immediately over SSH with no browser required. The key is passed through the environment rather than command-line arguments (and on PowerShell, `install.ps1` clears it afterward and avoids saving it to PSReadLine 2.0.4+ history).

Each pairing key works once, expires after 10 minutes, and belongs only to your account. Clicking **Re-generate install script** invalidates the old key, and signing out cancels any pending key. You can also pass a key directly with `--key` or `CHOPIN_PAIRING_KEY`:

```sh
chopin pair --key chopin_k_…
chopin connect --key chopin_k_… --agent copilot
```

When running over SSH, use `--install-service` (a foreground `chopin connect` can stop when your SSH session disconnects, even under `nohup` or `setsid`).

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

The installer verifies the download checksum, places `chopin` in `~/.local/bin` (or `%LOCALAPPDATA%\chopin\bin` on Windows, adding it to your user `PATH`), and needs no administrator privileges. If `~/.local/bin` is not yet on your `PATH`, add the line the installer prints to your shell profile, then confirm:

```sh
chopin --version
```

## Connect

Run `chopin connect` from any folder with your server URL in `CHOPIN_URL` and your chosen agent in `--agent` (you do not need to install or sign in to built-in agents on the host):

```sh
CHOPIN_URL=https://your-chopin-instance.example chopin connect --agent copilot
```

Once connected, `chopin` saves `CHOPIN_URL`, so later commands reuse it automatically (defaulting to `https://chopin.githubnext.com` if unset).

On first run without a pairing key, `chopin connect` pairs through your browser:

1. Open the printed link and sign in to Chopin.
2. Confirm the 8-character code matches your terminal.
3. Leave **Let Chopin build and prototype automatically on this machine** unchecked unless you want automatic background rebuilds and prototype spikes. Manual **Build plan** and **Run** buttons work without it.
4. Click **Add machine**.

Pairing lasts until you [disconnect the machine](#disconnect) and survives server restarts, deploys, and browser logouts. Running builds also survive Chopin restarts because the connector keeps the agent running and reattaches its heartbeat when the server comes back (see [Trouble connecting](local-experiments.md#trouble-connecting)).

Once connected, you see:

```text
✓ Connected.
  Work you start in documents of any repository you can push to runs here. Ctrl-C disconnects.
  It clones each repository the first time work needs it.
```

One connection covers every GitHub repository you can push to (Chopin checks push access each time work starts):

- Pass `--agent copilot` or `--agent atomic`, or pass any other Agent Client Protocol (ACP) agent command after `--` (such as `chopin connect -- my-agent --acp`).
- Set `CHOPIN_DEBUG=1` to stream verbose agent logs.
- Press `Ctrl-C` to stop active work and disconnect (press a second time to exit immediately).
- Pass `--env KEY=VALUE` (repeatable) to set extra environment variables for your agent and Planner. They are saved in `config.json` (mode `0600`), so do not store secrets there; `PATH` and `CHOPIN_*` variables cannot be overridden with `--env`.

### Your checkouts and clones

By default, `chopin` clones each repository on demand into `~/.local/state/chopin/connector/repos/<owner>/<repo>` over HTTPS using a short-lived GitHub App token and fetches updates before each job.

To use existing local clones instead (including their branches and dependencies), pass `--checkout` for each one:

```sh
chopin connect --checkout ~/src/score --checkout ~/src/site --agent copilot
```

Each folder must be a `github.com` Git clone with at least one commit (one checkout per repository). A bare path such as `chopin connect ~/src/score` works as shorthand for `--checkout`. Any other repository continues to clone on demand. Run `chopin status` to see both checkouts and clones.

On servers running `AUTH_MODE=local`, Chopin issues no GitHub tokens for cloning, so pass `--checkout` for every repository you want to work in.

### Choose a machine for a document

If you have multiple machines connected, Chopin picks one automatically: your default (favorite) machine if online and free, otherwise whichever machine last worked on the document, otherwise the first idle machine.

To pin a specific document to one machine, open the document's title menu and select **Machine**:

- Your choice applies to **Build plan**, **Build**, **Run**, investigations, automatic rebuilds/prototypes (when consented), and remote Planners on that document.
- The menu also shows eligible machines shared by teammates under **Local** and **Cloud** (see [Share a machine with teammates](#share-a-machine-with-teammates)).
- If your chosen machine is offline, **Build plan** disables with a clear offline notice instead of silently running elsewhere.
- Choose **Default machine** to return to automatic selection.

To set your default machine across all documents, open **Machines** in the sidebar (showing your online count, such as `2/2`) or click the star (**Set as favorite**) on the **Machines** page. Disconnecting a machine clears any choices or defaults pointing to it.

### Coding agents

The Machines page offers these built-in agents. **Connect with** shows the `--agent` flag, and **Runs** shows what starts inside the microVM:

| Agent                                                                                               | In its microVMs                                | Connect with      | Runs                               | Tested with Chopin |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------- | ----------------- | ---------------------------------- | ------------------ |
| [GitHub Copilot CLI](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server) | `@github/copilot@1.0.114`                      | `--agent copilot` | `copilot --acp --allow-all`        | Yes                |
| [Atomic](https://github.com/bastani-inc/atomic-acp)                                                 | `atomic@0.10.28`, `@bastani/atomic-acp@0.0.27` | `--agent atomic`  | `ATOMIC_ACP_HEADLESS=1 atomic-acp` | Yes                |

You do not need to install Node.js or these coding agents on the host machine. `chopin` builds a microVM image once with the pinned agent pre-installed: Copilot installs `@github/copilot@1.0.114`, while Atomic installs its native standalone binary (`atomic@0.10.28` via `https://raw.githubusercontent.com/bastani-inc/atomic/main/install.sh`) alongside `@bastani/atomic-acp@0.0.27`. Agents use the AI accounts connected in Chopin, so no host sign-in is needed either. (If you also install Atomic directly on your own computer, use the same standalone installer and update it with `atomic update`.)

Extra arguments after `--` are forwarded to the agent. For example, `chopin connect --agent atomic -- --model openai/gpt-5.5` runs `atomic-acp -- --model openai/gpt-5.5`, which makes it the agent's default model. A build runs the model chosen in its document's Chat instead, wherever the agent offers it ([Which model a build runs](implementation-lifecycle.md#which-model-a-build-runs)). Any `--env` value you supply overrides the agent's built-in defaults.

To run another ACP-compatible agent, provide its command after `--` (including any unattended approval flag) and tell `chopin` how to install it inside its microVM image with `--install` (repeatable):

```sh
chopin connect --install 'npm install -g my-agent' -- my-agent --acp
```

Each `--install` is one whole command (not one ending with `\`, `&&`, `||` or `|`), run in the image's build shell one after another, and the build stops at the first one that fails. Every image has a C and C++ toolchain (`gcc`, `g++`, `binutils`, `libc6-dev`, `make` and `pkg-config`) for agents to build native code at run time; `--install` commands run before it is there, and there is no Python. Install a custom Planner command the same way with `--planner-install`. `chopin connect` builds both images up front before reporting **Connected** (sharing one image when `--install` and `--planner-install` match).

Image builds reach the network only through Chopin's proxy with no host credentials. To include private packages, pack or download them on the host first and share that folder read-only at `/install-from` during the build (never mounted in running jobs):

```sh
npm pack @my-org/my-agent@1.2.3 --pack-destination ~/agent-packages
chopin connect --install-from ~/agent-packages \
  --install 'npm install -g /install-from/my-org-my-agent-1.2.3.tgz' -- my-agent --acp
```

Changes inside `--install-from` automatically rebuild the image; keep the folder on disk because the service checks it at startup (files and folders only, no symlinks). Global npm packages install under `/opt/chopin/agent/lib/node_modules/<name>` and are automatically on the guest's `PATH`.

## Keep it running

`chopin service install` runs your connection in the background and restarts it after reboots, using a saved copy of your last `chopin connect` settings.

The fastest setup is one command that connects, disconnects, and installs the service automatically:

```sh
chopin connect --install-service --agent copilot
```

Or do it in two steps:

1. Run `chopin connect`, wait for `✓ Connected.`, then press `Ctrl-C`.
2. Run `chopin service install`.

Before installing the service, `chopin` builds any missing images and runs a 10-second startup check against the agent inside its microVM (pass `--skip-check` if your custom agent requires a terminal).

Running `chopin connect` later while the service is active saves your new settings without starting a second connection. Run `chopin service install` afterward to apply those updated settings to the service:

```sh
chopin connect --checkout ~/src/other-project --agent copilot
chopin service install
```

OS service notes:

- **Linux:** Installs a `systemd` user service and enables user lingering so it runs after logout (never run `chopin` with `sudo`; if lingering requires an admin, `chopin` prints the `sudo loginctl enable-linger` command).
- **Windows:** Installs a Task Scheduler task that runs while you are signed in, which it must (see [The Windows task runs in your sign-in](chopin-cli-reference.md#the-windows-task-runs-in-your-sign-in)).
- **macOS:** Not supported for running microVMs (`chopin` refuses to pair or connect on macOS; `chopin service uninstall` can still remove a legacy LaunchAgent).

## Check on it

The **Machines** page in Chopin shows each machine's name, OS, `chopin` version, agent, and online status. A machine's row opens its page, where its owner renames it, sets its resources, and copies the command it needs to update or pair again. Shared machines also appear in teammates' tables, and their pages are read-only.

On the machine itself, run:

```sh
chopin status
```

Example output:

```text
chopin 0.0.64 (connector protocol 8)
Server:     https://your-chopin-instance.example (saved by chopin connect)
Machine:    paired as build-box (octocat); Chopin accepts it
Connector:  running (pid 4242, chopin 0.0.64, the service)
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

A machine runs as many builds at once as its **Builds at once** setting on its page in Chopin says: **Auto**, the default, runs as many as its CPU and memory limits hold side by side, or its owner saves 1 to 16. Builds pressed beyond that wait in Chopin and start, in the order they were pressed, as one ends (see [Machine resources](nvx-sandbox.md#machine-resources)). An investigation or prototype runs alone. While several builds run, each of their lines in the connector's terminal starts with its document's name.

`chopin status` also checks whether the server still accepts your machine, reminds you if saved connect settings differ from the running service, and displays any recent startup failures (with tokens and `--env` values redacted).

When a remote Planner fails to start twice in a row, Chopin also displays a warning badge on the document's machine button (**Can't connect to <machine>**) with next steps while the connector continues retrying. It says only what kind of failure it was and how the backend ended, such as "Its program wasn't found (exit 127)". The line the backend printed can echo a credential, so it stays on the machine: in the connector's terminal and in the log `chopin status` names. On older `chopin` releases (before `0.0.23`), update with `chopin update` and restart the service so failure details appear in Chopin.

## Run a Planner on this machine

On Chopin servers running `HARNESS=remote` (excluding `AUTH_MODE=local`), your machine can host document Planners. Pass `--planner-command` (and optionally one or more `--planner <url>` flags to attach specific documents immediately):

```sh
chopin connect --planner-command "my-planner --flag" --agent copilot
```

When someone selects your machine on a document (or leaves the document on **Default machine** and your machine is selected), Chopin asks your machine to start that document's Planner over the [agent connection](agent-connection.md). See [Planner backend commands](agent-connection.md#planner-backend-commands) for the backend contract.

Chopin starts a document's Planner as soon as someone creates or opens it and stops it after 30 minutes of inactivity (never stopping while it is actively replying or waiting on an open Decision). While connecting, the machine button shows **Connecting to <machine>** and holds any `@chopin` messages until ready. One machine can run Planners across many repositories at once.

### Spare Planners

Because booting a Planner microVM takes a few seconds, `chopin connect` keeps warm spare Planners ready for recently used repositories so new documents attach in under a second (see [Measurements](nvx-sandbox.md#measurements)).

- **Coverage:** Kept for every registered `--checkout` and any repository that ran a Planner in the last 7 days.
- **Resource cap:** Up to 4 spares total, bounded to 10% of the machine's memory limit (about 300 MB each) and only started while at least 1 GB of that limit remains free and no other launch waits for room; ready spares stop once one does.
- **Permission check:** Verified before starting and every 10 minutes; spares stop immediately if push access is lost.
- **Bursts:** When several documents open at once, spares scale up to 4 per repository and additional documents start in parallel (2 to 8 at a time depending on CPU cores).
- **Clean isolation:** Spares boot with only a read-only checkout and no document credentials until assigned to a single document.

Planner commands must support spare mode (`CHOPIN_PLANNER_SPARE`); unsupported commands fall back to cold starts automatically. Pass `--no-planner-spare` (or set `CHOPIN_PLANNER_SPARE=0`) to disable spares.

### Can't connect to a machine

If a document's machine button displays a warning dot and **Can't connect to <machine>**, the Planner command exited repeatedly before attaching. Open the menu to see the summary, **Show details** for the last redacted error line from `stderr`, and copyable fix steps. Teammates without a machine button see **How to fix** when messaging Chopin (showing only the owner's GitHub username).

Chopin retries automatically with backoff, so the warning clears on its own once fixed. Start by running `chopin status` on the machine and checking the **Log** path it prints (common causes are a missing program, an invalid `--env` setting, or a missing checkout), or switch the document to another machine.

## Share a machine with teammates

Machine sharing is off by default. Turn it on when adding a machine (**Run teammates' work**) or anytime on the **Machines** page with the **Shared** toggle. Sharing lets teammates who can push to a repository you can also push to use your machine in three ways:

- **Remote Planners:** Runs the Planner for documents they select your machine on (and for documents on **Default machine** when the creator has no Planner-capable machine of their own).
- **Manual builds and investigations:** Runs **Build plan**, **Build**, **Retry**, **Run**, and investigations they trigger on your machine. Commits push through Chopin's GitHub App and credit the teammate as requester and co-author.
- **No unattended automatic work:** Background living-document rebuilds and prototype spikes never run on a teammate's shared machine.

How sharing behaves for teammates and owners:

- **Visibility:** Teammates see your shared machine read-only in their **Machines** list (sorted with their own) and in document **Machine** menus for repositories both of you can push to. Only you can rename, unshare, or disconnect it. Teammates can star it as their own default machine.
- **Whose GitHub identity:** A teammate's Planner, build or investigation runs as that teammate, never as you: its GitHub token is the App's, crediting them, and is given only while they can push to the repository and you can too. A teammate's Planner on your machine is held through their own Chopin sign-in, so it starts only while they are signed in. See [Teammates' work on a shared machine](github-app-identity.md#teammates-work-on-a-shared-machine).
- **Whose AI accounts pay:** Every Planner turn, build and investigation on your machine runs its models on the AI accounts of the person who caused it, never yours: the teammate who sent the message or pressed **Build**. A teammate with no AI account connected is asked to add one, and nothing runs on yours instead. A Planner command that runs its own models, rather than each person's AI accounts through Chopin (`ai-credentials` and `turn-launches` in [Agent connection](agent-connection.md#models-through-chopin)), answers only your turns; teammates are told this machine's Planner needs an update. See [Whose account each model call runs on](hosted-agent.md#whose-account-each-model-call-runs-on).
- **A current `chopin` only:** A teammate's Planner, build or investigation runs only on a connector that runs it apart from everything of yours, and says so as it connects. An older `chopin` takes only your own work: a teammate who chose it is told it needs an update, and your **Machines** page says "Teammates' work won't run here until you update chopin." on it, with `chopin update` to copy. A machine that drains takes no new Planner, build or investigation from anyone, you included: what runs finishes, a Planner busy replying or waiting on a question it asked stays until it's idle and then moves, and whoever it would have run for is told it's finishing its work.
- **Your work goes first:** On your machine, your own builds and investigations always start before teammates'. Teammates take turns after them, so one teammate pressing **Build** many times doesn't hold every slot: whoever's work started longest ago goes next. A slot that frees goes to the next teammate at once whenever you have nothing of your own waiting. A server can also cap how many builds and investigations (`POOL_RUNS_PER_USER`) and Planners (`POOL_PLANNERS_PER_USER`) each teammate runs at once on a machine that isn't theirs; unset, there is no cap. A teammate's work that a cap holds back waits behind others' that can start, and their document says it is waiting and its place in line.
- **What runs for whom:** Open your machine on the **Machines** page to see what runs on it now: each build, investigation and Planner, whom it runs for, its document, and its place in line while it waits. A teammate's document in a repository you can no longer push to shows only as "A teammate's document".
- **Who places the Planner:** The document's creator decides where the Planner runs. Another editor's machine choice places the Planner only if the creator left the document on **Default machine** and the editor's chosen machine is online and Planner-capable. Each person's own machine choice always controls their own builds and investigations.
- **Turning sharing off:** Immediately hides the machine from teammates, clears their defaults/choices, and cancels queued teammate builds. Idle teammate Planners stop immediately; active replies, open questions, and in-progress builds finish gracefully (shown as **Finishing N teammate documents** on **Machines**).

Machines started without `--planner-command` appear disabled for Planner selection.

### What a teammate's work gets on your machine

A teammate's Planner, build or investigation on your machine (a guest launch: one whose requester isn't you) runs apart from everything of yours. Chopin marks each one it sends, and `chopin` gives it:

- **Its own clone:** `chopin` clones the repository from GitHub with that launch's own short-lived token into a folder of the launch's own, `guests/<launch>/` in its state folder (readable only by your user), and the launch's microVM reads only that clone. Your `--checkout` folders, their `.git` (your unpushed branches and uncommitted files), and the clones in `repos/` are never used for it, and the git that clones it reads none of your git configuration (its headers, URL rewrites and filters).
- **Its own state:** its tokens and its agent's state are in that folder too. Your `--env` values, your `--sandbox-write` folders and the environment `chopin` runs in never reach it; a built-in agent's own settings (such as `ATOMIC_ACP_HEADLESS=1`) still do.
- **Its own sessions:** its Atomic sessions go to its own login to its repository's database. It never uses this machine's own database: when Chopin keeps repository databases but can't give it a login, it doesn't start and says to try again in a moment; when Chopin keeps none, its sessions stay in its folder and go with it.
- **Nothing left behind:** the folder goes when the launch ends, and a teammate's Planner's disk (`guests/planners/<document>.disk`) goes when the Planner stops running on your machine: when Chopin moves it, sharing is turned off, or `chopin` stops. Its unpushed commits go with it; its sessions stay in its repository's database, so it carries on elsewhere. Whatever a `chopin` that stopped abruptly left in `guests/` is removed when `chopin connect` starts, before anything runs. No teammate's run is kept among your finished runs.
- **Only metadata in your terminal and log:** `chopin` names a teammate's run, and a teammate's Planner's document, by its id, never its title, and never shows what its agent or Planner printed or said, even with `CHOPIN_DEBUG=1`, nor asks you to approve its agent's requests.

## The pool

A Chopin server may have a pool: machines the server owns, which an operator pairs (see [Pool machines](self-hosting.md#pool-machines)) and every admitted person may use. Nobody owns a pool machine, so everything that runs on one is a guest launch, apart from everything else on it, as [a teammate's work on your machine](#what-a-teammates-work-gets-on-your-machine) is.

- **When your work goes there:** Your Planner, **Build plan**, **Build**, **Retry** and **Run** go to the pool when you chose **Chopin pool** for the document in its machine menu, or starred it on the **Machines** page and chose no machine, or you chose no machine and have none connected that takes the work, of your own or the teammate's you favor. With a machine of your own connected, it stays your default. Rebuilds and prototypes Chopin starts by itself stay on your own machines.
- **Waiting in line:** All pool machines share one line. Your work waits there until a pool machine with room admits it; the **Build** tab and the **Machines** page show its place. While the pool has room, everything that fits starts at once. Once it's full, people take turns: of those waiting, the one whose work started there longest ago goes next, and each person's own work starts oldest first, so one person's many builds never shut out someone else's next one. There is no cap on how much one person runs there unless the server sets one (`POOL_PLANNERS_PER_USER` and `POOL_RUNS_PER_USER`, or an operator's for one person); work a cap holds back waits behind everyone else's that can start.
- **What a document needs:** A document can say what a machine must have, such as `os:windows` or `tool:verus` (its machine menu shows them; a writer sets them with `PUT /api/documents/<id>/needs`, and a Planner or coding agent with MCP `set_document_needs`). Pool work goes only to a pool machine that has every one, and to a Linux one unless the document needs another OS. When no pool machine has them, Chopin says so at once rather than queue the work; work already waiting needs what its document needs now, and a build given to a machine that no longer has it goes back in line, or ends saying no pool machine has it.
- **When a pool machine has no room after all:** A build a pool machine took but couldn't find room to start goes back in line at its place, as does a teammate's build on your shared machine.
- **When a pool machine stops:** However it stops (it disconnects, is lost, or an operator removes it), a build or investigation it hadn't started goes back in line at its place; a build it was running stops with "The machine running this build stopped. Its branch may have commits; press Retry to continue.", and an investigation with "The pool machine running this stopped. Propose a new attempt to retry."; and a Planner moves to another pool machine, picking up from its sessions in the repository's database. A Planner idle for 5 minutes gives its room to work waiting for one, and starts again the next time it's used.

## Run a pool machine

A pool machine is a machine your Chopin server owns rather than a person: it runs any admitted person's Planners, builds and investigations that Chopin places on it, each with that person's own GitHub token and AI accounts. An operator of the server (`CHOPIN_OPERATORS`) makes a one-time pool pairing key for the machine's label, and the machine pairs with it once:

```sh
CHOPIN_POOL_KEY=chopin_pk_… chopin connect --pool --agent atomic --install-service
```

- **The key:** `chopin` reads it from `CHOPIN_POOL_KEY` only, never the command line, sends it once with the machine's label (its hostname, or `--name`), and never saves it. Reconnecting uses the machine token, as any machine does. `chopin pair --pool` pairs without connecting; a machine paired so connects as a pool machine from then on, whatever a later `chopin connect` says.
- **Or its VM's identity:** on an Azure VM with a managed identity, `--pool --attest <audience>` pairs with that identity's token for the audience your server's operator set, which `chopin` asks the VM's instance metadata service for (never through a proxy), sends once, and keeps nowhere; Chopin names the machine after the VM. Only that connect pairs it: a pool machine Chopin revoked or retired stops and stays stopped, the service included, and never pairs itself again; its VM's first boot, or an operator's key, pairs it. Give `--attest` or `CHOPIN_POOL_KEY`, not both.
- **Every launch is a guest launch:** it runs as [a teammate's work does on a shared machine](#what-a-teammates-work-gets-on-your-machine), whatever Chopin's answer says: a folder of its own, a clone made with its own token, nothing kept after it.
- **Nothing of one person's:** `--pool` refuses `--checkout` and `--sandbox-write`, keeps no spare Planners, and has no session database of its own: each launch's sessions go to its own login to its repository's database. Its `--env` values are the operator's settings for every launch, so never put a secret there.
- **Capabilities:** `--capability <label>` (repeatable, such as `--capability tool:verus`) says what the machine has that a document may need; `chopin` adds its OS and architecture (`os:linux`, `arch:x64`) itself and reports them all on every request. Chopin places a document's work only on a machine that has everything it needs.
- **Updates:** drain it first (`chopin service drain --wait`, see [Update](#update)).

`chopin status` shows `A pool machine` under its connector, and `chopin status --json` adds `pool`, `draining` and `capabilities`.

## Where things live on this machine

`chopin connect` stores all runtime data inside its state folder (`~/.local/state/chopin/connector` by default), never inside your repository checkouts. See [Where chopin keeps its files](chopin-cli-reference.md#where-chopin-keeps-its-files) for the full list.

| Path                                         | What it holds                                                                                   | When it is cleaned up                                                         |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `runs/<run id>.json`, `runs/<run id>.agent/` | Job journal and per-run agent state                                                             | After 15 newer runs finish (`--keep-runs <n>`, or `0` to keep all)            |
| `planners/<owner>/<repo>/<document id>.disk` | Persistent sparse disk holding a Planner's repository clone                                     | When archived/deleted, Planner reset, unused for 30 days, or machine unpaired |
| `repos/<owner>/<repo>`                       | On-demand clone for a repository with no `--checkout`                                           | Kept across runs                                                              |
| `guests/<launch>/`                           | A teammate's run or Planner launch: its own clone, tokens and agent state                       | When it ends, or on the next `chopin connect` after a crash                   |
| `guests/planners/<document id>.disk`         | A teammate's Planner's disk while it runs on this machine                                       | When the Planner stops running here, or on the next `chopin connect`          |
| `images/`                                    | Built microVM root images for your agents and Planners                                          | Unused images pruned on connector start                                       |
| `nvx/`                                       | Pinned NVX microVM runtime and active launch records                                            | Older NVX releases pruned automatically                                       |
| `git/<process>/`                             | Temporary copy of Git settings used by `chopin`'s own Git commands                              | Removed on exit or on next `chopin connect`                                   |
| `agent-store/`                               | Machine database credentials and storage adapter for Atomic sessions (when server provides one) | Password deleted by `chopin unpair`                                           |

Because runs execute inside microVMs, no extra worktree folders or leftover temp directories remain on the host after a run ends.

## Sandbox

On Linux, `chopin connect` runs every coding agent and Planner command inside its own lightweight Linux virtual machine (an [NVX](https://github.com/microsoft/nvx) microVM) using your system's hardware hypervisor (KVM or MSHV). A mistaken or malicious prompt in a document can touch only what that single microVM was explicitly given. Your home folder, SSH keys, other checkouts, and personal agent logins are never mounted inside it. See [Agents in NVX microVMs](nvx-sandbox.md) for the full architecture. On Windows, each runs in a Windows session of its own instead: see [Agents in Windows sessions](windows-sessions.md).

Running agents apart is mandatory: in microVMs on Linux, in Windows sessions on Windows. If your machine can do neither (macOS, Linux on Arm, a Windows older than Windows 11 26H2, or missing hypervisor permissions), `chopin` refuses to pair or connect and prints the exact fix:

```text
This machine can't run Chopin's work: Chopin runs each agent apart, which needs
Linux on x86_64 with hardware virtualization, or Windows 11 26H2 or later. Your user
can't read and write /dev/kvm.
Fix: sudo usermod -aG kvm $USER, then log out and back in (for the chopin service,
restart the machine). Or have an administrator add a udev rule, such as
KERNEL=="kvm", GROUP="kvm", MODE="0660", RUN+="/usr/bin/setfacl -m u:<user>:rw /dev/kvm"
(logind may drop that ACL)
```

`chopin status` and the **Machines** page show the active virtualization engine (`NVX on KVM`) or the reason and fix if unavailable. If hypervisor access is lost while connected, `chopin` disconnects, reports why, and reconnects automatically once access returns (checking every 30 seconds).

On Linux, the first `chopin connect` downloads NVX (about 275 MB, SHA-256 verified) and builds your agent and Planner microVM images once (taking a minute or two). After that, microVMs boot in under a second.

### What an agent can and can't do

| Boundary    | Inside its microVM                                                                                                                                                              |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workspace   | Its own fresh Git clone inside the microVM (in RAM for builds/investigations; on a persistent disk for Planners). Pushes kept work to GitHub.                                   |
| Writes      | Its own microVM filesystem, its per-run agent state folder, and any host folders you explicitly share with `--sandbox-write`. Never your local checkouts or `.git`.             |
| Reads       | Your checkout's Git object directory (read-only), plus a Planner's checkout folder (read-only, including uncommitted files) and its own token folder. Nothing else on the host. |
| Network     | Outbound HTTPS/HTTP only through `chopin`'s allowlist proxy. Direct internet access, DNS, IPv6, and unrelated local services are blocked.                                       |
| Environment | Only an explicit allowlist: run tokens, `--env` values, proxy settings, and AI stand-in variables, delivered in a `0600` file rather than command-line arguments.               |
| Software    | The image's pinned Ubuntu base, Node.js 24, `git`, `curl`, and the pinned agent. Installing or removing packages on the host never affects microVMs.                            |

**Default allowed hosts.** The proxy allows your Chopin server's origin, GitHub (including raw files, releases, and Git LFS), major AI model providers (OpenAI, Anthropic, Google Gemini, GitHub Copilot, OpenRouter, Azure OpenAI), TLS certificate revocation servers, and standard public package registries and toolchain hosts for JavaScript/TypeScript, Python, Rust, Go, JVM, .NET, Ruby, PHP, Perl, Lua, Haskell, OCaml, Elixir, Swift, Dart, Julia, R, Zig, C/C++, Bazel, and Nix.

General-purpose upload/paste hosts (such as `storage.googleapis.com`, Azure Blob storage, Amazon S3, gists, or paste sites) are deliberately excluded by default to reduce data-exfiltration risk. Whenever the proxy blocks a host, `chopin` logs which host was blocked and how to allow it.

Add custom hosts, writable folders, or hidden paths when connecting (then re-run `chopin service install` if using the service):

```sh
chopin connect --agent atomic \
  --sandbox-host registry.corp.example \
  --sandbox-host '*.corp.example:8443' \
  --sandbox-write ~/.npm
```

Host entries accept `host`, `*.host` (subdomains only), or `host:port` (defaulting to ports 80 and 443). Built-in public domains cannot resolve to private/loopback IP addresses, while your Chopin origin and `--sandbox-host` entries may point to private corporate networks.

A microVM's `localhost` and `127.0.0.1` are its own: a server a job starts there (a test server, a WebDriver) answers it without the proxy, and the proxy refuses any request for them, in any form. `--sandbox-host` takes no form of the loopback. To let jobs reach a service on this machine's loopback, allow its port with `--sandbox-host host.chopin.internal:<port>`, the name a microVM reaches it by (see [Agents in NVX microVMs](nvx-sandbox.md#the-guests-loopback-and-the-hosts)).

| Option                        | What it does                                                                                                        |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `--sandbox-host <host>`       | Allow outbound access to an additional host or `host:port` (repeatable).                                            |
| `--sandbox-write <dir>`       | Mount an extra host folder writable inside microVMs, such as a shared package cache (never a checkout; repeatable). |
| `--sandbox-hide <path>`       | Hide a specific file or subfolder inside a shared path, such as a tool credential file (repeatable).                |
| `--install <command>`         | Custom shell command to install a non-built-in agent into its microVM image (repeatable).                           |
| `--planner-install <command>` | Custom shell command to install a Planner backend into its microVM image (repeatable).                              |
| `--install-from <dir>`        | Local folder copied read-only to `/install-from` during image builds (not mounted in running jobs).                 |

The old `--require-sandbox` and `--no-sandbox` flags have been removed because microVMs are always enabled (existing saved configs containing them continue to work).

### AI accounts through Chopin

Jobs run using the AI accounts that the requesting person connected in Chopin (see [AI credentials](hosted-agent.md#ai-credentials)), never the machine owner's personal keys or logins:

- **Stand-in tokens via local relay.** Inside the microVM, provider variables (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `COPILOT_GITHUB_TOKEN`, `CHATGPT_ACCESS_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`) hold random stand-in tokens pointing at `chopin`'s local loopback relay (`OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`), which the microVM reaches through the proxy as `host.chopin.internal`. The relay attaches the real launch credential in host memory and forwards requests to Chopin's AI proxy. A stand-in token copied out of a microVM is useless.
- **Provider manifest (`CHOPIN_AI_PROVIDERS`).** Chopin also passes a JSON list of all granted providers (`provider`, `baseUrl`, `apiKey`, `keyVariable`, and optional `headers`) so any coding agent can call every connected provider through the relay without hard-coding provider URLs.
- **Isolated agent state.** Each run gets its own private state folder (`runs/<run>.agent`, or `guests/<launch>/launch.agent` for a [teammate's](#what-a-teammates-work-gets-on-your-machine), setting `ATOMIC_CODING_AGENT_DIR`, `ATOMIC_ACP_DIR`, `COPILOT_HOME`, `CLAUDE_CONFIG_DIR`, and `CODEX_HOME`). For Atomic, `chopin` generates `models.json` pointing at the relay and sets `ATOMIC_MODEL_CATALOG_URL` to Chopin. None of your host config folders (`~/.atomic`, `~/.copilot`, `~/.claude`) are exposed.
- **Fail-closed when no AI account is connected.** If the requesting user has no Copilot seat or API key configured in Chopin, the job stops immediately with `chopin needs an AI account to run this, so it didn't start. Add one, then start it again.` Your host credentials are never substituted.
- **Automatic cleanup.** Launch grants end automatically as soon as the job finishes, expires, or the machine is revoked.
- **Automatic renewal:** Launches renew automatically before each deadline for as long as the run lasts, swapping stand-in tokens transparently inside the relay without changing anything inside the microVM. Replaced launches stay live for a 2-minute grace window while in-flight requests finish. Transient renewal errors retry with backoff (returning `503 launch-renewing` with `Retry-After` if the old launch lapses meanwhile); if a required provider is permanently removed, the run ends only if its current launch expires before the account is reconnected.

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

Remote Planner backends receive their per-session AI grants the same way over the [agent connection](agent-connection.md#models-through-chopin), started with `CHOPIN_AI=chopin` and an allowlisted environment.

### Agent sessions in Chopin's database

When your Chopin server provides a PostgreSQL database for machine agent sessions, pairing and `chopin connect` configure it automatically:

1. `chopin` requests a dedicated database login for this machine, saves it under `agent-store/` (with the password stored separately at mode `0600`), and installs `@bastani/atomic-storage-postgres` (`^0.10.28`) once.
2. Each Planner, spare Planner and run then asks Chopin, with its own credential, for a login of its own to its repository's database, so a later Planner or build of the same repository on any machine can resume its sessions. It receives a copy of the adapter, its `storage-password` file, and a generated `settings.json` naming that login inside its private microVM state folder (your personal `~/.atomic` is never modified). The login is renewed for as long as the launch runs and ended when it stops. A Chopin without repository databases gives every launch of yours this machine's own database instead; a [teammate's launch](#what-a-teammates-work-gets-on-your-machine) never gets it.
3. `chopin`'s proxy automatically allows connections to that database host and port.

If database setup fails, `chopin` prints the reason, shows it on the **Machines** page, and continues running with local session storage until a later `chopin connect` succeeds. `chopin unpair` removes the saved password and disables the database login.

### Repositories in its microVM

Agents never edit files inside your local host checkouts:

- **Builds, investigations, and prototypes** fast-clone from your checkout's read-only `.git` directory into the microVM's memory (`git clone --shared`), check out the exact commit, and push kept work to GitHub. When the microVM exits, its workspace disappears cleanly.
- **Planners** keep a persistent 32 GiB sparse disk (`planners/<owner>/<repo>/<document id>.disk`, taking disk space only for what is written) holding their own clone (`CHOPIN_WORKTREE`), while also mounting your checkout read-only (`CHOPIN_CHECKOUT`) so they can inspect uncommitted files.
- **A teammate's** build, investigation or Planner does the same from a clone of its own, made with its own token in `guests/<launch>/`, which its Planner reads as `CHOPIN_CHECKOUT`, never from your checkout (see [What a teammate's work gets on your machine](#what-a-teammates-work-gets-on-your-machine)).

Key practical implications:

- Branches created by a build or Planner appear in your local checkout only after you run `git fetch`.
- Nothing an agent writes can modify your host checkout or `.git` folder.
- A Planner's disk is removed automatically when Chopin reports the document is archived, deleted, or reset, after 30 days unused, or when you unpair the machine. When a document is archived or deleted (never on reset, 30-day expiry, or unpair), `chopin` first runs `--planner-command` for up to 2 minutes with `CHOPIN_FORGOTTEN_DOCUMENT=<id>` so the backend can clean up external state.
- Walking a large host checkout over the read-only mount is slower than reading the guest's local clone, so Planners work primarily inside their own clone.

### What each system needs

- **Linux host (x86_64):** Read/write access to `/dev/kvm` (or `/dev/mshv` on Microsoft Hypervisor). Add yourself to the `kvm` group with `sudo usermod -aG kvm $USER`, then sign out and back in (reboot so a lingering `systemd` user service picks up the new group; avoid restarting `user@$(id -u).service`, which closes all your active sessions). On cloud VMs, pick an instance type that supports nested virtualization.
- **Windows host:** Windows 11 26H2 or later, on x64 or Arm64. Each agent runs in a Windows session of its own, never a microVM. Run `chopin windows setup` once, from your own shell (Windows asks an administrator to approve it), to install the session helper and turn on the Projected File System; add `--block-ntlm` to keep launches from writing to file shares, and `chopin windows allow-ntlm` puts that setting back. Running the setup again repairs or finishes it; `chopin windows uninstall` removes it. On a machine no one signs in to, an administrator runs `chopin windows setup --for <local user>` from an elevated shell instead, with no prompt, for the local user `chopin` runs as, which must not be an administrator. See [Agents in Windows sessions](windows-sessions.md).
- **macOS, and Linux on Arm:** Can't run Chopin's work. `chopin` can install there, but refuses to pair or connect.
- **Guest OS:** A Linux machine runs every agent, Planner, and build inside an x86_64 Linux microVM; a Windows machine runs each in a Windows session, on Windows itself.

### Things to know

- **Package caches:** MicroVMs start without host package caches. Pass `--sandbox-write ~/.npm` (or another cache folder) to share one across runs. Never share a directory writable by other local users.
- **HTTPS Git only:** Git inside microVMs always uses HTTPS with Chopin's short-lived token (SSH cannot leave the microVM). Local `file://` remotes require `--sandbox-write`.
- **Machine resources:** Configure **CPU limit**, **Memory limit**, per-kind **Planner** / **build** sizes (**Auto** or Small through 2X-Large), and **Builds at once** on the machine's page in Chopin. On Linux, the background `systemd` service holds all agents together in one cgroup; on Windows, where each agent runs in a Windows session of its own, the session helper holds each to its size with a job object, and the launches' jobs to the limits together. Launches wait up to 10 minutes if the pool lacks ~1 GiB free headroom (and warm spares stop first). See [Machine resources](nvx-sandbox.md#machine-resources).
- **Busy hosts:** If OpenVMM hits a transient startup failure under heavy load (`failed to set up io-uring`), `chopin` retries up to 3 times automatically before reporting an error.
- **Credentials in `.git/config`:** Because runs read your checkout's `.git` directory, avoid storing plaintext tokens inside Git remote URLs or `.git` credential files.
- **Proxy compliance:** `git`, `npm`, `curl`, and Node's `fetch` honor the microVM proxy automatically; tools that ignore `HTTP_PROXY`/`HTTPS_PROXY` cannot reach the network.

## Which GitHub account pushes

All Git pushes and pull requests from paired machines use Chopin's GitHub App bot (`<app>[bot]`), never your personal GitHub login. Before every job or Planner starts, Chopin verifies push permission for the requesting user (or machine owner for a Planner) and mints a one-hour, single-repository App token. Prototypes get a read-only token that is removed before the agent starts. See [GitHub App identity](github-app-identity.md#set-it-up) for server setup.

Variables provided inside each launch:

| Variable                                                              | Purpose                                                                                        |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `GH_CONFIG_DIR`                                                       | Isolated `gh` config directory holding the current token (`gh` never reads your host login).   |
| `CHOPIN_GITHUB_TOKEN_FILE`                                            | Mode `0600` file holding the current GitHub token, refreshed automatically before expiry.      |
| `CHOPIN_MCP_TOKEN_FILE`                                               | File holding a scoped Chopin `/mcp` token (not a GitHub token).                                |
| `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, and committer equivalents      | Set to the GitHub App bot identity (your host Git identity and signing settings are not used). |
| `CHOPIN_STARTER_LOGIN`, `CHOPIN_STARTER_NAME`, `CHOPIN_STARTER_EMAIL` | Identifies the requester for "Requested by" lines and `Co-authored-by` commit trailers.        |

Personal GitHub environment variables (`GH_TOKEN`, `GITHUB_TOKEN`, `GH_*`, `GIT_ASKPASS`, `SSH_AUTH_SOCK`, `GIT_SSH*`, `GIT_CONFIG_*`) are stripped from both the host environment and `--env`, and SSH is disabled (`GIT_SSH_COMMAND=false`).

**Run lifetimes and token renewal:**

- **Waiting on a model provider:** On Chopin's AI accounts, a run's Atomic agent waits out a provider's rate limit for up to 10 minutes. A longer wait ends the run. Chopin hears only the reason (rate limited, sign-in refused, and so on), its HTTP status, the provider and model, and when to try again. The provider's own words stay in this terminal and the run's journal.
- **No time limit on builds:** Builds and rebuilds run until finished, stopped, failed, or unreachable past `CHOPIN_BUILD_RESUME_MS` (default 10 minutes). Unlimited build time requires `chopin` 0.0.56 or later paired with a Chopin server that supports it: an older `chopin` stops a build's agent after 4 hours, and an older server ends a build about a minute after heartbeats stop. Investigations time out after 1 hour; prototypes after 20 minutes.
- **Automatic renewal and revocation:** The connector renews the GitHub token file, MCP token file, and AI launch before expiry for the entire run. Expired tokens are deleted immediately so nothing pushes with stale credentials, while transient renewal failures retry without ending the run (only a permanent refusal, such as lost push access, ends a build). When a run exits, `chopin` revokes every unexpired GitHub installation token it held (`DELETE /installation/token`); Chopin's server also revokes run tokens it handed out when the run ends or its machine is revoked, retrying until GitHub answers or the token expires. Because the server keeps issued tokens in memory only, any token handed out before a server restart that `chopin` cannot revoke lapses within its 1-hour lifetime instead. A Planner's GitHub token is revoked only when its machine is revoked; otherwise it lapses within its hour.

If Chopin refuses a token, the job never starts and prints the refusal reason (see [Refusals](github-app-identity.md#refusals)). `chopin status` checks access for every registered checkout without minting tokens:

```text
Checkouts:  octo-org/score at /work/score; Chopin's GitHub App can't write to octo-org/score; it needs Contents and Pull requests write, which an admin of the repository must grant. This machine won't use its own GitHub login, so nothing runs there.
```

### Your Git configuration

`chopin` always fetches and pushes over `https://github.com/` using Chopin's token, ignoring any `url.<base>.insteadOf`, SSH remotes, or host Git credential helpers without modifying your global or repository Git config.

## Update

```sh
chopin update
```

Installs the version recommended by your Chopin server (verifying checksums and attestations) and automatically restarts the background service if it is running.

To update without cutting short what runs, drain the service first: it finishes its running builds, investigations and Planners and starts nothing new, while Chopin places new work elsewhere and moves idle Planners off it.

```sh
chopin service drain --wait 3600 && chopin update
```

`--wait` returns `0` once nothing runs, or exits `75` when the time (in seconds; none waits as long as it takes) runs out first, and the drain goes on. A drain lasts until the service restarts, as `chopin update` and `chopin service restart` restart it. `chopin status` shows it (`Draining since …`), with what still runs.

## Disconnect

```sh
chopin unpair
```

Revokes the machine in Chopin and deletes its local token. You can also click **Disconnect machine…** from the machine's **…** menu on the **Machines** page (`/machines`). Any running `chopin connect` stops immediately. Run `chopin service uninstall` as well if you want to remove the background service.

## Commands

| Command                                                     | What it does                                                                                 |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `chopin connect [--key <key>] --agent <id>`                 | Connect this machine with a built-in agent (`copilot` or `atomic`), pairing first if needed. |
| `chopin connect … -- <command>`                             | Connect using a custom ACP agent command instead of `--agent`.                               |
| `chopin connect … --checkout <path>`                        | Use an existing local checkout for its repository instead of cloning on demand (repeatable). |
| `chopin connect … --name <label>`                           | Name the machine during first-time pairing (rename already-paired machines on **Machines**). |
| `chopin connect … --install-service`                        | Connect once, then install and start the background service with those settings.             |
| `chopin connect … --keep-runs <n>`                          | Keep the last `n` finished runs (default `15`; `0` keeps all).                               |
| `chopin connect … --no-planner-spare`                       | Disable [spare Planners](#spare-planners); start each Planner on demand instead.             |
| `chopin connect … --install <command>`                      | Shell command to install a custom agent into its [microVM](#sandbox) image (repeatable).     |
| `chopin connect … --planner-install <command>`              | Shell command to install a custom Planner into its microVM image (repeatable).               |
| `chopin connect … --install-from <dir>`                     | Local folder mounted read-only at `/install-from` during image builds.                       |
| `chopin connect … --sandbox-host <host>`                    | Allow an extra host or `host:port` through the microVM proxy (repeatable).                   |
| `chopin connect … --sandbox-write <dir>`                    | Share an extra host folder writable with microVMs (repeatable).                              |
| `chopin connect … --sandbox-hide <path>`                    | Hide a file or subfolder inside a shared path (repeatable).                                  |
| `chopin pair [--label <name>] [--key <key>]`                | Pair (or re-pair) this machine without staying connected.                                    |
| `chopin pair --pool [--attest <audience>]`                  | Pair this machine into the server's pool: with `CHOPIN_POOL_KEY`, or its Azure VM identity.  |
| `chopin connect … --pool`                                   | Connect a [pool machine](#run-a-pool-machine), pairing it with `CHOPIN_POOL_KEY` if needed.  |
| `chopin connect … --capability <label>`                     | Say what this machine has that a document may need, such as `tool:verus` (repeatable).       |
| `chopin service drain [--wait [<seconds>]]`                 | Finish what runs and start nothing new until the service restarts, as before an update.      |
| `chopin status [--json]`                                    | Show server, pairing, connector, service, sandbox, checkouts, clones, and log path.          |
| `chopin service install [--allow-downgrade] [--skip-check]` | Install or update the background service using your last `chopin connect` settings.          |
| `chopin service status`                                     | Print `running`, `stopped`, `restart-pending`, or `not-installed`.                           |
| `chopin service restart`                                    | Restart the background service with its current settings.                                    |
| `chopin service uninstall`                                  | Remove the background service (keeps pairing, saved settings, and past runs).                |
| `chopin update [version] [--allow-downgrade] [--yes]`       | Update `chopin` to the server's recommended version or a specific version.                   |
| `chopin unpair`                                             | Revoke this machine in Chopin and delete its saved token.                                    |

Every command accepts `--base-dir <dir>` (or `CHOPIN_HOME`) to choose a custom state folder. Symlinks in the path are resolved automatically.

## Troubleshooting

Start by running `chopin status` and inspecting the **Log** file it names. For browser-side errors, see [Trouble connecting](local-experiments.md#trouble-connecting).

Quick reference by error message:

| Message starts with                                 | What to do                                                                                                                                                              |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `curl or wget is required`                          | Install `curl` (for example `sudo apt install curl`), then rerun the command.                                                                                           |
| `could not download`                                | Check your internet connection and proxy settings (`HTTPS_PROXY`), then retry.                                                                                          |
| `… isn't writable by you`                           | Fix ownership (`sudo chown -R "$(id -un)" "$HOME/.local"`), then retry.                                                                                                 |
| `… is not on your PATH`                             | Add the printed `PATH` line to your shell profile.                                                                                                                      |
| `This machine can't run Chopin's work`              | Follow the printed `Fix:` line (such as joining the `kvm` group), then retry. A Mac, and Linux on Arm, can't run Chopin's work; use Linux on x86_64 or Windows 11 26H2. |
| `chopin runs … in a microVM of its own`             | Add `--install '<install command>'` (or `--planner-install` for a Planner command), then retry.                                                                         |
| `… isn't inside a git checkout`                     | Pass a GitHub clone folder to `--checkout`, or omit `--checkout` to clone on demand.                                                                                    |
| `… isn't a github.com repository`                   | Check `git remote -v`; Chopin connects only `github.com` repositories.                                                                                                  |
| `Can't reach Chopin at …`                           | Check `CHOPIN_URL`, network connectivity, and any proxy, then retry.                                                                                                    |
| `Chopin refused the pairing key`                    | Generate a fresh script from **Machines** > **Add machine** > **Cloud** and run it.                                                                                     |
| `… pairing key isn't allowed to use this Chopin`    | Ask your Chopin administrator to add your GitHub user or organization to the allowlist, then generate a new script.                                                     |
| `You can't push to … on GitHub`                     | Ask a repository admin for write access, or drop that `--checkout`.                                                                                                     |
| `This machine has no checkout of …`                 | Your server does not issue GitHub clone tokens; rerun with `--checkout <path>` pointing to a local clone.                                                               |
| `… speaks connector protocol …`                     | Run the `chopin update` command shown in the message.                                                                                                                   |
| `… didn't answer ACP initialize`                    | The agent failed to start inside its microVM. Check its `--install` commands and printed error line, then retry.                                                        |
| `The microVM didn't start`                          | Fix the issue named in OpenVMM's log and retry. `after 3 tries` means the host was overloaded.                                                                          |
| `Couldn't build …`                                  | The image install command failed. Fix your `--install`, `--planner-install`, or `--install-from` folder and retry.                                                      |
| `… has no …`                                        | Your install command did not put the expected binary on `PATH` inside the image. Fix `--install` or `--planner-install` and retry.                                      |
| `… asks for permission in the terminal`             | Run without `--install-service` and keep the terminal open, or pass your agent's auto-approval flag.                                                                    |
| `This machine is already paired with …`             | Run `chopin unpair` to switch accounts, then pair again.                                                                                                                |
| `This machine is no longer paired with Chopin`      | Run `chopin pair`, then connect again.                                                                                                                                  |
| `The service has to keep running after you log out` | Have an admin run `sudo loginctl enable-linger "$(id -un)"`, then retry.                                                                                                |

Other common messages:

- **"CHOPIN_URL is …, but chopin connect saved …"** Run `chopin connect` with the new `CHOPIN_URL`, then run `chopin service install`.
- **"Run chopin connect once first, then chopin service install."** Run `chopin connect`, wait for `✓ Connected.`, press `Ctrl-C`, then run `chopin service install`.
- **"This machine is not paired with …"** or **"GitHub no longer accepts this machine's authorization."** Run `chopin pair` in a terminal, then reconnect.
- **"… didn't answer ACP initialize when started as the service would start it."** Fix the agent startup error printed in the message, or pass `--skip-check` if your custom agent requires a terminal.
- **"chopin can't reach your systemd user manager."** Run `chopin` inside a real login session for that user, not through `su` or `sudo -u`.
- **"… is already locked by a running connector."** Only one connector runs per state folder. Stop the other process, or if `chopin status` shows nothing running, delete the `.lock` file named in the error.

For file layouts, version flags, service details, the Windows task, and `chopin status --json` fields, see the [chopin CLI reference](chopin-cli-reference.md).
