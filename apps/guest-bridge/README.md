# Chopin guest bridge

This reference documents `chopin-guest-bridge`, a small Rust Windows service in `apps/guest-bridge`. It is for contributors working on the host side of a Planner's Windows virtual machine or its guest image, and for security reviewers auditing what runs inside those guests. For guest image creation, see [Build a Windows guest image](../../docs/sessions/guest-image-windows.md); for protocol messages crossing the bridge, see [Guest protocol](../../docs/sessions/guest-protocol.md).

While a Linux guest launcher listens directly on vsock port `1002`, a Windows guest launcher runs as the unprivileged pool user that can't access vsock (the guest image locks the vsock device to `SYSTEM` and this service). `ChopinGuestBridge` listens on vsock port `1002` and relays each host connection byte for byte over a named pipe restricted to the launcher. It neither inspects nor logs relayed bytes.

## What it does

- **Runs under a dedicated service SID:** `ChopinGuestBridge` runs as `LocalService` with an unrestricted service SID, `NT SERVICE\ChopinGuestBridge` (`S-1-5-80-2474300742-88980291-1742570303-4175324640-1920377932`). The guest image grants only `SYSTEM` (full access) and this service SID (read/write only, so it can open sockets without modifying permissions) access to the VirtIO socket device.
- **Refuses an open vsock device:** At startup, the service reads the device handle's owner and DACL and refuses to start unless the owner is `SYSTEM` or `Administrators` and its protected DACL grants exactly `SYSTEM` full access and its service SID read/write (matching `vsock-lock.ps1`), logging any discrepancy.
- **Accepts only the host:** Listens on vsock port `1002` and closes any connection not originating from host CID `2`.
- **Pre-allocates and retains all pipe instances:** Before reporting started, the service creates all four instances of `\\.\pipe\chopin-guest-launcher` (the first with `FILE_FLAG_FIRST_PIPE_INSTANCE`, rejecting remote clients) owned by its service SID, with a DACL granting full control to that SID and read/write only to `SYSTEM` and the launcher account (no instance creation). It keeps all four instances alive until service stop so another account can never claim the pipe name; the launcher verifies that the service manager runs `ChopinGuestBridge` as `LocalService` from its installed path, that the pipe server is that service process, and that the pipe owner is its service SID before sending bytes.
- **Validates each launcher lane:** Idle launcher connections ("lanes") must send `chopin-lane 1` within 5 seconds. The bridge inspects client identity at identification level and closes any lane whose user isn't the launcher account, whose session doesn't match the configured logon (`session 0` for `S4U`; non-zero for `Interactive`), or whose system process-table executable path isn't the installed launcher.
- **Pairs host connections one-to-one with lanes:** Each host connection claims one verified idle lane within 5 seconds (queuing behind earlier host arrivals) or closes so the host reconnects. Lanes are single-use and dropped immediately if they close or send bytes while idle, revoking their offer first so waiting host connections advance to the next idle lane.
- **Tears down both directions cleanly:**
  - Ending either side or stopping the service wakes every pending wait in both directions.
  - Host sockets run non-blocking (read before waiting at most 100 ms per poll). Because `viosock` returns `STATUS_BUFFER_TOO_SMALL` instead of `WSAEWOULDBLOCK` while `select` still reports writable, the bridge retries stalled writes after a brief abortable wait up to 100 ms.
  - A pipe write or host send stalled for 60 seconds, or a launcher closing while the host lags, terminates the pair. Closing a stalled host socket waits up to 8 seconds for `viosock` drain (and service stop waits for that); the launcher protocol tracks byte offsets so the host resumes cleanly on reconnect.
- **Avoids runtime allocations and `viosock` bugchecks:** All pipe instances and wait events are pre-allocated at startup. Because passing an exception set to `select` on `viosock` (virtio-win 0.1.302) bugchecks Windows — and `select` can miss host closes — the bridge reads before polling and passes only read/write sets (never `WSAPoll` or third-party socket pollers).

## Settings

Guest setup writes the following values under `HKLM\SYSTEM\CurrentControlSet\Services\ChopinGuestBridge\Parameters` (administrator-writable only):

| Value      | Type     | Meaning                                                                                             |
| ---------- | -------- | --------------------------------------------------------------------------------------------------- |
| `Owner`    | `REG_SZ` | The SID of the local launcher account.                                                              |
| `Launcher` | `REG_SZ` | Path to the launcher executable, such as `C:\Program Files\Chopin\guest\chopin-guest-launcher.exe`. |
| `Logon`    | `REG_SZ` | How the launcher account signs in: `S4U` or `Interactive`.                                          |

Logs go to `C:\ProgramData\chopin-guest\bridge\bridge.log` (capped under 1 MiB; grant the service SID modify rights on that folder). Refused lanes log on first occurrence, then at most once per minute with a count so abusive clients can't fill the log.

## Exit and failure

Running outside the Service Control Manager prints an error to stderr and exits `1`. Passing any argument exits `2`. Startup refusals as a service (open vsock device, missing setting, squatted pipe) log the reason and exit `1`, letting SCM recovery retry.

## Build and test it

From `apps/guest-bridge`, on Windows with the Rust toolchain named by `rust-version` in `Cargo.toml`, run:

```powershell
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --locked --release
```

Unit tests cover device owner/DACL checks, launcher device-path matching, lane handshakes, lane offer/takeback races, and host wait timeouts, so they also run on Linux and macOS. The service itself runs on Windows only.
