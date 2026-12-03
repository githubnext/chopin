# Use your own machine with Chopin

## What it is

The `chopin` CLI connects a computer or VM you control to your Chopin server. Builds, codebase investigations, and remote Planner sessions that you start in Chopin then run on your machine for any GitHub repository you can push to.

Your machine makes only outbound requests to Chopin. The Chopin server never connects inward to your machine, and the browser never reads your local files directly.

## Terminal or service?

`chopin connect` runs in your open terminal. Installing the background service runs the same connection automatically in the background so you do not need to keep a terminal or SSH session open. The **Machines** page sets up the service by default, which is the best choice for remote VMs and servers.

| Mode               | How it behaves                                                                                                                                                                 | Best for                    |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------- |
| `chopin connect`   | Runs in the foreground and stops when you close the terminal or SSH session.                                                                                                   | Trying it out locally       |
| Background service | Runs in the background and restarts after reboots. Closing SSH does not stop it. On Linux it keeps running after logout; on macOS and Windows it runs while you are signed in. | Remote machines and servers |

`chopin service install` copies the settings from your last `chopin connect`. Passing `--install-service` to `chopin connect` connects once and installs the service automatically. See [Keep it running](#keep-it-running) for OS details.

## Add a machine

In Chopin, open **Machines** and click **Add machine**. You have two options:

- **Local**: a computer you sit at, approved in your browser.
- **Cloud**: a server or VM over SSH, paired with a single-use key so you do not need a browser on it.

Copy the generated command and run it from any folder on that machine. The command downloads and installs `chopin`, then immediately runs `chopin connect`. If installation fails, it stops and prints why without running anything further.

Your machine needs **Linux or Windows on x86_64 with hardware virtualization** (KVM or MSHV on Linux, or Windows Hypervisor Platform on Windows). You do not need to install or sign in to a coding agent on the host machine because `chopin` runs every agent, Planner, and build inside its own isolated lightweight Linux virtual machine (an NVX microVM). Windows works as a host, but Windows guests are not supported: builds cannot run or test Windows desktop apps or anything that needs Windows inside the microVM (official Windows guest support may come later). See [Coding agents](#coding-agents) and [Sandbox](#sandbox). macOS and Arm machines can install `chopin`, but they cannot run Chopin jobs. Your server may also display custom [setup agents](self-hosting.md#setup-agents) with their own install steps.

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
| [Atomic](https://github.com/bastani-inc/atomic-acp)                                                 | `atomic@0.10.27`, `@bastani/atomic-acp@0.0.25` | `--agent atomic`  | `ATOMIC_ACP_HEADLESS=1 atomic-acp` | Yes                |

You do not need to install Node.js or these coding agents on the host machine. `chopin` builds a microVM image once with the pinned agent pre-installed: Copilot installs `@github/copilot@1.0.114`, while Atomic installs its native standalone binary (`atomic@0.10.27` via `https://raw.githubusercontent.com/bastani-inc/atomic/main/install.sh`) alongside `@bastani/atomic-acp@0.0.25`. Agents use the AI accounts connected in Chopin, so no host sign-in is needed either. (If you also install Atomic directly on your own computer, use the same standalone installer and update it with `atomic update`.)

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
- **macOS:** Installs a LaunchAgent (runs while signed in).
- **Windows:** Installs a Task Scheduler task (runs while signed in; see [Start the Windows task at boot](chopin-cli-reference.md#start-the-windows-task-at-boot) for unattended boot startup).

## Check on it

The **Machines** page in Chopin shows each machine's name, OS, `chopin` version, agent, and online status. A machine's row opens its page, where its owner renames it, sets its resources, and copies the command it needs to update or pair again. Shared machines also appear in teammates' tables, and their pages are read-only.

On the machine itself, run:

```sh
chopin status
```

Example output:

```text
chopin 0.0.61 (connector protocol 8)
Server:     https://your-chopin-instance.example (saved by chopin connect)
Machine:    paired as build-box (octocat); Chopin accepts it
Connector:  running (pid 4242, chopin 0.0.61, the service)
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

When a remote Planner fails to start twice in a row, Chopin also displays a warning badge on the document's machine button (**Can't connect to <machine>**) with the redacted error line and next steps while the connector continues retrying. On older `chopin` releases (before `0.0.23`), update with `chopin update` and restart the service so failure details appear in Chopin.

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

#### Share a machine with teammates

Machine sharing is off by default. Turn it on when adding a machine (**Run teammates' work**) or anytime on the **Machines** page with the **Shared** toggle. Sharing lets teammates who can push to a repository you can also push to use your machine in three ways:

- **Remote Planners:** Runs the Planner for documents they select your machine on (and for documents on **Default machine** when the creator has no Planner-capable machine of their own).
- **Manual builds and investigations:** Runs **Build plan**, **Build**, **Retry**, **Run**, and investigations they trigger on your machine. Commits push through Chopin's GitHub App and credit the teammate as requester and co-author.
- **No unattended automatic work:** Background living-document rebuilds and prototype spikes never run on a teammate's shared machine.

How sharing behaves for teammates and owners:

- **Visibility:** Teammates see your shared machine read-only in their **Machines** list (sorted with their own) and in document **Machine** menus for repositories both of you can push to. Only you can rename, unshare, or disconnect it. Teammates can star it as their own default machine.
- **Whose AI accounts pay:** Every Planner turn, build and investigation on your machine runs its models on the AI accounts of the person who caused it, never yours: the teammate who sent the message or pressed **Build**. A teammate with no AI account connected is asked to add one, and nothing runs on yours instead. A Planner command that runs its own models, rather than each person's AI accounts through Chopin (`ai-credentials` and `turn-launches` in [Agent connection](agent-connection.md#models-through-chopin)), answers only your turns; teammates are told this machine's Planner needs an update. See [Whose account each model call runs on](hosted-agent.md#whose-account-each-model-call-runs-on).
- **Who places the Planner:** The document's creator decides where the Planner runs. Another editor's machine choice places the Planner only if the creator left the document on **Default machine** and the editor's chosen machine is online and Planner-capable. Each person's own machine choice always controls their own builds and investigations.
- **Turning sharing off:** Immediately hides the machine from teammates, clears their defaults/choices, and cancels queued teammate builds. Idle teammate Planners stop immediately; active replies, open questions, and in-progress builds finish gracefully (shown as **Finishing N teammate documents** on **Machines**).

Machines started without `--planner-command` appear disabled for Planner selection.

## Where things live on this machine

`chopin connect` stores all runtime data inside its state folder (`~/.local/state/chopin/connector` by default), never inside your repository checkouts. See [Where chopin keeps its files](chopin-cli-reference.md#where-chopin-keeps-its-files) for the full list.

| Path                                         | What it holds                                                                                   | When it is cleaned up                                                         |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `runs/<run id>.json`, `runs/<run id>.agent/` | Job journal and per-run agent state                                                             | After 15 newer runs finish (`--keep-runs <n>`, or `0` to keep all)            |
| `planners/<owner>/<repo>/<document id>.disk` | Persistent sparse disk holding a Planner's repository clone                                     | When archived/deleted, Planner reset, unused for 30 days, or machine unpaired |
| `repos/<owner>/<repo>`                       | On-demand clone for a repository with no `--checkout`                                           | Kept across runs                                                              |
| `images/`                                    | Built microVM root images for your agents and Planners                                          | Unused images pruned on connector start                                       |
| `nvx/`                                       | Pinned NVX microVM runtime and active launch records                                            | Older NVX releases pruned automatically                                       |
| `git/<process>/`                             | Temporary copy of Git settings used by `chopin`'s own Git commands                              | Removed on exit or on next `chopin connect`                                   |
| `agent-store/`                               | Machine database credentials and storage adapter for Atomic sessions (when server provides one) | Password deleted by `chopin unpair`                                           |

Because runs execute inside microVMs, no extra worktree folders or leftover temp directories remain on the host after a run ends.

## Sandbox

`chopin connect` runs every coding agent and Planner command inside its own lightweight Linux virtual machine (an [NVX](https://github.com/microsoft/nvx) microVM) using your system's hardware hypervisor (KVM on Linux, Windows Hypervisor Platform on Windows). A mistaken or malicious prompt in a document can touch only what that single microVM was explicitly given. Your home folder, SSH keys, other checkouts, and personal agent logins are never mounted inside it. See [Agents in NVX microVMs](nvx-sandbox.md) for the full architecture.

MicroVMs are mandatory. If your machine cannot run them (macOS, Arm, or missing hypervisor permissions), `chopin` refuses to pair or connect and prints the exact fix:

```text
This machine can't run Chopin's work: Chopin runs each agent in its own microVM,
which needs Linux or Windows on x86_64 with hardware virtualization. Your user can't
read and write /dev/kvm.
Fix: sudo usermod -aG kvm $USER, then log out and back in (for the chopin service,
restart the machine). Or have an administrator add a udev rule, such as
KERNEL=="kvm", GROUP="kvm", MODE="0660", RUN+="/usr/bin/setfacl -m u:<user>:rw /dev/kvm"
(logind may drop that ACL)
```

`chopin status` and the **Machines** page show the active virtualization engine (`NVX on KVM`) or the reason and fix if unavailable. If hypervisor access is lost while connected, `chopin` disconnects, reports why, and reconnects automatically once access returns (checking every 30 seconds).

The first `chopin connect` downloads NVX (about 275 MB on Linux, 150 MB on Windows, SHA-256 verified) and builds your agent and Planner microVM images once (taking a minute or two). After that, microVMs boot in under a second.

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
- **Isolated agent state.** Each run gets its own private state folder (`runs/<run>.agent`, setting `ATOMIC_CODING_AGENT_DIR`, `ATOMIC_ACP_DIR`, `COPILOT_HOME`, `CLAUDE_CONFIG_DIR`, and `CODEX_HOME`). For Atomic, `chopin` generates `models.json` pointing at the relay and sets `ATOMIC_MODEL_CATALOG_URL` to Chopin. None of your host config folders (`~/.atomic`, `~/.copilot`, `~/.claude`) are exposed.
- **Fail-closed when no AI account is connected.** If the requesting user has no Copilot seat or API key configured in Chopin, the job stops immediately with `chopin needs an AI account to run this, so it didn't start. Add one, then start it again.` Your host credentials are never substituted.
- **Automatic cleanup.** Launch grants end automatically as soon as the job finishes, expires, or the machine is revoked.
- **Renewed for as long as the run lasts.** A launch lasts some hours. Before each deadline, `chopin` asks Chopin for the next one with the run's credential and relays the agent's requests with it from then on, swapping the stand-in tokens the agent started with for the new ones, so nothing in the microVM changes. The launch it replaced ends two minutes later, once requests sent with it have finished. A renewal that fails for a reason that may pass is tried again, more slowly each time, and never ends the run; while the launch is past its deadline, the relay answers the agent 503 `launch-renewing` with `Retry-After`. A renewal that no longer gives a provider the agent started with is never used. Chopin being unable to finish checking the person's accounts is a reason that passes, and is asked again. If the person's AI account, or one of those providers, is gone for good, `chopin` keeps asking slowly in case it is connected again, and the run ends with that reason only if the launch it holds expires first. A provider missing from a renewal counts as gone unless Chopin says it couldn't finish checking that account, as when the account was removed. A renewal Chopin answers with no launch at all is asked for again. A refusal Chopin's clock gives shortly before the deadline by the connector's clock is taken as the deadline, not as the run's end, and so is any refusal for a launch a renewal has replaced since the request was sent: the agent is told to try again.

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

1. `chopin` requests a dedicated database login for this machine, saves it under `agent-store/` (with the password stored separately at mode `0600`), and installs `@bastani/atomic-storage-postgres` (`^0.10.27`) once.
2. Each Planner, spare Planner and run then asks Chopin, with its own credential, for a login of its own to its repository's database, so a later Planner or build of the same repository on any machine can resume its sessions. It receives a copy of the adapter, its `storage-password` file, and a generated `settings.json` naming that login inside its private microVM state folder (your personal `~/.atomic` is never modified). The login is renewed for as long as the launch runs and ended when it stops. A Chopin without repository databases gives every launch this machine's own database instead.
3. `chopin`'s proxy automatically allows connections to that database host and port.

If database setup fails, `chopin` prints the reason, shows it on the **Machines** page, and continues running with local session storage until a later `chopin connect` succeeds. `chopin unpair` removes the saved password and disables the database login.

### Repositories in its microVM

Agents never edit files inside your local host checkouts:

- **Builds, investigations, and prototypes** fast-clone from your checkout's read-only `.git` directory into the microVM's memory (`git clone --shared`), check out the exact commit, and push kept work to GitHub. When the microVM exits, its workspace disappears cleanly.
- **Planners** keep a persistent 32 GiB sparse disk (`planners/<owner>/<repo>/<document id>.disk`, taking disk space only for what is written) holding their own clone (`CHOPIN_WORKTREE`), while also mounting your checkout read-only (`CHOPIN_CHECKOUT`) so they can inspect uncommitted files.

Key practical implications:

- Branches created by a build or Planner appear in your local checkout only after you run `git fetch`.
- Nothing an agent writes can modify your host checkout or `.git` folder.
- A Planner's disk is removed automatically when Chopin reports the document is archived, deleted, or reset, after 30 days unused, or when you unpair the machine (giving `--planner-command` up to 2 minutes with `CHOPIN_FORGOTTEN_DOCUMENT=<id>` to clean up external state before removal).
- Walking a large host checkout over the read-only mount is slower than reading the guest's local clone, so Planners work primarily inside their own clone.

### What each system needs

- **Linux host (x86_64):** Read/write access to `/dev/kvm` (or `/dev/mshv` on Microsoft Hypervisor). Add yourself to the `kvm` group with `sudo usermod -aG kvm $USER`, then sign out and back in (reboot so a lingering `systemd` user service picks up the new group; avoid restarting `user@$(id -u).service`, which closes all your active sessions). On cloud VMs, pick an instance type that supports nested virtualization.
- **Windows host (x86_64):** Turn on Windows Hypervisor Platform (`Enable-WindowsOptionalFeature -Online -FeatureName HypervisorPlatform`, then restart). Windows works as a host for Linux microVMs; see [Agents in NVX microVMs](nvx-sandbox.md#windows) for Windows host details and current verification status.
- **macOS and Arm hosts:** Cannot run NVX x86_64 microVMs. `chopin` can install there, but refuses to pair or connect.
- **Guest OS (Linux only):** On every supported host, `chopin` runs every agent, Planner, and build inside an x86_64 Linux microVM. Windows guests are not supported, so builds cannot run or test Windows desktop apps or anything that needs Windows inside the microVM (official Windows guest support may come later).

### Things to know

- **Package caches:** MicroVMs start without host package caches. Pass `--sandbox-write ~/.npm` (or another cache folder) to share one across runs. Never share a directory writable by other local users.
- **HTTPS Git only:** Git inside microVMs always uses HTTPS with Chopin's short-lived token (SSH cannot leave the microVM). Local `file://` remotes require `--sandbox-write`.
- **Machine resources:** Each agent's microVM gets, sized Auto, the machine's memory limit less 1 GiB as guest RAM, at most 16 GiB (roughly 200 to 330 MB of host RAM while idle), and the most of 1, 2, 4 and 8 vCPUs the CPU limit allows. The CPU and Memory limits are set on the machine's page in Chopin (unless saved, every processor and the memory less a reserve for the machine itself, at least 2 GiB), and so is the size of each Planner and each build, apart (Auto, Small, Medium, Large, X-Large or 2X-Large, as Codespaces offers machine types), held to the limits as each agent starts; all apply to agents started from then on, and `chopin connect` says what each Planner and build boots with when their sizes differ. On Linux, only the background service holds all agents to them together: run `chopin service install` (again, for a service installed before this release). On Windows only the CPU limit is held together for now. A launch waits while the agents' pool has too little memory free to boot it, 10 minutes at most, and `chopin status` lists those waiting. See [Machine resources](nvx-sandbox.md#machine-resources).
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

A build or rebuild has no time limit: nobody can tell beforehand how long its proofs take, so its agent works until it ends its turn, someone stops it (Stop in Chopin, or Ctrl-C at the terminal), or Chopin can't be reached for longer than the run's grace (ten minutes). An investigation's agent still stops after an hour, and Chopin stops a prototype 20 minutes after it starts. This takes `chopin` 0.0.56 or later on a Chopin that has it too: an older `chopin` still stops a build's agent after 4 hours, and an older Chopin ends a build about a minute after its heartbeat stops, network blip or not.

Every credential a build holds is renewed before it expires for as long as the build lasts: the GitHub token (from its file, which git's credential helper and `gh` read afresh), the token for Chopin's tools, and the run's AI launch (see [AI accounts through Chopin](#ai-accounts-through-chopin)). No renewal is asked sooner than its first retry's wait after the last one was answered, so one that arrives already expired, as when clocks disagree, isn't asked for again at once. A GitHub token renewal that fails for a reason that may pass never ends a build: the expired token is removed the moment it expires, so nothing pushes with it, and the renewal is tried again until a new one is written. The token for Chopin's tools is removed the moment it expires too. Only Chopin refusing a GitHub token for good, such as the person losing push access, ends the build, saying why.

Once the agent exits, nothing is renewed and no heartbeat is sent, however long its last report takes to reach Chopin. A renewal still on its way is abandoned. Every GitHub token the run was handed that hasn't expired is revoked at GitHub (`DELETE /installation/token`), by `chopin` and by Chopin, which revokes each one it handed out once the run ends there (a Stop, a finish, a failure, or the machine being revoked), and tries again until GitHub answers or the token expires. Chopin keeps the tokens it must revoke in memory only, so one handed out before Chopin restarts that `chopin` can't revoke lapses within its hour instead. A Planner's token is revoked only when its machine is; otherwise it lapses within its hour after the Planner's command.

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

| Message starts with                                 | What to do                                                                                                                                                       |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `curl or wget is required`                          | Install `curl` (for example `sudo apt install curl`), then rerun the command.                                                                                    |
| `could not download`                                | Check your internet connection and proxy settings (`HTTPS_PROXY`), then retry.                                                                                   |
| `… isn't writable by you`                           | Fix ownership (`sudo chown -R "$(id -un)" "$HOME/.local"`), then retry.                                                                                          |
| `… is not on your PATH`                             | Add the printed `PATH` line to your shell profile.                                                                                                               |
| `This machine can't run Chopin's work`              | Follow the printed `Fix:` line (such as joining the `kvm` group), then retry. macOS and Arm machines cannot run Chopin microVMs; use Linux or Windows on x86_64. |
| `chopin runs … in a microVM of its own`             | Add `--install '<install command>'` (or `--planner-install` for a Planner command), then retry.                                                                  |
| `… isn't inside a git checkout`                     | Pass a GitHub clone folder to `--checkout`, or omit `--checkout` to clone on demand.                                                                             |
| `… isn't a github.com repository`                   | Check `git remote -v`; Chopin connects only `github.com` repositories.                                                                                           |
| `Can't reach Chopin at …`                           | Check `CHOPIN_URL`, network connectivity, and any proxy, then retry.                                                                                             |
| `Chopin refused the pairing key`                    | Generate a fresh script from **Machines** > **Add machine** > **Cloud** and run it.                                                                              |
| `… pairing key isn't allowed to use this Chopin`    | Ask your Chopin administrator to add your GitHub user or organization to the allowlist, then generate a new script.                                              |
| `You can't push to … on GitHub`                     | Ask a repository admin for write access, or drop that `--checkout`.                                                                                              |
| `This machine has no checkout of …`                 | Your server does not issue GitHub clone tokens; rerun with `--checkout <path>` pointing to a local clone.                                                        |
| `… speaks connector protocol …`                     | Run the `chopin update` command shown in the message.                                                                                                            |
| `… didn't answer ACP initialize`                    | The agent failed to start inside its microVM. Check its `--install` commands and printed error line, then retry.                                                 |
| `The microVM didn't start`                          | Fix the issue named in OpenVMM's log (such as enabling Windows Hypervisor Platform) and retry. `after 3 tries` means the host was overloaded.                    |
| `Couldn't build …`                                  | The image install command failed. Fix your `--install`, `--planner-install`, or `--install-from` folder and retry.                                               |
| `… has no …`                                        | Your install command did not put the expected binary on `PATH` inside the image. Fix `--install` or `--planner-install` and retry.                               |
| `… asks for permission in the terminal`             | Run without `--install-service` and keep the terminal open, or pass your agent's auto-approval flag.                                                             |
| `This machine is already paired with …`             | Run `chopin unpair` to switch accounts, then pair again.                                                                                                         |
| `This machine is no longer paired with Chopin`      | Run `chopin pair`, then connect again.                                                                                                                           |
| `The service has to keep running after you log out` | Have an admin run `sudo loginctl enable-linger "$(id -un)"`, then retry.                                                                                         |

Other common messages:

- **"CHOPIN_URL is …, but chopin connect saved …"** Run `chopin connect` with the new `CHOPIN_URL`, then run `chopin service install`.
- **"Run chopin connect once first, then chopin service install."** Run `chopin connect`, wait for `✓ Connected.`, press `Ctrl-C`, then run `chopin service install`.
- **"This machine is not paired with …"** or **"GitHub no longer accepts this machine's authorization."** Run `chopin pair` in a terminal, then reconnect.
- **"… didn't answer ACP initialize when started as the service would start it."** Fix the agent startup error printed in the message, or pass `--skip-check` if your custom agent requires a terminal.
- **"chopin can't reach your systemd user manager."** Run `chopin` inside a real login session for that user, not through `su` or `sudo -u`.
- **"… is already locked by a running connector."** Only one connector runs per state folder. Stop the other process, or if `chopin status` shows nothing running, delete the `.lock` file named in the error.

For file layouts, version flags, service details, Windows boot tasks, and `chopin status --json` fields, see the [chopin CLI reference](chopin-cli-reference.md).
