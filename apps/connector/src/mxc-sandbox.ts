import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants,
	existsSync,
	fchmodSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { Duplex } from "node:stream";
import type { SandboxReport } from "@chopin/protocol/connector";
import { startAiRelay } from "./ai-relay";
import { background } from "./background";
import { guestBridge } from "./bridge";
import { shellWord } from "./images";
import {
	GUEST_PATH,
	GUEST_WORK,
	guestProgram,
	hostLoopbackInGuest,
	programAt,
	type VmSpec,
	vmSpec,
	within,
} from "./launch-spec";
import type { Admission, ResourcePool } from "./resources";
import {
	awaitingStart,
	ENDED_FIRST,
	JOIN_POOL,
	type Launch,
	OutOfMemory,
	type Sandbox,
	SandboxRefused,
	type Spawned,
} from "./sandbox";
import { allowedEntry, allowedHosts, HOST_NAME, type SandboxSettings } from "./sandbox-policy";
import { type Proxy, startProxy } from "./sandbox-proxy";

/**
 * Host folders every MXC launch reads besides its own: what its programs build with, which
 * bubblewrap doesn't give a sandbox by itself (it gives `/usr/bin`, `/usr/lib` and the rest of what
 * runs programs, and `/etc`).
 */
export const MXC_SYSTEM_READS = ["/usr/include", "/usr/local"];

/**
 * Host folders bubblewrap gives every MXC sandbox by itself, read-only, in the `lxc-exec` of the
 * pinned MXC release (`MXC_RELEASE`, 1.1.0): what runs programs, and `/etc` (see
 * `docs/sessions/linux.md`). With `MXC_SYSTEM_READS` and a launch's tools, they are all of the host a
 * launch's programs can come from. A new MXC release is checked against this list.
 */
const BUBBLEWRAP_READS = [
	"/usr/bin",
	"/usr/sbin",
	"/usr/lib",
	"/usr/lib64",
	"/usr/libexec",
	"/usr/share",
	"/etc",
];

/** The most links a program's path is followed through, as Linux's own limit. */
const MAX_LINK_HOPS = 40;

/**
 * Each place `file`'s path leads through, as Linux looks it up: one name at a time from `/`, each
 * symbolic link's own place, file or folder, and each folder a `..` leaves, with `..` taken after
 * the links before it, ending at the program's real path. A sandbox finds the program only if it
 * has every one of them.
 */
export function linkHops(file: string): string[] {
	let hops: string[] = [];
	// Not normalized first: a `..` after a link is taken where the link leads.
	let names = (file.startsWith("/") ? file : `${process.cwd()}/${file}`).split("/");
	let reached = "/";
	let links = 0;
	while (names.length) {
		let name = names.shift()!;
		if (name === "" || name === ".") continue;
		if (name === "..") {
			if (reached !== "/") hops.push(reached);
			reached = dirname(reached);
			continue;
		}
		let next = join(reached, name);
		if (!lstatSync(next).isSymbolicLink()) {
			reached = next;
			continue;
		}
		if (++links > MAX_LINK_HOPS) {
			throw new Error(`${file} leads through more than ${MAX_LINK_HOPS} links`);
		}
		hops.push(next);
		let target = readlinkSync(next);
		if (target.startsWith("/")) reached = "/";
		names.unshift(...target.split("/"));
	}
	hops.push(reached);
	return hops;
}

/**
 * Links at the root that every MXC sandbox has as the host does, pointing into the folders
 * bubblewrap gives it (`/bin` to `/usr/bin` and the like): a program's path may pass through them.
 */
const SANDBOX_ALIASES = new Set(["/bin", "/sbin", "/lib", "/lib64"]);

/**
 * How long lxc-exec lets a launch run: the longest it takes (a u32 of milliseconds, about 49 days),
 * as a Planner runs as long as its connector does.
 */
const LAUNCH_TIMEOUT_MS = 4_294_967_295;

