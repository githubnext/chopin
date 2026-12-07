import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import {
	type BaseBuildRuntime,
	type BaseCheckpoint,
	type BaseSetup,
	runBaseBuild,
} from "./base-build";
import { atMost } from "./background";
import type { BuilderJob, PoolBuilderOptions } from "./base-builder";
import {
	baseEngine,
	CLEANUP_MS,
	engineCheckpoint,
	type HostTools,
	reportBase,
} from "./base-engine";
import { BUILDER_SETUP, setupOutcome } from "./builder-blueprint";
import { errorCode } from "./machine";
import { gitCredentials, revokeGitHubToken } from "./github-token";
import { delay } from "./reconnect";

/** How often a failed start's cleanup is tried at the build's end, and how far apart, growing. */
const CLEANUP_TRIES = 4;
const CLEANUP_WAIT_MS = 2_000;
import { GUEST_NO_PROXY, guestRepositoryPath } from "./launch-spec";
import { askImageHelper } from "./pool-image-helper";
import { GuestChannelError } from "./guest-channel";
import {
	type GuestEnded,
	type GuestLaunches,
	type GuestMachines,
	VmRefused,
	type VmSession,
} from "./vm-session";

/** The search path of every step the builder runs in a guest machine. */
export const GUEST_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/** How much of a guest step's stdout the builder reads: the setup's one result line. */
const STDOUT_BYTES = 4096;

/** How long GitHub may take to answer one revocation of the checkout credential. */
const REVOKE_MS = 10_000;

/** How long a guest step stopped by the lease may take to end before the builder goes on. */
const STOP_MS = 10_000;

/** A VM disk attachment token returned by `create-disk`: 16 random bytes as 32 lowercase hex digits. */
const DISK_ATTACHMENT = /^[0-9a-f]{32}$/;

/**
 * Clones `$1` into `$2` without checking it out, and fetches commit `$3` when the clone lacks it.
 * The clone is made beside the repository's path and moved into it whole. GitHub's token is read
 * only by the credential helper the environment names, so it is never written to the guest's disk.
 */
export const GUEST_CLONE = [
	'set -e; origin="$1"; R="$2"; commit="$3"; P="$R.part"',
	'if [ -e "$R" ]; then echo "$R already exists in the guest." >&2; exit 1; fi',
	'rm -rf "$P"; mkdir -p "$(dirname "$R")"',
	'git clone -q --no-checkout -- "$origin" "$P"',
	'git -C "$P" cat-file -e "$commit^{commit}" 2>/dev/null || git -C "$P" fetch -q origin "$commit"',
	'mv "$P" "$R"',
].join("\n");

/** Gives the guest's free blocks back, so the base holds only what its files hold, then flushes it. */
export const GUEST_TRIM = "fstrim -a >&2 || true; sync";

type GuestBaseOptions = PoolBuilderOptions & { guests: GuestMachines };

/** The environment of every step the builder runs in a guest machine: the proxy is its network. */
export function guestEnv(session: Pick<VmSession, "proxy">): Record<string, string> {
	let { proxy } = session;
	return {
		PATH: GUEST_PATH,
		HOME: "/root",
		LANG: "C.UTF-8",
		HTTPS_PROXY: proxy,
		HTTP_PROXY: proxy,
		ALL_PROXY: proxy,
		https_proxy: proxy,
		http_proxy: proxy,
		all_proxy: proxy,
		NO_PROXY: GUEST_NO_PROXY,
		no_proxy: GUEST_NO_PROXY,
	};
}

/** A fresh connection to the guest's launcher, for cleanup when the one a step ran on broke. */
export type Relaunch = (signal: AbortSignal) => Promise<GuestLaunches & { close(): void }>;

/**
 * A step the guest's launcher couldn't confirm was killed and forgotten: the guest may still run it,
 * or hold its credential files, so nothing else may run in that guest until it is stopped.
 */
