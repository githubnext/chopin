/**
 * One pool VM as a document's runner: what it is, and what each event makes of it, with the
 * effects to carry out in order. Pure: routes feed it what they observe and carry out what it says.
 *
 * The states are spare, open (leased to one document, taking its launches), closing (its document's
 * launches end there; nothing new starts, a turn included) and spent (it takes nothing ever again).
 * A VM gone (lost, revoked, or away past the recovery time) stays its document's until every copy
 * taken from it has ended, so the document leases nothing else meanwhile. Ending a Planner's copy
 * always comes before spending, and spending only follows a copy ended ok.
 */

/** How long a runner stays with nothing of its document to do before it is released. */
export const POOL_RUNNER_RELEASE_MS = 10 * 60_000;
/** How long after its lease a runner closes, so no document keeps an old image for long. */
export const POOL_RUNNER_MAX_LIFE_MS = 24 * 60 * 60_000;
/** How long a closing runner's Planner has to save its last turn after an OS switch. */
export const POOL_RUNNER_SWITCH_SAVE_MS = 10 * 60_000;
/** How long a closing runner's Planner has to save its last turn after its life or a drain. */
export const POOL_RUNNER_MAXLIFE_SAVE_MS = 60 * 60_000;
/** How long an open runner's idle Planner may leave its last turn unsaved before it is released. */
export const POOL_RUNNER_UNSAVED_MS = 4 * 60 * 60_000;
/** How long a runner may be away before it is gone, as after a restart. */
export const POOL_RUNNER_RECOVERY_MS = 2 * 60_000;

export type RunnerVm = "spare" | "open" | "closing" | "spent";
export type CloseWhy = "idle" | "max-life" | "os-switch" | "drain" | "gone";
export type Gone = "lost" | "revoked" | "away";
export type RunnerPlanner = "none" | "starting" | "idle" | "running-turn";

export type RunnerState = {
	vm: RunnerVm;
	lease?: { key: string; document: string; userId: string; at: number };
	closeWhy?: CloseWhy;
	gone?: Gone;
	connected: boolean;
	awaySince?: number;
	/** The server's drain mark. */
	draining: boolean;
	planner: RunnerPlanner;
	/** The Planner's last turn is saved, or it has run none. */
	saved: boolean;
	turnAsked: boolean;
	turnEndedAt?: number;
	idleSince?: number;
	/** Copies of launches taken from this VM whose credentials haven't ended yet. */
	copies: number;
	/** The Planner's copy is being ended. */
	stopping: boolean;
	/** Builds and investigations of its document claimed or running here. */
	runs: number;
	/** Items of its document wait for it (only while open). */
	queued: boolean;
	/** A launch of its document has started here. */
	started: boolean;
	quietSince?: number;
	/**
	 * When a starting process read it back with a Planner it may still have (`restore`): one that
	 * hasn't attached again within the recovery time has its copy ended again.
	 */
	restoredAt?: number;
	/**
	 * When a starting process read it back (`restore`): until the recovery time has passed, what
	 * ran there may not be adopted yet, so it isn't spent.
	 */
	loadedAt?: number;
};

export type RunnerEvent =
	| { type: "connected" }
	| { type: "disconnected" }
	| { type: "lease"; key: string; document: string; userId: string; kind: "planner" | "run" }
	| { type: "admit"; kind: "planner" | "run" }
	/**
	 * A launch found running there that this process didn't admit, as after a restart: it counts,
	 * open or closing, so nothing is spent under it.
	 */
	| { type: "adopt"; kind: "planner" | "run" }
	/**
	 * Its Planner attached; `saved` is what its client says of its last turn (none run: saved), and
	 * `turn` whether a turn runs on it now, one that began before its runner closed included.
	 */
	| { type: "planner-attached"; saved: boolean; turn?: "running" | "idle" }
	| { type: "run-started" }
	| { type: "run-ended" }
	| { type: "turn-asked" }
	| { type: "turn-started" }
	| { type: "turn-ended" }
	| { type: "saved"; flushed: boolean }
	| { type: "queue"; queued: boolean }
	| { type: "os-changed"; covered: boolean }
	| { type: "drained" }
	| { type: "tick" }
	| { type: "copy-ended"; ok: boolean; launch: "planner" | "run" }
	| { type: "gone"; why: Gone }
	| { type: "drain-requested" }
	| { type: "undrain-requested"; currentSize: boolean };

