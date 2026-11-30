import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { availableParallelism, freemem, totalmem } from "node:os";
import { join, posix } from "node:path";
import {
	agentSize,
	type AppliedResources,
	type HostSize,
	type Limits,
	limitsInForce,
	parseResourceLimits,
	type ResourceLimits,
	resourcesHeaders,
} from "@chopin/protocol/connector";
import { NVX_RELEASE } from "./nvx";
import { type PoolJob, poolJob } from "./windows-host";

/**
 * A machine's resources, as Docker Desktop shares its VM: its owner sets a CPU limit and a memory
 * limit in Chopin (unset, every logical processor and half its memory), and every agent's microVM
 * runs in the one pool they make. Each boots with the memory limit (16 GiB at most) and, where the
 * pinned NVX can boot more than one, as many vCPUs of 1, 2, 4 and 8 as the CPU limit allows. The
 * pool holds them to the limits together where the machine can (one cgroup on Linux, one Job
 * object on Windows), and a launch waits while the pool is too full to boot it. A change applies to
 * agents started after it: a running agent keeps the pool it started in, which shrinks to a lower
 * limit as the agents started before it exit.
 */

const MIB = 1024 * 1024;

/** What a launch is expected to take of the pool's memory as it boots: about 1 GiB. */
export const BOOT_MIB = 1024;
/** How often launches waiting for memory look again, besides whenever an agent boots or exits. */
export const ADMIT_POLL_MS = 2_000;

/** This machine as it reports itself to Chopin: its logical processors and its memory. */
export function hostSize(): HostSize {
	return {
		processors: Math.max(1, availableParallelism()),
		memoryMib: Math.max(1, Math.floor(totalmem() / MIB)),
		multiVcpu: NVX_RELEASE.sandboxProcessors,
	};
}

/**
 * How a launch's `nvx` joins the pool: by writing its process into a cgroup's `cgroup.procs`
 * before it starts anything (Linux), or by being put in the pool's job (Windows).
 */
export type PoolJoin = { procs: string } | { adopt(pid: number): boolean };

/** How the machine holds its agents' microVMs to the limits together. */
export type PoolCap = {
	/** Holds the pool to `memoryBytes`, and to `cpus` processors where given. Throws where it can't. */
	set(memoryBytes: number, cpus?: number): void;
	/** What its agents use now, in bytes, without what the kernel can take back; undefined if unknown. */
	used(): number | undefined;
	/** Whether it holds the pool to a CPU limit too. */
	cpu: boolean;
	join: PoolJoin;
};

/** One launch let into the pool, from its admission until it ends. */
export type Admission = {
	/** What its microVM boots with: the limits as it was admitted. */
	size: { processors: 1 | 2 | 4 | 8; memoryMib: number };
	/** Its microVM booted, so what it takes is in the pool's own count now. More than once is once. */
	booted(): void;
	/** It ended, or never started. More than once is once. */
	ended(): void;
};

export type ResourcePool = {
	host: HostSize;
	/** The limits new launches are held to now. */
	limits(): Limits;
	/** What the connector applies now, as it reports it to Chopin. */
	applied(): AppliedResources;
	/** The machine's size and what it applies, as headers on every request to Chopin. */
	headers(): Record<string, string>;
	/** Chopin's saved limits (`{}` for none, the defaults): what launches from now on are held to. */
	update(saved: ResourceLimits): void;
	/** A launch let in at once, or undefined where it must wait: another waits, or the pool is full. */
	admitNow(): Admission | undefined;
	/** Waits for room in the pool, after every launch that waited before; rejects if `signal` ends. */
	admit(signal?: AbortSignal): Promise<Admission>;
	/** The memory limit and what is free in the pool for another launch, in bytes. */
	memory(): { total: number; available: number };
	/** How a launch's `nvx` joins the pool, where the machine holds it to the limits. */
	join?: PoolJoin;
	/** How many launches wait for room. */
	waiting(): number;
};

/**
 * The pool of `host`'s agents under `saved` limits, held together by `cap` where there is one.
 * Every decision to let a launch in is made at once, never across an await, so two launches never
 * both take the same room: room is the memory limit less what the agents use (or the host's
 * memory available, where that is less, or where the pool's use is unknown, or where no launch is
 * in it), less `BOOT_MIB` for each launch let in that hasn't booted yet. Launches that wait are let in in the order they came,
 * whenever an agent boots or exits, the limits change, and every `pollMs` while any waits.
 *
 * The cap is the limit in force, or more while launches let in under a higher one (or while a
 * higher one was in force) run, and never less than what the pool uses: a lower limit never makes
 * the kernel stop a running agent, and is reached as the agents started before it exit. It is
 * written in the same moment the limits change, before any launch is let in under them.
 */