export class GuestStepUnconfirmed extends Error {
	override name = "GuestStepUnconfirmed";
	/** What failed the step first, when anything did: the cleanup's own failure is the `cause`. */
	readonly failure: unknown;
	constructor(readonly launch: string, options: { cause: unknown; failure: unknown }) {
		super(
			`The guest's launcher couldn't confirm step ${launch} was killed and forgotten. Stop the guest machine before anything else runs in it.`,
			{ cause: options.cause },
		);
		this.failure = options.failure;
	}
}

/** Whether the launcher itself refused with `code`. */
function refused(error: unknown, code: string) {
	return error instanceof GuestChannelError && error.code === "refused" && error.refusal === code;
}

/** How often a forget refused while the killed step still ends is asked again. */
const FORGET_AGAIN_MS = 100;

/**
 * Kills `launch` when `kill` says so, then forgets it, which removes its credential files: on
 * `launcher`, then, when that connection fails for anything but the launcher's own answer, on a fresh
 * one from `relaunch`. Throws `GuestStepUnconfirmed`, carrying `failure`, what failed the step
 * first, when neither confirms both.
 */
async function endLaunch(
	launcher: GuestLaunches,
	launch: string,
	kill: boolean,
	failure: unknown,
	relaunch?: Relaunch,
) {
	let end = async (guest: GuestLaunches) => {
		if (kill) {
			// A launch the launcher doesn't know never started.
			await guest.signal(launch, "SIGKILL").catch((error: unknown) => {
				if (!refused(error, "unknown-launch")) throw error;
			});
		}
		// The launcher answers a kill before the step has ended, and refuses to forget a step that
		// still runs: the forget is asked again until it ends. None is asked once STOP_MS has passed;
		// the last one asked waits for its answer as long as any request to the launcher does.
		let deadline = performance.now() + STOP_MS;
		for (;;) {
			try {
				await guest.forget(launch);
				return;
			} catch (error) {
				if (!refused(error, "running")) throw error;
				await delay(FORGET_AGAIN_MS, new AbortController().signal);
				if (performance.now() >= deadline) throw error;
			}
		}
	};
	try {
		await end(launcher);
		return;
	} catch (error) {
		// The launcher answered, refusing: another connection would hear the same answer.
		if (!relaunch || (error instanceof GuestChannelError && error.code === "refused")) {
			throw new GuestStepUnconfirmed(launch, { cause: error, failure });
		}
	}
	let fresh: (GuestLaunches & { close(): void }) | undefined;
	try {
		fresh = await relaunch(AbortSignal.timeout(STOP_MS));
		await end(fresh);
	} catch (error) {
		throw new GuestStepUnconfirmed(launch, { cause: error, failure });
	} finally {
		fresh?.close();
	}
}

/**
 * Runs one step in the guest as `launch`, waits for its end, and forgets it, which removes the
 * launch's credential files. Answers its exit code and the start of its stdout. When `signal`
 * aborts, or the step fails any other way once its start was asked for, even with its start's answer
 * lost, the step is killed by its launch id, and its end awaited when its output is followed. The
 * kill and the forget go over a fresh connection from `relaunch` when the step's own broke. When the
 * launcher can't confirm both, the call throws `GuestStepUnconfirmed`, and the guest must be stopped
 * before anything else runs in it.
 */