/** An lxc-exec request (MXC contract 1.0.0) for one launch in its own bubblewrap sandbox. */
export type MxcRequest = {
	version: "1.0.0";
	containment: "bubblewrap";
	filesystem: { readwritePaths: string[]; readonlyPaths: string[]; deniedPaths?: string[] };
	network: {
		egress: { default: "deny" };
		ingress: { default: "deny"; hostLoopback: "deny" };
	};
	runtimeConfig: { networkProxy: string };
	process: { commandLine: string; cwd: string; env: string[]; timeout: number };
};

/**
 * `spec`, a launch's spec (see `vmSpec`), as lxc-exec runs it in a bubblewrap sandbox: each
 * share at the same path, read-only or writable as the spec says; `reads`, more host folders it
 * only reads (its programs); its only way out `proxy`, which lxc-exec relays from the sandbox's own
 * network; its command as one shell line. The spec's proxy variables are left to lxc-exec, which
 * names its relay. Nothing else of the host's files is in the sandbox but what bubblewrap gives it
 * to run programs (`/usr` and `/etc`, read-only), and its own `/tmp`, `/dev` and `/proc`.
 */
export function mxcRequest(spec: VmSpec, proxy: string, reads: readonly string[] = []): MxcRequest {
	let writable = spec.shares.filter(share => share.mode === "rw").map(share => share.host);
	let readonly = [
		...new Set([
			...spec.shares.filter(share => share.mode === "ro").map(share => share.host),
			...reads,
		]),
	];
	let denied = spec.shares.flatMap(share => share.denied ?? []);
	let env = Object.entries(spec.environment)
		.filter(([name]) => !/^(https?|all|no)_proxy$/i.test(name) && name !== "NODE_USE_ENV_PROXY")
		.map(([name, value]) => `${name}=${value}`);
	return {
		version: "1.0.0",
		containment: "bubblewrap",
		filesystem: {
			readwritePaths: writable,
			readonlyPaths: readonly,
			...denied.length ? { deniedPaths: denied } : {},
		},
		network: {
			egress: { default: "deny" },
			ingress: { default: "deny", hostLoopback: "deny" },
		},
		runtimeConfig: { networkProxy: proxy },
		process: {
			commandLine: spec.command.map(shellWord).join(" "),
			cwd: spec.cwd,
			env: [...env, "NODE_USE_ENV_PROXY=1"],
			timeout: LAUNCH_TIMEOUT_MS,
		},
	};
}

/**
 * Where a launch's command starts: with `GUEST_WORK`, where callers name its repositories, a link in
 * the sandbox's own root to `work`, its host folder for them, so every path a launch is told of (in
 * its environment, its command and its prompts) means the same in its sandbox.
 */
export function inWork(command: string[], work: string): string[] {
	return [
		"/bin/sh",
		"-c",
		'ln -s "$1" "$2" || exit 125; shift 2; exec "$@"',
		"mxc-work",
		work,
		GUEST_WORK,
		...command,
	];
}

export type SnapshotShareFacts = {
	lstat(path: string): { uid: number; mode: number; dev: number; isDirectory(): boolean };
	realpath(path: string): string;
	uid: number;
};

const HOST_SHARE_FACTS: SnapshotShareFacts = {
	lstat: path => lstatSync(path),
	realpath: path => realpathSync(path),
	get uid() {
		return process.getuid!();
	},
};

function rootsOnly(path: string, facts: SnapshotShareFacts) {
	for (let folder = path;; folder = dirname(folder)) {
		let entry = facts.lstat(folder);
		if (!entry.isDirectory() || entry.uid !== 0 || (entry.mode & 0o022) !== 0) return false;
		if (dirname(folder) === folder) return true;
	}
}