export function resourcePool(options: {
	host: HostSize;
	saved?: ResourceLimits;
	cap?: PoolCap;
	/** The host's memory available now, in bytes. */
	available?: () => number;
	/** Keeps what Chopin saved, which the next start applies until Chopin answers. */
	keep?: (saved: ResourceLimits) => void;
	/** Hears that the cap couldn't be set: the pool isn't held to the limits until it can be again. */
	failed?: (error: unknown) => void;
	pollMs?: number;
}): ResourcePool {
	let { host } = options;
	let available = options.available ?? freemem;
	let pollMs = options.pollMs ?? ADMIT_POLL_MS;
	let saved = parseResourceLimits(options.saved);
	let cap = options.cap;
	/**
	 * A launch let in, booted or not, and the highest limits in force since: the pool it may grow
	 * into, which a lower limit never takes from it.
	 */
	type Running = { held: Limits; booted: boolean };
	let running = new Set<Running>();
	let queue: Array<(admission: Admission) => void> = [];
	let timer: ReturnType<typeof setInterval> | undefined;
	/** The memory cap last set, in bytes, and whether the last change to it failed. */
	let capped: number | undefined;
	let failing = false;
	let limits = () => limitsInForce(saved, host);
	let booting = () => [...running].filter(entry => !entry.booted).length;
	/**
	 * Room for another launch. A pool with no launch in it has the host's memory available: what the
	 * kernel still counts of the agents that left (its own structures) never keeps one out.
	 */
	let free = () => {
		let room = available();
		if (!running.size) return room;
		let used = cap?.used();
		// Never more than the cap really set, which a raise that couldn't be set leaves lower.
		let limit = Math.min(limits().memoryMib * MIB, capped ?? Infinity);
		if (used !== undefined) room = Math.min(room, limit - used);
		return room - booting() * BOOT_MIB * MIB;
	};
	let reconcile = () => {
		if (!cap) return;
		let now = limits();
		for (let entry of running) {
			entry.held = {
				cpus: Math.max(entry.held.cpus, now.cpus),
				memoryMib: Math.max(entry.held.memoryMib, now.memoryMib),
			};
		}
		let held = [...running].map(entry => entry.held);
		let used = cap.used() ?? (running.size ? Infinity : 0);
		let memory = Math.max(
			now.memoryMib * MIB,
			...held.map(each => each.memoryMib * MIB),
			Math.min(capped ?? now.memoryMib * MIB, used),
		);
		let cpus = Math.max(now.cpus, ...held.map(each => each.cpus));
		try {
			cap.set(memory, cpus >= host.processors ? undefined : cpus);
			capped = memory;
			failing = false;
		} catch (error) {
			if (!failing) options.failed?.(error);
			failing = true;
		}
	};
	let grant = (): Admission => {
		let entry: Running = { held: limits(), booted: false };
		running.add(entry);
		let ended = false;
		return {
			size: agentSize(entry.held, host.multiVcpu),
			booted() {
				if (entry.booted || ended) return;
				entry.booted = true;
				pump();
			},
			ended() {
				if (ended) return;
				ended = true;
				running.delete(entry);
				reconcile();
				pump();
			},
		};
	};
	let pump = () => {
		while (queue.length && free() >= BOOT_MIB * MIB) queue.shift()!(grant());
		if (queue.length && !timer) {
			timer = setInterval(pump, pollMs);
			timer.unref?.();
		} else if (!queue.length && timer) {
			clearInterval(timer);
			timer = undefined;
		}
	};
	let admitNow = () => queue.length || free() < BOOT_MIB * MIB ? undefined : grant();
	let applied = () => {
		let now = limits();
		let size = agentSize(now, host.multiVcpu);
		return {
			...now,
			capped: !!cap && !failing && (cap.cpu || now.cpus >= host.processors),
			agentProcessors: size.processors,
			agentMemoryMib: size.memoryMib,
		};
	};
	reconcile();
	return {
		host,
		limits,
		applied,
		headers: () => resourcesHeaders({ host, applied: applied() }),
		update(next) {
			let value = parseResourceLimits(next);
			if (value.cpus === saved.cpus && value.memoryMib === saved.memoryMib) return;
			saved = value;
			options.keep?.(value);
			reconcile();
			pump();
		},
		admitNow,
		admit(signal) {
			if (signal?.aborted) return Promise.reject(signal.reason);
			let now = admitNow();
			if (now) return Promise.resolve(now);
			return new Promise((resolve, reject) => {
				let waiter = (admission: Admission) => {
					signal?.removeEventListener("abort", abort);
					resolve(admission);
				};
				let abort = () => {
					let at = queue.indexOf(waiter);
					if (at >= 0) queue.splice(at, 1);
					pump();
					reject(signal!.reason);
				};
				signal?.addEventListener("abort", abort, { once: true });
				queue.push(waiter);
				pump();
			});
		},
		memory: () => ({ total: limits().memoryMib * MIB, available: Math.max(0, free()) }),
		...cap ? { join: cap.join } : {},
		waiting: () => queue.length,
	};
}

