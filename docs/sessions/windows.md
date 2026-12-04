# Agents in Windows sessions

On Windows, `chopin` runs every Planner, build, investigation, prototype, health check, and tools build inside its own **Windows isolation session**. An isolation session is a separate Windows sign-in session with its own temporary local account, private desktop, and isolated network. When a launch ends, its account, desktop, and network are removed.

Windows machines never run Linux microVMs. `chopin` creates isolation sessions with Microsoft eXecution Container (**MXC**, `wxc-exec.exe`) behind the same `Sandbox.spawn` seam used on Linux. For a Linux-vs-Windows comparison, see [Isolated agent sessions](README.md). For Linux machines, see [Agents in Linux microVMs](linux.md). For everyday CLI setup, see [Use your own machine with Chopin](../chopin-cli.md).

## What a launch gets

Each Windows launch runs under a temporary account with its own desktop, network compartment, and sealed launch folders. Access to other folders on the machine follows standard Windows ACLs (see [Known limits](#known-limits)).

### Its own identity

- **Temporary agent account and private desktop:** Windows creates a fresh local agent account for each launch and deletes it at exit. Programs run in that account's own desktop session. Desktop automation (`agent-desktop`) can read its UI tree and capture screenshots without reaching your desktop, clipboard, or windows.
- **No host profile variables:** `chopin` strips host profile variables (`USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `HOME`, `HOMEDRIVE`, `HOMEPATH`, `USERNAME`). Your user profile folder is never granted to the launch.

### Its files

Agents never edit your host checkout directly through Chopin. Before the agent starts, the launch's own Git clones the repository inside its session from a read-only view of the source. A relaunched Planner checks out its branch the same way. The host never runs Git in an agent-writable folder and never follows paths created there.

- **Secured parent folders:** Before creating, listing, or removing anything under `C:\ProgramData\chopin-<id>`, `chopin` takes ownership of that root folder. It restricts `launches` and `planners` inside to your user, `SYSTEM`, and Administrators, refusing symlinks or folders owned by another user.
- **Sealed launch folder:** Temporary files, seeded tool homes, and run clones live in `C:\ProgramData\chopin-<id>\launches\<session>`. `chopin` creates it granting access only to your user, `SYSTEM`, and Administrators. It then grants the launch account each required subfolder one by one, so the launch cannot swap one for a symlink. Of the launch folder itself, the launch may only read its attributes, which Git needs to start a repository in its work folder and a program needs to find the real path of where it runs. Nothing the launch creates inside can shut `chopin` out.
- **Persistent Planner folder:** A Planner's repository stays in `C:\ProgramData\chopin-<id>\planners\<id>` across launches, like a Planner disk on Linux. `chopin` grants that folder once to a local Windows group made for that Planner. Each launch joins the group before signing in and leaves at exit. Resetting a Planner empties the folder and deletes the group; forgetting a Planner removes both on the next `chopin` start. A guest Planner's folder and group delete as soon as it leaves the machine (see [Guest launches](#guest-launches)).
- **Live read-only checkout (owner's Planners):** The owner's own Planner reads the owner's checkout (including uncommitted files). `chopin-checkout-projection` runs as your user (never `SYSTEM`) to expose your checkout inside the launch folder. It uses Windows's **Projected File System** (`Client-ProjFS`), which serves files on demand without copying them:
  - Edits, new or deleted files, atomic saves, and folder renames appear on the launch's next read.
  - The launch cannot write to the projected checkout.
  - Symlinks leading outside the checkout are hidden.
  - Permissions on your real checkout never change.
- **`chopin`'s own state folder:** It holds this machine's token and its settings. Every command (`connect`, the service's included, `pair`, `unpair`, `status`, `service` and `update`) first makes it reachable by only your user, `SYSTEM` and Administrators, protected from what is around it, before it reads or writes anything there, so no launch can read the token even with `--base-dir` or `CHOPIN_HOME` outside your profile:
  - It takes the folder as given. It refuses one that is a link (a junction or a symbolic link), or is in one, and one in a folder another account could rename, replace or change the access of, up to the drive. A folder made under `C:\`'s top, such as `C:\tools`, lets every account do that: keep the state under your profile, as it is by default, or in its own folder at `C:\`'s top.
  - It removes whatever is directly in the folder that another account owns, and any file there with a second name, and writes the token and its settings to new files it makes, never ones already there.
  - Where others could change the folder (even an empty one, which another account may hold open), `machine.json` or `config.json`, or another account owns one of them, `chopin` trusts nothing in it: a launch could have changed anything it reads or runs from there, the sessions database's adapter (`agent-store`), its cached images and NVX included. It moves the whole folder aside, into a private folder in your profile (`%LOCALAPPDATA%\chopin\state-verdicts`), or beside it under a new name when it is on another drive, where it never reads it and you can look at it. It moves only a folder your user owns, made yours alone first, and checks by its identity that the folder it moved is the one it found. It then makes a new private one in its place, and stops, saying where the old one went and to revoke the machine in Chopin and pair it again. A `chopin` already running, such as the service, stops too, since it no longer trusts what it read there, as it does when it can't check. Everything in it is set up again as it connects: the sessions database with a new password for the new pairing, and NVX and images from downloads checked against the hashes `chopin` pins. What it found is kept in that private folder until it acted on it, so a `chopin` stopped halfway finishes the move at its next start. It is written whole, as `machine.json` and `config.json` are (a new file, flushed to disk, renamed over the old), and one that can't be read is taken to say others could change the folder.
  - Where others could only read the folder or `machine.json`, or `machine.json` had a second name, it replaces the token before it connects (see [Credentials](#credentials)), and Chopin replaces the machine's database password with it.
- **Other folders on disk:** Keep checkouts under your user profile. See [Known limits](#known-limits) for how standard Windows ACLs affect folders outside `C:\ProgramData\chopin-<id>` and your profile.

### Its network

The **session helper** (`apps/session-helper`) is a Windows service installed by `chopin windows setup`. It assigns each launch its own **network compartment**: an isolated Windows network stack (HNS host namespace) with no network adapters and its own `127.0.0.1`.

`chopin windows setup`, and `chopin` each time it connects, first check that Windows makes such a network here: the helper makes one and deletes it again. Where Windows refuses, or the check can't run, `chopin` takes no work and says which step Windows refused, in Windows' words. Chopin's Machines page shows it too.

Nothing a launch's account registers outlives the launch. Every agent account Windows makes for a launch is in BUILTIN\Agent Users, and the helper refuses that group the batch and service logons, so no scheduled task with stored or S4U credentials, and no service, runs as one. A task that runs only while its account is signed in runs in the launch's own session, so its job holds or ends its programs. Once a launch has ended, the helper deletes every scheduled task its account owns or runs as, every WMI event subscription it created, every service that runs as it and every firewall rule it owns, even though Windows has usually deleted the account by then. It keeps trying until that is done, through a restart too, and the helper isn't uninstalled before it is.

- **Authenticated proxy relay:** The only exit is a relay listening on the session's `127.0.0.1` at the port of `chopin`'s allow-list proxy. The relay adds a per-launch secret header and forwards traffic to `chopin`'s proxy in the host compartment. It verifies on every connection that the proxy port belongs to the installed owner.
- **Guest proxy environment:** Launches receive `HTTPS_PROXY` and `HTTP_PROXY` pointing to `http://127.0.0.1:<proxyPort>`, `NO_PROXY=localhost,127.0.0.1,::1`, and `NODE_USE_ENV_PROXY=1`.
- **Private `localhost` and `host.chopin.internal`:** Servers started in a session answer on its own `127.0.0.1` without colliding with yours or another launch's. Host loopback services (AI relay, local Chopin server, local session database, or `--sandbox-host host.chopin.internal:<port>`) are reached only as `host.chopin.internal:<port>`. Loopback literals are refused.
- **Verified helper pipe:** `chopin` talks to the session helper over a named pipe (`\\.\pipe\chopin-session-helper`). Before sending anything, `chopin` verifies that the pipe is owned by `LocalSystem` and served by the installed helper in `C:\Program Files\Chopin`. If another user makes a pipe under that name while the helper restarts, `chopin` sends nothing and says why.

### Machine services it can't reach

Because Windows isolation sessions share the host kernel, the session helper actively blocks host services and endpoints that could act outside a session's network compartment:

- **Blocked Windows services and desktops:** For the launch account alone, the helper blocks the **DNS Client**, **WinHTTP's auto-proxy service**, and the **print spooler**. It also blocks every other interactive session's desktop endpoints (text input, composition, and shell). If the DNS Client restarts, the helper reapplies the block within milliseconds. If a launch connected during that brief moment, `chopin` ends that launch and says why.
- **File shares (SMB / NTLM):** Windows's SMB file-sharing client operates below the network compartment. Blocking NTLM file shares is optional and machine-wide (`chopin windows setup --block-ntlm`); see [One-time setup](#one-time-setup) and [Known limits](#known-limits).

### Its tools

Agents never run host-installed Node.js, Git, or agent binaries. Instead, `chopin` builds a reusable read-only **tools directory** (`apps/connector/src/windows-tools.ts`) for each recipe:

- **Built-in contents:** Includes pinned Node.js 24 (`NODE_WINDOWS_RELEASE`) and Git for Windows with Git Bash (`GIT_WINDOWS_RELEASE` `2.56.1.2`), both SHA-256 verified. Agent installs add `@github/copilot@1.0.114`, `@bastani/atomic@0.10.30` + `@bastani/atomic-acp@0.0.29`, or custom PowerShell `--install` / `--planner-install` commands.
- **Sandboxed build and verified publish:** Each recipe builds inside a staging folder (`C:\ProgramData\chopin-<id>\tools\stage\<key>.build\out`) in its own isolation session using PowerShell 5.1. `chopin` then copies verified regular files (refusing symlinks, reparse points, and external hard links) into a fresh connector-owned folder under `C:\ProgramData\chopin-<id>\tools\ready\<key>`. That folder is read-only to agent users and AppContainers. Launch commands resolve through that tools `Path`, never through host executables.
- **First-time publish timing and Defender:** Small recipes finish in a couple of minutes. Large multi-toolchain recipes (~80,000 files / ~9 GB unpacked) take ~9 minutes on first publish under Windows Defender real-time scanning. Defender scans each newly copied file once. Publishing runs asynchronously so heartbeats and other launches stay responsive, and later launches reuse `ready\<key>` directly.
- **Optional Defender exclusion:** If an administrator opts into a Defender exclusion to speed up first-time publishing, scope it **only** to `C:\ProgramData\chopin-<id>\tools\ready\`. Never exclude `tools\stage\` or `launches\`, where untrusted build and agent processes write.

### Its CPU and memory share

A Windows machine uses the same resource settings as Linux (see [Machine resources](../self-hosting.md#machine-resources); `apps/connector/src/resources.ts`, `<base>\resources.json`). Owners set **CPU limit**, **Memory limit**, per-kind **Planner** / **build** sizes (**Auto** or Small through 2X-Large), and **Builds at once** (**Auto** or `1`–`16`).

- **Sizing and admission:** The pool sizes and admits each launch against active limits; excess builds wait in Chopin's single line (served in turn by person across eligible machines). When headroom falls below ~1 GiB, launches wait FIFO up to 10 minutes (`ADMIT_WAIT_MS`) while warm spares stop first.
- **Per-launch job object:** Alongside the session's network, the helper creates a **Windows job object**: a kernel container that caps memory, CPU, and process count for a group of processes.
  - **Memory cap:** Matches the launch's memory share. A program exceeding what remains gets an out-of-memory error while the rest of the launch keeps running.
  - **Hard CPU cap:** Holds the launch to its processor share of the machine (2 of 16 processors is 12.5% of machine time, regardless of thread count).
  - **Process cap:** Limits each launch to 1,024 processes at once (a browser with 8 pages beside 16 parallel jobs peaked at 46). Administrators can set `16`–`65,536` via DWORD `JobProcessLimit` under `HKLM\SOFTWARE\Chopin\SessionHelper`.
- **Every process joins the job:** `chopin` starts programs via `chopin-session-helper launch`, which joins the job before starting the program. The program and everything it starts are in the job from its first instruction. The launcher resolves commands on the tools `Path` like `cmd.exe` (including npm `.cmd` shims), never in the working directory (which a repository fills). Arguments pass in an environment variable, never on the runner's `cmd.exe` command line. Windows refuses breakaway, and child jobs nest inside the launch's limits.
- **250 ms sweep:** Every 250 ms, the helper adds any process of the launch account not yet in the job (catching COM or WMI launches). Any process that cannot join—because it runs in another session or an outside job—is terminated.
- **Job access control:** `SYSTEM` owns the job. The launch account can only join it, read it, and check ownership—never change limits, edit access, or end it. No other launch account can open it. The launcher joins only a `SYSTEM`-owned job, ignoring any job a launch creates under that name.
- **Shared pool limits together:** One Windows job holds only one session, so one job cannot wrap the whole pool like Linux's cgroup. Instead, the helper adjusts active launch jobs together every second:
  - Lowers each job's memory cap (never below current usage) so total caps never pass the machine's memory limit.
  - Scales CPU caps down evenly whenever active shares exceed a reduced CPU limit.
  - The pool reads combined memory usage from those jobs (like `memory.current` on Linux).
- **Helper restarts end nothing:** Each job outlives the helper while its processes run, keeping a permanent name until nothing runs so no one can claim it. Each launcher also holds a handle while its program runs. A restarted helper reattaches by name using existing job limits and the last saved machine limits without stopping processes.

## What the machine needs

| Requirement                    | Details                                                                                                        |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| Windows version                | Windows 11 26H2, build 26300.9550 or later, on x64 or Arm64                                                    |
| Interactive sign-in            | `chopin` running in an interactive sign-in (`chopin service install` starts it at sign-in)                     |
| Headless machines (auto-logon) | A dedicated non-admin local user signed in automatically at boot (see below)                                   |
| One-time admin setup           | Session helper, checkout projection, `Containers-HNS` and `Client-ProjFS` installed via `chopin windows setup` |
| MXC runtime                    | Downloaded automatically on first start (`@microsoft/mxc-sdk`, SHA-256 verified)                               |

When connecting, `chopin` probes Windows (`wxc-exec --probe`) for isolation-session support. If unavailable, `chopin` runs nothing and prints the reason and fix. Run `chopin status` to check setup status.

**Headless or server-provisioned machines:** On a machine no person signs in to, create a dedicated non-admin local user for `chopin`. Configure Windows to sign that user in automatically at boot (auto-logon). Run `chopin windows setup --for <user>` as an administrator (see [One-time setup](#one-time-setup)), then run `chopin service install` as that user. Store that user's password as an LSA secret (`LsaStorePrivateData`, as Sysinternals Autologon does)—**never** in Winlogon's `DefaultPassword` registry value. Every account on the machine can read `DefaultPassword`, including every launch, and the auto-logon user can read every launch's folders.

Chopin servers enforce connector protocol 8 and accept work only from connectors reporting `chopin-connector-sandbox: windows` or `nvx`.

## One-time setup

Run this command once from your normal (non-elevated) shell:

```powershell
chopin windows setup
```

Do not start from an elevated shell: the session helper binds to whoever runs it. Windows prompts an administrator to approve elevation; if no one approves, nothing changes. Your `chopin` binary bundles both programs, so setup downloads nothing.

Once approved, setup runs Windows's own PowerShell from `System32`. Before running any command, it stops using your `PATH`, PowerShell modules, and temporary folder so nothing of yours runs as an administrator. It performs these steps in order:

1. **Secures `C:\Program Files\Chopin`:** Sets ownership to Administrators, allows writes only by `SYSTEM` and Administrators, and removes symlinks, foreign-owned entries, and unknown files. Re-running setup repairs a damaged install.
2. **Copies and verifies both programs:** Copies both programs into a private subfolder there, checks each SHA-256 against `chopin`'s bundled checksum, and moves them into place. Setup never runs files from a folder you can write to.
3. **Installs and starts the session helper:** Configures the service for your account, or leaves it running if it already serves you with these binaries.
4. **Turns on the Host Networking Service where Windows has none:** HNS gives each launch its network. Where its service is missing, setup turns on the Windows feature `Containers-HNS`, which works once Windows restarts.
5. **Checks that Windows makes each launch a network of its own:** The helper makes one and deletes it again. Right after setup turned `Containers-HNS` on, this check waits for the restart.
6. **Enables the Projected File System (`Client-ProjFS`).**

Setup never restarts Windows itself. When something it turned on works only after a restart, it says "Restart Windows to finish setting up, then run `chopin windows setup` again", repeating the command as it was given (with `--for` and `--block-ntlm`), and exits `3010`, Windows' code for "done, restart required". The run after the restart checks the network. If a step fails, setup reports what finished and what remains; run `chopin windows setup` again to complete it. Only one setup runs at a time. Run `chopin windows uninstall` to remove both programs (this leaves `Client-ProjFS` enabled).

**Unattended machine setup (`--for`):** On a machine no person uses, an administrator runs setup from an elevated shell or as `SYSTEM` with no prompt:

```powershell
chopin windows setup --for <user> [--block-ntlm]
```

This runs the same steps so the session helper serves `<user>` instead of the caller. `<user>` must be a local non-admin account on this computer (`<name>`, `.\<name>`, or `<computer>\<name>`). `chopin` refuses domain accounts, Microsoft accounts, unknown accounts, and Administrators members before changing anything. It takes no password; auto-logon setup is handled by machine provisioning. It exits `0` when done, `3010` when Windows must restart to finish (restart, then run it again), or `1` naming the failing step and what remains. Run the same command again to finish.

**Elevation hardening:** Once Chopin's elevated PowerShell script starts, it sets `PATH` to `System32`, `PATHEXT` to `.EXE`, and `PSModulePath` to `System32`'s modules. It points `TEMP` and `TMP` to a folder readable only by `SYSTEM` and Administrators. It also disables the PowerShell module analysis cache and module autoloading. (See [Known limits](#known-limits) regarding UAC self-elevation.)

**Optional: block NTLM file shares:** By default, a launch could write to an SMB file share accepting **NTLM** sign-ins (an older auth protocol used by IP shares and local-account shares). To block NTLM machine-wide (`Set-SmbClientConfiguration -BlockNTLM`), add `--block-ntlm`:

```powershell
chopin windows setup --block-ntlm
```

- **Domain shares by hostname keep working** (they use Kerberos).
- **IP shares, Azure Files (storage-account key), and local-account NAS shares stop working** until you except each server explicitly.

| Command                                        | What it does                                                                                                                      |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `chopin windows smb-exception add <server>`    | Allow NTLM to one exact server name or IP address (no wildcards; launches can reach it too).                                      |
| `chopin windows smb-exception list`            | Show all excepted file-share servers.                                                                                             |
| `chopin windows smb-exception remove <server>` | Remove a server from the exception list.                                                                                          |
| `chopin windows allow-ntlm`                    | Restore the exact NTLM setting saved before Chopin changed it. If changed by hand since, says what would change and does nothing. |
| `chopin windows allow-ntlm --force`            | Restore the saved NTLM setting even over manual changes.                                                                          |

`chopin status` shows when Chopin changed this setting. Blocking NTLM requires Windows 11 24H2 or later; on older builds, `chopin` changes nothing and `chopin status` says the gap remains.

## When a launch ends, or `chopin` dies

### Normal teardown

A launch tears down in four steps so Windows releases every resource cleanly:

1. Stop the isolation session (skipped if it never started).
2. Ask the session helper to remove its network compartment and group memberships and release its job. Because stopping a session can leave surviving processes, the helper keeps ending processes of the launch account every 250 ms wherever they run. Only once none remain does it forget the launch and release the job name (continuing across helper restarts).
3. Ask Windows to delete its temporary agent account.
4. Stop the checkout projection and delete the launch folder.

If Windows fails to stop a session, `chopin` says so. Because processes may still run, the session keeps its network, service blocks, and account. If Windows stops the session but fails to delete it, `chopin` says so too. In both cases `chopin` releases everything else, but the session keeps its folder, and its room in the machine's agent pool stays held at the size its launch was admitted with. The launch has ended for Chopin, so `chopin` reports the room as held (`chopin-connector-held`), and neither Chopin nor `chopin` admits anything on top of still-running processes. `chopin` retries ending the session every minute and releases its folder and its room once Windows ends it; if `chopin` stops first, the next startup sweep ends it.

### Crash recovery

Windows isolation sessions outlive a dead `chopin` process: the agent account and its programs keep running. Every time `chopin` starts, it runs a cleanup sweep before starting new work:

1. Stops orphaned sessions left by dead `chopin` processes (found from launch records and Windows's list of agent accounts).
2. Asks the session helper to release their networks and group memberships.
3. Deletes launch folders whose sessions are gone. Folders owned by another live `chopin` sharing `<base>`, or by a session Windows refused to end, stay untouched.
4. Removes folders and local groups for Planners whose disks are gone.
5. Holds pool room (at its launch kind's size, reported to Chopin as held) for any session Windows could not end before admitting new work, retrying every minute until Windows ends the session, then releases the room and the folder.
6. After ending orphaned sessions (so none holds files open), `chopin connect` removes leftover guest folders in `<base>\guests` before accepting work. For each guest Planner disk found, its Planner folder and local group delete too (`Sandbox.forgetDisk`). Files still held open by a session Windows refused to end remain until the next start.

Two Windows identity rules govern leftover permissions after a crash:

- **Deleted agent accounts:** A crashed launch can leave permissions naming its account on folders outside its own (such as an agent home). After the sweep deletes that account, Windows never reuses its **SID** (Security Identifier, an account's permanent ID). Those leftover entries let no one in.
- **Planner groups:** An unswept launch from a dead `chopin` still holds its Planner group in its sign-in token even after that group is deleted. Before resetting or forgetting a Planner, `chopin` first revokes every grant given to that group (including outside the Planner folder). It deletes the group only afterward.

A checkout projection never outlives `chopin`: `chopin-checkout-projection` exits automatically when `chopin` closes.

## Known limits

- **Host file access follows standard Windows ACLs:** `chopin` seals only its own folders under `C:\ProgramData\chopin-<id>` (launches, Planners, and tools). Windows' default profile ACL protects your user profile (`%USERPROFILE%`). That same profile ACL protects `chopin`'s state folder only while it stays inside `%USERPROFILE%`. `chopin` adds no deny ACLs elsewhere on disk. A launch account can read and write any folder Windows grants to all signed-in users (`Users` or `Authenticated Users`). For example, folders at `C:\` root inherit `Authenticated Users: Modify`. That makes `C:\src\repo` writable, and exposes your machine token if `--base-dir` or `CHOPIN_HOME` points outside your profile (such as `C:\chopin`). Keep checkouts and any custom `--base-dir` or `CHOPIN_HOME` inside `%USERPROFILE%`.
- **Windows 11 26H2+ and interactive sign-in:** Older Windows builds cannot make isolation sessions. The Task Scheduler task runs only while signed in; running at boot without auto-logon starts no agents.
- **Processes outside the job object:** Programs started outside `chopin-session-helper launch` (such as via COM or WMI) run outside the job for up to 250 ms until the next sweep. Windows-protected processes for that account (such as Defender's session helper) cannot be opened and stay outside. Nothing sweeps while the session helper is stopped.
- **SMB file shares below the network compartment:** Without `--block-ntlm` (requires Windows 11 24H2+), a launch can reach NTLM file shares that accept its sign-in. See [One-time setup](#one-time-setup).
- **UAC self-elevation is not a security boundary:** When you approve your own elevation (default UAC), Windows starts PowerShell with your environment and registry settings before Chopin's hardening script runs. `.NET` reads `COR_*` and `COMPLUS_*` variables and PowerShell reads your execution policy then. Microsoft does not treat self-elevation as a security boundary because a program already running as you could act through it. Approving with a separate administrator account avoids inheriting your user environment.
- **First-time Defender scanning:** Large tools directories take several minutes on first publish under real-time scanning; see [Its tools](#its-tools).

## Where the code is

Windows launches go through the same `Sandbox.spawn(launch)` seam (`apps/connector/src/sandbox.ts`) as Linux.

| File                                                                                     | Responsibility                                                                                                                                                                                              |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/connector/src/windows-sandbox.ts`                                                  | `createWindowsSandbox`, sealed launch/Planner folders, repository prep, `launchEnvironment`, crash sweep                                                                                                    |
| `apps/connector/src/windows-session.ts`                                                  | MXC (`wxc-exec.exe`) session creation, execution, teardown, and orphan listing                                                                                                                              |
| `apps/connector/src/windows-mxc.ts`                                                      | `MXC_RELEASE` pin, SHA-256 verification, `ensureMxc`, `probeMxc`                                                                                                                                            |
| `apps/connector/src/windows-setup.ts`, `windows-setup-elevated.ts`, `windows-elevate.ts` | `chopin windows` commands (including `--for`), elevated setup script, NTLM file-share management                                                                                                            |
| `apps/connector/src/windows-helper.ts`, `windows-pipe.ts`                                | Named-pipe client and `LocalSystem` / `C:\Program Files\Chopin` pipe verification                                                                                                                           |
| `apps/connector/src/windows-tools.ts`, `windows-acl.ts`, `windows-prepare.ts`            | Sandboxed tools builds, handle-relative publishing, NTFS ACLs, and in-session Git clone prep                                                                                                                |
| `apps/session-helper/`                                                                   | Rust Windows service (`chopin-session-helper`, including job objects in `src/jobs.rs`) and ProjFS provider (`chopin-checkout-projection`); see [session-helper README](../../apps/session-helper/README.md) |
| `apps/connector/src/resources.ts`, `planner-spare.ts`, `sandbox-proxy.ts`                | Shared resource pool, warm spare Planners, and allow-list HTTP proxy                                                                                                                                        |

## Reference

### Credentials

Windows launches enforce the same credential boundary as Linux. Each launch receives only scoped AI stand-in tokens for the local relay, its own Planner/MCP/GitHub tokens, and its session database login (when enabled). The real `x-chopin-launch` stays in connector memory. No machine token, personal GitHub login, raw AI API key, another launch's token, or host user-profile variables enter the session. Avoid storing plaintext tokens inside `.git/config` remote URLs.

A machine token that may have been read is replaced before `chopin` connects (see [Where chopin keeps its files](../chopin-cli-reference.md#where-chopin-keeps-its-files)). The old token stops working at the new one's first use, and so does everything it opened or was given: its connections, its Planners' credentials and links, its AI launches, its MCP tokens, the GitHub tokens and database logins its launches were given, and its own database password.

### Guest launches

A **guest launch** is work for someone other than the machine's owner (see [Guest launches on Linux](linux.md#guest-launches)).

- **A person's own Windows machine takes none.** It doesn't send `chopin-connector-guests: 1`, and Chopin's server places no guest launch on it whatever its connector sends, because a launch account can still reach folders Windows opens to every account, the owner's among them. `chopin status` says why under "Teammates' launches".
- **A Windows pool machine takes them** (`chopin connect --pool`). It has no owner and holds no one's folders: it runs one document's launches, each in an isolation session of its own, whose account is lent that launch's folders alone. Another launch's folders and tokens, and `chopin`'s state folder with the machine token, are closed to it.
- **What remains on a pool machine:** a launch account still reaches what Windows opens to every signed-in account, such as a folder made at the top of `C:\` (where every account gets Modify). Something one launch leaves there, another launch of the same document on that machine can read. Nothing of `chopin`'s or of another launch's own folders is reachable that way, and the machine is replaced once the document's runner is spent.

How Windows prepares and cleans up a guest launch:

- **Own clone, no owner checkouts:** Repository source and a guest Planner's checkout come from its own clone in `<base>\guests\<launch>`, made with its own GitHub token. That folder also holds its tokens and agent state, and deletes at exit.
- **Per-launch grants:** Each folder the launch uses inside `<base>\guests\<launch>` is lent to that launch account alone and revoked at exit.
- **Immediate guest Planner cleanup:** When a guest Planner leaves the machine, its disk deletes immediately along with its folder in `C:\ProgramData\chopin-<id>\planners`, its local group, and everything granted to that group (`Sandbox.forgetDisk`).

### Pool machines

A server-owned Windows pool machine (`chopin connect --pool --capability size:<cores>`) runs every launch as a guest launch (see [Guest launches](#guest-launches)) and has no interactive user signing in. Set it up as a headless machine with [`chopin windows setup --for`](#one-time-setup) under a dedicated non-administrator local user configured for Windows auto-logon so agents resume automatically after reboots.

`chopin` checks its sign-in state when connecting, and `chopin status` displays it on the `Sign-in` line (and under `windows.signIn` in `chopin status --json`):

- **Session 0 refused:** On any Windows machine, `chopin` refuses to start in Windows session 0 (services session) because Windows creates isolation sessions only inside an interactive sign-in.
- **Account and auto-logon warnings:** On a pool machine, `chopin` warns if it runs as a non-local account (such as a domain or Microsoft account) or if Windows auto-logon is unset or signs in a different user at boot. It still keeps running because it already has an interactive sign-in, warning that a reboot would stop it.
- **Plaintext auto-logon password warning:** `chopin` also warns if Winlogon's registry key holds a plaintext `DefaultPassword` value (readable by every local account, including agent accounts; see [What the machine needs](#what-the-machine-needs)). It checks only whether that value exists, never reading its content.

A pool machine's image is prepared as on Linux (see [Preparing a pool machine's image](linux.md#preparing-a-pool-machines-image)): `chopin connect --pool --prepare` runs as the pool user, in its sign-in, after `chopin windows setup --for`. It installs MXC under `<base>\mxc`, builds every agent's tools directory and saves the settings, recording the MXC release and the tools by key. At boot, a prepared machine installs and builds nothing. It starts nothing when its `wxc-exec.exe` is missing or isn't the pinned one, or when a tools directory it needs isn't there, and says to make the image again.

### Spare Planners and bursts

Windows uses the same `planner-spare.ts` and `launch-gate.ts` logic as Linux over `Sandbox.spawn`. It keeps up to 4 spares total (within 10% of the memory limit) for registered checkouts and repositories served in the last 7 days. Ready spares stop when another launch waits for room. Push access rechecks every 10 minutes, and bursts scale up to 4 spares per repository with shared `git fetch`.

### Runtime packaging

- **MXC (`@microsoft/mxc-sdk`):** Downloaded automatically on first start (`MXC_RELEASE` in `apps/connector/src/windows-mxc.ts`). `chopin` verifies both the package tarball's SHA-256 and `wxc-exec.exe`'s SHA-256 (`x64` or `arm64`) before installing to `<base>\mxc\<version>`.
- **Session helper and checkout projection:** Built from `apps/session-helper` (statically linked C runtime, needing no Visual C++ Redistributable) and bundled with SHA-256 checksums inside the released Windows `chopin.exe`. Running `chopin` from source during development uses `chopin windows setup --dev-programs <folder>`.

### Invariants and measurements

Core properties are verified across unit suites and the Windows CI job (`chopin CLI (Windows)`):

- **Connector Windows suites:** `windows-sandbox.test.ts`, `windows-session.test.ts`, `windows-mxc.test.ts`, `windows-tools.test.ts`, `windows-acl.test.ts`, `windows-pipe.test.ts`, `windows-setup.test.ts`, `windows-setup-elevated.test.ts`, `windows-setup-admin.test.ts`, `windows-signin.test.ts`, and `git-host-windows.test.ts`.
- **Helper and projection suites:** `cargo test` in `apps/session-helper` (including ProjFS tests in `tests/projection.rs` and `cargo deny`).
- **On a real pool machine:** `windows-vm.test.ts`, run with `CHOPIN_WINDOWS_VM_REQUIRED=1` as the pool machine's user in its sign-in (no CI runner makes isolation sessions), runs two launches at once and checks what each can reach. Each must run as an agent account of its own (in `BUILTIN\Agent Users`, not an administrator, without `SeImpersonate` or `SeDebug`) in a Windows session of its own, with `TEMP` and `TMP` in its own launch folder. It must read neither the other's token or folder nor `chopin`'s state, and write nowhere every launch shares. The cloud's metadata and wire servers must be out of reach in every form, directly and through the proxy, and it must not be able to register a scheduled task. Once both end, no folder or account of theirs remains. On a machine whose image hasn't closed the places Windows opens to every account, the shared-places and scheduled-task checks fail, naming them.
- **Timing note:** First-time tools publish timings are under [Its tools](#its-tools). End-to-end Windows launch latency benchmarks are not yet published here.
