# Windows pool sessions (MXC)

This guide explains how `chopin` isolates each launch on a Windows x64 pool VM with Microsoft eXecution Container (MXC) Windows isolation sessions. It also tells how to prepare a Windows pool VM image. It is for operators who build Windows pool images, and for contributors who work on `apps/connector` or `apps/session-helper`. For a comparison with Linux, see [Isolated agent sessions](README.md). For pool operations and command-line interface (CLI) commands, see [Hosted runner pool and `chopin` CLI](../chopin-cli.md).

A Windows pool VM runs Windows 11 26H2 build `26300.9550` or later, on x64. On it, `chopin` runs each Planner, build, investigation, startup check, and tools build in its own **Windows isolation session**. This session is a separate Windows sign-in, which MXC (`wxc-exec.exe`, pinned `@microsoft/mxc-sdk` `1.1.0`) creates. It has a temporary local account (`BUILTIN\Agent Users`), a private desktop, and an isolated network compartment. When a launch ends, Chopin deletes its account, its desktop, and its network.

A preview architecture runs Windows documents in Windows guest virtual machines on Linux pool hosts. Chopin does not admit it yet for live Windows documents. For this architecture, see [Windows sessions as virtual machines](#windows-sessions-as-virtual-machines).

## What a launch gets

Each Windows isolation session enforces strict filesystem, network, tool, and resource boundaries. This section uses these placeholders:

- `APP_ID`: the `chopin-HEX8` instance identifier.
- `SESSION`: the launch session ID.
- `PLANNER_ID`: the Planner identifier.
- `BASE_DIR`: the state directory of the connector.
- `LAUNCH_ID`: the launch ID.
- `KEY`: the recipe hash.
- `PORT`: a port of a host service.

### Filesystem isolation

Each launch gets private directories with access control, and no host user profile:

- **Temporary agent account and private desktop:** Each launch gets a new local account in `BUILTIN\Agent Users`, with its own desktop session. Chopin deletes it at exit. Chopin removes the profile environment variables of the host (`USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `HOME`, `HOMEDRIVE`, `HOMEPATH`, `USERNAME`).
- **Sealed folders under `C:\ProgramData\chopin-APP_ID`:** These rules apply:
  - `chopin` takes ownership of `C:\ProgramData\chopin-APP_ID`. It restricts `launches` and `planners` to the pool user, `SYSTEM`, and `Administrators`, and refuses symlinks and foreign owners.
  - Each launch gets access only to its own subfolders in `launches\SESSION`, one by one.
  - On the host, `chopin` fetches from GitHub into `BASE_DIR\guests\LAUNCH_ID\repo` with the 1-hour GitHub App token of the launch (`alone: true`). It ignores the Git configuration and the filters of the host.
  - In the session, `windows-prepare.ts` clones the working copy locally from that read-only `.git` source. Later Git operations use the 1-hour token of the launch.
  - `BASE_DIR\guests\LAUNCH_ID` also holds tokens and state, and Chopin deletes it at exit.
- **Accessible working directory:** The program of a launch starts in one of these folders:
  - Its own `work` folder (where it names `C:\chopin-work`).
  - A folder that it reads.
  - One of its own lent paths.

  The start check of an agent runs in the `work` folder of its launch. No folder of the own state of `chopin` is lent to it. Chopin refuses a launch whose working directory is none of these, before it creates its session. Windows cannot start a program in a folder that its account cannot open (`0x8007065f`, Win32 error `1631`).
- **Reads of attributes on parent folders:** `BASE_DIR\guests\LAUNCH_ID` is in the private profile of the pool user. Node agents resolve real paths, so they read attributes on each ancestor directory. As a result, `chopin` grants _Read attributes_ on each directory alone. This grant never lists contents or names. These rules apply:
  - The grant goes upward from the launch folder, through `BASE_DIR` and the ancestor profile directories.
  - It stops at the first directory that the pool user, `SYSTEM`, or `Administrators` does not own, or that the pool user cannot change.
  - Without it, Atomic in a Windows Planner fails when it reads AI model lists (`EPERM: operation not permitted, lstat`).
  - `chopin` applies the grant through directory handles, without following links. The exposure checks of `CHOPIN_HOME` do not include it.
- **Persistent Planner folder:** A Planner keeps `C:\ProgramData\chopin-APP_ID\planners\PLANNER_ID` across turns, through a local Windows group for each Planner. When the Planner leaves or is reset, `chopin` revokes each grant to that group, deletes the group, and deletes the folder.
- **Hardened `CHOPIN_HOME` state folder:** Before a command reads or writes `machine.json` or `config.json`, it locks `CHOPIN_HOME` to the pool user, `SYSTEM`, and `Administrators`. It refuses symlinks, and folders in locations that other accounts can rename. Keep `CHOPIN_HOME` under the `%USERPROFILE%` of the pool user, never under `C:\tools`. These rules apply:
  - If a different account could change `CHOPIN_HOME`, `machine.json`, or `config.json`, `chopin` trusts nothing in it. It moves the folder into `%LOCALAPPDATA%\chopin\state-verdicts` (or a sibling folder on a different drive), and creates a new private folder. Then it stops, so that the VM can be replaced.
  - If a different account could only read `machine.json`, `chopin` changes its machine token immediately through `/api/connector/machine/token` before it connects. The old token, and everything that it opened, stop at the first use of the new token.

### Network and blocked services

`chopin windows setup --for LOCAL_USER` installs the **session helper** (`apps/session-helper`). The helper gives each launch an isolated Host Networking Service (HNS) **network compartment**, with its own `127.0.0.1` and no network adapters. Before it connects, `chopin` verifies that Windows can create and delete a compartment. If not, it accepts no work.

These rules apply to network access and host services:

- **Proxy relay:** The only exit is a relay on the `127.0.0.1` of the session. The relay sends traffic to the allowlist proxy of `chopin`, with a secret header for each launch (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY=localhost,127.0.0.1,::1`, `NODE_USE_ENV_PROXY=1`). Loopback services of the host resolve only through `host.chopin.internal:PORT`. Cloud metadata (`169.254.0.0/16`, `168.63.129.16`) is blocked.
- **Verified named pipe:** `chopin` talks to `\\.\pipe\chopin-session-helper` only after it verifies that `LocalSystem` owns the pipe, and that `C:\Program Files\Chopin` serves it.
- **Blocked host services and persistence:** These rules apply to the launch account:
  - The helper blocks **DNS Client**, **WinHTTP auto-proxy**, **print spooler**, and other desktops.
  - It refuses batch and service logons for `BUILTIN\Agent Users`.
  - After exit, it removes each scheduled task, Windows Management Instrumentation (WMI) subscription, service, and firewall rule that the launch account owns.
- **NTLM file shares blocked by default:** `chopin windows setup --for LOCAL_USER` disables NTLM SMB sign-ins on all of the machine (`Set-SmbClientConfiguration -BlockNTLM`, which needs Windows 11 24H2 or later).

### Tools

`chopin` never runs Node.js or Git of the host. During `chopin init`, it builds a read-only tools folder (`C:\ProgramData\chopin-APP_ID\tools\ready\KEY`) in a staging isolation session (`tools\stage\`). The folder contains these items:

- x64 Node.js `24.22.3` (`NODE_WINDOWS_RELEASE`), verified by SHA-256.
- x64 Git for Windows `2.56.1.2` (`GIT_WINDOWS_RELEASE`).
- The pinned agent: `@github/copilot@1.0.114`, `@bastani/atomic@0.12.10` with `@bastani/atomic-acp@0.0.39`, or PowerShell 5.1 `--install` commands.

Only verified regular files go into `ready\KEY`: no symlinks, no reparse points, and no external hard links. Large recipes with many toolchains (about 80,000 files) take about 9 minutes at their first publish under Windows Defender. If you add a Defender exclusion, apply it only to `tools\ready\`, never to `tools\stage\` or `launches\`.

### Computer use in a session

agent-desktop, the computer-use tool, keeps the interaction lock of each account in a folder of that account only: `C:\ProgramData\agent-desktop\SID`, on the own drive of Windows. It makes the folder at the first use, and refuses a folder that is not for that account only. No setting moves it. A launch account can create nothing for all of the machine, so it cannot make its own folder. These rules apply:

- **The parent:** `chopin windows setup` creates `C:\ProgramData\agent-desktop`, owned by `Administrators`. All accounts can read it, and no other account can write it. Setup also creates the folder of the pool user. Setup never changes existing permissions. It verifies them, and refuses permissions that do not match.
- **The folder of a launch:** The session helper creates it at attach, for the recorded account of the launch (`SYSTEM`, `Administrators`, and the account). It first removes each earlier entry, without following symlinks.
- **Cleanup:** After the launch ends, the helper deletes its folder and each link in it, without following them. Every 10 seconds, it removes orphaned folders and the folders of deleted accounts.

If the parent folder is missing, launches still start, but the actions of agent-desktop fail in them ("lock directory is not trustworthy"). Run `chopin windows setup --for LOCAL_USER` again as an administrator.

The parent can be a link, can belong to an owner other than Administrators, or can let a different account add to it. Then the helper makes no folder in it, refuses the launch, and tells the reason. Setup also refuses it. To correct either folder, an administrator does these steps:

1. Stop the launches that can hold a lock in it. Stop `chopin`, or wait until no launch runs.
2. Remove the folder, which deletes the locks in it.
3. Run `chopin windows setup --for LOCAL_USER` again. It makes the folder again, correctly.

On Windows, the `type` and `press` commands of agent-desktop do not move the keyboard focus. Focus the element first with `focus REF --headed`.

### CPU and memory share

Resource limits use Windows job objects for each launch, together with a coordinator for the pool of the machine:

- **Job object for each launch:** For each launch, the session helper creates a Windows job object that `SYSTEM` owns. The job object caps the memory, the hard CPU share, and the process count. The default is `1,024` processes. To change it, set the DWORD `JobProcessLimit` from `16` to `65,536` under `HKLM\SOFTWARE\Chopin\SessionHelper`.
- **Process containment:** Programs start through `chopin-session-helper launch`. It resolves programs only on the tools `Path`, never in the current directory, and it gives the arguments through an environment variable. As a result, processes join the job from the first instruction, with no breakaway. A sweep every 250 ms adds each COM or WMI child of the launch account, or stops processes that cannot join.
- **Shared pool limits:** One job contains one session. As a result, every second, the helper adjusts the active launch jobs together, to enforce the combined CPU and memory caps of the pool. Jobs stay after restarts of the helper, and attach again by name.
- **One budget on a pool runner:** When the connector requests a shared budget, the Planner and the builds of a document share all the memory of the runner. They do not get fixed shares for each launch. These rules apply:
  - Builds cannot take the reserve of the Planner. The reserve is the larger of two values: the committed memory of the Planner plus a margin (`min(pool / 16, 512 MiB)`), or its floor (`min(pool / 4, 4 GiB)`).
  - When a build gets to its own limit, and there is no room for it to grow, the helper stops that build (`code: "out-of-memory"`).
  - When the Planner grows into its margin or floor, the helper stops builds to make room for the Planner, the largest first. It never stops the Planner.
  - Combined limits stay within the pool, plus 1 MiB for each ended build that waits to detach.
  - CPU is shared by weight (Planner `9`, builds `5`). There is no cap, unless the pool has fewer cores than the host.

The session helper can confirm that each launch is held under that shared budget (see the [session helper reference](../../apps/session-helper/README.md)). Then `chopin` sends `chopin-connector-shared-budget: 1`, so that Chopin admits the builds of a document next to its Planner, limited only by build slots. Builds that Chopin stopped for memory report `"Ran out of memory: its machine's memory was full, so chopin stopped it. Start it again; if it runs out again, ask whoever runs this Chopin server for larger runners."` Older session helpers refuse the request for a shared budget. Then `chopin` continues without the header, and tells the reason in `chopin connect` and `chopin status`.

## Pool machines

Windows creates isolation sessions only in an interactive sign-in, never in Windows session 0. Configure a Windows pool VM image before it accepts pool work.

### Before you begin

Make sure that you have these items:

- A Windows 11 26H2 (build `26300.9550` or later) x64 VM image.
- Administrator access on the VM, to run the elevated setup.
- The released `chopin-windows-x64.exe` binary, installed on the VM.

<a id="set-up-the-windows-pool-vm-image"></a>

### Prepare the Windows pool VM image

1. Create a local user only for this purpose. This user is not an administrator.
2. Configure Local Security Authority (LSA) auto-logon for the user. Store the password of the user as an **LSA secret** (`LsaStorePrivateData`, as Sysinternals Autologon does). Never store it in the plaintext `DefaultPassword` registry value of Winlogon, which each launch account can read.
3. From an elevated shell (or as `SYSTEM`), run the one-time Windows setup:

   ```powershell
   chopin windows setup --for LOCAL_USER
   ```

   Replace `LOCAL_USER` with the name of the local user from step 1. Setup refuses domain, Microsoft, unknown, and Administrator accounts. Setup does these steps:
   - It hardens `C:\Program Files\Chopin`.
   - It makes `C:\ProgramData\agent-desktop` (see [Computer use in a session](#computer-use-in-a-session)).
   - It verifies and installs the bundled `chopin-session-helper` and `chopin-checkout-projection`.
   - It enables `Containers-HNS` and `Client-ProjFS`, and blocks NTLM file shares.
   - It verifies that HNS can create a network.

   If a Windows feature needs a reboot, setup exits with `3010`. Restart Windows, and then run the same command again.
4. Sign in interactively as `LOCAL_USER`.
5. To stage the image, run `chopin init` with `CHOPIN_URL` and your agent, Planner, and tool flags. The command installs MXC (`BASE_DIR\mxc`), builds the tools directories, and saves the settings. It does not pair.
6. At VM boot, run the connector as `LOCAL_USER`, with the attestation, name, size capability, and service installation flags:

   ```powershell
   chopin connect --attest AUDIENCE --name VM_NAME --capability size:CORES --install-service
   ```

   Replace the following:
   - `AUDIENCE`: the Azure managed-identity token audience configured on Chopin.
   - `VM_NAME`: the unique name of this pool runner VM.
   - `CORES`: the vCPU core count of the VM.

   A prepared boot installs nothing. It refuses binaries that do not match, and missing tools.
7. Verify the interactive sign-in and that isolation is ready:

   ```powershell
   chopin status
   ```

   `chopin status` (and `windows.signIn` in `--json`) verifies the interactive sign-in, and refuses session 0. It warns in these cases: the user is not local, auto-logon is not set or does not match, or a plaintext `DefaultPassword` exists.

## Teardown and crash recovery

When a Windows launch ends, `chopin` cleans up its resources in three steps:

1. It stops the isolation session.
2. It asks the session helper to do these steps:
   - Remove the network compartment and the group memberships.
   - Stop each remaining process of the launch account, every 250 ms.
   - Delete scheduled tasks, WMI subscriptions, services, and firewall rules.
   - Release the job object.
3. It deletes the temporary agent account and the launch folder. Windows never uses its Security Identifier (SID) again.

If Windows refuses to end a session, `chopin` keeps its folder, and holds its pool room (`chopin-connector-held`). It tries again every minute until the session ends. At startup after a crash, `chopin` removes orphaned sessions, accounts, networks, groups, and `BASE_DIR\guests` before it accepts work.

## Known limits

Windows isolation sessions have these platform limits:

- **Windows 11 26H2 or later on x64 only:** Older builds do not have isolation sessions. The bundled Node.js, Git for Windows, and the released `chopin-windows-x64.exe` are x64 only.
- **Shared host folders follow standard Windows ACLs:** `chopin` seals `C:\ProgramData\chopin-APP_ID`. The default Access Control List (ACL) of Windows protects `%USERPROFILE%`, and `CHOPIN_HOME` in it. Some folders are open to all signed-in accounts in Windows, for example directories at the `C:\` root, which inherit `Authenticated Users: Modify`. These folders stay writable unless the pool image closes them. A pool VM serves only one document at a time, and Chopin deletes it after it is spent.
- **250 ms job sweep window:** COM and WMI processes started out of band run outside the job for up to 250 ms. Processes that Windows protects cannot join. Nothing is removed while the helper is stopped.
- **Built-in `curl.exe` HTTPS requests:** In Windows isolation sessions, `curl.exe` HTTPS requests can fail with `CRYPT_E_REVOCATION_OFFLINE` when Windows cannot reach a certificate revocation server. On Windows 11 26H2, `C:\Windows\System32\curl.exe` and other strict `cryptnet` clients cannot send separate revocation requests through the session proxy. A server that supplies valid revocation information in the TLS handshake can work without a separate lookup. Use `npm` for npm package downloads.

## Windows sessions as virtual machines

> **Preview (VM admission off by default):** Windows documents run on Windows pool VMs, in Windows isolation sessions. When VM admission is enabled, a different setup is possible. A Linux pool VM with Kernel-based Virtual Machine (KVM) and Cloud Hypervisor can run the sessions of a Windows document in a guest virtual machine. This guest runs **Windows 11 Enterprise 26H2** (build `26300.9550` or later), built as [Build a Windows guest image](guest-image-windows.md) tells. Until VM admission is on, the Chopin server refuses `chopin-connector-sandbox: vm` for agent launches.

In a Windows guest virtual machine, `chopin` runs each launch in a Windows isolation session, as on a Windows pool VM. Windows has no `tmpfs`. As a result, the Windows guest launcher holds the credentials of each launch only in memory. It serves them through a named pipe for each credential. It does not write credential files to the disk.

### What a wake keeps

When a Windows guest virtual machine goes to sleep, `chopin` saves the full machine from one instant. This includes the `C:` drive (registry, `Program Files`, `ProgramData`, user profiles, services, and installed Windows features), the memory, and the processor state. Running programs continue only at the first wake from a sleep save. In other cases, the guest does a cold boot from its verified disk. The same rules apply as for a Linux Planner: single-use memory resume, the network fence, and the fallback. See [When a Planner starts from its disk](linux.md#when-a-planner-starts-from-its-disk).

A copy (fork) of a document always starts from the copied disk, with a cold boot. Before network access opens, `identity.ps1 -ColdBoot` gives the guest new identifiers. These are a computer name, Secure Shell (SSH) host keys, and a `MachineGuid`. It also clears the Windows Update client ID values.

The script restarts Windows one time, so that the computer name applies. A fork keeps none of the running programs of the original. The SID of the machine does not change, so do not join the guest of a Planner to a domain.

### Page file and memory on disk

The Windows page file stays on `C:`. Chopin saves it with the disk and the memory from the same instant, so restored memory and paged-out pages always match. These rules apply:

- The guest image enables page-file encryption (`EncryptPagingFile = 1`). Windows makes a new key in memory at each boot, so paged-out memory never goes to the saved disk in clear text.
- The guest disables hibernation files, crash dumps, Windows Error Reporting dumps, and PowerShell script block logging. As a result, Windows writes no memory or script contents to the disk.

### Activation and licenses

Windows guests boot from a preactivated base image. This image uses the first Key Management Service (KMS) address of Azure (`20.118.99.224:1688`). These rules apply:

- During the image conversion, `convert-guest.sh` gives temporary egress on TCP port 1688 to activate the base. It tries `20.118.99.224`, and uses `40.83.235.53` as a fallback during the conversion only. Then it removes that route, and verifies that the route is closed.
- At runtime, the seven-day KMS renewal needs direct access on TCP port 1688 to `20.118.99.224`. Preview guests get no automatic runtime KMS grant.
- Activation does not license Windows. Each person who uses a Windows guest needs a Windows license that covers that use under the Product Terms of Microsoft.

### Limits of Windows guests

- **Containers:** Windows containers run with process isolation. Linux containers through Windows Subsystem for Linux 2 (WSL 2), Hyper-V, and Docker Desktop are not supported, because the guest has no nested virtualization.
- **No display adapter:** Cloud Hypervisor supplies no virtual display adapter.
- **No Trusted Platform Module (TPM):** BitLocker and Windows Hello need a TPM, and are not available in the guest.

## Implementation files

The following table lists the implementation and verification files for Windows pool sessions and Windows guest virtual machines:

| File                                                                                    | Responsibility                                                                                                                                      |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/connector/src/windows-sandbox.ts`, `windows-session.ts`                           | `createWindowsSandbox`, MXC (`wxc-exec.exe`) session lifecycle, orphan sweep                                                                        |
| `apps/connector/src/windows-mxc.ts`                                                     | `MXC_RELEASE` pin (`1.1.0`), SHA-256 verification, `ensureMxc`, `probeMxc`                                                                          |
| `apps/connector/src/windows-setup.ts`, `windows-setup-elevated.ts`, `windows-signin.ts` | `chopin windows setup --for`, NTLM block, auto-logon checks                                                                                         |
| `apps/connector/src/windows-helper.ts`, `windows-pipe.ts`                               | Verified `LocalSystem` named-pipe client                                                                                                            |
| `apps/connector/src/windows-tools.ts`, `windows-acl.ts`, `windows-prepare.ts`           | Sandboxed tools build, handle-relative publish, NTFS ACLs, Git clone in the session                                                                 |
| `apps/connector/src/guest-launcher-windows.ts`, `windows-credential-pipe.ts`            | Windows guest VM launcher, and delivery of credentials in memory through named pipes                                                                |
| `apps/connector/guest/windows/`                                                         | Guest image preparation (`prepare-guest.ps1`, `convert-guest.sh`), boot setup (`guest-setup.ps1`), and identity (`identity.ps1`)                    |
| `apps/session-helper/`                                                                  | Rust Windows service (`chopin-session-helper`, `src/jobs.rs`) and `chopin-checkout-projection`                                                      |
| `apps/connector/src/windows-vm.test.ts`                                                 | Isolation verification on a real VM (`CHOPIN_WINDOWS_VM_REQUIRED=1`: two launches at the same time, ACLs, cloud metadata, scheduled tasks, cleanup) |
