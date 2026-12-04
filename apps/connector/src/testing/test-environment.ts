import { afterAll, beforeAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Preloaded into every `bun test` process (bunfig.toml), before any test file: where this machine
 * keeps a user's services and chopin's state, tests find folders of this process's own, so one that
 * gets past its stand-in (`recordingHost`) and the real service manager's refusal under `bun test`
 * still writes no unit, plist or state of the person running it, and reaches no user manager:
 * - XDG_CONFIG_HOME, where a systemd user unit is written;
 * - XDG_STATE_HOME, where chopin keeps its state unless told elsewhere, and none of CHOPIN_HOME or
 *   CHOPIN_CONNECTOR_STATE_DIR, which tell it;
 * - XDG_RUNTIME_DIR, with no DBUS_SESSION_BUS_ADDRESS, so `systemctl --user` finds no manager;
 * - on macOS, HOME, under which a LaunchAgent's plist is written.
 * Windows' Task Scheduler keeps nothing in a folder; there only chopin's state is moved.
 *
 * It sets CHOPIN_TEST_NO_REAL_SERVICE, by which chopin refuses this machine's own service manager
 * (`underTest`) in this process and every one it starts with its environment, whatever NODE_ENV
 * says. The user manager it hides is kept in CHOPIN_TEST_USER_MANAGER, for the one test that reads
 * it on purpose (nvx-vm.test.ts, run as a delegated systemd unit). A test that sets any of these
 * itself still does. Bun wraps this module's `afterAll` round the whole run, or with `--parallel`
 * round each file, so the folders are made before each file and removed after it.
 */
let root = mkdtempSync(join(tmpdir(), "chopin-test-"));
let folders: Record<string, string> = {
	XDG_STATE_HOME: join(root, "state"),
	...process.platform === "win32" ? {} : {
		XDG_CONFIG_HOME: join(root, "config"),
		XDG_RUNTIME_DIR: join(root, "runtime"),
	},
	...process.platform === "darwin" ? { HOME: join(root, "home") } : {},
};
let manager = {
	DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
	XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
};
if (manager.DBUS_SESSION_BUS_ADDRESS || manager.XDG_RUNTIME_DIR) {
	process.env.CHOPIN_TEST_USER_MANAGER = JSON.stringify(manager);
}
for (let name of ["DBUS_SESSION_BUS_ADDRESS", "CHOPIN_HOME", "CHOPIN_CONNECTOR_STATE_DIR"]) {
	delete process.env[name];
}
Object.assign(process.env, folders, { CHOPIN_TEST_NO_REAL_SERVICE: "1" });

let make = () => {
	for (let folder of Object.values(folders)) mkdirSync(folder, { recursive: true, mode: 0o700 });
};
make();
beforeAll(make);
afterAll(() => rmSync(root, { recursive: true, force: true }));