export async function runInGuest(
	launcher: GuestLaunches,
	launch: string,
	step: { argv: string[]; env: Record<string, string>; cwd: string },
	signal: AbortSignal,
	relaunch?: Relaunch,
) {
	let exited = Promise.withResolvers<GuestEnded>();
	let stopped = Promise.withResolvers<never>();
	// The race below reads it; until then a stop must not count as unhandled.
	stopped.promise.catch(() => {});
	let kept: Buffer[] = [];
	let bytes = 0;
	// Past STDOUT_BYTES, or with any of it lost, stdout isn't whole, so nothing of it is read.
	let truncated = false;
	let aborted = () => stopped.reject(signal.reason);
	// Whether the launcher was asked to start the step, whether its end can be awaited, whether it
	// ended, and whether it was killed.
	let asked = false;
	let attached = false;
	let ended = false;
	let killed = false;
	let failure: unknown;
	try {
		signal.throwIfAborted();
		signal.addEventListener("abort", aborted, { once: true });
		asked = true;
		await launcher.start(launch, step);
		await launcher.attach(launch, { stdout: 0, stderr: 0 }, {
			output(stream, data) {
				if (stream !== "stdout" || truncated) return;
				bytes += data.byteLength;
				if (bytes > STDOUT_BYTES) truncated = true;
				else kept.push(Buffer.from(data));
			},
			skipped(stream) {
				if (stream === "stdout") truncated = true;
			},
			exit: end => exited.resolve(end),
		});
		attached = true;
		let end = await Promise.race([exited.promise, stopped.promise]);
		ended = true;
		return {
			code: end.code,
			stdout: truncated ? "" : Buffer.concat(kept).toString("utf8"),
			truncated,
		};
	} catch (error) {
		failure = error;
		// A step whose output is followed is killed on its own connection first, so its end can be
		// awaited; when that kill fails, endLaunch below kills it, on a fresh connection if need be.
		if (attached) {
			killed = await launcher.signal(launch, "SIGKILL").then(() => true, () => false);
			await atMost(exited.promise, STOP_MS);
		}
		throw error;
	} finally {
		signal.removeEventListener("abort", aborted);
		// Forgotten whatever happened, which removes its credential files and keeps a start never asked
		// for from beginning later; killed first unless it ended or was never asked to start. A cleanup
		// that can't be confirmed carries what failed the step first.
		await endLaunch(launcher, launch, asked && !ended && !killed, failure, relaunch);
	}
}

/** What a guest base build runs on: the job, the machines, and the host steps it calls. */
export type GuestBaseSteps = {
	job: Pick<BuilderJob, "leaseId" | "baseId" | "lease" | "repository" | "commit" | "clone">;
	guests: GuestMachines;
	/** The image helper's socket, which also starts the guest machine. */
	helper: string;
	askHelper(request: { op: string } & Record<string, unknown>, signal: AbortSignal): Promise<
		Record<string, unknown>
	>;
	/**
	 * Ends GitHub's token for good, once the clone step that used it is over: the repository's own code,
	 * which runs as root in the guest next, could read a copy of it the guest's memory still holds.
	 */
	revokeToken(token: string, signal: AbortSignal): Promise<void>;
	/** The helper's checkpoint of the machine's disk; its publish reads the base for `secrets` first. */
	checkpoint(signal: AbortSignal, secrets: readonly string[]): Promise<BaseCheckpoint>;
	/** Makes the build's private folder on the host, and removes it. */
	scratch: { make(): Promise<void>; remove(): Promise<void> };
	/** Says, in the connector's own words, that the guest machine wasn't confirmed down and its disk is kept. */
	kept?(): void;
	report: BaseBuildRuntime["report"];
};

/**
 * The steps of a base build inside a guest machine: the helper makes the machine's disk from the pool
 * image's prepared guest disk, the repository is checked out in the guest with GitHub's token held
 * only by the clone's own step, the blueprint runs as root in the guest, and a setup that succeeds
 * ends with the guest powered off, so the prepared base is cloned from a disk nothing writes. Every
 * publish reads the whole base for the token first. The machine is always stopped before its disk
 * goes.
 */