export function snapshotShares(
	snapshot: NonNullable<Launch["snapshot"]>,
	facts: SnapshotShareFacts = HOST_SHARE_FACTS,
) {
	let { exportsDirectory, slot } = snapshot;
	let refused = () =>
		new SandboxRefused("Not run: the pool image helper didn't prepare safe work and home folders.");
	if (!isAbsolute(exportsDirectory) || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(slot)) throw refused();
	let work = join(exportsDirectory, `${slot}.work`);
	let home = join(exportsDirectory, `${slot}.home`);
	try {
		if (
			!rootsOnly(exportsDirectory, facts)
			|| facts.realpath(exportsDirectory) !== resolve(exportsDirectory)
		) throw refused();
		let directory = facts.lstat(exportsDirectory);
		let mount = facts.lstat(work);
		let homeMount = facts.lstat(home);
		if (
			!mount.isDirectory() || !homeMount.isDirectory()
			|| mount.uid !== facts.uid || (mount.mode & 0o7777) !== 0o700
			|| homeMount.uid !== facts.uid || (homeMount.mode & 0o7777) !== 0o700
			|| mount.dev === directory.dev || mount.dev !== homeMount.dev
		) throw refused();
		return { work, home, dev: mount.dev };
	} catch (error) {
		if (error instanceof SandboxRefused) throw error;
		throw refused();
	}
}

/**
 * Ensures `work/.tmp` exists as a private `0700` directory on the same device as `work`, using
 * checked `O_NOFOLLOW | O_DIRECTORY` descriptors and `fchmodSync` rather than pathname `chmod`.
 */
export function ensurePrivateScratch(
	work: string,
	expectedDev?: number,
	uid: number = process.getuid!(),
) {
	let refused = () =>
		new SandboxRefused(
			"Not run: the launch's scratch folder isn't a private directory on its work disk.",
		);
	let openFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
		| constants.O_NONBLOCK;
	let workFd: number;
	try {
		workFd = openSync(work, openFlags);
	} catch {
		throw refused();
	}
	try {
		let workStat = fstatSync(workFd);
		if (
			!workStat.isDirectory() || workStat.uid !== uid
			|| (workStat.mode & 0o7777) !== 0o700
			|| (expectedDev !== undefined && workStat.dev !== expectedDev)
		) throw refused();
		let scratch = join(work, ".tmp");
		try {
			mkdirSync(scratch, { mode: 0o700 });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw refused();
		}
		let scratchFd: number;
		try {
			scratchFd = openSync(scratch, openFlags);
		} catch {
			throw refused();
		}
		try {
			let stat = fstatSync(scratchFd);
			if (!stat.isDirectory() || stat.uid !== uid || stat.dev !== workStat.dev) throw refused();
			if ((stat.mode & 0o7777) !== 0o700) fchmodSync(scratchFd, 0o700);
		} finally {
			closeSync(scratchFd);
		}
	} finally {
		closeSync(workFd);
	}
}

/** What lxc-exec says this machine can run, as far as Chopin's launches need it. */
export type MxcLinuxSupport = { supported: true } | {
	supported: false;
	reason: string;
	fix?: string;
};

/**
 * What a pool machine's image installs for MXC (see `docs/sessions/linux.md`): the packages, and the
 * AppArmor profiles, `mxc-lxc-exec` attached to `lxcExec`, where it is installed.
 */
export function mxcApparmorFix(lxcExec: string) {
	return `As root: apt-get install -y bubblewrap slirp4netns uidmap, and install the mxc-bwrap AppArmor profile and the mxc-lxc-exec one, attached to ${lxcExec}, from Chopin's docs/sessions/linux.md; then start chopin again.`;
}

/**
 * Asks lxc-exec whether bubblewrap can hold a launch to the proxy (`--available-backends`), then
 * starts one sandbox to check that what runs in it gets no capabilities in a user namespace of its
 * own: a launch that could would have the kernel's namespaced interfaces, between one document's
 * launches. Both are what the machine's AppArmor profiles decide.
 */
