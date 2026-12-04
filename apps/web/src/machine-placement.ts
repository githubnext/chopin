import { useCallback, useEffect, useRef, useState } from "react";

import { machines as liveMachines } from "./machine-summary";
import { sameJson } from "./same-json";

import type { Machine } from "./machine-summary";
import type { Session } from "@chopin/protocol";

/** One of the person's own machines, as a document's placement lists it. */
export type OwnMachine = {
	id: string;
	label: string;
	/** It has a live connection for this repository now. */
	connected: boolean;
	/** GitHub stopped accepting its authorization; it needs pairing again. */
	reauthorize?: boolean;
	/** When it was paired, in milliseconds. */
	createdAt: number;
	lastSeenAt: number;
	version: string | null;
	hostname?: string | null;
	platform?: { os: string; arch: string } | null;
	agent?: { name: string; version?: string } | null;
	/** The background service runs it. */
	service: boolean;
};

/**
 * Who runs the document's Planner and where, as a person sees it: another account `held` (named),
 * the person's own account `attached` (on which of their machines, if one) or `disconnected` with
 * its work kept, the machine the line placed it on `starting` (one of the person's own by
 * `machine`, else by `label`, a pool machine marked `pool`), `waiting` in the line for a machine
 * (at `place`, from 1), or `none`.
 */
export type PlannerRunner = {
	state: "held" | "attached" | "disconnected" | "starting" | "waiting" | "none";
	login: string | null;
	machine: string | null;
	label?: string;
	/** The login of the owner of the machine named by `label`, someone else's. */
	owner?: string;
	pool?: true;
	place?: number;
};

/**
 * `GET /api/documents/:id/machine`: where the document's work runs, read-only. Nobody chooses a
 * machine: the line every machine takes from places its Planner, builds and investigations.
 */
export type MachinePlacement = {
	/** What a machine must have to take the document's work, such as os:windows. */
	needs?: string[];
	/** Who runs the document's Planner; null or absent when Chopin runs no Planners on machines. */
	planner?: PlannerRunner | null;
	/** The person's own machines. */
	machines: OwnMachine[];
};

export type MachineState = "connected" | "offline" | "reauthorize";

export function machineState(machine: Pick<OwnMachine, "connected" | "reauthorize">) {
	return machine.reauthorize ? "reauthorize" : machine.connected ? "connected" : "offline";
}

/** The person's own machine the document's Planner runs on, starts on, or dropped from. */
export function plannerHost(state: MachinePlacement | undefined): OwnMachine | undefined {
	let id = state?.planner?.machine;
	return id ? state?.machines.find(machine => machine.id === id) : undefined;
}

/** The name of the machine the document's Planner runs on: the person's own, someone else's, or the pool. */
function hostName(state: MachinePlacement | undefined) {
	if (state?.planner?.pool) return "the pool";
	return plannerHost(state)?.label ?? state?.planner?.label;
}

/** The machine button's accessible name and tooltip: where the document's Planner runs. */
export function machineButtonLabel(state: MachinePlacement | undefined): string {
	let name = hostName(state);
	if (name) return `Runs on ${name}`;
	// Waiting in the line, its place is the Planner's status to say (`plannerStatus`).
	return state?.planner?.state === "waiting" ? "Runs on: no machine yet" : "Runs on: no machine";
}

/**
 * Whether a document shows where its work runs, beside Build plan: once the person has added a
 * machine, connected or not, or the document's Planner runs or waits somewhere, as on someone
 * else's machine or the pool; before that the Machines page is the way to add one.
 */
export function showsPlacement(
	machines: readonly Pick<Machine, "id">[] | undefined,
	state?: MachinePlacement,
): boolean {
	return !!machines?.length || !!state?.planner && state.planner.state !== "none";
}

/**
 * The name the Planner's status gives the machine it is starting on, or was running on when it
 * dropped: one of the person's own, as the list names it.
 */
export function plannerRunsOn(state: MachinePlacement | undefined): string | undefined {
	return plannerMachine(state)?.label;
}

/** The person's own machine the list says the Planner is starting on or dropped from. */
function plannerMachine(state: MachinePlacement | undefined): OwnMachine | undefined {
	let planner = state?.planner;
	if (planner?.state !== "starting" && planner?.state !== "disconnected") return undefined;
	return plannerHost(state);
}

/**
 * When the machine a disconnected Planner was on was last seen, as a contact's last seen is said,
 * while it is away. Not for one that is connected: it was seen just now, and only the Planner
 * dropped.
 */
export function plannerLastSeen(state: MachinePlacement | undefined): string | undefined {
	let machine = state?.planner?.state === "disconnected" ? plannerMachine(state) : undefined;
	return machine && !machine.connected ? new Date(machine.lastSeenAt).toISOString() : undefined;
}

/**
 * What `plannerStatus` is told of the machine the Planner is on. A name, where `plannerRunsOn` has
 * one; undefined where the status says whose machine it is by login. `null` says nothing is said
 * yet: while the person's machines are loading; while the list is older than the socket's word
 * (`current` is false: it was read before the word came, so it may name a machine the Planner has
 * since left); and while the list describes another account's Planner than the page's socket does,
 * on whoever's machine. Else a word that says which machine starts it names that machine from the
 * list at once, however old the list's other news is.
 */