/** `mib` as a person reads it: `16 GiB`, `1.5 GiB`. */
function gib(mib: number) {
	return `${+(mib / 1024).toFixed(1)} GiB`;
}

/** Why nothing holds the agents together on a Linux machine where chopin isn't its service. */
export const NOT_SERVICE = "chopin doesn't run as its background service";

/**
 * What `chopin connect` says of its agents' pool: the limits it holds them to together and what
 * each boots with, or, where nothing holds them together, why, with the fix where there is one.
 */
export function resourcesWords(pool: Pick<ResourcePool, "host" | "applied">, uncapped?: string) {
	let applied = pool.applied();
	let each = `each boots with ${applied.agentProcessors} vCPU${
		applied.agentProcessors > 1 ? "s" : ""
	} and ${gib(applied.agentMemoryMib)}`;
	let limits = `${applied.cpus} of ${pool.host.processors} CPUs and ${gib(applied.memoryMib)} of ${
		gib(pool.host.memoryMib)
	}`;
	if (applied.capped) return `Agents share at most ${limits}; ${each}.`;
	let why = uncapped ?? "systemd gives chopin's service no CPU controller";
	return `Each agent boots with ${applied.agentProcessors} vCPU${
		applied.agentProcessors > 1 ? "s" : ""
	} and ${gib(applied.agentMemoryMib)}, but agents aren't held to ${limits} together: ${why}.${
		uncapped === NOT_SERVICE ? " To hold them to it: chopin service install." : ""
	}`;
}

/** `<base>/resources.json`: the limits each Chopin server last said its owner saved. */
function limitsFile(directory: string) {
	return join(directory, "resources.json");
}

/** The limits `server` last said were saved for this machine; `{}`, the defaults, if none. */
export async function savedLimits(directory: string, server: string): Promise<ResourceLimits> {
	try {
		let all = JSON.parse(await readFile(limitsFile(directory), "utf8")) as Record<string, unknown>;
		return parseResourceLimits(all?.[server]);
	} catch {
		return {};
	}
}

let keeping: Promise<unknown> = Promise.resolve();

/** Keeps `saved` as `server`'s, one write after another, each through a rename. */
export function keepLimits(directory: string, server: string, saved: ResourceLimits) {
	keeping = keeping.then(async () => {
		let path = limitsFile(directory);
		let all: Record<string, unknown> = {};
		try {
			all = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
		} catch { /* None yet. */ }
		all = { ...all && typeof all === "object" ? all : {}, [server]: saved };
		await mkdir(directory, { recursive: true, mode: 0o700 });
		let temporary = `${path}.${process.pid}.tmp`;
		await writeFile(temporary, JSON.stringify(all), { mode: 0o600 });
		await rename(temporary, path);
	}).catch(() => {});
	return keeping;
}

/** What the cgroup setup reads and writes: the file system's own unless said. */
export type CgroupFiles = {
	read(path: string): string;
	write(path: string, value: string): void;
	mkdir(path: string): void;
};

const SYSTEM_FILES: CgroupFiles = {
	read: path => readFileSync(path, "utf8"),
	write: (path, value) => writeFileSync(path, value),
	mkdir: path => void mkdirSync(path, { recursive: true }),
};

/** Whether the user's systemd unit `unit` has its cgroup delegated to it (`Delegate=yes`). */
export function systemdDelegates(unit: string) {
	let shown = spawnSync("systemctl", ["--user", "show", "--property=Delegate", "--value", unit], {
		encoding: "utf8",
		timeout: 5_000,
	});
	return shown.status === 0 && shown.stdout.trim() === "yes";
}

/** The microsecond period `cpu.max` counts its quota in. */
const CPU_PERIOD = 100_000;

/**
 * The pool as one cgroup v2, `agents`, inside the cgroup systemd delegates to the unit chopin runs
 * as (its service's `Delegate=yes`): the unit's processes move into a leaf of their own,
 * `connector`, so the unit's cgroup can give `agents` the memory controller, and the cpu
 * controller where systemd has it, whose `memory.max` and `cpu.max` hold every agent's microVM
 * together. Anything else chopin starts (git, an image's build, a disk's formatting) stays in
 * `connector`, outside the pool. Why it can't, where it can't: chopin isn't a delegated systemd
 * unit (a terminal's `chopin connect`, or a service an older chopin installed), or systemd gives
 * it no memory controller.
 */