export async function mxcLinuxSupport(
	lxcExec: string,
	run: (args: string[]) => Promise<{ code: number | null; stdout: string }> = args =>
		runLxcExec(lxcExec, args),
): Promise<MxcLinuxSupport> {
	let backends = await run(["--available-backends"]);
	let found: Array<{ backend?: string; capabilities?: string[]; warnings?: string[] }> = [];
	try {
		found = JSON.parse(backends.stdout) as typeof found;
	} catch {
		// Read as none below.
	}
	let bubblewrap = found.find(item => item.backend === "bubblewrap");
	if (!bubblewrap?.capabilities?.includes("proxyEnforcement")) {
		let said = bubblewrap?.warnings?.[0];
		return {
			supported: false,
			reason: said
				? `MXC can't hold a launch to the proxy here: ${said}`
				: "MXC finds no bubblewrap here that can hold a launch to the proxy.",
			fix: mxcApparmorFix(lxcExec),
		};
	}
	let probe = await run([
		"--config-base64",
		Buffer.from(JSON.stringify(NESTED_USERNS_PROBE)).toString("base64"),
	]);
	// It exits 2 or 3 when unshare is missing or couldn't run in its sandbox: nothing is known then.
	if (probe.code === 2 || probe.code === 3) {
		return {
			supported: false,
			reason:
				"MXC can't tell here whether a launch could make a user namespace of its own: unshare is missing in its sandbox, or couldn't run.",
			fix: "Install util-linux, whose unshare this check runs, then try again.",
		};
	}
	if (probe.code !== 0 || !probe.stdout.includes(NESTED_REFUSED)) {
		return {
			supported: false,
			reason:
				"A launch in an MXC sandbox here could make a user namespace with capabilities of its own.",
			fix: mxcApparmorFix(lxcExec),
		};
	}
	return { supported: true };
}

const NESTED_REFUSED = "nested-userns-refused";

/** One sandbox, held to a proxy nobody listens on, that says whether `unshare -Ur` was refused. */
export const NESTED_USERNS_PROBE = {
	version: "1.0.0",
	containment: "bubblewrap",
	filesystem: {},
	network: { egress: { default: "deny" }, ingress: { default: "deny", hostLoopback: "deny" } },
	runtimeConfig: { networkProxy: "http://127.0.0.1:9" },
	process: {
		// Refused, not missing or not runnable (126 and 127), which says nothing of the machine.
		commandLine: `command -v unshare >/dev/null || exit 2; unshare -Ur true 2>/dev/null; s=$?; `
			+ `[ "$s" -eq 0 ] && exit 0; [ "$s" -ge 126 ] && exit 3; echo ${NESTED_REFUSED}`,
		timeout: 60_000,
	},
};

function runLxcExec(lxcExec: string, args: string[]) {
	return new Promise<{ code: number | null; stdout: string }>(resolve => {
		execFile(lxcExec, args, { timeout: 120_000 }, (error, stdout) => {
			resolve({
				code: error ? typeof error.code === "number" ? error.code : 1 : 0,
				stdout: String(stdout),
			});
		});
	});
}

export type MxcSandboxOptions = {
	directory: string;
	server: string;
	settings?: SandboxSettings;
	pool: ResourcePool;
	/** The pinned lxc-exec. */
	lxcExec: string;
	/** What launches run their programs from, read-only and first on their PATH (see `mxcTools`). */
	tools: { path: string[]; reads: string[]; keys: string[] };
	/** The MXC release lxc-exec is, and its SHA-256, which `init` records. */
	mxc: { version: string; sha256: string };
	refused?: (host: string, port: number, why: string) => void;
	/** Starts lxc-exec; for tests. */
	start?: (
		program: string,
		args: string[],
		stdin: "pipe" | "ignore",
		procs?: string,
		oomScoreAdj?: number,
		pin?: (pid: number, startTime: number) => Promise<void>,
	) => ChildProcess;
	/**
	 * False for the check `--install-service` makes once its connector stopped, whose launches' folders
	 * it leaves as they are; the connector that holds the base dir removes what one that died left.
	 */
	prune?: boolean;
};

/**
 * Where a Linux pool machine runs agents: each launch in an MXC sandbox of its own (bubblewrap, with
 * its own mount, process and network namespaces), given only its own folders, what it reads, the
 * machine's programs read-only, and the allow-list proxy as its only way out, through lxc-exec's
 * relay. Its repositories and scratch are a folder of its own: a Planner's folder, which lasts
 * between its launches while it runs here (its disk), or one made for the launch and removed at its
 * end.
 */
