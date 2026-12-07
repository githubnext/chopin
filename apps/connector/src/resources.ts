import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { availableParallelism, freemem, totalmem } from "node:os";
import { join, posix } from "node:path";
import {
	AGENT_KINDS,
	type AgentKind,
	type AgentSize,
	agentSize,
	type AppliedResources,
	buildsAtOnce,
	type HeldResources,
	type HostSize,
	type Limits,
	limitsInForce,
	parseResourceLimits,
	type ResourceLimits,
	resourcesHeaders,
	UNCAPPED_REASONS,
	type UncappedReason,
} from "@chopin/protocol/connector";
import { roomRefusal } from "@chopin/protocol/agent-failure";
import { NoRoom } from "./sandbox";
import type { Unsupported } from "./launch-spec";
import { CONNECTOR_CGROUP, UNIT } from "./service";
import { HelperRefused, type SessionHelper, sessionHelper } from "./windows-helper";
import { every, later } from "./background";

/**
 * A machine's resources, as Docker Desktop shares its VM: Chopin sets a CPU limit and a memory limit
 * (unset, every logical processor and its memory less a reserve for the machine itself, as
 * `defaultLimits` works it out), and every agent's sandbox runs in the one pool they make. Each is
 * admitted with the size set for its kind, a Planner's or a build's, held to the limits; or, sized
 * Auto, with the memory limit less a 1 GiB reserve (16 GiB at most), which the pool counts too, and as
 * many vCPUs of 1, 2, 4 and 8 as the CPU limit allows. The pool holds them to the
 * limits together where the machine can (one cgroup on Linux), and a launch waits while the pool is
 * too full to boot it, `ADMIT_WAIT_MS` at most. A change applies to agents started after it: a
 * running agent keeps the pool it started in, which shrinks to a lower limit as the agents started
 * before it exit.
 */

const MIB = 1024 * 1024;

/** What a launch is expected to take of the pool's memory as it boots: about 1 GiB. */
export const BOOT_MIB = 1024;
/** How often launches waiting for memory look again, besides whenever an agent boots or exits. */
export const ADMIT_POLL_MS = 2_000;
/** How long a launch waits for room in the pool before it ends, saying what fills the pool. */
export const ADMIT_WAIT_MS = 10 * 60_000;

/** This machine as it reports itself to Chopin: its logical processors and its memory. */
export function hostSize(): HostSize {
	return {
		processors: Math.max(1, availableParallelism()),
		memoryMib: Math.max(1, Math.floor(totalmem() / MIB)),
		// A launch's sandbox may take more than one processor.
		multiVcpu: true,
	};
}

/**
 * How a launch's process joins the pool: by writing itself into a cgroup's `cgroup.procs` before it
 * starts anything.
 */
export type PoolJoin = { procs: string };

/**
 * A launch's own share of the pool (`PoolCap.share`): a cgroup of its own inside the pool's, which
 * its shell joins, as it would the pool's (`PoolJoin`), before it starts anything.
 */
export type LaunchShare = PoolJoin & {
	/**
	 * What its shell writes to its own `oom_score_adj` before it starts anything, which every process
	 * it starts inherits: a build's, so the kernel picks it first when the pool's memory runs out. A
	 * process may set its own back down, as far as `oom_score_adj_min`, which only a writer with
	 * `CAP_SYS_RESOURCE` sets, so it orders the kernel's choice only for a build that leaves it be.
	 */
	oomScoreAdj?: number;
	/**
	 * Where the pool image's helper pins it (`pin-oom`): asks it to, for its shell (`pid`, which
	 * started at `startTime`, field 22 of `/proc/PID/stat`, in clock ticks since boot), once the shell joined this share and
	 * before it starts anything. The helper sets the shell's `oom_score_adj` to 1000 as root, which
	 * also sets `oom_score_adj_min` to 1000, so nothing the shell starts can lower it. Rejects where
	 * it couldn't; then the launch starts nothing.
	 */
	pin?(pid: number, startTime: number): Promise<void>;
	/**
	 * Once its processes are gone: whether the kernel ended any of them for memory. Its cgroup goes
	 * then, or as soon as its last process has.
	 */
	ended(): { outOfMemory: boolean };
};

/**
 * Where the machine gives each launch a share of its own of the pool: whether every launch has one
 * now (`own`), why not while one hasn't, and whether the pool image's helper pins each build's
 * out-of-memory score (`pinned`), so none can lower it.
 */
export type Shares = { own: boolean; why?: string; pinned?: true };

