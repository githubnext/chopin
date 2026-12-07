# Chopin standby purge

This reference documents `chopin-standby-purge`, a small Rust Windows program in `apps/standby-purge`. It is for contributors who run Windows guests on a pool VM and save their memory, and for reviewers of what runs in those guests. For how a Windows guest image is made, see [Build a Windows guest image](../../docs/sessions/guest-image-windows.md).

Windows keeps the file pages it has read on its standby list, so a guest that has been busy holds gigabytes of cache that a memory save would write out. Just before the host saves a Windows guest's memory, it runs `chopin-standby-purge` in the guest through the guest agent, as `SYSTEM`. The program moves the standby list's pages to the free list, where Windows zeroes them, so the saved memory leaves them out. The guest reads its files from disk again when it needs them.

## What it does

- **Checks the lists.** It turns on `SeProfileSingleProcessPrivilege`, which `SYSTEM` holds, and reads the memory lists (`NtQuerySystemInformation`, `SystemMemoryListInformation`).
- **Skips a small cache.** While the standby list holds less than 1.5 GiB, it does nothing.
- **Purges.** Otherwise it purges the standby list (`NtSetSystemInformation`, `MemoryPurgeStandbyList`). It then reads the free and zeroed memory every 100 ms until two readings in a row show no rise, for at most 5 seconds.
- **Reports.** It prints one JSON line on standard output, for example:

  ```json
  {
  	"purged": true,
  	"standbyBefore": 4653895680,
  	"standbyAfter": 0,
  	"freeZeroBefore": 2713665536,
  	"freeZeroAfter": 7383109632,
  	"ms": 839
  }
  ```

  The sizes are bytes, and `ms` is how long it took. When something went wrong, the line also has `"error"`, which says what.

It takes no arguments, reads and writes no files, and opens no network connection.

## Exit codes

| Code | Meaning                                                                                                                                      |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | It purged the standby list, or the list was too small to need it.                                                                            |
| `1`  | Windows refused the purge. The line's `"error"` has Windows' status.                                                                         |
| `2`  | It couldn't run: Windows didn't grant `SeProfileSingleProcessPrivilege` (run it as `SYSTEM`), or didn't say how much memory is on its lists. |

The host logs the line and the exit code and saves the guest's memory whatever the code is, so a purge never stops a save.

## Where it comes from

Each chopin CLI release builds it on Windows with the pinned Rust toolchain, with the C runtime linked in, so it runs on a Windows that has no Visual C++ runtime. The release publishes it as `chopin-standby-purge-windows-x64.exe`, with its SHA-256 in `checksums.txt` and a build provenance attestation, as for the `chopin` binaries. `chopin windows setup` never installs it: it reaches a guest on the guest's read-only tools disk.

## Build and test it

From `apps/standby-purge`, on Windows with the Rust toolchain that `rust-version` in `Cargo.toml` names:

```powershell
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --locked --release
```

The tests cover when a purge is needed, when the freed memory has settled, and the JSON line, so they also run on Linux and macOS. The program itself runs on Windows only.