/**
 * What ending a Planner's copy on a VM withdraws, all of it before the VM may be spent: its
 * credential and attached link (with them its hold), its AI launches, its MCP token, its GitHub App
 * tokens and its login to the repository's database.
 */
export const PLANNER_COPY = [
	"planner-credential",
	"attached-link",
	"ai-launches",
	"mcp-token",
	"app-token",
	"db-login",
] as const;
/** What ending a build's or investigation's copy on a VM withdraws, before the VM may be spent. */
export const RUN_COPY = [
	"run-credential",
	"ai-launches",
	"mcp-token",
	"app-token",
	"db-login",
] as const;

/** What a VM's spend revokes outright, in the same step: whatever of it anyone could still use. */
export const VM_CREDENTIALS = [
	"ai-launches",
	"db-login",
	"mcp-token",
	"attached-link",
	"app-token",
] as const;

export type RunnerEffect =
	| { type: "persist-lease" }
	| { type: "hold-turn" }
	| { type: "end-planner-copy"; withdraw: typeof PLANNER_COPY }
	| { type: "end-run-copy"; count: number; withdraw: typeof RUN_COPY }
	| { type: "notice"; notice: "unsaved-dropped" }
	| { type: "requeue-or-report" }
	| { type: "revoke-credentials"; withdraw: typeof VM_CREDENTIALS }
	| { type: "persist-spend" }
	| { type: "released" }
	| { type: "announce" }
	| { type: "answer"; status: 204 | 409; error?: "machine-leased" };

/** A VM paired as a spare: connected or not, it serves nobody yet. */
export function spareRunner(connected = false): RunnerState {
	return {
		vm: "spare",
		connected,
		draining: false,
		planner: "none",
		saved: true,
		turnAsked: false,
		copies: 0,
		stopping: false,
		runs: 0,
		queued: false,
		started: false,
	};
}

/** A pool VM as storage keeps it: what a restart reads back. */
export type PersistedRunner = {
	lease?: { key: string; document: string; userId: string; at: number };
	spent: boolean;
	draining: boolean;
	/** Its connector is connected to this process now. */
	connected: boolean;
};

/**
 * A pool VM's runner as a starting process reads it back from storage (Restart → Loading → Loaded),
 * conservatively: why a runner was closing, a copy being ended, or what a gone one still held, is
 * kept nowhere, so a live runner comes back open, away from now if not connected, and with a
 * Planner it may still have there: that copy is ended again (an idempotent end) before it may be
 * spent, as a Kubernetes finalizer runs again after a restart.
 */
export function restore(persisted: PersistedRunner, now: number): RunnerState {
	let state = spareRunner(persisted.connected);
	state.draining = persisted.draining;
	if (!persisted.connected) state.awaySince = now;
	if (persisted.lease) state.lease = { ...persisted.lease };
	if (persisted.spent) {
		state.vm = "spent";
		return state;
	}
	if (persisted.lease) {
		state.vm = "open";
		state.planner = "starting";
		state.saved = false;
		state.restoredAt = now;
		state.loadedAt = now;
	}
	return state;
}

/** Whether a VM is its document's live runner: leased, not spent (a gone one too, until spent). */
export function live(state: RunnerState): boolean {
	return !!state.lease && state.vm !== "spent";
}

/** Whether a VM takes a new launch of its document now: open, not draining, not gone. */
export function admits(state: RunnerState): boolean {
	return state.vm === "open" && !state.draining && !state.gone;
}

/** How long a closing runner's Planner has to save its last turn, by why it closes. */
function saveBound(why: CloseWhy | undefined): number {
	return why === "os-switch" ? POOL_RUNNER_SWITCH_SAVE_MS : POOL_RUNNER_MAXLIFE_SAVE_MS;
}

/** Whether an open runner has nothing of its document to do: what its idle wait counts. */
function quiet(state: RunnerState): boolean {
	return state.vm === "open" && state.runs === 0 && !state.queued
		&& (state.planner === "none" || state.planner === "idle" && state.saved);
}

