import { useEffect, useSyncExternalStore } from "react";
import type {
	AppliedResources,
	HostSize,
	ResourceLimits,
	SandboxReport,
} from "@chopin/protocol/connector";
import type { MachineStoreStatus } from "@chopin/protocol/machine-store";
import { sameJson } from "./same-json";

/** One of the signed-in person's paired machines, as `GET /api/connector/machines` lists it. */
export type Machine = {
	id: string;
	label: string;
	autoRun: boolean;
	createdAt: number;
	lastSeenAt: number;
	connected: boolean;
	/** GitHub stopped accepting the machine's authorization; it needs pairing again. */
	reauthorize: boolean;
	/** The chopin release it runs, known only while it is connected with a release build. */
	version: string | null;
	/** What its newest connection said about it; null when it said nothing or isn't connected. */
	hostname: string | null;
	platform: { os: string; arch: string } | null;
	agent: { name: string; version?: string } | null;
	/** Whether its agents run in NVX microVMs, or why it can't; null when it said nothing. */
	sandbox: SandboxReport | null;
	store?: MachineStoreStatus | null;
	/** The background service runs it. */
	service: boolean;
	/** It runs Planners for documents too. */
	planner: boolean;
	/** Its chopin is too old to run the team's work apart from its owner's, so it takes none. */
	guestsUpdate?: boolean;
	/** The CPUs and memory its agents may use; null until its connector says how big it is. */
	resources?: MachineResources | null;
	/** What runs on it now, and for whom, the team's work included; only its owner sees it. */
	work?: MachineWork[];
};

/**
 * One launch on the person's machine: a build, an investigation or a Planner, and its own id, whom
 * it runs for (null when Chopin doesn't know), its document, absent for someone else's in a
 * repository the person can no longer push to, and, while it waits, its place in line from 1.
 */
export type MachineWork = {
	kind: "build" | "investigation" | "planner";
	id: string;
	login: string | null;
	document?: { id: string; title: string; url: string };
	waiting?: number;
};

/**
 * A machine's resources as `GET /api/connector/machines` lists them: its host's size and the limits
 * its connector applies, as it last reported them, and the limits its owner saved, `{}` while they
 * are the defaults.
 */
export type MachineResources = {
	host: HostSize;
	saved: ResourceLimits;
	applied: AppliedResources | null;
};

/** How many machines the person has, and how many are connected now. */
export type MachineSummary = { total: number; connected: number };

/**
 * What the pool runs and has waiting now on one OS: its runners (each serving one document), the
 * spares ready to take the next document, and the documents waiting for a runner.
 */
export type PoolCount = {
	os: "linux" | "windows";
	runners: number;
	spares: number;
	waiting: number;
	/** The sizes its connected VMs were made at, in cores, each with how many, largest first. */
	made?: { cores: number; machines: number }[];
};

/**
 * The server's pool, as the Machines page shows it: the size each OS's runners are made at, whether
 * the person may change them (an operator), and what runs and waits there now per OS.
 */
export type PoolGroup = {
	/** The cores each OS's new runners are made at. */
	sizes: { linux: number; windows: number };
	operator?: true;
	counts: PoolCount[];
};

/** What the Machines page lists: the person's own machines, and the pool if there is one. */
export type ListedMachines = { machines: Machine[]; pool?: PoolGroup };

export async function listMachines(signal?: AbortSignal): Promise<ListedMachines> {
	let response = await fetch("/api/connector/machines", { signal });
	let result = await response.json();
	if (!response.ok) throw new Error(result.error ?? "Could not load your machines");
	return { machines: result.machines, ...(result.pool ? { pool: result.pool } : {}) };
}

export function summarizeMachines(machines: readonly Pick<Machine, "connected">[]): MachineSummary {
	return {
		total: machines.length,
		connected: machines.filter(machine => machine.connected).length,
	};
}

/**
 * The order every list of machines is in: newest paired first, then by id, as the server lists
 * the person's own machines (`created_at DESC, id`).
 */