export function plannerMachineName(
	state: MachinePlacement | undefined,
	planner: Session.PlannerAttachment | undefined,
	viewer: string,
	loading: boolean,
	current: boolean,
): string | null | undefined {
	if (!state) return loading ? null : undefined;
	if (planner?.state !== "starting" && planner?.state !== "disconnected") return undefined;
	let listed = state.planner?.login;
	if (listed && listed.toLowerCase() !== planner.login.toLowerCase()) return null;
	let named = planner.state === "starting" ? planner.machine : undefined;
	if (named) {
		let own = state.machines.find(machine => machine.id === named);
		if (own) return own.label;
	}
	if (!current) return null;
	let name = plannerRunsOn(state);
	if (name === undefined) return undefined;
	return (state.planner?.login ?? viewer).toLowerCase() === planner.login.toLowerCase()
		? name
		: null;
}

function endpoint(room: string) {
	return `/api/documents/${encodeURIComponent(room)}/machine`;
}

async function answer(response: Response): Promise<MachinePlacement> {
	let value = await response.json();
	if (!response.ok) throw new Error(value.message ?? value.error ?? "Machines are unavailable");
	return value;
}

/** How often the placement is read again while the document is open, so states stay current. */
const REFRESH_MS = 15_000;

/** What of the person's machines a document's placement depends on: which are paired and online. */
export function presence(list: readonly Machine[] | undefined): string | undefined {
	return list
		&& list.map(machine => `${machine.id}:${machine.connected}:${machine.reauthorize}`).sort()
			.join(" ");
}

let readings = 0;

/**
 * A place in the one order that the words the page's socket says of the Planner and the reads of
 * the placement share. A read that began before a word arrived describes the Planner as it was and
 * cannot say which machine the word is of; one that began after can.
 */
export function nextReading(): number {
	return ++readings;
}

/** What the hook holds: the placement as last read, and where that read began in the order of `nextReading`. */
export type Held = { state?: MachinePlacement; read: number };

/**
 * What is held after a read that began at `began` answered `value`, the one answered before it
 * having begun at `previous`. An answer that repeats the held placement keeps the very same hold,
 * so the room that draws it renders nothing: the read's place in the order matters only when a
 * number was minted since the last read, a word of the socket's, which makes this read the first
 * to begin after it.
 */
export function afterRead(
	held: Held,
	value: MachinePlacement,
	began: number,
	previous: number,
): Held {
	if (!held.state || !sameJson(held.state, value)) return { state: value, read: began };
	return began === previous + 1 ? held : { ...held, read: began };
}

export type Placement = {
	state?: MachinePlacement;
	/** Where the read that produced `state` began in the order of `nextReading`; 0 before any. */
	read: number;
	refresh: () => void;
};

/**
 * Where a document's work runs, read on open, on focus and every 15 seconds while visible, and
 * again as soon as the page's live machine list, asked every few seconds while the document is
 * open, sees one of the person's machines go offline, come back or need pairing again. One
 * instance serves every machine button of the document, so they always agree.
 */
export function useMachinePlacement(room: string, enabled: boolean): Placement {
	let [{ state, read }, setHeld] = useState<Held>({ read: 0 });
	let generation = useRef(0);
	// Where the read answered last began; the hold follows it only when it says something new.
	let answeredAt = useRef(0);
	let refresh = useCallback(() => {
		if (!enabled || document.visibilityState === "hidden") return;
		let mine = ++generation.current;
		let began = nextReading();
		fetch(endpoint(room)).then(answer).then(
			value => {
				if (mine !== generation.current) return;
				let previous = answeredAt.current;
				answeredAt.current = began;
				setHeld(held => afterRead(held, value, began, previous));
			},
			() => {},
		);
	}, [room, enabled]);
	useEffect(() => {
		answeredAt.current = 0;
		setHeld({ read: 0 });
		if (!enabled) return;
		refresh();
		let timer = window.setInterval(refresh, REFRESH_MS);
		window.addEventListener("focus", refresh);
		document.addEventListener("visibilitychange", refresh);
		return () => {
			generation.current++;
			window.clearInterval(timer);
			window.removeEventListener("focus", refresh);
			document.removeEventListener("visibilitychange", refresh);
		};
	}, [refresh]);
	// A machine going offline or coming back changes what the buttons show.
	useEffect(() => {
		if (!enabled) return;
		let seen = presence(liveMachines.snapshot().machines);
		let unwatch = liveMachines.watch(() => {
			let now = presence(liveMachines.snapshot().machines);
			if (now === undefined || now === seen) return;
			let changed = seen !== undefined;
			seen = now;
			if (changed) refresh();
		});
		let stop = liveMachines.poll();
		return () => {
			stop();
			unwatch();
		};
	}, [enabled, refresh]);
	return { state, read, refresh };
}
