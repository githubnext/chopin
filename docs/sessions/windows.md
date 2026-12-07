# Windows pool sessions (MXC)

This guide explains how `chopin` isolates every launch on a Windows x64 pool VM using Microsoft eXecution Container (MXC) Windows isolation sessions and how to prepare a Windows pool VM image. It is for operators building Windows pool images and contributors working on `apps/connector` or `apps/session-helper`. For a side-by-side comparison with Linux, see [Isolated agent sessions](README.md); for pool operations and command-line interface (CLI) commands, see [Hosted runner pool and `chopin` CLI](../chopin-cli.md).

On a Windows pool VM (Windows 11 26H2 build `26300.9550` or later on x64), `chopin` runs every Planner, build, investigation, startup check, and tools build inside its own **Windows isolation session**: a separate Windows sign-in with a temporary local account (`BUILTIN\Agent Users`), private desktop, and isolated network compartment created through MXC (`wxc-exec.exe`, pinned `@microsoft/mxc-sdk` `1.1.0`). When a launch ends, its account, desktop, and network are deleted.

For the preview architecture that runs Windows documents inside Windows guest virtual machines on Linux pool hosts (not yet admitted for live Windows documents), see [Windows sessions as virtual machines](#windows-sessions-as-virtual-machines).

## What a launch gets

Every Windows isolation session enforces strict filesystem, network, tool, and resource boundaries (where `APP_ID` is the `chopin-HEX8` instance identifier, `SESSION` is the launch session ID, `PLANNER_ID` is the Planner identifier, `BASE_DIR` is the connector state directory, `LAUNCH_ID` is the launch ID, `KEY` is the recipe hash, and `PORT` is a host service port).

### Filesystem isolation

Each launch receives private, access-controlled directories and no host user profile:

- **Temporary agent account and private desktop:** Each launch gets a fresh local account in `BUILTIN\Agent Users` with its own desktop session, deleted at exit. Host profile environment variables (`USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `HOME`, `HOMEDRIVE`, `HOMEPATH`, `USERNAME`) are stripped.
- **Sealed folders under `C:\ProgramData\chopin-APP_ID`:** `chopin` takes ownership of `C:\ProgramData\chopin-APP_ID` and restricts `launches` and `planners` to the pool user, `SYSTEM`, and `Administrators`, refusing symlinks or foreign owners. Each launch receives access only to its own subfolders inside `launches\SESSION` one by one. On the host, `chopin` fetches from GitHub into `BASE_DIR\guests\LAUNCH_ID\repo` using the launch's 1-hour GitHub App token (`alone: true`, ignoring host Git config and filters); inside the session, `windows-prepare.ts` clones the working copy locally from that read-only `.git` source, and later Git operations use the launch's 1-hour token (`BASE_DIR\guests\LAUNCH_ID` also holds tokens and state and deletes at exit).
- **Accessible working directory:** A launch's program starts in its own `work` folder (where it names `C:\chopin-work`), a folder it reads, or one of its own lent paths. An agent's start check runs in its launch's `work` folder; no folder of `chopin`'s own state is lent to it. A launch whose working directory is none of these is refused before its session is created, because Windows can't start a program in a folder its account can't open (`0x8007065f`, Win32 error `1631`).
- **Folders a launch's own state is in:** A launch's own folders in `BASE_DIR\guests\LAUNCH_ID` (its tokens and its agent's state) sit inside the pool user's profile, whose folders no other account can read. Node, and the agents that run on it, find a folder's real path by reading the attributes of every folder it's in. So before a launch's session signs in, `chopin` lets every account read the attributes of each folder those folders are in (Windows' _Read attributes_, on that folder alone: not what is in it, nor its names). It goes from the launch's own folder up through `BASE_DIR` and the profile folders above it, and stops at the first folder that isn't the pool user's, `SYSTEM`'s or the `Administrators`', or whose access the pool user can't change. Without it, Atomic in a Windows Planner can't read its AI accounts' model lists (`EPERM: operation not permitted, lstat`). `chopin` sets it through a handle to each folder, never following a link, and doesn't count it as another account reaching `CHOPIN_HOME`.
- **Persistent Planner folder:** A Planner keeps `C:\ProgramData\chopin-APP_ID\planners\PLANNER_ID` across turns through a per-Planner local Windows group. When the Planner leaves or is reset, `chopin` revokes every grant to that group, deletes the group, and deletes the folder.
- **Hardened `CHOPIN_HOME` state folder:** Before reading or writing `machine.json` or `config.json`, every command locks `CHOPIN_HOME` to the pool user, `SYSTEM`, and `Administrators`, refusing symlinks or folders inside locations other accounts can rename. Keep `CHOPIN_HOME` under the pool user's `%USERPROFILE%`, never under `C:\tools`:
  - If another account could modify `CHOPIN_HOME`, `machine.json`, or `config.json`, `chopin` trusts nothing in it, moves the folder aside into `%LOCALAPPDATA%\chopin\state-verdicts` (or a sibling folder on another drive), creates a fresh private folder, and stops so the VM can be replaced.
  - If another account could only read `machine.json`, `chopin` rotates its machine token immediately through `/api/connector/machine/token` before connecting; the old token and everything it opened stop on first use of the new token.

### Network and blocked services

The **session helper** (`apps/session-helper`), installed by `chopin windows setup --for LOCAL_USER`, assigns each launch an isolated Host Networking Service (HNS) **network compartment** with its own `127.0.0.1` and no network adapters. Before connecting, `chopin` verifies that Windows can create and delete a compartment; if not, it takes no work.

Network access and host services follow these rules:

- **Proxy relay:** The only exit is a relay on the session's `127.0.0.1` forwarding to `chopin`'s allow-list proxy with a per-launch secret header (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY=localhost,127.0.0.1,::1`, `NODE_USE_ENV_PROXY=1`). Host loopback services resolve only through `host.chopin.internal:PORT`; cloud metadata (`169.254.0.0/16`, `168.63.129.16`) is blocked.
- **Verified named pipe:** `chopin` talks to `\\.\pipe\chopin-session-helper` only after verifying it is owned by `LocalSystem` and served from `C:\Program Files\Chopin`.
- **Blocked host services and persistence:** The helper blocks **DNS Client**, **WinHTTP auto-proxy**, **print spooler**, and other desktops for the launch account, refuses `BUILTIN\Agent Users` batch and service logons, and sweeps any scheduled tasks, Windows Management Instrumentation (WMI) subscriptions, services, or firewall rules owned by the launch account after exit.
- **NTLM file shares blocked by default:** `chopin windows setup --for LOCAL_USER` disables NTLM SMB sign-ins machine-wide (`Set-SmbClientConfiguration -BlockNTLM`, requires Windows 11 24H2 or later).

### Tools

`chopin` never runs host Node.js or Git. During `chopin init`, it builds a read-only tools folder (`C:\ProgramData\chopin-APP_ID\tools\ready\KEY`) inside a staging isolation session (`tools\stage\`) containing SHA-256-verified x64 Node.js `24.22.3` (`NODE_WINDOWS_RELEASE`), x64 Git for Windows `2.56.1.2` (`GIT_WINDOWS_RELEASE`), and the pinned agent (`@github/copilot@1.0.114`, `@bastani/atomic@0.11.0-alpha.2` with `@bastani/atomic-acp@0.0.31-alpha.1`, or PowerShell 5.1 `--install` commands). Only verified regular files (no symlinks, reparse points, or external hard links) copy into `ready\KEY`. Large multi-toolchain recipes (about 80,000 files) take about 9 minutes on first publish under Windows Defender; if you add a Defender exclusion, scope it strictly to `tools\ready\`, never `tools\stage\` or `launches\`.

### Computer use in a session

agent-desktop, the computer-use tool, keeps each account's interaction lock in a folder of that account's own, `C:\ProgramData\agent-desktop\SID` on Windows' own drive. It makes the folder on first use and refuses one that isn't the account's alone, and no setting moves it. A launch account may create nothing machine-wide, so it can't make its own:

- **The parent:** `chopin windows setup` makes `C:\ProgramData\agent-desktop` the Administrators', which every account may read and no one else may add to. It also makes the folder of the person chopin runs as. Setup changes the access of neither once it's there, as a folder's new access passes on to what is in it: it checks them, and refuses one that isn't as it makes it, naming the folder.
- **A launch's folder:** the session helper makes it as the launch attaches, for the account Windows recorded for it: owned by that account, with the access agent-desktop gives a folder of its own (SYSTEM, the Administrators and the account). Whatever was at that name goes first, never followed if it's a link.
- **Clean-up:** once the launch has ended, the helper removes its folder with what is in it, removing any link inside as the link. Every 10 seconds it also removes the folder of any launch account no live launch has, and of any account that is gone.

If the parent folder is missing, launches still start, but agent-desktop's actions fail in them ("lock directory is not trustworthy"); run `chopin windows setup --for LOCAL_USER` again as an administrator. If the parent is a link, isn't the Administrators', or lets another account add to it, the helper makes no folder in it and refuses the launch, saying so, and setup refuses it too. To fix either folder, an administrator first stops the launches that may hold a lock in it (stop `chopin`, or wait until none runs), then removes the folder, which deletes the locks in it, then runs `chopin windows setup --for LOCAL_USER` again, which makes it again as it must be.

On Windows, agent-desktop's `type` and `press` don't move keyboard focus: focus the element first with `focus REF --headed`.

### CPU and memory share

Resource limits combine per-launch Windows job objects with a machine-wide pool coordinator:

- **Per-launch job object:** The session helper creates a `SYSTEM`-owned Windows job object per launch capping memory, hard CPU share, and process count (default `1,024` processes; override with DWORD `JobProcessLimit` from `16` to `65,536` under `HKLM\SOFTWARE\Chopin\SessionHelper`).
- **Process containment:** Programs start through `chopin-session-helper launch` (resolving on the tools `Path` only, never the current directory, and passing arguments through an environment variable) so processes join the job from instruction one with no breakaway. A 250 ms sweep adds any COM or WMI child of the launch account or stops processes that can't join.
- **Shared pool limits:** Because one job wraps one session, the helper adjusts active launch jobs together every second to enforce the pool's combined CPU and memory caps. Jobs outlive helper restarts and reattach by name.
- **One budget on a pool runner:** When the connector asks for a shared budget, a document's Planner and its builds share the runner's whole memory instead of a fixed share each. Builds never take the Planner's memory, the margin above it (a sixteenth of the pool, at most 512 MiB), or its floor (a quarter of the pool, at most 4 GiB). The Planner may grow into what the builds' limits leave, and as it grows, the helper moves memory the builds don't use to it. The jobs' limits together never pass the pool, except by 1 MiB for each ended build's job (the least Windows takes as a limit) while the launches commit all of it. A build that reaches the memory left to it is ended. When the Planner grows into that margin, or a smaller pool leaves the builds holding its floor, the helper ends builds largest first until they fit. `status` reports each with code `out-of-memory`. The Planner is never ended for a build's memory. CPU is shared by weight (Planner 9, builds 5) with no cap, unless the pool has fewer processors than the machine.

`chopin` asks the session helper to hold its launches under one budget, with each launch's kind, Planner or build. In that budget, the helper keeps the Planner's memory and ends a build first when memory runs out (see the [session helper reference](../../apps/session-helper/README.md)). While the helper says it holds every launch that way, `chopin` sends `chopin-connector-shared-budget: 1` with its limits, and Chopin admits a document's builds beside its Planner by build slots alone. A build the helper ended for memory ends with "Ran out of memory: its machine's memory was full, so chopin stopped it. Start it again; if it runs out again, ask whoever runs this Chopin server for larger runners." An older session helper refuses the request; `chopin` then holds launches as before, sends no header, and `chopin connect` and `chopin status` say why.

## Pool machines

Windows creates isolation sessions only inside an interactive sign-in, never in Windows session 0. Configure a Windows pool VM image before taking pool work.

### Before you begin

You need the following:

- A Windows 11 26H2 (build `26300.9550` or later) x64 VM image.
- Administrator access on the VM to run elevated setup.
- The released `chopin-windows-x64.exe` binary installed on the VM.

### Set up the Windows pool VM image

1. Create a dedicated non-administrator local user and configure Local Security Authority (LSA) auto-logon. Store the user's password as an **LSA secret** (`LsaStorePrivateData`, as Sysinternals Autologon does)—never in Winlogon's plaintext `DefaultPassword` registry value, which every launch account can read.
2. From an elevated shell (or as `SYSTEM`), run one-time Windows setup:

   ```powershell
   chopin windows setup --for LOCAL_USER
   ```

   Replace `LOCAL_USER` with the dedicated non-administrator local username (domain, Microsoft, unknown, and Administrator accounts are refused). Setup hardens `C:\Program Files\Chopin`, makes `C:\ProgramData\agent-desktop` (see [Computer use in a session](#computer-use-in-a-session)), verifies and installs the bundled `chopin-session-helper` and `chopin-checkout-projection`, enables `Containers-HNS` and `Client-ProjFS`, blocks NTLM file shares, and verifies HNS network creation. If a Windows feature requires a reboot, setup exits `3010`; restart Windows, then run the same command again.
3. Signed in interactively as `LOCAL_USER`, stage the image by running `chopin init` with `CHOPIN_URL` and your agent, Planner, and tool flags. The command installs MXC (`BASE_DIR\mxc`), builds tools directories, and saves settings without pairing.
4. At VM boot, run the connector as `LOCAL_USER` with attestation, name, size capability, and service installation flags:

   ```powershell
   chopin connect --attest AUDIENCE --name VM_NAME --capability size:CORES --install-service
   ```

   Replace the following:
   - `AUDIENCE`: the Azure managed-identity token audience configured on Chopin.
   - `VM_NAME`: the unique name for this pool runner VM.
   - `CORES`: the VM's vCPU core count.

   A prepared boot installs nothing and refuses mismatched binaries or missing tools.
5. Verify interactive sign-in and isolation readiness:

   ```powershell
   chopin status
   ```

   `chopin status` (and `windows.signIn` in `--json`) verifies interactive sign-in, refuses session 0, and warns if the user isn't local, auto-logon is unset or mismatched, or plaintext `DefaultPassword` exists.

## Teardown and crash recovery

When a Windows launch ends, `chopin` cleans up resources in three steps:

1. Stops the isolation session.
2. Asks the session helper to remove the network compartment and group memberships, stop any remaining launch-account processes every 250 ms, delete scheduled tasks, WMI subscriptions, services, and firewall rules, and release the job object.
3. Deletes the temporary agent account (Windows never reuses its Security Identifier (SID)) and launch folder.

If Windows refuses to end a session, `chopin` keeps its folder, holds its pool room (`chopin-connector-held`), and retries every minute until it ends. At startup after a crash, `chopin` sweeps orphaned sessions, accounts, networks, groups, and `BASE_DIR\guests` before accepting work.

## Known limits

Windows isolation sessions have these platform boundaries:

- **Windows 11 26H2 or later on x64 only:** Older builds lack isolation sessions; bundled Node.js, Git for Windows, and released `chopin-windows-x64.exe` are x64 only.
- **Shared host folders follow standard Windows ACLs:** `chopin` seals `C:\ProgramData\chopin-APP_ID`, and Windows' default Access Control List (ACL) protects `%USERPROFILE%` (including `CHOPIN_HOME` inside it). Folders Windows opens to all signed-in accounts (such as directories at `C:\` root, which inherit `Authenticated Users: Modify`) remain writable unless closed in the pool image. A pool VM serves only one document at a time and is deleted after it is spent.
- **250 ms job sweep window:** Out-of-band COM and WMI spawns run outside the job for up to 250 ms; Windows-protected processes can't join; nothing sweeps while the helper is stopped.

## Windows sessions as virtual machines

> **Preview (VM admission off by default):** Windows documents run on Windows pool VMs in Windows isolation sessions. When VM admission is enabled, a Linux pool VM with Kernel-based Virtual Machine (KVM) and Cloud Hypervisor can run a Windows document's sessions inside a **Windows 11 Enterprise 26H2** (build `26300.9550` or later) guest virtual machine built as [Build a Windows guest image](guest-image-windows.md) describes. Until VM admission turns on, Chopin's server refuses `chopin-connector-sandbox: vm` for agent launches.

Inside a Windows guest virtual machine, `chopin` runs each launch in a Windows isolation session, as on a Windows pool VM. Because Windows has no `tmpfs`, the Windows guest launcher holds each launch's credentials in memory only and serves them over per-credential named pipes rather than writing credential files to disk.

### What a wake keeps

When a Windows guest virtual machine goes to sleep, `chopin` saves the whole machine from one instant: the `C:` drive (registry, `Program Files`, `ProgramData`, user profiles, services, and installed Windows features) together with memory and processor state. Running programs continue only on the first wake from a sleep save; otherwise the guest cold-boots from its verified disk under the same single-use memory-resume, network-fence, and fallback rules as a Linux Planner. See [When a Planner starts from its disk](linux.md#when-a-planner-starts-from-its-disk).

A copy (fork) of a document always starts from the copied disk with a cold boot: before network access opens, `identity.ps1 -ColdBoot` assigns a new computer name, Secure Shell (SSH) host keys, `MachineGuid`, and Windows Update client ID, and restarts Windows once so the computer name applies. A fork keeps none of the original's running programs. The machine's SID doesn't change, so don't join a Planner's guest to a domain.

### Page file and memory on disk

The Windows page file stays on `C:` and is saved with the disk and memory from the same instant, so restored memory and paged-out pages always match. The guest image enables page-file encryption (`EncryptPagingFile = 1`), where Windows generates a fresh key in memory at each boot so paged-out memory never reaches the saved disk in the clear. The guest disables hibernation files, crash dumps, Windows Error Reporting dumps, and PowerShell script block logging so memory and script contents aren't written to disk.

### Activation and licenses

Windows guests boot from a preactivated base image configured with Azure's first Key Management Service (KMS) address (`20.118.99.224:1688`). During image conversion, `convert-guest.sh` grants temporary TCP port 1688 egress to activate the base (trying `20.118.99.224`, with `40.83.235.53` as a conversion-only fallback) and then removes and verifies closure of that route. At runtime, seven-day KMS renewal requires direct TCP port 1688 access to `20.118.99.224`; preview guests receive no automatic runtime KMS grant. Activation doesn't license Windows: each person who uses a Windows guest needs a Windows license covering that use under Microsoft's Product Terms.

### Limits of Windows guests

- **Containers:** Windows containers run with process isolation. Linux containers through Windows Subsystem for Linux 2 (WSL 2), Hyper-V, and Docker Desktop aren't supported because the guest has no nested virtualization.
- **No display adapter:** Cloud Hypervisor provides no virtual display adapter.
- **No Trusted Platform Module (TPM):** BitLocker and Windows Hello require a TPM and aren't available in the guest.

## Implementation files

The following table lists the implementation and verification files for Windows pool sessions and Windows guest virtual machines:

| File                                                                                    | Responsibility                                                                                                                           |
| --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/connector/src/windows-sandbox.ts`, `windows-session.ts`                           | `createWindowsSandbox`, MXC (`wxc-exec.exe`) session lifecycle, orphan sweep                                                             |
| `apps/connector/src/windows-mxc.ts`                                                     | `MXC_RELEASE` pin (`1.1.0`), SHA-256 verification, `ensureMxc`, `probeMxc`                                                               |
| `apps/connector/src/windows-setup.ts`, `windows-setup-elevated.ts`, `windows-signin.ts` | `chopin windows setup --for`, NTLM block, auto-logon checks                                                                              |
| `apps/connector/src/windows-helper.ts`, `windows-pipe.ts`                               | Verified `LocalSystem` named-pipe client                                                                                                 |
| `apps/connector/src/windows-tools.ts`, `windows-acl.ts`, `windows-prepare.ts`           | Sandboxed tools build, handle-relative publish, NTFS ACLs, in-session Git clone                                                          |
| `apps/connector/src/guest-launcher-windows.ts`, `windows-credential-pipe.ts`            | Windows guest VM launcher and in-memory named-pipe credential delivery                                                                   |
| `apps/connector/guest/windows/`                                                         | Guest image preparation (`prepare-guest.ps1`, `convert-guest.sh`), boot setup (`guest-setup.ps1`), and identity (`identity.ps1`)         |
| `apps/session-helper/`                                                                  | Rust Windows service (`chopin-session-helper`, `src/jobs.rs`) and `chopin-checkout-projection`                                           |
| `apps/connector/src/windows-vm.test.ts`                                                 | Real-VM isolation verification (`CHOPIN_WINDOWS_VM_REQUIRED=1`: two concurrent launches, ACLs, cloud metadata, scheduled tasks, cleanup) |
