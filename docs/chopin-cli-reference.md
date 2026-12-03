# chopin CLI reference

Reference for the `chopin` CLI's server URL rules, local files, versioned installs, background services, and `chopin status --json` output. For setup and everyday use, see [Use your own machine with Chopin](chopin-cli.md).

## Which server chopin uses

Set `CHOPIN_URL` once when you run `chopin connect`. Once it connects, `chopin` saves that server URL in `config.json`, and other commands reuse it automatically. `chopin service install` copies that saved URL into the background service settings.

| Command                                                          | Server URL used                                                                                     |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `chopin connect`                                                 | `CHOPIN_URL`, otherwise the saved server, otherwise `https://chopin.githubnext.com`. Saves the URL. |
| `chopin pair`, `chopin unpair`, `chopin status`, `chopin update` | Same lookup order, without modifying `config.json`.                                                 |
| `chopin service install`                                         | The saved server. Fails if `CHOPIN_URL` points to a different server.                               |
| Background service                                               | The server URL copied when `chopin service install` ran.                                            |

`CHOPIN_URL` must be a server origin without a path, such as `https://your-chopin-instance.example`. Plain `http://` is allowed only for local addresses (`localhost`, `127.0.0.1`, and `[::1]`).

To switch to a different Chopin server, run `chopin connect` again with the new `CHOPIN_URL`. If you run the background service, run `chopin service install` again after it connects.

## Where chopin keeps its files

By default, `chopin` stores its state in `~/.local/state/chopin/connector`, or `$XDG_STATE_HOME/chopin/connector` when `$XDG_STATE_HOME` is set. You can choose another folder with `--base-dir`, `CHOPIN_HOME`, or `CHOPIN_CONNECTOR_STATE_DIR`.

