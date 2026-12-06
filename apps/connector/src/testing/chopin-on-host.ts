import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../main";
import { machineCap } from "../resources";
import { hostRecipes, hostSandbox, SUPPORTED_HOST } from "./host-sandbox";
import { localCheckouts } from "./local-checkouts";

/**
 * `chopin` as the tests run it: every command as it is, but on a machine the support check passes,
 * with each launch started on the host (see `hostSandbox`) for tests of what the connector does
 * around agents. `CHOPIN_TEST_REPOSITORIES=<folder>` has each launch clone `owner/name` from the
 * repository at `<folder>/owner/name` rather than GitHub, which tests don't reach, with its own
 * token asked for as it would be. `CHOPIN_TEST_ARCH=<arch>` makes it a Linux machine of that
 * architecture, for tests of one that can't run Chopin's work. `CHOPIN_TEST_TIMER_FAILS=<file>` makes a timer of its own throw,
 * uncaught, once the file is there, as any of chopin's could. As its service, a stand-in holds its
 * launches to the limits, as its own unit's cgroup would. Never built into a `chopin`, which reads
 * the machine itself and starts launches only in its sandboxes.
 *
 * It never runs this machine's service manager, whatever environment it was started with:
 * CHOPIN_TEST_NO_REAL_SERVICE makes `connect --install-service` and `status` refuse it (`underTest`).
 */
process.env.CHOPIN_TEST_NO_REAL_SERVICE = "1";
let failsFile = process.env.CHOPIN_TEST_TIMER_FAILS;
if (failsFile) {
	let failing = setInterval(() => {
		if (!existsSync(failsFile)) return;
		clearInterval(failing);
		throw new Error("A timer of chopin's failed.");
	}, 20);
	failing.unref();
}
let repositories = process.env.CHOPIN_TEST_REPOSITORIES;
let arch = process.env.CHOPIN_TEST_ARCH;
await runCli(process.argv.slice(2), {
	support: arch ? { platform: "linux", arch } : SUPPORTED_HOST,
	recipes: hostRecipes,
	...repositories
		? { checkouts: () => localCheckouts(name => join(repositories, ...name.split("/"))) }
		: {},
	// Its launches' repositories are in `work` in the state directory, where tests find them.
	openSandbox: async options => hostSandbox({ work: join(options.directory, "work") }),
	// As its service, it holds its launches to the limits as a service's cgroup would: they start on
	// the host, where no cgroup of its own holds them. A terminal's connect reads the machine.
	cap: (service, appId, options) =>
		service ? { cpu: true, set() {}, used: () => undefined } : machineCap(service, appId, options),
	// The image helper a test starts listens on a socket of the test's own user: any socket there is
	// taken as one root placed, and anything else isn't.
	trustHelper: socket => {
		try {
			return lstatSync(socket).isSocket();
		} catch {
			return false;
		}
	},
});