export async function createMxcSandbox(options: MxcSandboxOptions): Promise<Sandbox> {
	let settings = options.settings ?? {};
	let { pool } = options;
	let prune = options.prune !== false;
	mkdirSync(options.directory, { recursive: true, mode: 0o700 });
	chmodSync(options.directory, statSync(options.directory).mode & 0o700);
	// Every path a launch is given is named as it really is: its sandbox sees each at that path.
	let directory = realpathSync(options.directory);
	let real = (path: string) => existsSync(path) ? realpathSync(path) : path;
	let path = options.tools.path.map(real);
	let reads = options.tools.reads.map(real);
	// Each folder on a launch's PATH is one its sandbox must read its programs from: one the tools'
	// reads don't hold means chopin's tools were set up wrong, which no launch should meet.
	let unread = path.find(folder => !reads.some(read => within(folder, read)));
	if (unread !== undefined) throw new Error(`tools.path and tools.reads disagree: ${unread}`);
	// Every folder of the host a launch's sandbox reads its programs from.
	let bound = [...reads, ...[...MXC_SYSTEM_READS, ...BUBBLEWRAP_READS].map(real)];
	let launches = join(directory, "mxc", "launches");
	// What a connector that died left of its launches' folders goes before anything runs.
	if (prune) await rm(launches, { recursive: true, force: true });
	await mkdir(launches, { recursive: true, mode: 0o700 });
	let bridge = real(await guestBridge(directory));
	let aiRelay = startAiRelay({ reachedAs: HOST_NAME });
	let hosts = [...allowedHosts(options.server, settings.hosts), aiRelay.host];
	let proxy: Proxy = await startProxy({
		hosts,
		refused: (name, port, why) => options.refused?.(name, port, why),
	});
	// Where a launch finds its program, each link on the way: in the tools first, then where its
	// sandbox has the machine's own. None where no folder on its PATH has it.
	let located = (program: string) => {
		for (let folder of [...path, ...GUEST_PATH]) {
			let file = join(folder, program);
			if (existsSync(file)) return linkHops(file);
		}
		return undefined;
	};
	let start = options.start ?? startLxcExec;
	let report: SandboxReport = { engine: "mxc" };
	return {
		report,
		spawn(given) {
			let program = guestProgram(given.command[programAt(given.command)] ?? "", "linux");
			let hops = located(program);
			if (hops === undefined) {
				throw new SandboxRefused(
					`Not run: ${program || "this command"} isn't installed on this machine.`,
				);
			}
			// A link that leads, at any step, out of every folder the sandbox reads is dangling inside it.
			let file = hops.at(-1)!;
			// A sandbox has each folder it reads, and the folders above them, which hold its binds.
			let outside = hops.find(hop =>
				!SANDBOX_ALIASES.has(hop)
				&& !bound.some(folder => within(hop, folder) || within(folder, hop))
			);
			if (outside !== undefined) {
				throw new SandboxRefused(
					outside === file
						? `Not run: ${program} leads to ${file}, which isn't in a folder its sandbox reads.`
						: `Not run: ${program} leads through ${outside}, which isn't in a folder its sandbox reads.`,
				);
			}
			// A Planner's folder lasts between its launches; a run's is made once it is let in, and goes
			// at its end.
			let snapshot = given.snapshot && snapshotShares(given.snapshot);
			if (snapshot && given.disk) {
				throw new SandboxRefused("Not run: a snapshot launch cannot use a second disk.");
			}
			if (given.disk) mkdirSync(given.disk, { recursive: true, mode: 0o700 });
			let lasting = snapshot?.work ?? (given.disk ? realpathSync(given.disk) : undefined);
			let work = lasting ?? join(launches, randomBytes(8).toString("hex"));
			let launch: Launch = {
				...given,
				writable: [...given.writable ?? [], ...snapshot ? [] : [work]],
			};
			delete launch.disk;
			let spec = vmSpec(launch, {
				base: directory,
				image: { path, environment: {} },
				hosts,
				...(snapshot ? { snapshot } : {}),
			});
			// Its scratch is on disk in its own folder, never in the sandbox's /tmp, which is memory, and
			// named through the sandbox's own short link to it: a socket made in TMPDIR, as Chrome makes
			// its singleton's, has a path that can't be 108 bytes long, which one under the state
			// directory's launches can be.
			spec.environment.TMPDIR = join(GUEST_WORK, ".tmp");
			spec.command = inWork(spec.command, work);
			let request = mxcRequest(spec, proxy.url, [
				...reads,
				bridge,
				...MXC_SYSTEM_READS.filter(folder => existsSync(folder)),
			]);
			let { kind, what } = launch;
			let run = (admission: Admission) => {
				let file: string | undefined;
				/** Lets go of what the launch holds, once, however it ends. */
				let finished = false;
				let finish = () => {
					if (finished) return;
					finished = true;
					admission.ended();
					if (file) background("remove a launch's request", rm(file, { force: true }));
					if (!lasting) {
						background("remove a run's folder", rm(work, { recursive: true, force: true }));
					}
				};
				try {
					if (given.snapshot) {
						let live = snapshotShares(given.snapshot);
						ensurePrivateScratch(live.work, live.dev);
					} else {
						mkdirSync(work, { recursive: true, mode: 0o700 });
						ensurePrivateScratch(work);
					}
					// The request names the launch's environment, its tokens among them: it is never on a
					// command line, is the connector's alone (0600), and goes when the launch ends.
					file = join(launches, `${randomBytes(8).toString("hex")}.json`);
					writeFileSync(file, JSON.stringify(request), { mode: 0o600 });
				} catch (error) {
					finish();
					throw error;
				}
				// Its own share of the pool where the machine gives each launch one, else the pool's.
				let share = pool.share?.(kind);
				/** Its share goes once its processes have, saying first whether memory ended them. */
				let shareEnded = false;
				let endShare = () => {
					if (shareEnded || !share) return;
					shareEnded = true;
					if (share.ended().outOfMemory && child) {
						child.emit(
							"out-of-memory",
							new OutOfMemory("Its machine's memory ran out, so the machine ended it."),
						);
					}
				};
				let child: ChildProcess | undefined;
				// Where the pool image's helper pins each build, it pins only one in a share of its own:
				// a build without one starts nothing, rather than run with a score it could lower.
				let shares = pool.shares?.();
				if (kind !== "planner" && !share?.pin && shares?.pinned) {
					endShare();
					finish();
					throw new SandboxRefused(
						`Not run: ${
							shares.why ?? "this build has no share of its own of the machine's memory"
						}, so its out-of-memory score can't be pinned.`,
					);
				}
				let started: ChildProcess;
				try {
					started = start(
						options.lxcExec,
						[file],
						launch.stdin,
						share?.procs ?? pool.join?.procs,
						share?.oomScoreAdj,
						share?.pin?.bind(share),
					);
				} catch (error) {
					endShare();
					finish();
					throw error;
				}
				child = started;
				// A pinned build's shell starts its workload only once the helper pinned it (`pinned`).
				started.once(share?.pin ? "pinned" : "spawn", () => {
					admission.booted();
					started.emit("workload");
				});
				// Before anything else hears its exit, so its run says why it ended.
				started.once("exit", endShare);
				started.once("close", finish);
				started.once("error", () => {
					endShare();
					finish();
				});
				return started as Spawned;
			};
			let admitted = pool.admitNow(kind, what);
			if (admitted) return run(admitted);
			return awaitingStart(launch.stdin, async signal => {
				let admission = await pool.admit({ kind, ...what ? { what } : {}, signal });
				return { start: () => run(admission), cancel: admission.ended };
			});
		},
		aiRelay,
		relayProxy: `http://10.0.2.2:${proxy.port}`,
		staged: { mxc: options.mxc, tools: options.tools.keys },
		bridge: { command: "node", args: [bridge] },
		work: GUEST_WORK,
		// A Planner's disk is a folder of its own.
		makeDisk: async disk => {
			await mkdir(disk, { recursive: true, mode: 0o700 });
		},
		reached: value => hostLoopbackInGuest(value, hosts),
		allow(entry) {
			let allowed = allowedEntry(entry);
			if (allowed && !hosts.includes(allowed)) hosts.push(allowed);
		},
		allowLaunchPort(port) {
			let entry = allowedEntry(`127.0.0.1:${port}`);
			if (!entry || hosts.includes(entry)) return () => {};
			hosts.push(entry);
			return () => {
				let at = hosts.indexOf(entry);
				if (at !== -1) hosts.splice(at, 1);
			};
		},
		close: async () => {
			await proxy.close();
			await aiRelay.close();
			if (prune) await rm(launches, { recursive: true, force: true });
		},
	};
}