export function cgroupCap(
	options: { files?: CgroupFiles; delegated?: (unit: string) => boolean; root?: string } = {},
): PoolCap | { reason: string } {
	let files = options.files ?? SYSTEM_FILES;
	let root = options.root ?? "/sys/fs/cgroup";
	let own: string | undefined;
	try {
		own = files.read("/proc/self/cgroup").split("\n").find(line => line.startsWith("0::"))
			?.slice(3).trim();
	} catch { /* Read as none. */ }
	if (!own) return { reason: "the machine doesn't use cgroup v2" };
	let unit = posix.basename(own);
	if (!unit.endsWith(".service") || !(options.delegated ?? systemdDelegates)(unit)) {
		return { reason: NOT_SERVICE };
	}
	let unitDir = posix.join(root, own);
	let leaf = posix.join(unitDir, "connector");
	let agents = posix.join(unitDir, "agents");
	let cpu: boolean;
	try {
		let controllers = files.read(posix.join(unitDir, "cgroup.controllers")).trim().split(/\s+/);
		if (!controllers.includes("memory")) {
			return { reason: "systemd gives chopin's service no memory controller" };
		}
		cpu = controllers.includes("cpu");
		files.mkdir(leaf);
		files.mkdir(agents);
		// A cgroup hands controllers to its children only while no process is in it itself.
		for (let attempt = 1;; attempt++) {
			let procs = files.read(posix.join(unitDir, "cgroup.procs")).split("\n").filter(Boolean);
			for (let pid of procs) {
				try {
					files.write(posix.join(leaf, "cgroup.procs"), pid);
				} catch { /* It exited. */ }
			}
			try {
				files.write(
					posix.join(unitDir, "cgroup.subtree_control"),
					cpu ? "+memory +cpu" : "+memory",
				);
				break;
			} catch (error) {
				if (attempt >= 5) throw error;
			}
		}
	} catch (error) {
		return {
			reason: `chopin couldn't make its agents' cgroup (${
				error instanceof Error ? error.message : String(error)
			})`,
		};
	}
	return {
		cpu,
		join: { procs: posix.join(agents, "cgroup.procs") },
		set(memoryBytes, cpus) {
			files.write(posix.join(agents, "memory.max"), String(Math.floor(memoryBytes)));
			if (cpu) {
				files.write(
					posix.join(agents, "cpu.max"),
					cpus === undefined ? `max ${CPU_PERIOD}` : `${cpus * CPU_PERIOD} ${CPU_PERIOD}`,
				);
			}
		},
		used() {
			try {
				let current = Number(files.read(posix.join(agents, "memory.current")));
				let stat = files.read(posix.join(agents, "memory.stat"));
				let field = (name: string) =>
					Number(new RegExp(`^${name} (\\d+)$`, "m").exec(stat)?.[1] ?? 0);
				// The file cache it holds is the kernel's to take back as the pool fills.
				let used = current - field("active_file") - field("inactive_file");
				return Number.isFinite(used) ? Math.max(0, used) : undefined;
			} catch {
				return undefined;
			}
		},
	};
}

/**
 * The pool as one Windows Job object, which each launch's `nvx.exe` is put in before its own (see
 * `killJob`), with a job memory limit and a hard cap on its share of the processors' cycles. What
 * its agents use is the memory the job's processes have committed.
 */
export function jobCap(
	host: Pick<HostSize, "processors">,
	job: PoolJob | undefined = poolJob(),
): PoolCap | { reason: string } {
	if (!job) return { reason: "chopin couldn't make a job object for its agents" };
	return {
		cpu: true,
		join: { adopt: pid => job.adopt(pid) },
		set(memoryBytes, cpus) {
			let rate = cpus === undefined
				? undefined
				: Math.min(10_000, Math.max(1, Math.ceil(cpus * 10_000 / host.processors)));
			if (!job.limit(memoryBytes, rate)) throw new Error("the job object refused its limits");
		},
		used: () => job.used(),
	};
}

/** How this machine holds its agents together, or why it can't. */
export function machineCap(
	host: HostSize,
	platform: NodeJS.Platform = process.platform,
): PoolCap | { reason: string } {
	if (platform === "linux") return cgroupCap();
	if (platform === "win32") return jobCap(host);
	return { reason: `chopin can't on ${platform}` };
}