/** How the machine holds its agents to the limits together: their sandboxes, or their sessions. */
export type PoolCap = {
	/**
	 * Holds the pool to `memoryBytes`, and to `cpus` processors where given. Throws where it can't.
	 */
	set(memoryBytes: number, cpus?: number): void;
	/** What its agents use now, in bytes, without what the kernel can take back; undefined if unknown. */
	used(): number | undefined;
	/** Whether it holds the pool to a CPU limit too. */
	cpu: boolean;
	/** How a launch's process joins the pool, where it does so itself. */
	join?: PoolJoin;
	/**
	 * A share of its own for a launch of `kind`, where the pool gives each launch one: a Planner's is
	 * the last the kernel reclaims from below its floor (`memory.low`, best-effort, not memory set
	 * aside) and has the larger CPU weight; a build's (or an investigation's) is ended whole, and is
	 * the kernel's first choice when the pool's memory runs out (`oomScoreAdj`). Undefined where it
	 * gives none, when the launch joins the pool as a whole (`join`).
	 */
	share?(kind: AgentKind): LaunchShare | undefined;
	/** Whether every launch it holds now has its own share (`share`), as Chopin hears it. */
	shared?(): boolean;
	/** Each build's share is pinned by the pool image's helper (`LaunchShare.pin`). */
	pins?: true;
	/** Why a launch it holds now has no share of its own, while one hasn't. */
	unshared?(): string | undefined;
	/** Stops what it does in the background, where it does anything: as chopin stops. */
	close?(): void;
};

/** Why nothing holds the machine's agents together, and, for a person, what went wrong. */
export type NoCap = { reason: UncappedReason; detail?: string };

/** A launch waiting for room in the pool: what it is, and since when. */
export type WaitingLaunch = { what: string; since: number };

/** One launch let into the pool, from its admission until it ends. */
export type Admission = {
	/** What its sandbox starts with: its kind's size, held to the limits as it was admitted. */
	size: AgentSize;
	/** Its sandbox started, so what it takes is in the pool's own count now. More than once is once. */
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
	/**
	 * How many builds run at once now, and whether its owner saved that count or it is Auto, as many
	 * as the limits hold side by side (`buildsAtOnce`).
	 */
	builds(): { count: number; saved: boolean };
	/** The machine's size and what it applies, as headers on every request to Chopin. */
	headers(): Record<string, string>;
	/**
	 * Chopin's saved limits and sizes (`{}` for none, the defaults): what launches from now on are
	 * held to and sized by.
	 */
	update(saved: ResourceLimits): void;
	/**
	 * A launch of `kind` let in at once, or undefined where it must wait: another waits, or the pool
	 * is full. `what` names it while it runs (see `admit`).
	 */
	admitNow(kind: AgentKind, what?: string): Admission | undefined;
	/**
	 * Waits for room in the pool for a launch of `kind`, after every launch that waited before;
	 * rejects if `signal` ends, or after `ADMIT_WAIT_MS`, saying what fills the pool. `what` names
	 * the launch as `chopin status` and that refusal do: "the Planner of <document>".
	 */
	admit(options: { kind: AgentKind; what?: string; signal?: AbortSignal }): Promise<Admission>;
	/**
	 * The memory limit and what is free in the pool for another launch, in bytes, and how many
	 * launches wait for room.
	 */
	memory(): { total: number; available: number; waiting: number };
	/** How a launch's process joins the pool, where the machine holds it to the limits. */
	join?: PoolJoin;
	/** A launch's own share of the pool, where the machine gives each one (`PoolCap.share`). */
	share?(kind: AgentKind): LaunchShare | undefined;
	/**
	 * Where the machine gives each launch a share of its own: whether every launch has one now, and
	 * why not while one hasn't (`PoolCap.shared`). Undefined where it gives none.
	 */
	shares?(): Shares;
	/** How many launches wait for room. */
	waiting(): number;
	/**
	 * Holds the room of an agent of `kind` booted with `memoryMib` that runs outside this pool's
	 * launches, as a launch a connector that died left and this one couldn't end (see
	 * `endOrphans`), until the returned function releases it. Chopin hears it is held
	 * (`AppliedResources.held`) and admits nothing into it, and the pool counts it as taken.
	 */
	hold(kind: AgentKind, memoryMib: number): () => void;
	/** What is held now (see `hold`). */
	held(): HeldResources;
};