export function guestBaseRuntime(steps: GuestBaseSteps): BaseBuildRuntime {
	let { job, guests, askHelper } = steps;
	let slot = job.baseId;
	let repository = guestRepositoryPath(job.repository);
	let launch = (step: string) => `base-${job.leaseId}-${step}`;
	let created = false;
	/** The helper's per-attach token for the VM disk `create-disk` kept, sent back on `detach`. */
	let attachment: string | undefined;
	let session: VmSession | undefined;
	/** A start that failed and couldn't confirm its machine down: run before the disk is let go. */
	let cleanup: ((signal: AbortSignal) => Promise<void>) | undefined;
	let running = () => {
		if (!session) throw new Error("The base build's guest machine isn't running.");
		return session;
	};
	// A step's kill and forget go over a fresh connection to the launcher when its own broke.
	let inGuest = (
		vm: VmSession,
		id: string,
		step: Parameters<typeof runInGuest>[2],
		signal: AbortSignal,
	) => runInGuest(vm.launcher, id, step, signal, relay => vm.connectLauncher(relay));
	return {
		async mount(signal) {
			await steps.scratch.make();
			let disk = await askHelper({ op: "create-disk", lease: job.lease }, signal);
			if (disk.imageId !== slot) throw new Error("The image helper returned the wrong base disk.");
			if (disk.attachment !== undefined) {
				if (typeof disk.attachment !== "string" || !DISK_ATTACHMENT.test(disk.attachment)) {
					throw new Error("The image helper returned an invalid disk attachment token.");
				}
				attachment = disk.attachment;
			}
			created = true;
			try {
				session = await guests.startVm(steps.helper, {
					imageId: slot,
					cpus: guests.cpus,
					memoryMiB: guests.memoryMiB,
					tap: true,
					launchId: launch("vm"),
				}, signal);
			} catch (error) {
				if (error instanceof VmRefused) cleanup = error.cleanup;
				throw error;
			}
		},
		async clone(signal) {
			let vm = running();
			let clone = launch("clone");
			let cloneTime = job.clone.deadline - performance.now();
			if (cloneTime <= 0) throw new Error("Chopin's checkout credential expired.");
			await vm.launcher.put(clone, "github", Buffer.from(`${job.clone.token}\n`));
			let cloned = await inGuest(vm, clone, {
				argv: [
					"sh",
					"-c",
					GUEST_CLONE,
					"sh",
					`https://github.com/${job.repository}.git`,
					repository,
					job.commit,
				],
				env: {
					...guestEnv(vm),
					...gitCredentials(vm.credentialFile(clone, "github"), job.repository, [[
						"http.followRedirects",
						"false",
					]]),
					GIT_TERMINAL_PROMPT: "0",
				},
				cwd: "/",
			}, AbortSignal.any([signal, AbortSignal.timeout(cloneTime)]));
			if (cloned.code !== 0) throw new Error(`Couldn't clone ${job.repository} in the guest.`);
			await steps.revokeToken(job.clone.token, signal);
			let checkedOut = await inGuest(vm, launch("checkout"), {
				argv: ["git", "-C", repository, "checkout", "-q", "--detach", job.commit],
				env: guestEnv(vm),
				cwd: "/",
			}, signal);
			if (checkedOut.code !== 0) {
				throw new Error("The repository wasn't checked out in the guest.");
			}
		},
		// Nothing the guest was handed is saved with its base: its clone token, its proxy's secret.
		checkpoint: signal => steps.checkpoint(signal, [job.clone.token, ...session?.secrets ?? []]),
		async setup(signal): Promise<BaseSetup> {
			let vm = running();
			let result = await inGuest(vm, launch("setup"), {
				argv: [
					vm.tools.node,
					"--input-type=module",
					"--eval",
					BUILDER_SETUP,
					vm.tools.atomic,
					job.repository,
				],
				env: guestEnv(vm),
				cwd: repository,
			}, signal);
			if (result.code !== 0) throw new Error("The guest couldn't run the repository's setup.");
			if (result.truncated) {
				throw new Error(
					`The repository's setup printed more than ${STDOUT_BYTES} bytes where only its result goes, so its result couldn't be read.`,
				);
			}
			let setup = setupOutcome(result.stdout);
			if (!setup.ok) return setup;
			let trimmed = await inGuest(vm, launch("trim"), {
				argv: ["sh", "-c", GUEST_TRIM],
				env: guestEnv(vm),
				cwd: "/",
			}, signal);
			if (trimmed.code !== 0) throw new Error("The guest couldn't flush its disk.");
			await vm.stop(signal);
			return setup;
		},
		async detach() {
			try {
				// The helper lets no disk go while its machine may still run: the machine is stopped first,
				// or a start that couldn't confirm its machine down is cleaned up, a few times, as this
				// teardown is the build's only one.
				let vm = session;
				let down = vm ? (stopSignal: AbortSignal) => vm.stop(stopSignal) : cleanup;
				for (let attempt = 1; down; attempt++) {
					try {
						await down(AbortSignal.timeout(CLEANUP_MS));
						down = cleanup = undefined;
					} catch (error) {
						if (attempt >= CLEANUP_TRIES) {
							steps.kept?.();
							throw new VmRefused(
								"cleanup-unconfirmed",
								"The base build's guest machine isn't confirmed down, so its disk is kept.",
								undefined,
								{ cause: error },
							);
						}
						await delay(CLEANUP_WAIT_MS * attempt, AbortSignal.timeout(CLEANUP_MS));
					}
				}
				if (created) {
					let request = attachment === undefined
						? { op: "detach", imageId: slot }
						: { op: "detach", imageId: slot, attachment };
					try {
						await askHelper(request, AbortSignal.timeout(CLEANUP_MS));
					} catch (error) {
						if (errorCode(error) !== "pool-image-not-attached") throw error;
					}
					created = false;
					attachment = undefined;
				}
			} finally {
				await steps.scratch.remove();
			}
		},
		report: steps.report,
	};
}

