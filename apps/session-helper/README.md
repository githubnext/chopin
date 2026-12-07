# Chopin session helper

This reference documents `chopin-session-helper` and `chopin-checkout-projection`, the two Rust Windows binaries in `apps/session-helper`. It is for contributors maintaining Windows pool isolation and security reviewers auditing the privileged helper boundary. For full Windows pool VM setup, see [Windows pool sessions (MXC)](../../docs/sessions/windows.md).

`chopin-session-helper` is a small Windows service installed once with administrator approval by `chopin windows setup`. On Windows, Chopin runs every Planner, build, investigation, startup check, and tools build in its own **Windows isolation session** (a temporary agent account with its own desktop). Everything else Chopin does on Windows runs unelevated as the signed-in owner; this service handles the per-session isolation tasks that require administrator rights:

- **Network compartment:** Creates a Host Networking Service (HNS) host namespace and makes its **network compartment** (isolated Windows network stack) the session's default. Every process in the session receives its own `127.0.0.1` and no network adapter.
- **Authenticated proxy relay:** Listens on the session's `127.0.0.1` at the port of the owner's allow-list proxy and forwards connections to the proxy in the host's compartment. Each launch runs in one non-blocking `WSAPoll` loop with per-relay and global concurrency caps, connect and idle timeouts, and a per-launch secret header so the proxy serves only live launches. Clean closes send FIN on both sides; resets or I/O errors reset both sides so truncated traffic never looks complete.
- **Service and desktop blocks:** Inserts a deny Access Control Entry (ACE) at the front of the Discretionary Access Control List (DACL) for the agent account on named Advanced Local Procedure Call (ALPC) ports of services that could bypass its network compartment — DNS Client, WinHTTP auto-proxy, and print spooler — and on every other interactive session's UI ports (text input, desktop composition, and shell), removing them on detach.
- **Resource job objects:** Creates a `SYSTEM`-owned Windows job object per launch capping memory, CPU share, and process count (default `1,024`; `chopin-session-helper launch` joins before starting programs, and a 250 ms sweep catches other processes), and scales active jobs together every second to enforce machine-wide pool limits. On a pool runner sharing one budget, it stops the largest build when the Planner needs memory.
- **`agent-desktop` lock folders:** On `attach`, creates `C:\ProgramData\agent-desktop\SID` fresh for the verified account (owned by the account, protected DACL for `SYSTEM`, `Administrators`, and the account). It deletes the folder after the launch ends, sweeps orphaned folders every 10 seconds, refuses to create or use a symlinked/non-admin parent, and never follows symlinks while deleting.
- **Planner local groups and cleanup:** Manages `chopin-*` Security Account Manager (SAM) local groups (`join` and `drop`) so a Planner's persistent folder stays accessible across launches, and sweeps orphaned sessions, networks, jobs, and groups left by dead connectors.

## Pipe interface and commands

The helper accepts one-line JSON requests (at most 64 KiB, `REQUEST_LIMIT`) over one local named pipe: `\\.\pipe\chopin-session-helper`.

Every pipe request operates within these security boundaries:

- **Access control:** Owned by `SYSTEM` (`O:SY`), allowing only `SYSTEM` and the single owner recorded at install, locally only. Caller identity comes strictly from the pipe client token, refusing any agent account even if it could open the pipe.
- **Bounded I/O:** Uses overlapped operations with per-request timeouts and a stop event so stalled clients can't block the service or delay shutdown.
- **Limited scope:** Supports eight requests (`attach`, `detach`, `join`, `drop`, `sweep`, `status`, `pool`, `probe`), runs no child programs, accepts no file paths, and touches only HNS namespaces, compartment mappings, ALPC DACLs, job objects, its own `chopin-*` local groups, and `C:\ProgramData\agent-desktop` lock folders.
- **Volatile relay secrets:** Stores state under `HKLM\SOFTWARE\Chopin\SessionHelper` (`SYSTEM` and `Administrators` only), keeping each launch's relay secret in a volatile `ThisBoot` subkey so Windows never writes it to on-disk registry hives (cleared on full restart; hibernation, Fast Startup, and page files remain outside registry volatility). Legacy records storing secrets outside `ThisBoot` migrate before relaying (verifying removal of the old copy; failing closed and ending the launch if migration fails). Because Windows flushes registry hives lazily, a disk snapshot taken before or right after migration might still contain an unmigrated secret.