/**
 * The pool of `host`'s agents under `saved` limits, held together by `cap` where there is one, or
 * not, for `uncapped`'s reason. Every decision to let a launch in is made at once, never across an
 * await, so two launches never both take the same room: room is the memory limit less what the
 * agents use (or the host's memory available, where that is less, or where the pool's use is
 * unknown, or where no launch is in it), less `BOOT_MIB` for each launch let in that hasn't booted
 * yet. Launches that wait are let in in the order they came, whenever an agent boots or exits, the
 * limits change, and every `pollMs` while any waits; one still waiting after `waitMs` ends, saying
 * the memory limit and what fills the pool. `waiting` hears the launches that wait each time they
 * change. A launch is sized in the moment it is let in, from its kind's saved size held to the
 * limits then (`agentSize`), and keeps that size: the room it is let in by is the same `BOOT_MIB`
 * whatever its size, since a guest's memory costs the host only as it is touched.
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
	/** Why nothing holds the pool together, where `cap` is left out because nothing can. */
	uncapped?: UncappedReason;
	/** The host's memory available now, in bytes. */
	available?: () => number;
	/** Keeps what Chopin saved, which the next start applies until Chopin answers. */
	keep?: (saved: ResourceLimits) => void;
	/** Hears that the cap couldn't be set: the pool isn't held to the limits until it can be again. */
	failed?: (error: unknown) => void;
	waiting?: (launches: WaitingLaunch[]) => void;
	pollMs?: number;
	waitMs?: number;
}): ResourcePool {
	let { host } = options;
	let available = options.available ?? freemem;
	let pollMs = options.pollMs ?? ADMIT_POLL_MS;
	let waitMs = options.waitMs ?? ADMIT_WAIT_MS;
	let saved = parseResourceLimits(options.saved);
	let cap = options.cap;
	/**
	 * A launch let in, booted or not, what it is, and the highest limits in force since: the pool it
	 * may grow into, which a lower limit never takes from it.
	 */
	type Running = { held: Limits; booted: boolean; what: string };
	let running = new Set<Running>();
	type Waiter = WaitingLaunch & { kind: AgentKind; grant(admission: Admission): void };
	let queue: Waiter[] = [];
	/** Agents held outside the pool's launches (see `hold`). */
	let holding = new Set<{ kind: AgentKind; memoryMib: number }>();
	let held = (): HeldResources => {
		let entries = [...holding];
		return {
			builds: entries.filter(entry => entry.kind === "build").length,
			planners: entries.filter(entry => entry.kind === "planner").length,
			memoryMib: entries.reduce((total, entry) => total + entry.memoryMib, 0),
		};
	};
	let told = () => options.waiting?.(queue.map(({ what, since }) => ({ what, since })));
	let timer: ReturnType<typeof setInterval> | undefined;
	/** The memory cap last set, in bytes, and whether the last change to it failed. */
	let capped: number | undefined;
	let failing = false;
	let limits = () => limitsInForce(saved, host);
	let booting = () => [...running].filter(entry => !entry.booted).length;
	/** The memory limit, never more than the cap really set, which a raise that failed leaves lower. */
	let ceiling = () => Math.min(limits().memoryMib * MIB, capped ?? Infinity);
	/** The limits, with the memory limit the pool is really held to. */
	let bounds = () => ({ ...limits(), memoryMib: Math.floor(ceiling() / MIB) });
	/**
	 * What an agent of `kind` (Auto, without one) let in now boots with: its saved size, held to the
	 * limits and the memory limit the pool is really held to.
	 */
	let size = (kind?: AgentKind) => agentSize(bounds(), host.multiVcpu, kind ? saved[kind] : {});
	/** How many builds run at once: as saved, or Auto, as many as fit side by side. */
	let builds = () => buildsAtOnce(bounds(), size("build"), saved.builds);
	/**
	 * Room for another launch. A pool with no launch in it, and nothing held, has the host's memory
	 * available: what the kernel still counts of the agents that left (its own structures) never
	 * keeps one out. An agent held outside its launches counts as taking what it booted with, as
	 * what measures the pool may not see it.
	 */
	let free = () => {
		let room = available();
		if (!running.size && !holding.size) return room;
		let used = cap?.used();
		if (used !== undefined) room = Math.min(room, ceiling() - used);
		return room - booting() * BOOT_MIB * MIB - held().memoryMib * MIB;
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
	let grant = (kind: AgentKind, what = "an agent"): Admission => {
		let entry: Running = { held: limits(), booted: false, what };
		running.add(entry);
		let ended = false;
		return {
			size: size(kind),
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
		let before = queue.length;
		while (queue.length && free() >= BOOT_MIB * MIB) {
			let next = queue.shift()!;
			next.grant(grant(next.kind, next.what));
		}
		if (queue.length !== before) told();
		if (queue.length && !timer) {
			timer = every("let waiting launches in", pollMs, pump);
			timer.unref?.();
		} else if (!queue.length && timer) {
			clearInterval(timer);
			timer = undefined;
		}
	};
	let admitNow = (kind: AgentKind, what?: string) =>
		queue.length || free() < BOOT_MIB * MIB ? undefined : grant(kind, what);
	/**
	 * Why a launch that waited `ms` never had room: what the pool's agents use of the memory limit,
	 * where that is what holds it back, else the host's memory available; and which agents run.
	 */
	let full = (ms: number) => {
		let names = [...running].map(entry => entry.what);
		let shown = names.length > 4 ? [...names.slice(0, 4), `${names.length - 4} more`] : names;
		let count = `${names.length} agent${names.length === 1 ? "" : "s"}`;
		let list = shown.length ? ` (${shown.join(", ")})` : "";
		let limit = limits().memoryMib * MIB;
		let used = names.length ? cap?.used() : undefined;
		let host = available();
		let why = used !== undefined && limit - used <= host
			? `${count}${list} use ${gib(used / MIB)} of its ${gib(limit / MIB)} memory limit. Raise `
				+ "the limit on its page in Chopin, or stop one of its agents"
			: `it has only ${gib(host / MIB)} of memory available, with ${
				names.length ? `${count} of chopin's running${list}` : "none of chopin's agents running"
			} in its ${gib(limit / MIB)} memory limit. Free some of its memory${
				names.length ? ", or stop one of its agents" : ""
			}`;
		return roomRefusal(Math.max(1, Math.round(ms / 60_000)), why);
	};
	let reason = (now: Limits): UncappedReason | undefined => {
		if (!cap) return options.uncapped;
		if (failing) return "cap-failed";
		return cap.cpu || now.cpus >= host.processors ? undefined : "no-cpu-controller";
	};
	let applied = (): AppliedResources => {
		let now = limits();
		let agent = size();
		let why = reason(now);
		return {
			...now,
			capped: !!cap && !why,
			agentProcessors: agent.processors,
			agentMemoryMib: agent.memoryMib,
			...why ? { uncapped: why } : {},
			sizes: Object.fromEntries(AGENT_KINDS.map(kind => [kind, size(kind)])) as Record<
				AgentKind,
				AgentSize
			>,
			builds: builds(),
			...holding.size ? { held: held() } : {},
			// Chopin admits a document's builds beside its Planner only while every launch has its own
			// share, the Planner's memory reclaimed last and a build ended first among them, unless it
			// lowers its own score (`PoolCap.shared`).
			...cap?.shared?.() && !why ? { sharedBudget: true as const } : {},
		};
	};
	reconcile();
	return {
		host,
		limits,
		applied,
		builds: () => ({ count: builds(), saved: saved.builds !== undefined }),
		headers: () => resourcesHeaders({ host, applied: applied() }),
		update(next) {
			let value = parseResourceLimits(next);
			if (JSON.stringify(value) === JSON.stringify(saved)) return;
			saved = value;
			options.keep?.(value);
			reconcile();
			pump();
		},
		admitNow,
		admit({ kind, what, signal }) {
			if (signal?.aborted) return Promise.reject(signal.reason);
			let now = admitNow(kind, what);
			if (now) return Promise.resolve(now);
			return new Promise((resolve, reject) => {
				let leave = (error: unknown) => {
					clearTimeout(deadline);
					signal?.removeEventListener("abort", abort);
					let at = queue.indexOf(waiter);
					if (at >= 0) queue.splice(at, 1);
					told();
					pump();
					reject(error);
				};
				let waiter: Waiter = {
					kind,
					what: what ?? "an agent",
					since: Date.now(),
					grant(admission) {
						clearTimeout(deadline);
						signal?.removeEventListener("abort", abort);
						resolve(admission);
					},
				};
				let abort = () => leave(signal!.reason);
				// Room that came since the last look lets it in rather than end it.
				let deadline = later("give up waiting for room", waitMs, () => {
					pump();
					if (queue.includes(waiter)) leave(new NoRoom(full(waitMs)));
				});
				deadline.unref?.();
				signal?.addEventListener("abort", abort, { once: true });
				queue.push(waiter);
				told();
				pump();
			});
		},
		memory: () => ({
			total: limits().memoryMib * MIB,
			available: Math.max(0, free()),
			waiting: queue.length,
		}),
		...cap?.join ? { join: cap.join } : {},
		...cap?.share ? { share: cap.share } : {},
		...cap?.unshared
			? {
				shares: () => {
					let why = cap.unshared?.();
					return {
						own: !!cap.shared?.(),
						...why ? { why } : {},
						...cap.pins ? { pinned: true as const } : {},
					};
				},
			}
			: {},
		waiting: () => queue.length,
		hold(kind, memoryMib) {
			let entry = { kind, memoryMib };
			holding.add(entry);
			return () => {
				if (holding.delete(entry)) pump();
			};
		},
		held,
	};
}

/**
 * What `resourcesWords` adds of each launch's own share of the pool, where the machine gives each
 * one: the Planner's floor of the `limitMib`, and which goes first when memory runs out; or why a
 * launch has none now. Nothing where the machine gives none. On Windows, the session helper's job
 * limits keep the floor and end a build first, which nothing in a launch can change; on Linux, the
 * kernel reclaims a Planner's floor last and ends a build first by its out-of-memory score.
 */
export function sharesWords(
	shares: Shares | undefined,
	limitMib: number,
	platform: NodeJS.Platform = process.platform,
) {
	if (!shares) return "";
	if (!shares.own) {
		return ` Launches have no share of their own in it now, so a build isn't stopped before its Planner if memory runs out: ${
			shares.why ?? "chopin couldn't give them one"
		}.`;
	}
	let floor = Math.min(PLANNER_FLOOR_BYTES / MIB, Math.floor(limitMib / 4));
	if (platform === "win32") {
		return ` Each launch has its own share of it: builds leave room for a Planner's floor of ${
			gib(floor)
		}, and a build is stopped first if memory runs out.`;
	}
	return ` Each launch has its own share of it: a Planner's first ${
		gib(floor)
	} are reclaimed last, and a build is stopped first if memory runs out${
		shares.pinned ? "" : ", unless it lowers its own out-of-memory score"
	}.`;
}

/** `mib` as a person reads it: `16 GiB`, `1.5 GiB`. */
function gib(mib: number) {
	return `${+(mib / 1024).toFixed(1)} GiB`;
}

/** `1 vCPU and 2 GiB`. */
function sizeWords(size: AgentSize) {
	return `${size.processors} vCPU${size.processors > 1 ? "s" : ""} and ${gib(size.memoryMib)}`;
}

/** `up to 10 builds run at once`, or `one build runs at a time`. */
function buildsWords(count: number) {
	return count > 1 ? `up to ${count} builds run at once` : "one build runs at a time";
}

/**
 * What `chopin connect` says of its agents' pool: the limits it holds them to together, what each
 * boots with, a Planner and a build apart where their sizes differ, and how many builds run at
 * once; or, where nothing holds them together, why, with `detail` where there is more to say, and
 * the fix where there is one.
 */
export function resourcesWords(
	pool: Pick<ResourcePool, "host" | "applied" | "builds" | "shares">,
	detail?: string,
	/** `installing`: said by `connect --install-service`, whose service then holds them. */
	options: { installing?: boolean } = {},
) {
	let applied = pool.applied();
	let { planner, build } = applied.sizes!;
	let apart = planner.processors !== build.processors || planner.memoryMib !== build.memoryMib;
	let limits = `${applied.cpus} of ${pool.host.processors} CPUs and ${gib(applied.memoryMib)} of ${
		gib(pool.host.memoryMib)
	}`;
	let builds = buildsWords(pool.builds().count);
	if (applied.capped) {
		return `Agents share at most ${limits}; ${
			apart
				? `each Planner boots with ${sizeWords(planner)} and each build with ${sizeWords(build)}`
				: `each boots with ${sizeWords(planner)}`
		}; ${builds}.${sharesWords(pool.shares?.(), applied.memoryMib)}`;
	}
	let why = applied.uncapped ? UNCAPPED_REASONS[applied.uncapped] : "nothing holds them here";
	let service = applied.uncapped === "not-service" || applied.uncapped === "old-service";
	return `${
		apart
			? `Each Planner boots with ${sizeWords(planner)} and each build with ${sizeWords(build)}`
			: `Each agent boots with ${sizeWords(planner)}`
	} and ${builds}, but agents aren't held to ${limits} together: ${why}${
		detail ? ` (${detail})` : ""
	}.${
		service
			? options.installing
				? " The service this command installs holds them to it."
				: " To hold them to it, run chopin as its service: chopin connect --install-service."
			: ""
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
	/** Removes a cgroup; throws while a process is still in it. */
	rmdir(path: string): void;
};