/**
 * Starts lxc-exec on a request file: in the machine's pool where it holds launches to its limits
 * (`procs`, see `JOIN_POOL`), first for the kernel to end when the pool's memory runs out where
 * `oomScoreAdj` says so (see `ENDED_FIRST`), in a process group of its own, and ended with the
 * connector, which ends bubblewrap and everything in the sandbox with it (bubblewrap's
 * `--die-with-parent`).
 */
export function startLxcExec(
	program: string,
	args: string[],
	stdin: "pipe" | "ignore",
	procs?: string,
	oomScoreAdj?: number,
	pin?: (pid: number, startTime: number) => Promise<void>,
) {
	if (pin && procs) return startPinned(program, args, stdin, procs, pin);
	let launcher = `${procs ? JOIN_POOL : ""}${oomScoreAdj === undefined ? "" : ENDED_FIRST}`
		+ 'exec setpriv --pdeathsig KILL -- "$0" "$@"';
	return spawn(
		"/bin/sh",
		[
			"-c",
			launcher,
			program,
			...procs ? [procs] : [],
			...oomScoreAdj === undefined ? [] : [String(oomScoreAdj)],
			...args,
		],
		{ stdio: [stdin, "pipe", "pipe"], detached: true },
	);
}

/**
 * Starts a build's lxc-exec as `startLxcExec` does, with the pool image's helper pinning its
 * out-of-memory score (`LaunchShare.pin`). Its shell runs with no_new_privs and no capabilities, as
 * the helper requires, joins its share, says so on its fourth file descriptor, and waits there. The
 * shell's start time is read while the shell waits, so its pid can't have been reused, and the
 * helper pins it: then the shell is told to go on, its score 1000 for good, says on that descriptor
 * that it goes, and only then does the child emit `pinned`. A shell stopped meanwhile, however it
 * was signalled, says nothing, so a launch stopped while its helper answered never counts as
 * started. A pin refused, or a shell that ended meanwhile, closes that descriptor, so the shell
 * starts nothing (exit 125), and the launch hears why as an `error`.
 */
