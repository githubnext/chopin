import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { machineRecipes } from "../machine-sandbox";
import { PREPARE, programAt, type SupportHost } from "../launch-spec";
import type { Launch, Sandbox, Spawned } from "../sandbox";

/**
 * The `/work` folders the stand-ins made, each removed when the process exits, after a failed test
 * too. A folder that can't be removed is reported, and the rest are still removed. Only the
 * process's own exit removes them: an `exit` a test emits itself, as `exit.test.ts` does through
 * `endWhole`, leaves them to the tests still using them.
 */
const madeWork = new Set<string>();

/** A new `/work` folder for a stand-in, which the process removes as it exits. */
function newWork(): string {
	let work = mkdtempSync(join(tmpdir(), "chopin-work-"));
	if (!madeWork.size) {
		process.on("exit", () => {
			// Bun sets `_exiting` just before the process's own `exit` event (dispatchExitInternal in its
			// src/jsc/bindings/BunProcess.cpp), never for one a test emits; host-sandbox.test.ts checks it.
			if (!(process as { _exiting?: boolean })._exiting) return;
			for (let made of madeWork) {
				try {
					rmSync(made, { recursive: true, force: true });
				} catch (error) {
					console.error(`couldn't remove the stand-in work folder ${made}: ${String(error)}`);
				}
			}
		});
	}
	madeWork.add(work);
	return work;
}

/**
 * A stand-in for the machine's sandboxes that starts each launch on the host, for tests of what
 * the connector does around an agent: never part of a connector, which starts nothing but in its
 * sandboxes. A launch with a guest repository has it made as its guest would, by the same script,
 * in a folder of the stand-in's own standing in for the guest's `/work`, where it lasts until the
 * process exits. Its bridge is the guest's, run by Bun from source, and its programs are found on
 * the connector's PATH where a launch's environment names none, as its tools' are in a guest.
 */
export function hostSandbox(
	overrides: Partial<Sandbox> = {},
	/**
	 * A guest that takes `bootMs` to start before its program does; `heard` hears each launch begin to
	 * start and finish.
	 */
	stand: { bootMs?: number; heard?: (event: "boot" | "booted", launch: Launch) => void } = {},
): Sandbox {
	let work = overrides.work ?? newWork();
	mkdirSync(work, { recursive: true });
	return {
		report: { engine: "mxc" },
		work,
		bridge: {
			command: process.execPath,
			args: ["--no-env-file", join(import.meta.dir, "..", "guest-bridge.ts")],
		},
		spawn(launch: Launch) {
			let repository = launch.repository;
			// The image has the agent on its PATH; here the host's has it.
			launch = { ...launch, env: { PATH: process.env.PATH, ...launch.env } };
			// Its workload starts as its process does, or once its stand-in boot is over.
			let bootMs = stand.bootMs ?? 0;
			let asked = launch;
			stand.heard?.("boot", asked);
			if (bootMs) {
				launch = {
					...launch,
					command: [
						"/bin/sh",
						"-c",
						`sleep ${bootMs / 1000}; exec "$@"`,
						"boot",
						...launch.command,
					],
				};
			}
			let booted = (child: Spawned) => {
				let done = false;
				let finish = () => {
					if (done) return;
					done = true;
					stand.heard?.("booted", asked);
					child.emit("workload");
				};
				child.once("spawn", () => setTimeout(finish, bootMs));
				child.once("exit", finish);
				return child;
			};
			if (!repository) {
				return booted(
					spawn(launch.command[0]!, launch.command.slice(1), {
						cwd: launch.cwd,
						env: launch.env,
						stdio: [launch.stdin, "pipe", "pipe"],
						detached: process.platform !== "win32",
					}) as Spawned,
				);
			}
			// A guest without a disk starts with nothing: a run's repository is cloned afresh.
			if (!launch.disk && repository.path.startsWith(`${work}/`)) {
				rmSync(repository.path, { recursive: true, force: true });
			}
			// Guests that share the stand-in's `/work` clone one at a time, as each guest has its own.
			let serialized = 'flock "$CHOPIN_STAND_IN_LOCK" /bin/sh -c "$CHOPIN_STAND_IN_PREPARE" '
				+ 'prepare true && exec /bin/sh -c "$CHOPIN_STAND_IN_PREPARE" chopin-launch "$@"';
			return booted(spawn("/bin/sh", ["-c", serialized, "chopin-launch", ...launch.command], {
				cwd: work,
				env: {
					...launch.env,
					CHOPIN_STAND_IN_LOCK: join(work, ".clone.lock"),
					CHOPIN_STAND_IN_PREPARE: PREPARE,
					CHOPIN_GUEST_REPOSITORY: repository.path,
					CHOPIN_GUEST_SOURCE: repository.source,
					...repository.dissociate ? { CHOPIN_GUEST_DISSOCIATE: "1" } : {},
					...repository.origin ? { CHOPIN_GUEST_ORIGIN: repository.origin } : {},
					...repository.commit ? { CHOPIN_GUEST_COMMIT: repository.commit } : {},
					...repository.branch ? { CHOPIN_GUEST_BRANCH: repository.branch } : {},
				},
				stdio: [launch.stdin, "pipe", "pipe"],
				detached: process.platform !== "win32",
			}) as Spawned);
		},
		makeDisk: async path => {
			await Bun.write(path, "");
		},
		close: async () => {},
		...overrides,
	};
}

/** The stand-in most tests share. */
export const HOST_SANDBOX = hostSandbox();

/** A machine the support check passes: Linux on x86_64. */
export const SUPPORTED_HOST: SupportHost = { platform: "linux", arch: "x64" };

/**
 * The images the stand-in has: a program on the host's PATH is in it as it is, as a built image
 * would have it; any other needs what a sandbox's tools would (see `machineRecipes`).
 */
export const hostRecipes: typeof machineRecipes = options => {
	let found = (command: string[] | undefined) =>
		!!command?.length
		&& !!Bun.which(command[programAt(command)] ?? "", { PATH: process.env.PATH ?? "" });
	return machineRecipes({
		...options,
		...found(options.command) ? { install: ["true"] } : {},
		...found(options.plannerCommand) ? { plannerInstall: ["true"] } : {},
	});
};
