# Chopin session helper

`chopin-session-helper` is a small Windows service that `chopin windows setup` installs once with administrator approval. On Windows, Chopin runs every Planner and build in its own **Windows isolation session** (a temporary agent account with its own desktop). Everything else Chopin does on Windows runs unelevated as the signed-in owner; this service handles the per-session isolation tasks that require administrator rights:

- **Network compartment:** Creates a Host Networking Service (**HNS**) host namespace and makes its **network compartment** (isolated Windows network stack) the session's default. Every process in the session gets its own `127.0.0.1` and no network adapter.
- **Authenticated proxy relay:** Listens on the session's `127.0.0.1` at the port of the owner's allow-list proxy and forwards connections to the proxy in the host's compartment. Each launch runs in one non-blocking `WSAPoll` loop with per-relay and global concurrency caps, connect and idle timeouts, and a per-launch secret header so the proxy serves only live launches.
- **Service and desktop blocks:** Inserts a deny **ACE** (Access Control Entry) at the front of the **DACL** (permission list) for the agent account on named **ALPC** (local Windows IPC) ports of services that could bypass its network compartment—the DNS Client, WinHTTP's auto-proxy service, and the print spooler—and on every other interactive session's UI ports (text input, desktop composition, and shell). The helper removes these deny entries on detach.
- **Resource job objects:** Creates a `SYSTEM`-owned Windows job object per launch capping memory, CPU share, and process count (default 1,024; `chopin-session-helper launch` joins before starting programs, and a 250 ms sweep catches other processes), and scales active jobs together every second to enforce machine-wide pool limits.
- **Planner local groups and cleanup:** Manages `chopin-*` SAM local groups (`join` and `drop`) so a Planner's persistent folder stays accessible across launches, and `sweep`s orphaned sessions, networks, jobs, and groups left by dead connectors.

## Pipe interface and commands

The helper accepts requests only over one local named pipe: `\\.\pipe\chopin-session-helper`.

