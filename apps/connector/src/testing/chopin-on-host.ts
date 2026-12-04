import { CONNECTOR_GUESTS_HEADER, CONNECTOR_POOL_HEADER } from "@chopin/protocol/connector";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, realpath, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runCli } from "../main";
import { type Checkouts, checkouts as machineCheckouts } from "../checkouts";
import { deviceDenied, unsupportedWords } from "../nvx";
import type { Spawned } from "../sandbox";
import { hostRecipes, hostSandbox, SUPPORTED_HOST } from "./host-sandbox";

/**
 * `chopin` as the tests run it: every command as it is, but on a machine the microVM check passes,
 * with each agent started on the host (see `hostSandbox`) for tests of what the connector does
 * around agents. `CHOPIN_TEST_KVM=denied` makes it a Linux machine whose user can't open
 * `/dev/kvm`, for tests of a machine that can't run microVMs. `CHOPIN_TEST_KVM_LOST=<file>` makes
 * it one whose user loses `/dev/kvm` while the file is there, as when logind takes back a login's
 * access: each launch then fails as its microVM would, and says so. A person's machine takes only its
 * owner's work: it never says it runs guest launches apart, so the one line every machine takes from
 * gives it no one else's, and a test's machine takes no other test's. `CHOPIN_TEST_GUESTS=1` makes it
 * say so, as its NVX stand-in would, for tests of someone else's work on it. A pool machine
 * (`connect --pool --capability size:<cores>` with CHOPIN_POOL_KEY, or one paired as `pair --pool`)
 * says so always, as a Linux pool machine does, its launches in MXC sandboxes, which its stand-in
 * reports. `CHOPIN_TEST_REPOSITORIES=<folder>` has each guest launch clone `owner/name` from the
 * repository at `<folder>/owner/name` rather than GitHub, which tests don't reach, with its own
 * token asked for as it would be. `CHOPIN_TEST_TIMER_FAILS=<file>`
 * makes a timer of its own throw, uncaught, once the file is there, as any of chopin's could. Never
 * built into a `chopin`, which reads the machine itself and starts agents only in NVX.
 *
 * It never runs this machine's service manager, whatever environment it was started with:
 * CHOPIN_TEST_NO_REAL_SERVICE makes `chopin service`, `status` and `update` refuse it (`underTest`).
 */
process.env.CHOPIN_TEST_NO_REAL_SERVICE = "1";
if (process.env.CHOPIN_TEST_GUESTS !== "1") {
	let send = globalThis.fetch;
	globalThis.fetch = Object.assign(
		(input: string | URL | Request, init?: RequestInit) => {
			if (!init?.headers) return send(input, init);
			let headers = new Headers(init.headers);
			// A pool machine's every launch is a guest launch.
			if (headers.get(CONNECTOR_POOL_HEADER) === "1") return send(input, init);
			headers.delete(CONNECTOR_GUESTS_HEADER);
			return send(input, { ...init, headers });
		},
		{ preconnect: send.preconnect },
	);
}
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
let denied = process.env.CHOPIN_TEST_KVM === "denied";
let lostFile = process.env.CHOPIN_TEST_KVM_LOST;
let lost = () => !!lostFile && existsSync(lostFile);
await runCli(process.argv.slice(2), {
	support: denied
		? { ...SUPPORTED_HOST, readWrite: () => false }
		: { ...SUPPORTED_HOST, readWrite: path => !lost() && SUPPORTED_HOST.readWrite(path) },
	recipes: hostRecipes,
	// Its agents start on the host, so there is no MXC to ask.
	checkPool: async () => {},
	...repositories
		? { checkouts: options => fromFolder(machineCheckouts(options), repositories) }
		: {},
	// Its guests' repositories are in `work` in the state directory, where tests find them.
	openSandbox: async options => {
		let sandbox = hostSandbox({
			work: join(options.directory, "work"),
			...options.poolMachine ? { report: { engine: "mxc" } } : {},
		});
		return {
			...sandbox,
			spawn(launch) {
				if (!lost()) return sandbox.spawn(launch);
				let problem = deviceDenied("/dev/kvm", {});
				options.unsupported?.(problem);
				return spawn("/bin/sh", [
					"-c",
					'echo "$0" >&2; exit 1',
					unsupportedWords(problem).join(" "),
				], {
					stdio: [launch.stdin, "pipe", "pipe"],
					detached: true,
				}) as Spawned;
			},
		};
	},
	...lostFile ? { runsAgainMs: 100 } : {},
});

/**
 * `made`, with each guest launch's clone of `owner/name` made from the repository at
 * `<folder>/owner/name`, its origin GitHub's as a real clone's is, after its token is asked for.
 */
function fromFolder(made: Checkouts, folder: string): Checkouts {
	return {
		...made,
		async guest(repository, token, path, files = false) {
			await token();
			await rm(path, { recursive: true, force: true });
			await mkdir(dirname(path), { recursive: true, mode: 0o700 });
			let source = join(folder, ...repository.split("/"));
			let cloned = Bun.spawnSync([
				"git",
				"clone",
				"--quiet",
				...files ? [] : ["--no-checkout"],
				"--",
				source,
				path,
			]);
			if (cloned.exitCode !== 0) throw new Error(`Couldn't clone ${source}: ${cloned.stderr}`);
			Bun.spawnSync([
				"git",
				"-C",
				path,
				"remote",
				"set-url",
				"origin",
				`https://github.com/${repository}.git`,
			]);
			return { root: await realpath(path), env: {} };
		},
	};
}