function startPinned(
	program: string,
	args: string[],
	stdin: "pipe" | "ignore",
	procs: string,
	pin: (pid: number, startTime: number) => Promise<void>,
) {
	let launcher = `${JOIN_POOL}printf r >&3 || exit 125; read -r _ <&3 || exit 125; `
		+ 'printf g >&3 || exit 125; exec 3<&- setpriv --pdeathsig KILL -- "$0" "$@"';
	let child = spawn(
		"setpriv",
		["--no-new-privs", "--", "/bin/sh", "-c", launcher, program, procs, ...args],
		{ stdio: [stdin, "pipe", "pipe", "pipe"], detached: true },
	);
	let gate = child.stdio[3] as Duplex;
	let asked = false;
	let going = false;
	gate.on("error", () => {});
	gate.on("data", (chunk: Buffer) => {
		// The shell, told to go on, says it goes: its workload starts now.
		if (asked) {
			if (!going && chunk.includes("g")) {
				going = true;
				child.emit("pinned");
			}
			return;
		}
		asked = true;
		let pid = child.pid;
		let startTime: number | undefined;
		try {
			if (pid !== undefined && child.exitCode === null && child.signalCode === null) {
				let stat = readFileSync(`/proc/${pid}/stat`, "utf8");
				let field = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? "";
				// A whole number, as the helper reads it.
				if (/^\d{1,15}$/.test(field)) startTime = Number(field);
			}
		} catch { /* It ended. */ }
		if (pid === undefined || startTime === undefined) {
			gate.destroy();
			return;
		}
		background(
			"pin a build's out-of-memory score",
			pin(pid, startTime).then(
				() => {
					gate.end("go\n");
				},
				error => {
					gate.destroy();
					child.emit("error", error instanceof Error ? error : new Error(String(error)));
				},
			),
		);
	});
	return child;
}