const SYSTEM_FILES: CgroupFiles = {
	read: path => readFileSync(path, "utf8"),
	write: (path, value) => writeFileSync(path, value),
	mkdir: path => {
		mkdirSync(path, { recursive: true });
	},
	rmdir: path => rmdirSync(path),
};

/** An error's words, for a reason said on this machine. */
function errorText(error: unknown) {
	return error instanceof Error ? error.message : String(error);
}

/**
 * The most of a Planner's memory its share of the pool protects from reclaim (`memory.low`): the
 * kernel reclaims from it last, best-effort. It sets nothing aside, and orders no out-of-memory end.
 */
export const PLANNER_FLOOR_BYTES = 4 * 1024 * MIB;
/**
 * What a build's processes' `oom_score_adj` is raised to: the most, so when the pool's memory runs
 * out the kernel ends a build, whole (`memory.oom.group`), before its document's Planner, unless
 * the build set its own score back down (`LaunchShare.oomScoreAdj`).
 */
export const BUILD_OOM_SCORE_ADJ = 1000;
/** The CPU weight of a launch's share of the pool, by kind: a Planner's twice a build's. */
const CPU_WEIGHT: Record<AgentKind, number> = { planner: 200, build: 100 };

/**
 * Whether the user's systemd unit `unit` has its cgroup delegated to it (`Delegate=yes`), asking the
 * user manager `env` names.
 */