- **Access control:** The pipe is owned by `SYSTEM` (`O:SY`) and allows only `SYSTEM` and the single owner recorded at install, from the local machine only. The helper checks the caller's identity from the pipe client's token, never from request fields, and refuses any agent account even if it could open the pipe.
- **Bounded I/O:** Pipe I/O uses overlapped operations with per-request timeouts and a stop event so a stalled client cannot block the service or delay shutdown.
- **Limited scope:** The helper supports six requests: `attach`, `detach`, `join` and `drop` (for a Planner's local group), `sweep`, and `status`. It runs no child programs and accepts no file paths. It stores state under `HKLM\SOFTWARE\Chopin\SessionHelper` (readable only by `SYSTEM` and Administrators) and touches only HNS host namespaces, session compartment mappings, ALPC port DACLs, and the `chopin-*` local groups it creates.

### Request rules

- **`attach`:** Acts only on an agent account that Windows recorded for the installed owner under a Chopin app (`RegistrationId` and `SID` in `HKLM\SYSTEM\CurrentControlSet\Services\IsolationSession\Data2\Users`), signed in to exactly one session matching the token **SID** (Security Identifier). It refuses if the account's SID is missing, if a prior record is still deleting, or if any required endpoint block fails (rolling back all partial steps). The relay forwards only to a port where every listener belongs to the owner, rechecked on every connection.
- **`detach` and `sweep`:** Act only on sessions the helper itself recorded for the owner, never touching another application's network namespaces. A record is kept until both its endpoint deny entries and its HNS namespace are cleanly removed.

### Install and uninstall

- **`install <owner SID>`:**
  - Refuses to install if the binary or any ancestor directory up to the volume root is writable by non-administrators (expects an admin-only path such as `C:\Program Files\Chopin`).
  - Protects the service object with a DACL granting control and stop rights (including user-defined control `128`) only to `SYSTEM` and Administrators, while allowing unprivileged users to read status and config.
  - Configures Service Control Manager (**SCM**) restart recovery for crashes and non-zero exits, and updates and restarts any existing install.
- **`uninstall`:**
  - Sends admin-only control `128` (stop-if-idle). Under the helper's state lock, if any launch session is still signed in, the service refuses without stopping. If idle, it blocks new `attach` and `join` requests, joins watcher threads, and exits cleanly (`SERVICE_STOPPED`).
  - Enables `SeDebugPrivilege`, undoes all remaining recorded sessions, endpoint deny entries, and HNS namespaces within a bounded timeout, deletes all recorded `chopin-*` local groups, and deletes the service and registry state only after every cleanup succeeds. If any cleanup times out, it restarts the service so a retry can finish it.

## Threats it defends against

- **An agent inside a session** cannot open the pipe (blocked by its DACL), reach the host network compartment (no route), bypass the relay (which adds the launch secret itself), or stop/control the service (protected service DACL). Opening many idle connections hits per-launch and global caps and idle timeouts without spawning per-connection threads or exhausting handles.
- **Another local user** cannot open the pipe, replace the binary (admin-only install path), or hijack the proxy port (even with `SO_REUSEADDR`), because every listener on the proxy port is verified to belong to the owner on each connection. They also cannot squat on the pipe name: the helper reports `SERVICE_RUNNING` only after creating the first pipe instance exclusively (`FILE_FLAG_FIRST_PIPE_INSTANCE`) and always creates the next instance before closing an old one. While the service is stopped, the connector verifies that any pipe server runs as `LocalSystem` from the installed helper binary before sending anything.
- **Stuck group removals:** If Windows refuses to remove a member from a Planner's local group, the helper keeps that member marked as leaving, retries on every `detach`, startup, and `sweep`, and reports it in `status` until removed.
- **Reused account names:** Windows may assign a deleted account's name to a new account. The helper matches group members and detaches by SID, so a new account joins as itself, detaching an older record never removes the new account, and the stale SID is cleaned up on the next join or sweep.
- **Orphaned launches after connector exit:** A launch that outlives its connector keeps a relay only until `sweep`, and a later connector's proxy rejects its secret anyway.
- **Helper crashes:** If the helper crashes, running sessions keep their isolated compartment without a relay (blocking all egress). On restart, the helper restores relays only for sessions that finished attaching and are still live, detaches any incomplete or mid-detach records, and reapplies endpoint deny entries. Because `detach` persists its deleting state before resetting a session's compartment, a crash never leaves an unmapped session treated as live.
- **Restarting Windows services:** A service that starts or restarts recreates its ALPC ports without deny entries. The helper watches the DNS Client (1 ms timer on restart, keeping the old process handle open to prevent PID reuse, falling back to SCM notifications if a restart takes over a minute), WinHTTP's demand-start auto-proxy service (`WinHttpAutoProxySvc`), and the print spooler via SCM notifications. When any starts or restarts, the helper reapplies its deny entries under the state lock, checks every live launch's processes for an ALPC port connected to the new service process, and marks any affected launch as ended (without resurrecting detached records); `status` reports the reason and the connector terminates the launch. All endpoints are rechecked every second, and new interactive-session processes are checked within 250 ms for newly created UI ports.

## The checkout projection

This crate also builds `chopin-checkout-projection`, a non-service helper that never runs as `SYSTEM`. The connector starts one instance as the signed-in user for each launch that needs read-only access to the user's checkout (such as a Planner). Using Windows's **Projected File System** (`Client-ProjFS`, enabled by `chopin windows setup`), it projects the checkout into a pre-created folder inside the launch's sealed directory, matching Linux's read-only checkout share:

- **Live updates:** Edits, new or deleted files, atomic rename-over saves, file-to-directory or directory-to-file replacements, and folder renames or removals appear on the launch's next read—even when size and last-write time stay unchanged. Updates blocked by an open handle (`ERROR_SHARING_VIOLATION`) queue and retry until they succeed.
- **Strictly read-only:** The connector seals the root folder read-only for the agent, the provider refuses to create a missing root folder, and its ProjFS notification callback vetoes in-place edits, deletes, renames, and hardlinks. Permissions on the real checkout never change.
- **Safe symlink resolution:** Symlinks pointing outside the checkout are hidden. Every read answers from the exact file handle opened and checked, preventing symlink-swap escapes. Symlinks pointing inside the checkout follow their target's changes and prune their alias if removed or retargeted.
- **Streaming and resilience:** Large files stream in 1 MiB sector-aligned chunks, and read errors fail cleanly rather than returning truncated data. If Windows drops change notifications (`ERROR_NOTIFY_ENUM_DIR` or zero-byte overflow), the watcher stays running and rechecks every projected path.
- **Clean lifecycle:** Signals readiness only after the directory watcher is armed, drains `stdin` in a fixed buffer, and joins the watcher cleanly before stopping virtualization when `stdin` closes.

## Building and testing

```powershell
cargo test
cargo build --release
```

The projection tests (`tests/projection.rs`) project real folders, so enable `Client-ProjFS` as an administrator before running them:

```powershell
Enable-WindowsOptionalFeature -Online -FeatureName Client-ProjFS -NoRestart
```

CI builds and tests this crate on Windows with the pinned Rust toolchain and checks dependencies with `cargo deny`. Both binaries statically link the C runtime for x64 and ARM64 (`.cargo/config.toml`), so they run on fresh Windows 11 installations without the Visual C++ Redistributable.
