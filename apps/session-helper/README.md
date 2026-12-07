# Chopin session helper

This reference documents `chopin-session-helper` and `chopin-checkout-projection`, the two Rust Windows binaries in `apps/session-helper`. It is for contributors maintaining Windows pool isolation and security reviewers auditing the privileged helper boundary. For full Windows pool VM setup, see [Windows pool sessions (MXC)](../../docs/sessions/windows.md).

`chopin-session-helper` is a small Windows service installed once with administrator approval by `chopin windows setup`. On Windows, Chopin runs every Planner, build, investigation, startup check, and tools build in its own **Windows isolation session** (a temporary agent account with its own desktop). Everything else Chopin does on Windows runs unelevated as the signed-in owner; this service handles the per-session isolation tasks that require administrator rights:

- **Network compartment:** Creates a Host Networking Service (HNS) host namespace and makes its **network compartment** (isolated Windows network stack) the session's default. Every process in the session receives its own `127.0.0.1` and no network adapter.
- **Authenticated proxy relay:** Listens on the session's `127.0.0.1` at the port of the owner's allow-list proxy and forwards connections to the proxy in the host's compartment. Each launch runs in one non-blocking `WSAPoll` loop with per-relay and global concurrency caps, connect and idle timeouts, and a per-launch secret header so the proxy serves only live launches. A connection that ends on both sides ends with a FIN on each. One that either side resets, or that fails on a read or write, is reset on both sides, so a reply or request cut short never reaches the other side as complete.
- **Service and desktop blocks:** Inserts a deny Access Control Entry (ACE) at the front of the Discretionary Access Control List (DACL) for the agent account on named Advanced Local Procedure Call (ALPC) ports of services that could bypass its network compartment—the DNS Client, WinHTTP's auto-proxy service, and the print spooler—and on every other interactive session's UI ports (text input, desktop composition, and shell). The helper removes these deny entries on detach.
- **Resource job objects:** Creates a `SYSTEM`-owned Windows job object per launch capping memory, CPU share, and process count (default `1,024`; `chopin-session-helper launch` joins before starting programs, and a 250 ms sweep catches other processes), and scales active jobs together every second to enforce machine-wide pool limits. On a pool runner whose launches share one budget, it ends the largest build when the Planner needs the memory.
- **agent-desktop lock folders:** On `attach`, makes `C:\ProgramData\agent-desktop\SID` for the account it verified, afresh: owned by that account, with a protected DACL of `SYSTEM`, `Administrators` and the account, as agent-desktop itself makes it. It removes the folder once the launch has ended, and every 10 seconds removes any other launch account's or gone account's folder. It never makes the parent, which `chopin windows setup` makes the Administrators', and never works in one that is a link or that another account may add to. Nothing it removes is followed through a link.
- **Planner local groups and cleanup:** Manages `chopin-*` Security Account Manager (SAM) local groups (`join` and `drop`) so a Planner's persistent folder stays accessible across launches, and sweeps orphaned sessions, networks, jobs, and groups left by dead connectors.

## Pipe interface and commands

The helper accepts one-line JSON requests (at most 64 KiB, `REQUEST_LIMIT`) over one local named pipe: `\\.\pipe\chopin-session-helper`.

Every pipe request operates within these security boundaries:

- **Access control:** The pipe is owned by `SYSTEM` (`O:SY`) and allows only `SYSTEM` and the single owner recorded at install, from the local machine only. The helper reads the caller's identity from the pipe client's token, never from request fields, and refuses any agent account even if it could open the pipe.
- **Bounded I/O:** Pipe I/O uses overlapped operations with per-request timeouts and a stop event so a stalled client can't block the service or delay shutdown.
- **Limited scope:** The helper supports eight requests: `attach`, `detach`, `join`, `drop`, `sweep`, `status`, `pool`, and `probe`. It runs no child programs and accepts no file paths. It stores state under `HKLM\SOFTWARE\Chopin\SessionHelper` (readable only by `SYSTEM` and `Administrators`). Each launch's relay secret is in a volatile subkey of its record, `ThisBoot`. Windows never writes that key to the registry's files on disk, so the secret isn't in a saved image of the system disk, and a full restart clears it. Memory Windows saves itself is outside that: hibernation, Fast Startup's shutdown, and the page file. A launch started under an earlier helper, which kept the secret in the record itself, has it moved into `ThisBoot` before the helper relays for it again. The helper checks the registry no longer holds that copy, even when `ThisBoot` already has one, as a move cut short leaves both. If the move fails, the helper doesn't relay for it and ends it, and `status` says why. Windows writes registry changes to its files on disk lazily, so a disk image saved before the move, or soon after it, may still hold the secret. The helper touches only HNS host namespaces, session compartment mappings, ALPC port DACLs, job objects, the `chopin-*` local groups it creates, and the lock folders it makes in `C:\ProgramData\agent-desktop`.

