# Windows pool sessions (MXC)

On a Windows pool VM (Windows 11 26H2 build 26300.9550+ on x64), `chopin` runs every Planner, build, investigation, startup check, and tools build inside its own **Windows isolation session**: a separate Windows sign-in with a temporary local account (`BUILTIN\Agent Users`), private desktop, and isolated network compartment created via Microsoft eXecution Container (**MXC**, `wxc-exec.exe`, pinned `@microsoft/mxc-sdk` `1.1.0`). When a launch ends, its account, desktop, and network are deleted.

For Linux vs. Windows comparison, see [Isolated agent sessions](README.md). For pool operations and CLI commands, see [Hosted runner pool and `chopin` CLI](../chopin-cli.md).

## What a launch gets

### Its files

- **Temporary agent account and private desktop:** Each launch gets a fresh local account in `BUILTIN\Agent Users` with its own desktop session, deleted at exit. Host profile variables (`USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `HOME`, `HOMEDRIVE`, `HOMEPATH`, `USERNAME`) are stripped.
- **Sealed folders under `C:\ProgramData\chopin-<id>`:** `chopin` takes ownership of `C:\ProgramData\chopin-<id>` and restricts `launches` and `planners` to the pool user, `SYSTEM`, and Administrators (refusing symlinks or foreign owners). Each launch receives access only to its own subfolders inside `launches\<session>` one by one, and clones its repository inside the session using its 1-hour GitHub App token (`<base>\guests\<launch>` holds clone source/tokens/state and deletes at exit).
- **A folder to run in that its account opens:** A launch's program starts in its own `work` folder (where it names `C:\chopin-work`), a folder it reads, or one of its own lent paths. An agent's start check runs in its launch's `work` folder; no folder of `chopin`'s own state is lent to it. A launch whose folder is none of these is refused before its session is made, since Windows can't start a program in a folder its account can't open (`0x8007065f`, Win32 error 1631).
- **Persistent Planner folder:** A Planner keeps `C:\ProgramData\chopin-<id>\planners\<id>` across turns via a per-Planner local Windows group; when the Planner leaves or is reset, `chopin` revokes every grant to that group, deletes the group, and deletes the folder.
- **Hardened `CHOPIN_HOME` state folder:** Before reading or writing `machine.json` or `config.json`, every command locks `CHOPIN_HOME` to the pool user, `SYSTEM`, and Administrators, refusing symlinks or folders inside locations other accounts can rename (keep `CHOPIN_HOME` under the pool user's `%USERPROFILE%`, not under `C:\tools`).
  - If another account could modify `CHOPIN_HOME`, `machine.json`, or `config.json`, `chopin` trusts nothing in it, moves the folder aside into `%LOCALAPPDATA%\chopin\state-verdicts` (or a sibling folder on another drive), creates a fresh private folder, and stops so the VM can be replaced.
  - If another account could only read `machine.json`, `chopin` rotates its machine token immediately via `/api/connector/machine/token` before connecting (old token and everything it opened stop on first use of the new token).

### Network and blocked services

The **session helper** (`apps/session-helper`), installed by `chopin windows setup --for <user>`, assigns each launch an isolated HNS **network compartment** with its own `127.0.0.1` and no adapters. Before connecting, `chopin` verifies Windows can create and delete a compartment; if not, it takes no work.

- **Proxy relay:** The only exit is a relay on the session's `127.0.0.1` forwarding to `chopin`'s allow-list proxy with a per-launch secret header (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY=localhost,127.0.0.1,::1`, `NODE_USE_ENV_PROXY=1`). Host loopback services resolve only via `host.chopin.internal:<port>`; cloud metadata (`169.254.0.0/16`, `168.63.129.16`) is blocked.
- **Verified named pipe:** `chopin` talks to `\\.\pipe\chopin-session-helper` only after verifying it is owned by `LocalSystem` and served from `C:\Program Files\Chopin`.
- **Blocked host services and persistence:** The helper blocks **DNS Client**, **WinHTTP auto-proxy**, **print spooler**, and other desktops for the launch account, refuses `BUILTIN\Agent Users` batch and service logons, and sweeps any scheduled tasks, WMI subscriptions, services, or firewall rules owned by the launch account after exit.
- **NTLM file shares blocked by default:** `chopin windows setup --for <user>` disables NTLM SMB sign-ins machine-wide (`Set-SmbClientConfiguration -BlockNTLM`, requires Windows 11 24H2+).

### Tools