### Request rules

The following rules govern the eight pipe operations:

- **`attach`:** Acts only on an agent account Windows recorded for the installed owner under a Chopin app (`RegistrationId` and `SID` in `HKLM\SYSTEM\CurrentControlSet\Services\IsolationSession\Data2\Users`), signed in to one matching session. Refuses missing SIDs, deleting records, or failed endpoint blocks (rolling back partial steps). Forwards only to a port where every listener belongs to the owner (rechecked per connection). Returns `{"ok":true,"compartment":7,"sessionId":3}`; with `"endWithOwner": true`, binds launch lifetime to the calling process (see [End launches with the launcher](#ending-with-the-launcher)).
- **`detach` and `sweep`:** Act only on sessions the helper itself recorded for the owner, never touching another app's namespaces. Records persist until both endpoint deny ACEs and the HNS namespace are removed.
- **`join` and `drop`:** Manage only `chopin-HEX8-HEX16` local groups scoped to the requesting Chopin instance (`HEX8` is the 8-character app ID suffix and `HEX16` is the 16-character Planner ID).
- **`pool`:** Sets combined memory (`memoryMib`) and optional CPU (`cpus`) limits for all launches belonging to an `appId` and reports current committed memory and launch count. With `"sharedBudget": true`, launches share one pool budget (see [Shared runner budget](#shared-runner-budget)), echoed in the response after every live launch is held by a job with its `kind` (older helpers return `malformed`).
- **`probe`:** Creates and deletes one test HNS network compartment to confirm Windows isolation before the connector accepts work.
- **`status`:** Reports helper version, active record count, pending group removals (`leaving`), and ended launches (`ended`, with `reason` and `"code": "out-of-memory"` for memory stops).

### Shared runner budget

On a pool runner, a document's Planner and builds share memory and CPU. Each `attach` passes its share (`memoryMib`, `cpus`) and `kind` (`planner` or `build`; omitted `kind` is sized as a build without being ended). Because one Windows job holds one session, the helper recalculates every job's limit from one snapshot of committed memory every second and on Windows completion-port notifications:

- **Builds:** Share what remains after the Planner's reserve — the larger of the Planner's committed memory plus its headroom margin (`min(pool / 16, 512 MiB)`) or its floor (`min(pool / 4, 4 GiB)`). Windows notifies 1 MiB below a build's limit.
- **Planner:** Receives whatever the builds' limits leave (at least committed use plus margin, or its floor; split evenly if two Planners overlap). Windows notifies half a margin below its limit so the helper reclaims unused build limits or stops builds. Combined limits stay within the pool except for a 1 MiB floor per ended build awaiting detach. If Windows omits commit readings, limits hold steady (ending only allocation-stopped builds) and joining launches wait up to 5 seconds before returning `job-failed`.
- **Stopping builds for memory:** Builds hitting their limit with no headroom — or exceeding what a running Planner leaves — end largest first, recording `Stopped for memory: …` (`code: "out-of-memory"`) before terminating their job. The helper waits up to 1 second for Windows to reclaim memory for the Planner; a Planner `attach` waits up to 5 seconds for its floor (else `job-failed`). The helper never stops a Planner.
- **CPU:** Jobs share CPU by weight (Planner `9`, builds `5`) without a hard cap unless the pool has fewer processors than the host, in which case each job keeps a hard cap.

A Planner that grows by more than half its margin (at most 256 MiB) before the helper reacts can hit an allocation refusal. The helper reacts within milliseconds unless blocked by the state lock, with the 1-second sweep as backstop.

### Install behavior

The helper is installed once when a pool VM image is built and stays with the VM; it has no uninstall command. Running `chopin-session-helper install OWNER_SID` (where `OWNER_SID` is the pool user's Windows SID) enforces these checks:

- Refuses to install if the binary or any ancestor directory up to the volume root is writable by non-administrators (expects an administrator-only path such as `C:\Program Files\Chopin`).
- Protects the service object with a DACL granting control and stop rights (including user-defined controls) only to `SYSTEM` and `Administrators`, while allowing unprivileged users to read status and configuration.
- Configures Service Control Manager (SCM) restart recovery for crashes and non-zero exits, and updates and restarts any existing install.

<a id="ending-with-the-launcher"></a>

### End launches with the launcher

A launcher attaching with `"endWithOwner": true` ties the launch's lifetime to the pipe client process (never a PID named in a request), echoed in the reply:

- **On client exit:** Stops the relay immediately, records that the account ended with its owner, terminates every process of that account until a full process scan finds none, and only then detaches the session (retrying continuously while any process remains isolated).
- **No reuse until reboot:** After ending with its owner, further `attach` calls for that account return `owner-ended` until reboot. Repeat `attach` calls from the same live owner process return the existing attachment; other callers (or calls during shutdown) receive `attached`.
- **`detach`, `sweep`, and helper restarts:** `detach` and `sweep` use the same termination loop without setting `owner-ended` (`detach` returns `detach-pending` while processes remain). If the helper restarts, it stops every `endWithOwner` launch as if its owner exited.
- **Readiness checks:** Launchers query `status` at startup for `"endWithOwner": true`. `attach` with `endWithOwner` returns `owner-watch-down` if process watching isn't active and `owner-gone` if the caller already exited; any `attach` returns `state-unreadable` while ended-owner state can't be read.

## Threats it defends against

The helper is designed to contain these failure and attack scenarios:

- **An agent inside a session:** Can't open the pipe (blocked by its DACL), reach the host network compartment (no route), bypass the relay (which adds the launch secret itself), or stop or control the service (protected service DACL). Opening many idle connections hits per-launch and global caps and idle timeouts without spawning per-connection threads or exhausting handles.
- **Another local user:** Can't open the pipe, replace the binary (administrator-only install path), or hijack the proxy port (even with `SO_REUSEADDR`), because every listener on the proxy port is verified to belong to the owner on each connection. They also can't squat on the pipe name: the helper reports `SERVICE_RUNNING` only after creating the first pipe instance exclusively (`FILE_FLAG_FIRST_PIPE_INSTANCE`) and creates the next instance before closing an old one. While the service is stopped, the connector verifies that any pipe server runs as `LocalSystem` from the installed helper binary before sending requests.
- **Stuck group removals:** If Windows refuses to remove a member from a Planner's local group, the helper keeps that member marked as leaving, retries on every `detach`, startup, and `sweep`, and reports it in `status` until removed.
- **Reused account names:** Windows might assign a deleted account's name to a new account. The helper matches group members and detaches by SID, so a new account joins as itself, detaching an older record never removes the new account, and the stale SID cleans up on the next join or sweep.
- **Orphaned launches after connector exit:** A launch that outlives its connector keeps a relay only until `sweep`, and a later connector's proxy rejects its secret anyway.
- **Helper crashes:** Running sessions keep their isolated compartment without a relay, blocking all egress. On restart, the helper restores relays only for live attached sessions whose relay secret is readable. Live sessions missing or unreadable secrets get no relay, stay isolated under their deny ACEs and job object, are marked permanently ended (refusing future relays/attaches), and detach after the session exits. If the helper can't persist that ended state, it exits without starting so SCM retries while sessions remain isolated; otherwise it detaches every other stale record and reapplies endpoint deny entries. Because `detach` persists its deleting state before resetting compartments, crashes never treat unmapped sessions as live.
- **Restarting Windows services:** Restarted services recreate ALPC ports without deny ACEs. The helper watches DNS Client (1 ms restart timer holding the old process handle against PID reuse, falling back to SCM after 1 minute), WinHTTP (`WinHttpAutoProxySvc`), and print spooler through SCM notifications. On restart, it reapplies deny ACEs under the state lock, inspects live launch processes for connections to the new service, and marks affected launches ended (`status` reports the reason so the connector stops them). All endpoints recheck every second, and new interactive UI ports check within 250 ms.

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