export function newestFirst(
	a: { id: string; createdAt: number },
	b: { id: string; createdAt: number },
): number {
	return b.createdAt - a.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** The summary of a live list: the person's own machines. */
export function summarizeLive(live: LiveMachines): MachineSummary | undefined {
	return live.machines && summarizeMachines(live.machines);
}

/**
 * The Machines entry's accessible name. It repeats the visible total whenever that differs from
 * the connected count, so the name always contains what the entry shows.
 */
export function machinesLabel(summary: MachineSummary | undefined): string {
	if (!summary) return "Machines";
	if (summary.total && summary.total !== summary.connected) {
		return `Machines, ${summary.connected || "none"} of ${summary.total} connected`;
	}
	return `Machines, ${summary.connected ? `${summary.connected} connected` : "none connected"}`;
}

/** Whether a machine's chopin release is older than the one this server recommends. */
export function updateAvailable(version: string | null, recommended: string | null): boolean {
	if (!version || !recommended) return false;
	let parse = (value: string) => {
		let [release = "", prerelease] = value.split(/[-+]/, 2);
		return {
			parts: release.split(".").map(Number),
			prerelease: value.includes("-") && !!prerelease,
		};
	};
	let current = parse(version);
	let wanted = parse(recommended);
	for (let index = 0; index < 3; index++) {
		let difference = (current.parts[index] ?? 0) - (wanted.parts[index] ?? 0);
		if (difference) return difference < 0;
	}
	return current.prerelease && !wanted.prerelease;
}

/** How often the list is asked again while a document or the Machines page is in view. */
export const LIVE_MS = 3000;

export type LiveMachines = {
	/** The person's own machines; undefined until the first answer. */
	machines?: Machine[];
	/** The server's pool, where it has one. */
	pool?: PoolGroup;
	/** The server's code for the last failed answer; empty after a good one. */
	error: string;
};

/**
 * One copy of the person's machine list for the whole page, so the sidebar's count, a document's machine buttons and the Machines page agree.
 * `watch` hears each answer that says something new: one that repeats what the page holds is
 * dropped, so a poll every few seconds renders nothing until a machine changes. While anything
 * `poll`s, the list is asked again every `interval` ms the page is visible, so a machine going
 * offline or coming back shows within seconds; otherwise it is asked on `load` alone.
 */
export function machineFeed(
	list: (signal: AbortSignal) => Promise<Machine[] | ListedMachines>,
	{ interval = LIVE_MS, visible = () => true }: { interval?: number; visible?: () => boolean } = {},
) {
	let current: LiveMachines = { error: "" };
	let listeners = new Set<() => void>();
	let pollers = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let abort: AbortController | undefined;
	let set = (next: LiveMachines) => {
		current = next;
		for (let listener of listeners) listener();
	};
	let schedule = () => {
		clearTimeout(timer);
		timer = pollers ? setTimeout(() => void load(), interval) : undefined;
	};
	let load = async () => {
		clearTimeout(timer);
		if (visible()) {
			abort?.abort();
			let mine = abort = new AbortController();
			try {
				let answered = await list(mine.signal);
				if (mine.signal.aborted) return;
				let { machines: listed, pool } = Array.isArray(answered)
					? { machines: answered, pool: undefined }
					: answered;
				let answer: LiveMachines = {
					machines: listed,
					...(pool ? { pool } : {}),
					error: "",
				};
				if (!sameJson(current, answer)) set(answer);
			} catch (error) {
				if (mine.signal.aborted) return;
				let message = error instanceof Error ? error.message : "unavailable";
				if (current.error !== message) set({ ...current, error: message });
			}
		}
		schedule();
	};
	return {
		snapshot: () => current,
		/** Hear each answer; the returned function stops. */
		watch(listener: () => void) {
			listeners.add(listener);
			return () => void listeners.delete(listener);
		},
		/** Ask now, then again every few seconds until the returned function stops. */
		poll() {
			pollers++;
			void load();
			return () => {
				if (--pollers) return;
				clearTimeout(timer);
				timer = undefined;
			};
		},
		load,
		/** Change the person's own list here at once, as when a machine is removed, before the server says. */
		update(change: (machines: Machine[]) => Machine[]) {
			if (current.machines) set({ ...current, machines: change(current.machines) });
		},
	};
}

export const machines = machineFeed(listMachines, {
	visible: () => typeof document === "undefined" || document.visibilityState !== "hidden",
});

/**
 * The person's machine list as the page last heard it. With `poll`, it is asked again every few
 * seconds while the page is visible; it is also asked on mount and whenever the window regains
 * focus or becomes visible, so a machine paired in another tab shows up on return.
 */
export function useLiveMachines(poll = false): LiveMachines {
	let value = useSyncExternalStore(machines.watch, machines.snapshot, machines.snapshot);
	useEffect(() => {
		let load = () => void machines.load();
		let stop = poll ? machines.poll() : (load(), undefined);
		window.addEventListener("focus", load);
		document.addEventListener("visibilitychange", load);
		return () => {
			stop?.();
			window.removeEventListener("focus", load);
			document.removeEventListener("visibilitychange", load);
		};
	}, [poll]);
	return value;
}

/** How many machines the person has, and how many are connected, live; undefined until loaded or after a failure. */
export function useMachineSummary(): MachineSummary | undefined {
	let live = useLiveMachines();
	return live.error ? undefined : summarizeLive(live);
}