export function systemdDelegates(unit: string, env: NodeJS.ProcessEnv = process.env) {
	let shown = spawnSync("systemctl", ["--user", "show", "--property=Delegate", "--value", unit], {
		encoding: "utf8",
		timeout: 5_000,
		env,
	});
	return shown.status === 0 && shown.stdout.trim() === "yes";
}

/** The microsecond period `cpu.max` counts its quota in. */
const CPU_PERIOD = 100_000;

/**
 * How a pool machine's service on Linux comes to hold its agents to the machine's limits, where it
 * can't: what to change on the machine.
 */
const CAP_FIXES: Partial<Record<UncappedReason, string>> = {
	"not-service":
		"Run chopin as its own service: chopin connect --install-service installs and starts it.",
	"old-service":
		"Install chopin's service again with this chopin: chopin connect --install-service.",
	"no-cgroup-v2":
		"Boot the machine with cgroup v2: add systemd.unified_cgroup_hierarchy=1 to its kernel command line.",
	"no-memory-controller":
		"Give user services the memory controller: add a drop-in for user@.service that sets Delegate=cpu memory pids under [Service], then restart the machine.",
	"cgroup-failed":
		"Check that chopin's service owns its cgroup (Delegate=yes) and can write to it, then start the service again.",
	"cap-failed":
		"Check that chopin's service owns its cgroup (Delegate=yes) and can write to it, then start the service again.",
};