/**
 * Revokes GitHub's token at GitHub, trying three times; a token GitHub doesn't confirm ended fails the
 * build before anything else runs in the guest.
 */
export async function revokeUntilEnded(token: string, signal: AbortSignal) {
	for (let attempt = 0;; attempt++) {
		try {
			return await revokeGitHubToken(
				token,
				AbortSignal.any([signal, AbortSignal.timeout(REVOKE_MS)]),
			);
		} catch (error) {
			if (attempt >= 2 || signal.aborted) {
				throw new Error(
					"GitHub didn't confirm the checkout credential ended, so the repository's setup didn't run.",
					{
						cause: error,
					},
				);
			}
			await delay(1_000 * (attempt + 1), signal);
		}
	}
}

/** Builds the base of `job` inside one of `options.guests`' machines, and reports it to Chopin. */
export async function runGuestBase(
	options: GuestBaseOptions,
	host: HostTools,
	job: BuilderJob,
	signal: AbortSignal,
	renew: (signal: AbortSignal) => Promise<BuilderJob["store"]>,
) {
	let { url, machine, output, guests } = options;
	let imagePath = join(host.images, `${job.baseId}.img`);
	let scratch: string | undefined;
	let runEngine = baseEngine(host, () => scratch);
	let runtime = guestBaseRuntime({
		job,
		guests,
		helper: host.helper,
		askHelper: (request, signal) => askImageHelper(host.helper, request, signal),
		revokeToken: revokeUntilEnded,
		checkpoint: (signal, secrets) =>
			engineCheckpoint(
				{ host, imagePath, job, scratch: () => scratch, runEngine, renew, secrets },
				signal,
			),
		scratch: {
			async make() {
				scratch = await mkdtemp(join(host.staging, "base-"));
			},
			async remove() {
				if (scratch) await rm(scratch, { recursive: true, force: true });
			},
		},
		report: (result, signal) => reportBase(url, machine, job.baseId, result, signal),
		kept: () =>
			output.error(
				"This machine's guest machine for a repository base wasn't confirmed stopped, so its disk is kept. Check the pool image helper's service logs.",
			),
	});
	let outcome = await runBaseBuild({
		leaseId: job.leaseId,
		deadline: job.deadline,
		signal,
		runtime,
		told: line => output.error(line),
	});
	if (outcome === "failed") {
		output.error(
			"This machine didn't make a repository base in a guest machine. Check the pool image helper, the guest machine's console, the repository, and the snapshot store.",
		);
	}
	if (outcome === "unconfirmed") {
		output.error(
			"This machine couldn't confirm its base build result with Chopin. Check the server's pool logs.",
		);
	}
}