| File or folder    | What it holds                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `machine.json`    | The machine token for each paired server. Readable only by your user (`0600`). Never printed.                                                                                                                                                                                                                                                                                                                                                            |
| `config.json`     | Settings from the last `chopin connect` and the service's own copy of them. Readable only by your user (`0600`). Contains your `--env` values, so do not put secrets in `--env`.                                                                                                                                                                                                                                                                         |
| `*.failures.json` | The latest startup failure for the active connector's coding agent and Planners, read by `chopin status`.                                                                                                                                                                                                                                                                                                                                                |
| `*.chosen.json`   | Documents whose Planners this machine is running because someone picked this machine in Chopin, read by `chopin status`.                                                                                                                                                                                                                                                                                                                                 |
| `*.github.json`   | Repositories where Chopin's GitHub App cannot push, read by `chopin status`.                                                                                                                                                                                                                                                                                                                                                                             |
| `chopin.log`      | Log output from the background service.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `*.lock`          | Lock file for the active connector in this folder. One connection handles every repository.                                                                                                                                                                                                                                                                                                                                                              |
| `runs/`           | Per-job logs, agent state, and short-lived tokens while a build or investigation runs. See [Where things live](chopin-cli.md#where-things-live-on-this-machine).                                                                                                                                                                                                                                                                                         |
| `planners/`       | Persistent disk for each document's Planner, holding its repository clone, tokens, and agent state.                                                                                                                                                                                                                                                                                                                                                      |
| `images/`         | Built microVM root images for each agent recipe, built once and reused. See [Sandbox](chopin-cli.md#sandbox).                                                                                                                                                                                                                                                                                                                                            |
| `nvx/`            | The pinned NVX microVM runtime, the MCP bridge script used inside guests, records of running microVMs, and the empty folder used for startup checks.                                                                                                                                                                                                                                                                                                     |
| `git/`            | Temporary copy of your Git settings used by `chopin`'s own Git commands. Removed on exit or on the next `chopin connect`. Readable only by your user.                                                                                                                                                                                                                                                                                                    |
| `repos/`          | On-demand clones for repositories without a local `--checkout`, stored as `repos/<owner>/<repo>`.                                                                                                                                                                                                                                                                                                                                                        |
| `guests/`         | A folder of its own (`0700`) for each teammate's Planner, build or investigation running here: its clone, tokens and agent state, removed when it ends; and `guests/planners/<document>.disk`, a teammate's Planner's disk while it runs here. Everything in `guests/` left by a `chopin` that stopped abruptly is removed when `chopin connect` starts. See [Share a machine with teammates](chopin-cli.md#what-a-teammates-work-gets-on-your-machine). |
| `agent-store/`    | Database login for this machine's agent sessions when your Chopin server provides one (`settings.json`, `password` at mode `0600`, and the storage adapter). See [Agent sessions in Chopin's database](chopin-cli.md#agent-sessions-in-chopins-database).                                                                                                                                                                                                |

On the server side, Chopin stores only a cryptographic hash of the machine token, plus the machine's GitHub authorization encrypted like a browser login.

## Install a particular version

Pass a version number to the installer, or set `CHOPIN_VERSION`:

```sh
curl -fsSL https://github.com/githubnext/chopin/releases/latest/download/install.sh | sh -s -- 0.2.0
```

Before installing, the script verifies the download against the release's `checksums.txt`. If the [GitHub CLI](https://cli.github.com) (`gh`) is installed, it also runs `gh attestation verify` to confirm the binary came from Chopin's release workflow. Set `CHOPIN_VERIFY_ATTESTATION=0` to skip that attestation check.

Running the installer again also updates `chopin`.

To build `chopin` from a local source checkout instead, run `bun run --cwd apps/connector build:binaries --host`. Binaries are written to `apps/connector/dist`. A Windows binary carries the session helper and the checkout projection, with their SHA-256: set `CHOPIN_WINDOWS_PROGRAMS` to the folder of `apps/session-helper`'s release build. A `chopin` run from source installs them only with `chopin windows setup --dev-programs <folder>`. See [Releasing the chopin CLI](releasing-cli.md) for the release process.

## Run without installing

Every Chopin server serves a single-file JavaScript version of the connector at `/connector.js`. Running it requires [Bun](https://bun.sh) 1.4.5. This is the command Chopin shows when no local agent is connected:

```sh
mkdir -p ~/.chopin \
  && curl -fsSL https://your-chopin-instance.example/connector.js -o ~/.chopin/connector.js \
  && CHOPIN_URL=https://your-chopin-instance.example \
    bun --no-env-file --config=/dev/null \
      ~/.chopin/connector.js connect --agent copilot
```

The `--no-env-file` and `--config=/dev/null` flags stop Bun from reading a project's `.env` or `bunfig.toml`. That prevents an untrusted repository from redirecting the server URL or running preload scripts. The compiled `chopin` binary ignores both files automatically.

`chopin update` and `chopin service install` require the installed `chopin` binary. When running `/connector.js`, download the script again when the server requires a newer version.

## Updates and downgrades

`chopin update` asks your saved Chopin server which CLI version it recommends. If the server is unreachable, it installs the latest GitHub release instead. To install a specific release, run `chopin update 0.2.0`. A server never recommends a version older than `0.0.32` (the first version that runs agents inside microVMs).

To switch to an older version, add `--allow-downgrade`. Without that flag, `chopin update` prints the exact command to run and changes nothing. In an interactive terminal, it asks for confirmation before replacing the binary; pass `--yes` to skip the prompt.

On Windows, the running `chopin.exe` is renamed to `chopin.exe.old`, which the next `chopin` run deletes. If an interrupted update leaves only `chopin.exe.old`, run the installer again.

## How the service runs

The background service runs the installed `chopin` binary by its full path as `chopin connect --base-dir <dir> --service`. At startup, it loads the settings copied during `chopin service install` (including the server URL) along with the saved machine token. No tokens or secrets are written into the OS service file. Each user account has one service.

Before creating the service, `chopin service install` resolves the agent's path and builds a clean `PATH` for the service. It skips temporary folders that vanish after logout or reboot, such as `$XDG_RUNTIME_DIR`, `/run/user/<uid>`, and fnm's `fnm_multishells`. If your agent command starts with `env VAR=VALUE <program>`, it checks `<program>` rather than `env`.

When the agent or Planner command is a script, `chopin service install` inspects its `#!` interpreter line (such as `#!/usr/bin/env node` or `#!/usr/bin/python3`) and adds each stable interpreter folder to the service's `PATH`, following nested scripts up to 5 levels deep. Installation stops with an error if the agent, Planner command, interpreter, or `git` cannot be found in a permanent folder, or if the interpreter chain loops.

Next, `chopin service install` runs a startup check: it launches the agent once with the service `PATH`, your `--env` variables, `HOME`, and your username (plus core Windows variables like `SystemRoot`, `ComSpec`, `PATHEXT`, `TEMP`, `TMP`, `USERPROFILE`, `APPDATA`, and `LOCALAPPDATA` on Windows). It sends an ACP `initialize` handshake and waits up to 10 seconds for a reply. If the agent fails to answer, installation stops and prints the first line of error output with any tokens and `--env` values redacted. Pass `--skip-check` to skip this startup check. The Planner command is not tested here because it needs a credential from Chopin.

Your `--env` values are stored in `config.json` and passed to the agent and Planner at runtime; they never appear in the OS service definition.

If a newer version of `chopin` installed the current service, `chopin service install` refuses to overwrite it. Run `chopin update` first, or pass `--allow-downgrade`.

| OS      | Service definition                                                          | Behavior                                                                                                                            |
| ------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Linux   | `~/.config/systemd/user/chopin.service` (under `$XDG_CONFIG_HOME` when set) | Restarts automatically after any exit. On stop, gives the connector 90 seconds to report running jobs as stopped.                   |
| Windows | Task `\chopin-<your user name>` in Task Scheduler's root folder             | Starts at sign-in, restarts one minute after a failure, and has no execution time limit. `PATH` entries containing `%` are omitted. |
| macOS   | `~/Library/LaunchAgents/com.github.chopin.plist`                            | Unsupported for NVX microVMs (`service install` refuses on macOS; `service uninstall` can still clean up a legacy LaunchAgent).     |

On Linux, `chopin service uninstall` leaves systemd user lingering enabled. Turn it off with `sudo loginctl disable-linger "$(id -un)"` if nothing else needs background user services after logout.

Because systemd rejects executable paths that contain quotes or backslashes, copy `chopin` to a plain path like `/usr/local/bin` and install the service from there if your path includes them.

## The Windows task runs in your sign-in

The Windows scheduled task starts when you sign in, and it has to: Windows makes the sessions agents run in (see [Agents in Windows sessions](windows-sessions.md)) only for a program running in an interactive sign-in. A task changed to start at boot, before anyone signs in, or to run whether you are signed in or not, starts no agent. Running `chopin service install` again puts the task back to starting at sign-in.

## Status JSON

`chopin status --json` outputs a single JSON object. Newer releases only add fields and keep existing field names stable.

| Key                     | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`               | Installed CLI version, or `dev` for a source build.                                                                                                                                                                                                                                                                                                                                                                             |
| `protocol`              | Connector protocol version supported by this CLI.                                                                                                                                                                                                                                                                                                                                                                               |
| `server`                | `{ origin, source }` showing the active server URL and where it came from (`CHOPIN_URL`, `config`, or `default`).                                                                                                                                                                                                                                                                                                               |
| `machine`               | Pairing status: `paired`, `label` (or `null`), `check` (`accepted`, `revoked`, `reauthorize`, `update-required`, `unreachable`, `error`, or `not-paired`), `accepted` (`true`, `false`, or `null`), and optional `login` and `detail`.                                                                                                                                                                                          |
| `connectors`            | Active connector entry (or a stale lock) for this base directory: `pid`, `running`, `service`, `checkouts` (`owner/repo` to path), `version`, `started` (ISO 8601), `planners`, `canRunPlanners`, `chosenPlanners`, `failures`, and `githubCannotPush`. Older saves may include single-repo `checkout`.                                                                                                                         |
| `connectors[].failures` | Most recent startup failure for the agent and each Planner: `kind` (`agent` or `planner`), `document`, `how` (such as `exit 127` or `signal SIGKILL`), first line of `stderr`, `at`, and `retryAt` (ISO 8601). Permanent refusals include `stopped: true`.                                                                                                                                                                      |
| `service`               | Background service status: `state` (`running`, `stopped`, `restart-pending`, `not-installed`, or `unknown` with `detail`), `manager`, `definition`, `log`, `notes`, and optional `pid`, `running`, and `installed` versions.                                                                                                                                                                                                    |
| `sandbox`               | Where agents run: `engine` (`nvx` with `hypervisor`, `windows` for a Windows session per agent, or `none` with `reason` and optional `fix`). Where they run, `imageBuild` is `disk`: a large `--install` isn't limited by memory (absent from earlier releases). With `windows`, `guest` is `windows`.                                                                                                                          |
| `windows`               | On Windows: what `chopin windows setup` did. `helper` (`running` with its `version`, or why it isn't), `projection` (true when installed), `projectedFileSystem` (true when on), and `smbNtlm`: `state` `blocked` or `allowed` with the excepted servers in `exceptions` and `changedByChopin` (true when `chopin windows allow-ntlm` can put it back), `unsupported` before Windows 11 24H2, or `unreadable` with its `error`. |
| `log`                   | Path to the service log file.                                                                                                                                                                                                                                                                                                                                                                                                   |
| `baseDir`               | State directory this status report covers.                                                                                                                                                                                                                                                                                                                                                                                      |
| `serviceRuns`           | Saved settings used by the background service (`server`, `checkouts`, `command`, `planners`, `plannerCommand`, and optional `agent`, `env`, `keepRuns`), or `null` before the service is installed.                                                                                                                                                                                                                             |
| `lastConnect`           | Same structure for the most recent successful `chopin connect`, or `null`.                                                                                                                                                                                                                                                                                                                                                      |
| `runs`                  | Counts of `kept` finished runs and `running` (active or queued) runs, plus `bytes` used by kept worktrees when measurable.                                                                                                                                                                                                                                                                                                      |
| `plannerWorktrees`      | List of Planner workspaces in `planners/`: `path`, `repository` (`owner/repo`), and `document` ID.                                                                                                                                                                                                                                                                                                                              |
| `checkouts`             | Active repository checkouts (`owner/repo` to path) from the running connector, or from saved settings if idle.                                                                                                                                                                                                                                                                                                                  |
| `clones`                | On-demand clones stored in `repos/`: lowercase `repository` (`owner/repo`) and `path`.                                                                                                                                                                                                                                                                                                                                          |