/**
 * Why a pool machine's chopin, run as its service (`connect --service`) on Linux, takes no work,
 * where it can't hold its agents to the machine's limits (`uncapped`, with `detail` where there is
 * more to say): it runs anywhere but its own service unit, its agents' cgroup couldn't be made,
 * or its first limits couldn't be set on it. Chopin's pool counts on every launch there being held
 * to them. Undefined where it can take work: its pool is held to them, chopin runs as a terminal's
 * `connect` (not `service`), whose agents run as they come, or only the CPU controller is missing,
 * which leaves the memory limit in force. Windows holds its agents with the session helper's jobs
 * instead, which this leaves as they are.
 */
export function capRefusal(options: {
	platform: NodeJS.Platform;
	service: boolean;
	uncapped: UncappedReason | undefined;
	detail?: string | undefined;
}): Unsupported | undefined {
	let { platform, service, uncapped, detail } = options;
	let fix = uncapped && CAP_FIXES[uncapped];
	if (platform !== "linux" || !service || !uncapped || !fix) return undefined;
	return {
		supported: false,
		lead:
			"This pool machine can't take Chopin's work: its service runs every agent within the machine's limits, and can't set them here.",
		reason: `${UNCAPPED_REASONS[uncapped]}${detail ? ` (${detail})` : ""}.`,
		fix,
	};
}

/**
 * The pool as one cgroup v2, `agents`, inside the cgroup systemd delegates to chopin's own service
 * (`UNIT`, with `Delegate=yes`), and only while chopin runs as it (`service`): the unit's processes
 * run in a leaf of their own, `connector` (where systemd 254 and later put them, with
 * `DelegateSubgroup=`, or else where they move themselves), so the unit's cgroup can give `agents`
 * the memory controller, and the cpu controller where systemd has it, whose `memory.max` and
 * `cpu.max` hold every agent's sandbox together. Anything else chopin starts (git, a tools build)
 * stays in `connector`, outside the pool. No other cgroup is ever divided, a
 * delegated one of another unit included.
 *
 * `memory.max` is the limit itself, a backstop the agents reach only together. There is no
 * `memory.high`: without swap the kernel can't reclaim an agent's anonymous memory, so a pool over
 * `memory.high` would only have its agents throttled, stalling them, never freed.
 *
 * Why it can't, where it can't: chopin isn't its service (a terminal's `chopin connect`), its
 * service was installed before `Delegate=yes`, or systemd gives it no memory controller.
 */