export function step(
	from: RunnerState,
	event: RunnerEvent,
	now: number,
): { state: RunnerState; effects: RunnerEffect[] } {
	let state: RunnerState = { ...from, ...(from.lease ? { lease: { ...from.lease } } : {}) };
	let effects: RunnerEffect[] = [];
	/** End the Planner's copy here: it stops, and what it hadn't saved may go with it. */
	let stop = (dropped: boolean) => {
		if (state.planner === "none" || state.stopping) return;
		state.stopping = true;
		state.copies++;
		effects.push({ type: "end-planner-copy", withdraw: PLANNER_COPY });
		if (dropped) effects.push({ type: "notice", notice: "unsaved-dropped" });
	};
	/** Spent, once nothing of its document holds anything live here. */
	let spend = () => {
		if (state.vm === "spent" || !state.lease) return;
		// Read back after a restart: what still runs there may not be adopted yet, unless it is gone.
		if (
			!state.gone && state.loadedAt !== undefined && now - state.loadedAt < POOL_RUNNER_RECOVERY_MS
		) return;
		if (state.vm !== "closing" && !state.gone) return;
		if (state.planner !== "none" || state.stopping || state.copies > 0) return;
		if (state.runs > 0 && !state.gone) return;
		state.vm = "spent";
		effects.push(
			{ type: "revoke-credentials", withdraw: VM_CREDENTIALS },
			{ type: "persist-spend" },
			{ type: "announce" },
		);
	};
	/** It closes: nothing new starts here, and its Planner stops once it may. */
	let close = (why: CloseWhy) => {
		state.vm = "closing";
		state.closeWhy = why;
		state.queued = false;
		delete state.quietSince;
		effects.push({ type: "announce" });
		// One read back after a restart waits to attach again, saying whether a turn runs on it, or
		// for its deadline; one dispatched here that never attached, or idle and saved, stops now.
		if (
			state.planner === "starting" && state.restoredAt === undefined
			|| state.planner === "idle" && state.saved
		) stop(false);
		spend();
	};
	switch (event.type) {
		case "connected":
			state.connected = true;
			delete state.awaySince;
			effects.push({ type: "announce" });
			break;
		case "disconnected":
			state.connected = false;
			state.awaySince ??= now;
			effects.push({ type: "announce" });
			break;
		case "lease":
			if (state.vm !== "spare" || !state.connected || state.draining || state.gone) break;
			state.vm = "open";
			state.lease = { key: event.key, document: event.document, userId: event.userId, at: now };
			effects.push({ type: "persist-lease" });
			if (event.kind === "planner") {
				state.planner = "starting";
				state.saved = true;
			} else state.runs++;
			effects.push({ type: "announce" });
			break;
		case "admit":
			if (!admits(state)) break;
			if (event.kind === "planner") {
				if (state.planner !== "none") break;
				state.planner = "starting";
				state.saved = true;
			} else state.runs++;
			effects.push({ type: "announce" });
			break;
		case "adopt":
			if (state.vm === "spent" || state.gone || !state.lease) break;
			if (event.kind === "planner") {
				if (state.planner !== "none") break;
				state.planner = "starting";
				state.saved = false;
			} else state.runs++;
			break;
		case "planner-attached":
			if (state.planner !== "starting" || !state.connected) break;
			delete state.restoredAt;
			// A turn already running when it attaches, even on a closing runner, is bound as running:
			// (g) refuses new turns, never one under way.
			state.planner = event.turn === "running" ? "running-turn" : "idle";
			state.saved = event.turn === "running" ? false : event.saved;
			// One that attaches idle and saved to a runner that closes, or is gone, stops now.
			if ((state.vm === "closing" || state.gone) && state.planner === "idle" && state.saved) {
				stop(false);
			}
			state.idleSince = now;
			state.started = true;
			effects.push({ type: "announce" });
			break;
		case "run-started":
			if (state.runs === 0 || !state.connected || state.started) break;
			state.started = true;
			effects.push({ type: "announce" });
			break;
		case "run-ended":
			if (state.runs === 0) break;
			state.runs--;
			spend();
			break;
		case "turn-asked":
			state.turnAsked = true;
			if (state.vm === "closing" || state.gone) {
				effects.push({ type: "hold-turn" });
				if (state.planner === "idle" && state.saved) stop(false);
				spend();
			}
			break;
		case "turn-started":
			// A closing runner starts no turn (g).
			if (state.vm !== "open" || state.gone || state.planner !== "idle") break;
			state.planner = "running-turn";
			state.saved = false;
			state.turnAsked = false;
			break;
		case "turn-ended":
			if (state.planner !== "running-turn") break;
			state.planner = "idle";
			state.saved = false;
			state.turnEndedAt = now;
			state.idleSince = now;
			break;
		case "saved":
			if (state.planner !== "idle") break;
			state.saved = event.flushed || state.saved;
			if (state.vm === "closing" && state.saved) stop(false);
			spend();
			break;
		case "queue":
			state.queued = state.vm === "open" && event.queued;
			break;
		case "os-changed":
			if (event.covered || state.vm !== "open") break;
			close("os-switch");
			break;
		case "drained":
			if (state.vm !== "open") break;
			close("drain");
			break;
		case "tick": {
			if (state.vm === "spent") break;
			// Away past the recovery time: gone.
			if (
				state.lease && !state.gone && !state.connected && state.awaySince !== undefined
				&& now - state.awaySince >= POOL_RUNNER_RECOVERY_MS
			) {
				return step(state, { type: "gone", why: "away" }, now);
			}
			if (state.vm === "open" && state.lease && now - state.lease.at >= POOL_RUNNER_MAX_LIFE_MS) {
				close("max-life");
				break;
			}
			// A Planner read back that hasn't attached again by the deadline: its copy is ended again,
			// so its document's next turn may start here.
			if (
				state.planner === "starting" && state.restoredAt !== undefined
				&& now - state.restoredAt >= POOL_RUNNER_RECOVERY_MS
			) {
				delete state.restoredAt;
				stop(false);
			}
			if (state.vm === "open" && state.runs === 0 && !state.queued) {
				let unsaved = state.planner === "idle" && !state.saved && state.idleSince !== undefined
					&& now - state.idleSince >= POOL_RUNNER_UNSAVED_MS;
				let released = state.quietSince !== undefined
					&& now - state.quietSince >= POOL_RUNNER_RELEASE_MS;
				if (unsaved || released) {
					state.vm = "closing";
					state.closeWhy = "idle";
					delete state.quietSince;
					effects.push({ type: "announce" });
					stop(unsaved && !released);
					effects.push({ type: "released" });
					spend();
					break;
				}
			}
			// A closing runner's Planner idle and saved stops, whichever event came last.
			if (state.vm === "closing" && state.planner === "idle" && state.saved) stop(false);
			// The save bound on a closing runner: what it hadn't saved goes.
			if (
				state.vm === "closing" && state.planner === "idle" && !state.saved
				&& now - (state.turnEndedAt ?? state.idleSince ?? now) >= saveBound(state.closeWhy)
			) {
				stop(true);
			}
			// A spend that couldn't be carried out yet is asked again.
			spend();
			break;
		}
		case "copy-ended":
			if (!event.ok) {
				// Never spent on a failed end: it is ended again later.
				if (event.launch === "planner" && state.stopping) {
					effects.push({ type: "end-planner-copy", withdraw: PLANNER_COPY });
				}
				break;
			}
			if (state.copies > 0) state.copies--;
			if (event.launch === "planner") {
				state.planner = "none";
				state.stopping = false;
				state.saved = true;
				delete state.idleSince;
				delete state.restoredAt;
			}
			spend();
			break;
		case "gone":
			if (state.vm === "spent" || state.gone) break;
			if (!state.lease) {
				// A spare that goes serves nobody: it is spent.
				state.gone = event.why;
				state.vm = "spent";
				effects.push(
					{ type: "revoke-credentials", withdraw: VM_CREDENTIALS },
					{ type: "persist-spend" },
					{ type: "announce" },
				);
				break;
			}
			state.gone = event.why;
			state.closeWhy = "gone";
			if (state.vm === "open") state.vm = "closing";
			state.queued = false;
			delete state.quietSince;
			effects.push({ type: "requeue-or-report" });
			if (state.planner !== "none" && !state.stopping) {
				state.stopping = true;
				state.copies++;
				effects.push({ type: "end-planner-copy", withdraw: PLANNER_COPY });
			}
			if (state.runs > 0) {
				state.copies += state.runs;
				effects.push({ type: "end-run-copy", count: state.runs, withdraw: RUN_COPY });
				state.runs = 0;
			}
			effects.push({ type: "announce" });
			spend();
			break;
		case "drain-requested":
			if (live(state)) effects.push({ type: "answer", status: 409, error: "machine-leased" });
			else {
				state.draining = true;
				effects.push({ type: "answer", status: 204 });
			}
			break;
		case "undrain-requested":
			if (state.draining && state.vm === "spare" && event.currentSize) state.draining = false;
			effects.push({ type: "answer", status: 204 });
			break;
	}
	if (quiet(state)) state.quietSince ??= now;
	else delete state.quietSince;
	return { state, effects };
}
