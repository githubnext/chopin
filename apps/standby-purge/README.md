# Chopin standby purge

This reference documents `chopin-standby-purge`, a small Rust Windows program in `apps/standby-purge`. It is for contributors who run Windows guests on a pool VM and save their memory, and for reviewers of what runs in those guests. For how a Windows guest image is made, see [Build a Windows guest image](../../docs/sessions/guest-image-windows.md).

Windows keeps the file pages it has read on its standby list, so a guest that has been busy holds gigabytes of cache in its memory. `chopin-standby-purge` is meant to run in the guest as `SYSTEM` just before a host saves the guest's memory. It asks Windows to move the standby list's pages to the free list, so the memory being saved holds that much less cache. The guest reads its files from disk again when it needs them.

Nothing in this repository runs it. The host that saves a guest's memory has to put it in the guest and run it there, for example through the guest agent.

## What it does

- **Checks the lists.** It turns on `SeProfileSingleProcessPrivilege`, which `SYSTEM` holds, and reads the memory lists (`NtQuerySystemInformation`, `SystemMemoryListInformation`).
- **Skips a small cache.** While the standby list holds less than 1.5 GiB, it does nothing.
- **Purges.** Otherwise it purges the standby list (`NtSetSystemInformation`, `MemoryPurgeStandbyList`). It then waits 100 ms and reads the lists repeatedly until two readings in a row show no rise in free and zeroed memory. It starts no new round of waiting and reading after 5 seconds pass since startup, so the last reading can end slightly later. That budget bounds polling only: the purge call itself has no time limit, so give the program a deadline of your own.
- **Reports.** Run with no arguments, it prints one JSON line on standard output, for example:

  ```text
  {"purged":true,"standbyBefore":4653895680,"standbyAfter":0,"freeZeroBefore":2713665536,"freeZeroAfter":7383109632,"ms":839}
  ```

  The sizes are bytes: the standby list, and the free and zeroed lists together, before the purge and at the last reading. `ms` is how long it took. When something went wrong, the line also has `"error"`, which says what.

It takes no arguments and refuses any, reads and writes no files, and opens no network connection.

## Exit codes

The following table lists the exit codes returned by `chopin-standby-purge`:

| Code | Meaning                                                                                                                                                                          |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | It purged the standby list, or the list was too small to need it.                                                                                                                |
| `1`  | It failed: Windows refused the purge, didn't grant `SeProfileSingleProcessPrivilege` (run it as `SYSTEM`), or a reading of the lists failed. The line's `"error"` says which.    |
| `2`  | It was given an argument. It takes none, so it does nothing, prints no line, and says on standard error: `chopin-standby-purge takes no arguments: run it with none, as SYSTEM.` |

Whatever the code, log it with what the program printed, the JSON line or, on exit 2, its standard error, and save the guest's memory all the same, so a purge never stops a save.

## Where it comes from

Each chopin CLI release builds it on Windows with the pinned Rust toolchain, with the C runtime linked in, so it runs on a Windows that has no Visual C++ runtime. The release publishes it as `chopin-standby-purge-windows-x64.exe`, with its SHA-256 in `checksums.txt` and a build provenance attestation, as for the `chopin` binaries. `chopin windows setup` never installs it.

## Build and test it

From `apps/standby-purge`, on Windows with the Rust toolchain that `rust-version` in `Cargo.toml` names:

```powershell
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --locked --release
```

The tests cover when a purge is needed, when the freed memory has settled, the JSON line, and the program refusing an argument, so they also run on Linux and macOS. The program itself runs on Windows only.