export function cgroupCap(
	options: {
		/** Whether chopin runs as its service (`connect --service`). */
		service?: boolean;
		/** The unit chopin's service runs as: `UNIT`. */
		unit?: string;
		files?: CgroupFiles;
		delegated?: (unit: string) => boolean;
		root?: string;
		/** Hears whether every launch has its own share of the pool change (`PoolCap.shared`). */
		sharesChanged?: () => void;
		/** Pins a build's shell where the pool image's helper does (`LaunchShare.pin`). */
		pin?: (pid: number, startTime: number) => Promise<void>;
	} = {},
): PoolCap | NoCap {
	let files = options.files ?? SYSTEM_FILES;
	let root = options.root ?? "/sys/fs/cgroup";
	let unit = options.unit ?? UNIT;
	let own: string | undefined;
	try {
		own = files.read("/proc/self/cgroup").split("\n").find(line => line.startsWith("0::"))
			?.slice(3).trim();
	} catch { /* Read as none. */ }
	if (!own) return { reason: "no-cgroup-v2" };
	// systemd 254 and later start the service in its leaf already (`DelegateSubgroup=connector`).
	let unitPath = posix.basename(own) === CONNECTOR_CGROUP ? posix.dirname(own) : own;
	if (!options.service) return { reason: "not-service" };
	// Asked to run as its service from anywhere else, as another unit or a terminal.
	let runsIn = posix.basename(unitPath);
	if (runsIn !== unit) {
		return { reason: "not-service", detail: `it runs in ${runsIn}, not in its own unit ${unit}` };
	}
	if (!(options.delegated ?? systemdDelegates)(unit)) return { reason: "old-service" };
	let unitDir = posix.join(root, unitPath);
	let leaf = posix.join(unitDir, CONNECTOR_CGROUP);
	let agents = posix.join(unitDir, "agents");
	let cpu: boolean;
	try {
		let controllers = files.read(posix.join(unitDir, "cgroup.controllers")).trim().split(/\s+/);
		if (!controllers.includes("memory")) return { reason: "no-memory-controller" };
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
			reason: "cgroup-failed",
			detail: error instanceof Error ? error.message : String(error),
		};
	}
	// Each launch gets a share of its own inside the pool's cgroup, which can hand its children the
	// controllers only while no process is in it itself: where one still is (a launch an earlier
	// chopin left running), every launch joins the pool as a whole, as before.
	/** Why no launch can have a share of its own, for as long as this chopin runs. */
	let busy: string | undefined;
	try {
		files.write(posix.join(agents, "cgroup.subtree_control"), cpu ? "+memory +cpu" : "+memory");
	} catch (error) {
		busy = `a launch an earlier chopin started still runs in the pool's cgroup (${
			errorText(error)
		})`;
	}
	let shares = busy === undefined;
	// A launch whose own share couldn't be set up runs in this one, which holds them only together.
	let plain = posix.join(agents, "launches");
	let procs = (dir: string) =>
		files.read(posix.join(dir, "cgroup.procs")).split("\n").map(pid => pid.trim()).filter(Boolean);
	/** Whether a read of that one found no process in it: one that can't be read may hold some. */
	let empty = () => {
		try {
			return procs(plain).length === 0;
		} catch {
			return false;
		}
	};
	/**
	 * Whether launches an earlier chopin left running in that one, with no share of their own, may
	 * still be there: until a read finds it empty, not every launch has one.
	 */
	let inherited = false;
	if (shares) {
		files.mkdir(plain);
		inherited = !empty();
	}
	/** The memory limit last set, in bytes, which a Planner's floor is a part of. */
	let limit: number | undefined;
	let floor = () => Math.min(PLANNER_FLOOR_BYTES, Math.floor((limit ?? Infinity) / 4));
	/** The Planners' shares that run now, whose floor follows the limit. */
	let planners = new Set<string>();
	/** How many launches this chopin started run without a share of their own now. */
	let unshared = 0;
	/**
	 * Whether one of them ended leaving a process it started in that one: until a read finds it
	 * empty, not every launch has its own share.
	 */
	let lingering = false;
	/** Why the first of them had none, while any runs or lingers. */
	let failedWhy: string | undefined;
	let shared = () => shares && unshared === 0 && !inherited && !lingering;
	let why = () =>
		busy
			?? (inherited
				? "a launch an earlier chopin started still runs without a share of its own"
				: unshared || lingering
				? failedWhy
				: undefined);
	/** Whether every launch has its own share, and why not, as Chopin last heard it. */
	let heard = `${shared()} ${why()}`;
	let changed = () => {
		let now = `${shared()} ${why()}`;
		if (now === heard) return;
		heard = now;
		options.sharesChanged?.();
	};
	// The launches with no share of their own, an earlier chopin's or this one's that ended, are
	// looked for until a read finds none: what they started stays in their cgroup after them, and a
	// read that fails says nothing.
	let looking: ReturnType<typeof every> | undefined;
	let look = () => {
		looking ??= every(
			"look whether the launches with no share of their own have ended",
			ADMIT_POLL_MS,
			() => {
				if (!empty()) return;
				inherited = false;
				lingering = false;
				clearInterval(looking);
				looking = undefined;
				changed();
			},
		);
		looking.unref?.();
	};
	if (inherited) look();
	/** Shares whose launch ended while a process of it was still going, removed once none is. */
	let leftover = new Set<string>();
	let remove = (dir: string) => {
		try {
			files.rmdir(dir);
			leftover.delete(dir);
		} catch {
			leftover.add(dir);
		}
	};
	return {
		cpu,
		join: { procs: posix.join(shares ? plain : agents, "cgroup.procs") },
		...shares
			? {
				share(kind: AgentKind): LaunchShare {
					for (let dir of leftover) remove(dir);
					let dir = posix.join(agents, `${kind}-${randomBytes(6).toString("hex")}`);
					try {
						files.mkdir(dir);
						if (kind === "planner") {
							files.write(posix.join(dir, "memory.low"), String(floor()));
						} else files.write(posix.join(dir, "memory.oom.group"), "1");
						if (cpu) files.write(posix.join(dir, "cpu.weight"), String(CPU_WEIGHT[kind]));
					} catch (error) {
						remove(dir);
						if (unshared++ === 0) {
							failedWhy = `a launch's own share couldn't be set up (${errorText(error)})`;
						}
						changed();
						return {
							procs: posix.join(plain, "cgroup.procs"),
							ended() {
								unshared--;
								// What it started may still run there after it.
								if (!empty()) {
									lingering = true;
									look();
								}
								changed();
								return { outOfMemory: false };
							},
						};
					}
					if (kind === "planner") planners.add(dir);
					return {
						procs: posix.join(dir, "cgroup.procs"),
						...kind === "planner" ? {} : { oomScoreAdj: BUILD_OOM_SCORE_ADJ },
						...kind !== "planner" && options.pin ? { pin: options.pin } : {},
						ended() {
							planners.delete(dir);
							let events = "";
							try {
								events = files.read(posix.join(dir, "memory.events"));
							} catch { /* Read as none. */ }
							let count = (name: string) =>
								Number(new RegExp(`^${name} (\\d+)$`, "m").exec(events)?.[1] ?? 0);
							remove(dir);
							return { outOfMemory: count("oom_kill") + count("oom_group_kill") > 0 };
						},
					};
				},
			}
			: {},
		shared,
		unshared: why,
		...options.pin ? { pins: true as const } : {},
		close() {
			if (looking) clearInterval(looking);
			looking = undefined;
		},
		set(memoryBytes, cpus) {
			files.write(posix.join(agents, "memory.max"), String(Math.floor(memoryBytes)));
			limit = memoryBytes;
			for (let dir of planners) {
				try {
					files.write(posix.join(dir, "memory.low"), String(floor()));
				} catch { /* It ended meanwhile. */ }
			}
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

/** How often the session helper is told the pool's limits again, and asked what its launches use. */
export const POOL_EVERY_MS = 2_000;

/**
 * The pool on Windows, where each agent runs in a Windows session of its own, whose processes
 * Windows starts outside chopin's: the session helper holds each launch's session to its share by a
 * job object it makes as the launch attaches, which every process of the session is in, and holds
 * the launches of the Chopin of `appId` to the limits together by their jobs' limits, which never
 * pass them together (`apps/session-helper/src/jobs.rs`). `set` tells the helper the limits, and
 * they are told it again every `everyMs`, so a helper that started again knows them; what the
 * launches use is what their jobs commit, as the helper last said. `set` throws, after telling it,
 * where the helper refused the last time it was told; `failed` hears it at once, each time the
 * helper refuses after it had answered.
 *
 * The launches share the pool as one budget, a Planner kept and a build ended first when memory runs
 * out, where the helper holds them so: `shared` is true only while its last answer said it does, and
 * `sharesChanged` hears each change. A helper older than one that shares a budget refuses to be
 * asked, so it is told again without, and never asked again.
 */
export function windowsCap(
	appId: string,
	options: {
		helper?: Pick<SessionHelper, "pool">;
		everyMs?: number;
		failed?: (error: unknown) => void;
		sharesChanged?: () => void;
	} = {},
): PoolCap {
	let helper = options.helper ?? sessionHelper();
	let wanted: { appId: string; memoryMib: number; cpus?: number } | undefined;
	let used: number | undefined;
	let failure: unknown;
	/** Whether the helper said, last it was told, that it holds every launch under one budget. */
	let shared = false;
	/** Why it doesn't, while it doesn't. */
	let why: string | undefined = "the session helper hasn't answered yet";
	/** Set once the helper refused to be asked to share a budget, as one older than that does. */
	let old = false;
	let heard = (now: boolean, reason?: string) => {
		why = now ? undefined : reason;
		if (now === shared) return;
		shared = now;
		options.sharesChanged?.();
	};
	// One request at a time, the latest limits last: never an older one after a newer.
	let telling: Promise<void> | undefined;
	let again = false;
	let tell = () => {
		if (!wanted) return;
		if (telling) {
			again = true;
			return;
		}
		telling = (async () => {
			do {
				again = false;
				let asking = !old;
				try {
					let answer = await helper.pool({ ...wanted, ...asking ? { sharedBudget: true } : {} });
					used = answer.memoryUsed;
					failure = undefined;
					heard(
						answer.sharedBudget,
						old
							? "this machine's session helper is older than one that holds them under one budget (to update it, run `chopin windows setup --for <the local user chopin runs as>` as an administrator)"
							: "a launch started before the session helper held them under one budget still runs",
					);
				} catch (error) {
					if (asking && error instanceof HelperRefused && error.code === "malformed") {
						old = true;
						again = true;
						continue;
					}
					if (failure === undefined) options.failed?.(error);
					used = undefined;
					failure = error;
					heard(false, `the session helper couldn't be told the pool (${errorText(error)})`);
				}
			} while (again);
			telling = undefined;
		})();
	};
	let timer = every("tell Windows the pool's limits", options.everyMs ?? POOL_EVERY_MS, tell);
	timer.unref?.();
	return {
		set(memoryBytes, cpus) {
			wanted = {
				appId,
				memoryMib: Math.floor(memoryBytes / MIB),
				...cpus === undefined ? {} : { cpus },
			};
			let failed = failure;
			tell();
			if (failed !== undefined) throw failed;
		},
		used: () => used,
		cpu: true,
		shared: () => shared,
		unshared: () => why,
		close: () => clearInterval(timer),
	};
}

/**
 * How this machine holds its agents together, or why it can't: on Linux by one cgroup (`service`
 * as `cgroupCap` takes it), on Windows by the session helper's jobs, for the Chopin of `appId`
 * (`windowsCap`).
 */
export function machineCap(
	service: boolean,
	appId: string,
	options: {
		platform?: NodeJS.Platform;
		failed?: (error: unknown) => void;
		sharesChanged?: () => void;
		/** Pins a build's shell, on Linux where the pool image's helper does (`LaunchShare.pin`). */
		pin?: (pid: number, startTime: number) => Promise<void>;
	} = {},
): PoolCap | NoCap {
	let platform = options.platform ?? process.platform;
	if (platform === "linux") {
		return cgroupCap({
			service,
			...options.sharesChanged ? { sharesChanged: options.sharesChanged } : {},
			...options.pin ? { pin: options.pin } : {},
		});
	}
	if (platform === "win32") {
		return windowsCap(appId, {
			...options.failed ? { failed: options.failed } : {},
			...options.sharesChanged ? { sharesChanged: options.sharesChanged } : {},
		});
	}
	return { reason: "unsupported-os" };
}