`chopin` never runs host Node.js or Git. During `--prepare`, it builds a read-only tools folder (`C:\ProgramData\chopin-<id>\tools\ready\<key>`) inside a staging isolation session (`tools\stage\`) containing SHA-256-verified x64 Node.js 24 (`NODE_WINDOWS_RELEASE`), x64 Git for Windows (`2.56.1.2`, `GIT_WINDOWS_RELEASE`), and the pinned agent (`@github/copilot@1.0.114`, `@bastani/atomic@0.10.30` + `@bastani/atomic-acp@0.0.29`, or PowerShell 5.1 `--install` commands). Only verified regular files (no symlinks, reparse points, or external hard links) copy into `ready\<key>`. Large multi-toolchain recipes (~80,000 files) take ~9 minutes on first publish under Windows Defender; if opting into a Defender exclusion, scope it strictly to `tools\ready\`, never `tools\stage\` or `launches\`.

### Its CPU and memory share

- **Per-launch job object:** The session helper creates a `SYSTEM`-owned Windows job object per launch capping memory, hard CPU share, and process count (default 1,024 processes; override via DWORD `JobProcessLimit` `16`–`65,536` under `HKLM\SOFTWARE\Chopin\SessionHelper`).
- **Process containment:** Programs start through `chopin-session-helper launch` (resolving on the tools `Path` only, never `cwd`; passing args via env var) so processes join the job from instruction one with no breakaway. A 250 ms sweep adds any COM/WMI child of the launch account or terminates processes that cannot join.
- **Shared pool limits:** Because one job wraps one session, the helper adjusts active launch jobs together every second to hold the pool's combined CPU and memory caps. Jobs outlive helper restarts and reattach by name.

## Pool machines

Windows creates isolation sessions only inside an interactive sign-in (never Windows session 0). Set up a Windows pool VM image in three steps:

1. **Create a dedicated non-admin local user and LSA auto-logon.** Configure Windows to sign that local user in automatically at boot storing its password as an **LSA secret** (`LsaStorePrivateData`, as Sysinternals Autologon does)—**never** in Winlogon's plaintext `DefaultPassword` registry value, which every launch account can read.
2. **Run one-time elevated setup:** From an elevated shell or as `SYSTEM`:

   ```powershell
   chopin windows setup --for <local-user>
   ```

   `<local-user>` must be a local non-admin account (domain, Microsoft, unknown, and Administrator accounts are refused). Setup hardens `C:\Program Files\Chopin`, verifies and installs the bundled `chopin-session-helper` and `chopin-checkout-projection`, enables `Containers-HNS` and `Client-ProjFS`, blocks NTLM file shares by default (`--block-ntlm` is accepted as a no-op), and verifies HNS network creation. If a Windows feature requires a reboot, setup exits `3010` (restart Windows, then run the same command again).
3. **Stage the image and configure boot:** As the pool user in its interactive sign-in, run `chopin connect --prepare` with `CHOPIN_URL` and the agent/Planner/tool flags to install MXC (`<base>\mxc`), build tools directories, and save settings. At VM boot, run `chopin connect --attest <audience> --name <name> --capability size:<cores> --install-service` as that user (a prepared boot installs nothing and refuses mismatched binaries or missing tools).

`chopin status` (and `windows.signIn` in `--json`) checks interactive sign-in, refuses session 0, and warns if the user is non-local, auto-logon is unset/mismatched, or plaintext `DefaultPassword` exists.

## Teardown and crash recovery

1. Stop the isolation session.
2. Session helper removes the network compartment and group memberships, terminates any remaining launch-account processes every 250 ms, deletes tasks/WMI/services/firewall rules, and releases the job.
3. Delete the temporary agent account (Windows never reuses its SID) and launch folder.

If Windows refuses to end a session, `chopin` keeps its folder, holds its pool room (`chopin-connector-held`), and retries every minute until it ends. On startup after a crash, `chopin` sweeps orphaned sessions, accounts, networks, groups, and `<base>\guests` before accepting work.

## Known limits

- **Windows 11 26H2+ x64 only:** Older builds lack isolation sessions; bundled Node.js, Git for Windows, and released `chopin-windows-x64.exe` are x64 only.
- **Shared host folders follow standard Windows ACLs:** `chopin` seals `C:\ProgramData\chopin-<id>`, and Windows' default ACL protects `%USERPROFILE%` (including `CHOPIN_HOME` inside it). Folders Windows opens to all signed-in accounts (such as directories at `C:\` root, which inherit `Authenticated Users: Modify`) remain writable unless closed in the pool image. A pool VM serves only one document at a time and is deleted once spent.
- **250 ms job sweep window:** Out-of-band COM/WMI spawns run outside the job for up to 250 ms; Windows-protected processes cannot join; nothing sweeps while the helper is stopped.

## Where the code is

| File                                                                                    | Responsibility                                                                                                                           |
| --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/connector/src/windows-sandbox.ts`, `windows-session.ts`                           | `createWindowsSandbox`, MXC (`wxc-exec.exe`) session lifecycle, orphan sweep                                                             |
| `apps/connector/src/windows-mxc.ts`                                                     | `MXC_RELEASE` pin (`1.1.0`), SHA-256 verification, `ensureMxc`, `probeMxc`                                                               |
| `apps/connector/src/windows-setup.ts`, `windows-setup-elevated.ts`, `windows-signin.ts` | `chopin windows setup --for`, NTLM block, auto-logon checks                                                                              |
| `apps/connector/src/windows-helper.ts`, `windows-pipe.ts`                               | Verified `LocalSystem` named-pipe client                                                                                                 |
| `apps/connector/src/windows-tools.ts`, `windows-acl.ts`, `windows-prepare.ts`           | Sandboxed tools build, handle-relative publish, NTFS ACLs, in-session Git clone                                                          |
| `apps/session-helper/`                                                                  | Rust Windows service (`chopin-session-helper`, `src/jobs.rs`) and `chopin-checkout-projection`                                           |
| `apps/connector/src/windows-vm.test.ts`                                                 | Real-VM isolation verification (`CHOPIN_WINDOWS_VM_REQUIRED=1`: two concurrent launches, ACLs, cloud metadata, scheduled tasks, cleanup) |