### Request rules

The following rules govern the eight pipe operations:

- **`attach`:** Acts only on an agent account that Windows recorded for the installed owner under a Chopin app (`RegistrationId` and `SID` in `HKLM\SYSTEM\CurrentControlSet\Services\IsolationSession\Data2\Users`), signed in to one session matching the token Security Identifier (SID). It refuses if the account's SID is missing, if a prior record is still deleting, or if any required endpoint block fails (rolling back all partial steps). The relay forwards only to a port where every listener belongs to the owner, rechecked on every connection. It answers `{"ok":true,"compartment":7,"sessionId":3}`: `sessionId` is the Windows session the helper recorded for the account and mapped to the compartment. With `"endWithOwner": true`, the launch ends with the process that sent the request (see [Ending with the launcher](#ending-with-the-launcher)).
- **`detach` and `sweep`:** Act only on sessions the helper itself recorded for the owner, never touching another app's network namespaces. A record stays until both its endpoint deny entries and its HNS namespace are removed.
- **`join` and `drop`:** Manage only `chopin-HEX8-HEX16` local groups scoped to the requesting Chopin instance (`HEX8` is the 8-character app ID suffix and `HEX16` is the 16-character Planner ID).
- **`pool`:** Sets combined memory (`memoryMib`) and optional CPU (`cpus`) limits for all launches belonging to an `appId` and reports current committed memory and launch count. With `"sharedBudget": true`, the launches share the pool as one budget (see [Shared runner budget](#shared-runner-budget)). The answer includes `"sharedBudget": true` once the helper has held every job to that pool, and while every live launch of the pool is held by a job and attached with its `kind`. An older helper that doesn't know the field refuses the request as `malformed`.
- **`probe`:** Creates and deletes one test HNS network compartment to confirm Windows can isolate launches before the connector takes work.
- **`status`:** Reports helper version, active record count, pending group removals (`leaving`), and any launches marked as ended (`ended`), each with its `reason`. A build the helper ended because its pool's memory was full also has `"code": "out-of-memory"`.

### Shared runner budget

On a pool runner, a document's Planner and its builds share the runner's memory and CPU. Each launch's `attach` gives its share (`memoryMib`, `cpus`) and its `kind`, `planner` or `build`; a launch of no kind is held as a build but never ended. Each launch runs in a Windows session of its own, and a job holds one session only, so no single job can hold the pool. Instead, the helper sets every job's limits from one reading of what each commits, every second and whenever Windows reports a job's memory on the helper's completion port:

- **Builds:** Together they may commit what the Planner's use, a margin above it (a sixteenth of the pool, at most 512 MiB), and the Planner's floor (a quarter of the pool, at most 4 GiB) leave, shared out as in any pool. Windows reports a build 1 MiB before its limit.
- **Planner:** It may commit what the builds' limits leave of the pool: while the builds fit, at least its use plus the margin, or its floor. Where two Planners run, as while one ends and the next starts, they share it evenly. Windows reports a Planner half a margin before its limit. The helper then gives it the memory the builds' limits hold but the builds don't use, or ends builds that use it. The jobs' limits together never pass the pool while what the launches commit doesn't, with one exception: each ended build's job is held to 1 MiB at least, so where the launches commit all of the pool, the limits can pass it by 1 MiB per ended build until the connector detaches them. Where Windows won't say what a job commits, a pass moves no limit and ends no build but one whose limit stopped an allocation, and a launch joining waits up to 5 seconds for a whole reading, or is refused with `job-failed` (try again).
- **Ending builds:** When a build reaches its limit with no room left to grow, or its limit stops an allocation, the helper ends that build. While a Planner runs and its builds hold more than it leaves them, as when the Planner grows into its margin or a smaller pool leaves the builds holding its floor, the helper ends builds largest first until they fit. Each build's record says why (`Stopped for memory: …`, code `out-of-memory`) before its job is terminated, and `status` lists it. The pass then waits up to a second for Windows to take the ended builds' memory back, and gives it to the Planner. A Planner's `attach` is never made with less than its floor while builds ended for memory still hold it: it waits up to 5 seconds for their memory, then is refused with `job-failed` (try again). The helper never ends a Planner.
- **CPU:** Jobs share the CPU by weight (Planner 9, builds 5) with no cap, unless the pool has fewer processors than the machine. In that case each job keeps a hard cap, as in any pool.

A Planner that grows by more than half the margin (at most 256 MiB) before the helper acts on Windows' report can have an allocation refused. The helper acts within milliseconds, unless another request holds its state lock; the pass each second is the backstop.

### Install behavior

The helper is installed once when a pool VM image is built and stays with the VM; it has no uninstall command. Running `chopin-session-helper install OWNER_SID` (where `OWNER_SID` is the pool user's Windows SID) enforces these checks:

- Refuses to install if the binary or any ancestor directory up to the volume root is writable by non-administrators (expects an administrator-only path such as `C:\Program Files\Chopin`).
- Protects the service object with a DACL granting control and stop rights (including user-defined controls) only to `SYSTEM` and `Administrators`, while allowing unprivileged users to read status and configuration.
- Configures Service Control Manager (SCM) restart recovery for crashes and non-zero exits, and updates and restarts any existing install.

### Ending with the launcher

A launcher that attaches with `"endWithOwner": true` gets a launch that can't outlive it. The helper watches the process that sent the request, the pipe's client, never a process a request names. The answer then includes `"endWithOwner": true`.

- **When that process exits:** The helper stops the launch's relay at once. It records that the account ended with its owner. It then ends every process of the account, wherever it runs, until a whole list of the machine's processes holds none of them, and only then detaches the session, which lifts its isolation. An account that still runs something stays isolated, and the helper keeps trying, one pass after another, until it can detach the session.
- **No attach again this boot:** Once its launch ended with its owner, the account's `attach` is refused with `owner-ended` until Windows restarts. A repeated `attach` of a launch that ends with its owner answers the same attachment only to that same process, while the helper watches it. Otherwise, and while the launch is on its way to its end, it's refused with `attached`.
- **`detach` and `sweep`:** End such a launch the same way, without the `owner-ended` mark. While its account still runs something, `detach` answers `detach-pending`, and the helper keeps ending the launch until it can detach it.
- **When the helper starts again:** It no longer knows the process, so it ends every launch attached with `endWithOwner` as if that process had exited.
- **When it can't:** The launcher asks `status` once at its start: `"endWithOwner": true` says the helper watches processes. An `attach` with `endWithOwner` is refused with `owner-watch-down` while it doesn't, and with `owner-gone` if the process has already exited. Every `attach` is refused with `state-unreadable` while the helper can't read which accounts ended with their owner.

## Threats it defends against

The helper is designed to contain these failure and attack scenarios:

- **An agent inside a session:** Can't open the pipe (blocked by its DACL), reach the host network compartment (no route), bypass the relay (which adds the launch secret itself), or stop or control the service (protected service DACL). Opening many idle connections hits per-launch and global caps and idle timeouts without spawning per-connection threads or exhausting handles.
- **Another local user:** Can't open the pipe, replace the binary (administrator-only install path), or hijack the proxy port (even with `SO_REUSEADDR`), because every listener on the proxy port is verified to belong to the owner on each connection. They also can't squat on the pipe name: the helper reports `SERVICE_RUNNING` only after creating the first pipe instance exclusively (`FILE_FLAG_FIRST_PIPE_INSTANCE`) and creates the next instance before closing an old one. While the service is stopped, the connector verifies that any pipe server runs as `LocalSystem` from the installed helper binary before sending requests.
- **Stuck group removals:** If Windows refuses to remove a member from a Planner's local group, the helper keeps that member marked as leaving, retries on every `detach`, startup, and `sweep`, and reports it in `status` until removed.
- **Reused account names:** Windows might assign a deleted account's name to a new account. The helper matches group members and detaches by SID, so a new account joins as itself, detaching an older record never removes the new account, and the stale SID cleans up on the next join or sweep.
- **Orphaned launches after connector exit:** A launch that outlives its connector keeps a relay only until `sweep`, and a later connector's proxy rejects its secret anyway.
- **Helper crashes:** If the helper crashes, running sessions keep their isolated compartment without a relay, blocking all egress. On restart, the helper restores relays only for sessions that finished attaching, are still live, and still have their relay secret. A live session without its secret, or whose secret the helper can't read, gets no relay and keeps its isolation: the helper marks it ended, for the connector to stop it, and detaches it once its session is gone. Its record stays in force meanwhile: its account's endpoints stay denied, the helper holds its job again, and it holds its session against another attach. A launch the helper ended over its secret never gets a relay or an attach again, even if its secret reads again later. If the helper can't write such an end to its state, it doesn't start: it stops, those sessions isolated with no relay, and the service manager starts it again. The helper detaches every other record and reapplies endpoint deny entries. Because `detach` persists its deleting state before resetting a session's compartment, a crash never leaves an unmapped session treated as live.
- **Restarting Windows services:** A service that starts or restarts recreates its ALPC ports without deny entries. The helper watches the DNS Client (1 ms timer on restart, keeping the old process handle open to prevent PID reuse, falling back to SCM notifications if a restart takes over 1 minute), WinHTTP's demand-start auto-proxy service (`WinHttpAutoProxySvc`), and the print spooler through SCM notifications. When any starts or restarts, the helper reapplies its deny entries under the state lock, checks every live launch's processes for an ALPC port connected to the new service process, and marks any affected launch as ended without resurrecting detached records. `status` reports the reason and the connector stops the launch. All endpoints are rechecked every second, and new interactive-session processes are checked within 250 ms for newly created UI ports.

## The checkout projection

This crate also builds `chopin-checkout-projection`, a non-service helper that never runs as `SYSTEM`. The connector starts one instance as the signed-in user for each launch that needs read-only access to the user's checkout (such as a Planner). Using Windows' Projected File System (`Client-ProjFS`, enabled by `chopin windows setup`), it projects the checkout into a pre-created folder inside the launch's sealed directory, matching Linux's read-only checkout share:

- **Live updates:** Edits, new or deleted files, atomic rename-over saves, file-to-directory or directory-to-file replacements, and folder renames or removals appear on the launch's next read, even when size and last-write time stay unchanged. Updates blocked by an open handle (`ERROR_SHARING_VIOLATION`) queue and retry until they succeed.
- **Strictly read-only:** The connector seals the root folder read-only for the agent, the provider refuses to create a missing root folder, and its ProjFS notification callback vetoes in-place edits, deletes, renames, and hardlinks. Permissions on the real checkout never change.
- **Safe symlink resolution:** Symlinks pointing outside the checkout are hidden. Every read answers from the exact file handle opened and checked, preventing symlink-swap escapes. Symlinks pointing inside the checkout follow their target's changes and prune their alias if removed or retargeted.
- **Streaming and resilience:** Large files stream in 1 MiB sector-aligned chunks, and read errors fail cleanly rather than returning truncated data. If Windows drops change notifications (`ERROR_NOTIFY_ENUM_DIR` or zero-byte overflow), the watcher stays running and rechecks every projected path.
- **Clean lifecycle:** Signals readiness only after the directory watcher is armed, drains `stdin` in a fixed buffer, and joins the watcher cleanly before stopping virtualization when `stdin` closes.

## Build and test

Build and test this crate on Windows with the repository's pinned Rust toolchain.

### Before you begin

You need the following:

- Windows 11 with the pinned Rust toolchain installed.
- Administrator rights if you plan to run the ProjFS integration tests (`tests/projection.rs`).

### Run tests and release builds

1. Optional: To run the projection tests (`tests/projection.rs`), enable `Client-ProjFS` from an elevated PowerShell prompt:

   ```powershell
   Enable-WindowsOptionalFeature -Online -FeatureName Client-ProjFS -NoRestart
   ```

2. From `apps/session-helper`, run the test suite and build release binaries:

   ```powershell
   cargo test
   cargo build --release
   ```

   Both binaries (`chopin-session-helper.exe` and `chopin-checkout-projection.exe`) appear under `target\release\`.

CI builds and tests this crate on Windows with the pinned Rust toolchain and checks dependencies with `cargo deny`. Both binaries statically link the C runtime for x64 and ARM64 (`.cargo/config.toml`), so they run on fresh Windows 11 installations without the Visual C++ Redistributable.
