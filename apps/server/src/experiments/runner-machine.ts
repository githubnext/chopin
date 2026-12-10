/**
 * One pool VM as a document's runner: what it is, and what each event makes of it, with the
 * effects to carry out in order. Pure: routes feed it what they observe and carry out what it says.
 *
 * The states are spare, open (leased to one document, taking its launches), closing (its document's
 * launches end there; nothing new starts, a turn included) and spent (it takes nothing ever again).
 * A VM gone (lost, revoked, or away past the recovery time) stays its document's until every copy
 * taken from it has ended, so the document leases nothing else meanwhile. Ending a Planner's copy
 * always comes before spending, and spending only follows a copy ended ok. Nothing Chopin decides
 * (idle time, a runner's life, a drain, a change of its document's needs) ends a Planner's copy
 * that holds files it hasn't saved: an open runner isn't released while it does, and a closing one
 * keeps it, and runs that Planner's turns (`keepsTurns`), until a save covers them, however long
 * that takes. Only its machine gone, or a restart that can't confirm the save, ends such a copy,
 * and its people are told.
 *
 * What a runner owes that can fail (ending a copy, revoking its credentials, spending it in storage)
 * stays in its state (`pending`) until its caller says it is done (`effect-done`), as a controller
 * reconciles until its work is done: one that failed is still owed, and is carried out again. A
 * runner is spent only once storage says so.
 *
 * A spare may instead be leased as a builder (`BuilderLease`): it runs one base build of a
 * repository, for no document, and is spent once that build ends. A builder never takes a launch,
 * and a runner never becomes a builder, since nothing returns to spare. It is the one timer that
 * cuts work under way: at `POOL_BUILDER_LIFE_MS` a builder whose build still goes is let go, as
 * nothing it builds can be recorded after its lease ends. Its document-less build is nobody's turn.
 *
 * Two clocks time it. A lease's and a builder's start (`lease.at`, `builder.at`) are instants the
 * server's clock gave, as storage keeps them, and its life (`POOL_RUNNER_MAX_LIFE_MS`,
 * `POOL_BUILDER_LIFE_MS`) runs on that clock (`now`). Every wait that lives only in this process
 * (away, starting, idle, quiet, signed out, read back) is timed on its monotonic clock (`mono`), so
 * a step of the wall clock neither cuts one short nor stretches it: none of them is kept in storage,
 * and a restart starts each again (`restore`).
 */

import { poolLabels } from "./pool-labels";
import type { RunnerOs } from "@chopin/protocol/pool-size";

/**
 * How long a runner of each OS stays with nothing of its document to do before it is released
 * when snapshot images (`SNAPSHOT_IMAGES`) are on, as a Devin session sleeps: "Devin sleeps
 * automatically after 5 minutes of inactivity by default. Some sessions, such as those on Windows
 * or GPU machines, may sleep after 30 minutes of inactivity instead." The next message wakes it on
 * a runner, from what it saved.
 */
export const POOL_RUNNER_RELEASE_MS: Readonly<Record<RunnerOs, number>> = Object.freeze({
	linux: 5 * 60_000,
	windows: 30 * 60_000,
});
/**
 * A runner's release time (passed to `step` as `releaseMs`): an operator's
 * `POOL_RUNNER_RELEASE_MINUTES` where one is set, for every OS alike, as Devin's enterprise timeout
 * "applies to every session type"; else `POOL_RUNNER_RELEASE_MS[os]` when snapshot images
 * (`fastWake`) are on, or `POOL_RUNNER_RELEASE_MS.windows` (30 minutes) while they are off so
 * runners without fast snapshot wake don't sleep after 5 minutes.
 */
export function releaseMsFor(os: RunnerOs, operatorMs?: number, fastWake = true): number {
	return operatorMs ?? (fastWake ? POOL_RUNNER_RELEASE_MS[os] : POOL_RUNNER_RELEASE_MS.windows);
}
/**
 * A runner's release time from its machine's capability labels as its connection gave them now
 * (`releaseMsFor`). A machine with no connection now, or whose labels name no OS, gets the longest
 * time, Windows's: nothing is placed on a machine without an OS label, and a machine away closes as
 * lost before any release time passes, so neither is ever released sooner than it would be.
 */
export function runnerReleaseTime(
	capabilities: readonly string[] | undefined,
	operatorMs?: number,
	fastWake = true,
): number {
	let labels = poolLabels(capabilities);
	return releaseMsFor(labels.ok ? labels.labels.os : "windows", operatorMs, fastWake);
}
/**
 * How long after its lease a runner takes new work, so no document keeps an old image for long.
 * Past it, the runner closes: it starts nothing new, what runs there (a turn, a build, an
 * investigation) runs to its end however long, as a Devin session runs as long as its work, and
 * its document's next turn or run wakes on another runner, from what it saved. A Planner there
 * with files it hasn't saved stays, and its turns run there, until a save covers them (`keepsTurns`).
 */
export const POOL_RUNNER_MAX_LIFE_MS = 12 * 60 * 60_000;
/**
 * How long a closing runner's next turn waits for its Planner's client to say whether the turn
 * before it is saved, where the client says so of each turn (`awaitsSaveWord`). A save lands in
 * seconds, and a person's next message only later, so the save comes first: the Planner stops, the
 * runner is spent, and the turn runs on the document's next runner. Once the word says the turn
 * isn't saved, or the wait passes with no word, the turn runs on the closing runner, as no save is
 * coming. Without the wait, a person who keeps asking could start each turn before the save of the
 * one before lands, and the runner would never be spent.
 */
export const POOL_RUNNER_SAVE_WAIT_MS = 30_000;
/**
 * The whole minutes an operator may set `POOL_RUNNER_RELEASE_MINUTES` to: the range Devin lets an
 * enterprise set its sessions' sleep timeout to.
 */
export const POOL_RUNNER_RELEASE_MINUTES = { least: 5, most: 120 } as const;
/** How long a runner may be away before it is gone, as after a restart. */
export const POOL_RUNNER_RECOVERY_MS = 2 * 60_000;
/**
 * How long a Planner dispatched to a runner may take to attach before the runner closes, its copy
 * ends and its document takes a fresh VM: five times the patience a machine's Planner gets before
 * its people are told it isn't answering (`PLANNER_PATIENCE_MS`), as a deployment's progress
 * deadline is to its rollout.
 */
export const POOL_RUNNER_START_DEADLINE_MS = 10 * 60_000;
/**
 * How long a builder's lease lasts: no base is recorded from it after that, so a builder whose
 * build is still going then is let go, as its build can come to nothing.
 */
export const POOL_BUILDER_LIFE_MS = 60 * 60_000;

export type RunnerVm = "spare" | "open" | "closing" | "spent";
export type CloseWhy =
	| "idle"
	| "max-life"
	| "needs-change"
	| "drain"
	| "gone"
	| "start-deadline"
	/** A builder's one base build ended. */
	| "built";
export type Gone = "lost" | "revoked" | "away";
export type RunnerPlanner = "none" | "starting" | "idle" | "running-turn";

/** Whose runner a VM is: its runner key, document and requester. */
export type RunnerLease = { key: string; document: string; userId: string };

/**
 * A builder's lease: the id of the one base build it was leased for, and when, on this process's
 * clock. `ended` where a restart read it back already over by storage's clock: `built`, its base
 * recorded before its machine was spent, or `over`, its lease ended or let go.
 */
export type BuilderLease = { id: string; at: number; ended?: "built" | "over" };

export type RunnerState = {
	vm: RunnerVm;
	lease?: RunnerLease & { at: number };
	/** Leased as a builder instead (never with `lease`): no document's runner, ever. */
	builder?: BuilderLease;
	closeWhy?: CloseWhy;
	gone?: Gone;
	connected: boolean;
	awaySince?: number;
	/** The server's drain mark. */
	draining: boolean;
	planner: RunnerPlanner;
	/** The Planner's last turn is saved, or it has run none. */
	saved: boolean;
	/**
	 * Until when its client's word on whether the Planner's last turn is saved is waited for, on the
	 * monotonic clock (`awaitsSaveWord`): set once the turn ends with the word due, and cleared once
	 * the word comes, or the wait passes (`saveWaitDone`).
	 */
	saveWordDue?: number;
	/** The wait for the word on the Planner's last turn is over: it isn't waited for again. */
	saveWaitDone?: true;
	turnAsked: boolean;
	turnEndedAt?: number;
	idleSince?: number;
	unsentTurn?: {
		id: string;
		saved: boolean;
		savedUnknown?: true;
		turnEndedAt?: number;
		idleSince?: number;
		/** The wait for the word on the turn before, as it was: an unsent turn gives it back. */
		saveWordDue?: number;
		saveWaitDone?: true;
	};
	/** What it owes, in order, until each is done (`effect-done`). */
	pending: PendingEffect[];
	/** Copies of launches taken from this VM whose credentials haven't ended yet (from `pending`). */
	copies: number;
	/** The Planner's copy is being ended (from `pending`). */
	stopping: boolean;
	/** Builds and investigations of its document claimed or running here. */
	runs: number;
	/** Items of its document wait for it (only while open). */
	queued: boolean;
	/** A launch of its document has started here. */
	started: boolean;
	quietSince?: number;
	/**
	 * A launch of its document began here (`RunnerFacts.claimed`): once its machine's last connection
	 * ends, it is waited for only where its connector said goodbye, its builds and investigations
	 * running there ended first (`runs-lost`, `awaitsConnection`).
	 */
	claimed?: true;
	/** When its Planner last attached here, which the server's log of its close says. */
	attachedAt?: number;
	/**
	 * Its document went unused (`unused`): once nothing of it is left to do here, it is released at
	 * its next tick, without waiting out the release time. Its document used again clears it.
	 */
	unused?: true;
	/**
	 * When a starting process read it back with a Planner it may still have (`restore`): one that
	 * hasn't attached again within the recovery time has its copy ended again.
	 */
	restoredAt?: number;
	/**
	 * Its connector said, after that restart, that it runs the Planner (`planner-reported`): it gets
	 * the start deadline instead of the recovery time to attach again, so a turn running there isn't
	 * cut while its link backs off reconnecting.
	 */
	reported?: true;
	/**
	 * When a starting process read it back (`restore`): until the recovery time has passed, what
	 * ran there may not be adopted yet, so it isn't spent.
	 */
	loadedAt?: number;
	/**
	 * Its Planner's last turn may not have been saved, as nothing tells after a restart: read back so,
	 * it stays so until a turn of it ends (unsaved then) or is flushed (saved).
	 */
	savedUnknown?: true;
	/**
	 * When the Planner dispatched here began starting (not one read back after a restart): one
	 * that hasn't attached by `POOL_RUNNER_START_DEADLINE_MS` closes the runner.
	 */
	startingSince?: number;
	/**
	 * Since when the person its Planner runs for has held no live sign-in in this process, as it
	 * last observed (`RunnerFacts.signedIn`). A Planner runs on its person's sign-in alone, so one
	 * starting here meanwhile can't: it waits as an idle one does (`quiet`), released by the same
	 * clock, and never misses its start deadline for that, unless its machine said it failed to
	 * start it there (`startFault`).
	 */
	signedOutSince?: number;
	/**
	 * Its connector said the Planner starting here failed to start for the machine's sake: its start
	 * deadline counts even while its person is signed out.
	 */
	startFault?: true;
};

export type RunnerEvent =
	| { type: "connected" }
	| { type: "disconnected" }
	| { type: "lease"; key: string; document: string; userId: string; kind: "planner" | "run" }
	/** A spare leased as a builder, for the base build of builder lease `builder`. */
	| { type: "lease"; kind: "builder"; builder: string }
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
	/**
	 * Its connector says a builder's build ended without making a base: it closes as a start that
	 * failed does, so the pool's scaler holds off as for any VM where work can't start.
	 */
	| { type: "build-failed" }
	/**
	 * What storage's clock says of a builder's lease, asked once this process's clock says its time is
	 * up (`builderDue`): that it still runs, to `endsAt` on this process's clock (the time storage
	 * gave it left, counted from before storage was asked); or that it ended, `built` with its base
	 * recorded, or `over`.
	 */
	| { type: "builder-lease"; endsAt: number }
	| { type: "builder-lease"; ended: "built" | "over" }
	| { type: "turn-asked" }
	/**
	 * A turn of its Planner is about to be sent: held (`hold-turn`) where the runner starts nothing
	 * new now, its life up by the clock included; else running from now, so a close that comes before
	 * it is sent keeps it to its end. Its check and its start are this one step.
	 */
	| { type: "turn-begin"; turn?: string }
	| { type: "turn-unsent"; turn: string }
	| { type: "turn-sent" }
	| { type: "turn-started" }
	| { type: "turn-ended" }
	/**
	 * Its client said whether the Planner's last turn is saved (`flushed`): or, `flushed` false, that
	 * no word on it is coming any more.
	 */
	| { type: "saved"; flushed: boolean }
	/** Its client will say whether the Planner's last turn, ended unsaved, is saved, and hasn't yet. */
	| { type: "save-awaited" }
	| { type: "queue"; queued: boolean }
	/**
	 * What its document needs changed: one it no longer has (`covered` false) closes it. Never its OS
	 * once the document's Planner has started, which only a new Planner runs on another.
	 */
	| { type: "needs-changed"; covered: boolean }
	| { type: "drained" }
	| { type: "tick" }
	/**
	 * Its document went unused: nobody has had it open, and its Planner has answered nobody, for its
	 * runner's release time (`plannersIdle`).
	 */
	| { type: "unused" }
	/**
	 * Someone has its document in view with focus now (`plannerFocused`): an open runner's release
	 * time starts again from now, as activity does. It leases, wakes and reopens nothing.
	 */
	| { type: "focused" }
	/** Its caller carried out what it owed first of that kind, ok or not: one not ok is still owed. */
	| { type: "effect-done"; effect: PendingEffect["type"]; ok: boolean }
	/** Its Planner left it another way (moved, or yielded): whoever moved it ends its copy here. */
	| { type: "planner-left" }
	| { type: "gone"; why: Gone }
	/**
	 * Its connector stopped, saying goodbye, while the VM stays: the builds and investigations there
	 * ran under its process and ended with it, so each goes back in line or ends saying so, as a lost
	 * machine's do, once its copy there ends. Its Planner waits for the next connection
	 * (`awaitsConnection`).
	 */
	| { type: "runs-lost" }
	/** The scaler or an operator asks to drain it: never a document's runner. */
	| { type: "drain-requested" }
	/** ... to lift the drain: only from a spare made at its OS's size now (`currentSize`). */
	| { type: "undrain-requested"; currentSize: boolean }
	/**
	 * ... to retire it: never a document's runner, nor one whose spend isn't done, nor one not
	 * drained (`draining`: the server's mark or its connector's word).
	 */
	| { type: "retire-requested"; draining: boolean }
	/**
	 * Its connector says it runs its document's Planner (its Planner poll's `planners`), as one told
	 * to start it just before a hand-over says while still starting, with nothing stored to show it.
	 */
	| { type: "planner-reported" }
	/**
	 * Its connector says the backend of the Planner dispatched here exited before it attached: a
	 * start that has failed, which closes the runner at once, as its start deadline would.
	 */
	| { type: "start-failed" }
	/**
	 * Its connector says the backend of the Planner dispatched here exited once before it attached,
	 * for the machine's sake: its start deadline counts whoever is signed in.
	 */
	| { type: "start-fault" }
	/** Whether the person its Planner runs for holds a live sign-in in this process now. */
	| { type: "sign-in"; live: boolean }
	/**
	 * What the routes see of it and its document's work now, read just before: whatever of it has
	 * changed since it last heard is told it, in order, so nothing is decided on stale facts.
	 */
	| { type: "observed"; facts: RunnerFacts };

/** What the routes see of a runner, and of its document's work, at one moment (`observed`). */
export type RunnerFacts = {
	/** Its connector is connected. */
	connected: boolean;
	/** The line placed the document's Planner here, told this machine to run it, or its link is here. */
	placed: boolean;
	/** The routes are ending the Planner's copy here. */
	stopping: boolean;
	/** The Planner's link is held here ... */
	here: boolean;
	/** ... and attached. */
	attached: boolean;
	/** A turn runs on it. */
	turnRunning: boolean;
	/** A turn is starting on it: let by its runner (`turn-begin`), and not yet sent nor failed. */
	turnStarting: boolean;
	/** It waits on a question. */
	waiting: boolean;
	/** A turn has run on its link. */
	ranTurn: boolean;
	/** Its client says its last turn's files are saved (`portable-idle`). */
	portable: boolean;
	/**
	 * Its client says whether each turn's files are saved, and hasn't said it of the Planner's last
	 * turn yet (absent: false).
	 */
	saveWordAwaited?: boolean;
	/** The builds and investigations of its document there, but those lost with it. */
	runs: number;
	/** One of them has started there. */
	runStarted: boolean;
	/**
	 * A launch of its document began here, whatever it has come to since: a build or investigation
	 * claimed there, or a Planner whose link was held here.
	 */
	claimed: boolean;
	/** Work of its document waits in line. */
	queued: boolean;
	/** An operator revoked its machine. */
	revoked: boolean;
	/** Its connector drains, or the server's mark does. */
	drained: boolean;
	/** It has what its document needs. */
	covered: boolean;
	/** The person its document's Planner runs for here holds a live sign-in in this process. */
	signedIn: boolean;
};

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

/**
 * What a runner owes until its caller says it is done (`effect-done`): its Planner's copy ended, a
 * run's copy ended (one each), its credentials revoked, and then its spend written to storage.
 */
export type PendingEffect =
	| { type: "end-planner-copy"; withdraw: typeof PLANNER_COPY }
	| { type: "end-run-copy"; withdraw: typeof RUN_COPY }
	| { type: "revoke-credentials"; withdraw: typeof VM_CREDENTIALS }
	| { type: "persist-spend" };

/**
 * What a step asks of its caller, in order: what it owes from now on (also kept in `pending`, from
 * where it is carried out), and what is carried out at once.
 */
export type RunnerEffect =
	| PendingEffect
	/** Its lease, written to storage before the step is committed: a runner's, or a builder's. */
	| { type: "persist-lease"; lease?: RunnerLease; builder?: string }
	/** The server's drain mark, written to storage before the step is committed. */
	| { type: "persist-drain"; draining: boolean }
	/** A Planner just placed has nothing unsaved: so stored, as its runner's Planner's saved state. */
	| { type: "persist-placed" }
	/**
	 * A turn asked of its Planner waits: for its document's next runner, or for its Planner's word on
	 * its last turn, on a runner that Planner keeps (`awaitsSaveWord`), till the wait due by
	 * `saveWordDue` ends.
	 */
	| { type: "hold-turn"; saveWordDue?: number }
	/**
	 * The wait for its Planner's word on the turn before ended with no save (no word came in time, the
	 * word says unsaved, or another turn or link took over): what a check held for that word
	 * (`turnHeldAt`) may run there now (`document`, filled in as the step ends).
	 */
	| { type: "resume-turns"; document?: string }
	/**
	 * What its document's people are told (`document`, filled in as the step ends): files its Planner
	 * hadn't saved were dropped as it closed for `why`, or, after a restart, may have been; it
	 * didn't start: by its deadline, or its backend exited first (`start-failed`); or it was let go
	 * while the person its Planner runs for wasn't signed in (`signed-out`).
	 */
	| {
		type: "notice";
		notice:
			| "unsaved-dropped"
			| "unconfirmed-dropped"
			| "start-deadline"
			| "start-failed"
			| "signed-out";
		why?: CloseWhy;
		document?: string;
	}
	/** Its document's Planner started there: it attached. */
	| { type: "planner-started"; document?: string }
	/** What the line admitted there leaves it, to go back in line or be reported: only runs, with `kind`. */
	| { type: "requeue-or-report"; kind?: "run" }
	/** The Planner its connector reports is adopted there, as its lease says the runner is its. */
	| { type: "adopt-reported"; lease: RunnerLease }
	| { type: "released"; document?: string }
	/**
	 * It closed, once in its life, for `why`: what the server's log says of it, with how long ago
	 * it was leased and its Planner last attached there (none if it never did). A builder names its
	 * builder lease instead of a document.
	 */
	| {
		type: "closed";
		why: CloseWhy;
		document?: string;
		builder?: string;
		leasedMs: number;
		attachedMs?: number;
	}
	| { type: "announce"; document?: string }
	| { type: "answer"; status: 204 | 409; error?: "machine-leased" | "machine-not-drained" };

/**
 * Whether the Planner dispatched to an open runner (not one read back after a restart) is still
 * starting there: its start deadline runs.
 */
export function startingDispatched(state: RunnerState) {
	return state.vm === "open" && state.planner === "starting" && state.startingSince !== undefined;
}

/**
 * Whether the Planner dispatched to an open runner waits there for its person to sign in again:
 * starting, it can't until they are back.
 */
export function waitsForSignIn(state: RunnerState) {
	return startingDispatched(state) && state.signedOutSince !== undefined;
}

/** A VM paired as a spare: connected or not, it serves nobody yet. */
export function spareRunner(connected = false): RunnerState {
	return {
		vm: "spare",
		connected,
		draining: false,
		planner: "none",
		saved: true,
		turnAsked: false,
		pending: [],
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
	/** Its builder lease, where it was leased as a builder instead. */
	builder?: BuilderLease;
	spent: boolean;
	draining: boolean;
	/** Its connector is connected to this process now. */
	connected: boolean;
	/** Whether its Planner's last turn is saved, as stored; none where that isn't known. */
	plannerSaved?: boolean;
	/**
	 * Storage holds a record of a Planner placed or turning here (`plannerRecord`). A runner leased
	 * for a build alone has none.
	 */
	plannerKnown?: boolean;
};

/**
 * A pool VM's runner as a starting process reads it back from storage (Restart → Loading → Loaded),
 * conservatively: why a runner was closing, a copy being ended, or what a gone one still held, is
 * kept nowhere, so a live runner comes back open, away from now if not connected, and with a
 * Planner it may still have there: that copy is ended again (an idempotent end) before it may be
 * spent, as a Kubernetes finalizer runs again after a restart. A builder comes back a builder, with
 * no Planner, its build taken as still running there until its machine says it ended or is gone, or
 * its lease ends; one storage's clock says already ended (`ended`) closes at its first tick.
 */
export function restore(persisted: PersistedRunner, mono: number): RunnerState {
	let state = spareRunner(persisted.connected);
	state.draining = persisted.draining;
	if (!persisted.connected) state.awaySince = mono;
	if (persisted.builder) {
		state.builder = { ...persisted.builder };
		if (persisted.spent) {
			state.vm = "spent";
			return state;
		}
		state.vm = "open";
		state.runs = 1;
		state.started = true;
		state.loadedAt = mono;
		return state;
	}
	if (persisted.lease) state.lease = { ...persisted.lease };
	if (persisted.spent) {
		state.vm = "spent";
		return state;
	}
	if (persisted.lease) {
		state.vm = "open";
		state.planner = "starting";
		// As stored: saved, or ended not saved; not known where a turn had started since, or nothing
		// was stored. With no record of a Planner here, as on a runner leased for a build alone, the
		// Planner it may have is ended as conservatively, with nothing of its to tell.
		state.saved = persisted.plannerKnown === false || persisted.plannerSaved === true;
		if (persisted.plannerKnown !== false && persisted.plannerSaved === undefined) {
			state.savedUnknown = true;
		}
		state.restoredAt = mono;
		state.loadedAt = mono;
	}
	return state;
}

/**
 * Whether a VM is its document's live runner, or a live builder: leased, not spent (a gone one
 * too, until spent).
 */
export function live(state: RunnerState): boolean {
	return (!!state.lease || !!state.builder) && state.vm !== "spent";
}

/** Whether focus on its document keeps a VM awake: open and connected, draining or not. */
export function awake(state: RunnerState): boolean {
	return state.vm === "open" && !state.gone;
}

/** Whether a VM takes a new launch of its document now: open, not draining, not gone, no builder. */
export function admits(state: RunnerState): boolean {
	return state.vm === "open" && !state.draining && !state.gone && !state.builder;
}

export function canTransmitTurn(state: RunnerState): boolean {
	return live(state) && !state.gone && !state.stopping && state.planner === "running-turn";
}

export function savedBeforeUnsentTurn(state: RunnerState, turn: string): boolean | undefined {
	let prior = state.unsentTurn;
	return prior?.id === turn && !prior.savedUnknown ? prior.saved : undefined;
}

/** Whether a VM's spend is owed: it is spent once storage says so, and adopts nothing meanwhile. */
export function spending(state: RunnerState): boolean {
	return state.pending.some(effect => effect.type === "persist-spend");
}

/** Whether a VM is spent: it takes nothing ever again. */
export function spent(state: RunnerState): boolean {
	return state.vm === "spent";
}

/**
 * Why a runner closed, while it closes or once it is spent, as this process saw it: "start-deadline"
 * for a Planner that never attached. One read back after a restart doesn't say.
 */
export function runnerCloseWhy(state: RunnerState): CloseWhy | undefined {
	return state.vm === "closing" || state.vm === "spent" ? state.closeWhy : undefined;
}

/** Whose live runner a VM is, if it is one: never a builder's. */
export function runnerLease(state: RunnerState): RunnerLease | undefined {
	if (!live(state) || !state.lease) return undefined;
	return { key: state.lease.key, document: state.lease.document, userId: state.lease.userId };
}

/** The builder lease a VM is the live builder of, if it is one. */
export function builderOf(state: RunnerState): string | undefined {
	return live(state) ? state.builder?.id : undefined;
}

/**
 * Whether a VM holds builder lease `id` now: leased as its builder, open or closing, its spend not
 * owed, and not gone. What a builder's report is checked against.
 */
/**
 * Whether a builder's lease time is up by this process's clock, so storage's clock is asked whether it
 * is (`builder-lease`): this process's clock alone never ends it.
 */
export function builderDue(state: RunnerState, now: number): boolean {
	return !!state.builder && state.vm === "open" && !state.builder.ended
		&& now - state.builder.at >= POOL_BUILDER_LIFE_MS;
}

export function builds(state: RunnerState, id: string): boolean {
	return state.builder?.id === id && (state.vm === "open" || state.vm === "closing")
		&& !spending(state) && !state.gone;
}

/** The document a VM is the live runner of, if it is one. */
export function runnerDocument(state: RunnerState): string | undefined {
	return runnerLease(state)?.document;
}

/** Whether a VM is the live runner of key `key`. */
export function runnerOfKey(state: RunnerState, key: string): boolean {
	return live(state) && state.lease?.key === key;
}

/**
 * Whether a VM holds a launch of runner key `key` now: leased to it, open or closing, its spend not
 * owed, and not gone. What a credential asked for there is checked against.
 */
export function holds(state: RunnerState, key: string): boolean {
	return state.lease?.key === key && (state.vm === "open" || state.vm === "closing")
		&& !spending(state) && !state.gone;
}

/**
 * Whether storage's record of a VM may replace its runner here, as a read back of a lease write that
 * may have landed unheard does: no live runner, not spent, and owing nothing, so nothing it holds
 * here is lost. A draining or gone spare may: storage holds its drain mark too.
 */
export function readableBack(state: RunnerState): boolean {
	return !live(state) && !spent(state) && state.pending.length === 0;
}

/** Whether a VM is a spare a document may lease: unleased, not draining, gone or being spent. */
export function spare(state: RunnerState): boolean {
	return state.vm === "spare" && !state.draining && !state.gone && state.pending.length === 0;
}

/**
 * Whether a VM's Planner there holds what it hasn't saved, as its record here says: its last turn,
 * ended or running, not saved since, or read back after a restart as not saved.
 */
export function plannerUnsaved(state: RunnerState): boolean {
	return live(state) && state.planner !== "none" && !state.saved;
}

/** Whether a launch of its document has started on a VM (its Planner attached, or a run started). */
export function launched(state: RunnerState): boolean {
	return state.started;
}

/**
 * Whether nothing of its document has begun on a VM, so one whose machine's last connection ended
 * may be waited for: an open runner this process leased (not one read back after a restart, which
 * ran before it), where no Planner attached, nor was held, and no build or investigation was
 * claimed, as it last observed (`claimed`). Its machine is away until it connects again, or gone
 * past the recovery time. The one test of it the routes make, on every way a connection ends.
 */
export function nothingStarted(state: RunnerState): boolean {
	return state.vm === "open" && !state.started && !state.claimed && !state.gone
		&& state.loadedAt === undefined;
}

/**
 * Whether a VM whose machine's last connection ended is waited for, away for
 * `POOL_RUNNER_RECOVERY_MS`, for the same machine's next connection to take it up: nothing of its
 * document began there (`nothingStarted`), however the connection ended; or its connector said
 * goodbye as it ended it (`farewell`), as it does as it stops, and no build or investigation is
 * there any more. A connector's restart (`systemctl --user restart chopin`) ends its Planner with
 * its process but leaves the VM, and the image its files are on, where they were: its next
 * connection starts the Planner again there, on those files. A build or investigation there ends
 * with its connector's process, so it goes back in line or ends saying so first, as a lost
 * machine's do (`runs-lost`, `plannerAwaits`). A connection that went silent may be a VM lost, so
 * is not waited for then, nor is a runner gone or being spent.
 */
export function awaitsConnection(state: RunnerState, farewell: boolean): boolean {
	if (nothingStarted(state)) return true;
	return farewell && plannerAwaits(state) && state.runs === 0;
}

/**
 * Whether a VM whose connector said goodbye as its machine's last connection ended keeps its
 * Planner waited for once the builds and investigations there have ended (`awaitsConnection`):
 * live, away, not gone, nor being spent.
 */
export function plannerAwaits(state: RunnerState): boolean {
	return live(state) && !state.connected && !state.gone && !spending(state);
}

/**
 * Whether a runner read back after a restart, still live, may have a Planner its connector says it
 * runs adopted there: one it hasn't heard from since.
 */
export function adoptable(state: RunnerState): boolean {
	return live(state) && state.restoredAt !== undefined && !spending(state) && !state.gone;
}

/** Whether a VM may be retired: not a live runner, owing nothing, and drained (or spent). */
export function mayRetire(state: RunnerState, draining: boolean): boolean {
	return !live(state) && state.pending.length === 0 && (draining || state.vm === "spent");
}

/**
 * Whether a VM's credentials may be revoked for its spend now: no copy the line took from it is
 * left (`copies`), and no build of its document runs there (`runs`) unless the VM is gone.
 */
export function mayRevoke(state: RunnerState, copies: boolean, runs: number): boolean {
	return !copies && (!!state.gone || runs === 0);
}

/** What a VM owes first, if anything: what is carried out next (`effect-done`). */
export function owed(state: RunnerState): PendingEffect | undefined {
	return state.pending[0];
}

/** Whether a VM owes an effect of `type`. */
export function owes(state: RunnerState, type: PendingEffect["type"]): boolean {
	return state.pending.some(effect => effect.type === type);
}

/**
 * Whether a live runner starts nothing new now, a turn included: it closes or is gone, or it is
 * open and its life is up, or it no longer has what its document needs (`covered` false), whether
 * or not an event has told it yet. From what it is, the time, and its document's needs alone.
 */
export function closingAt(state: RunnerState, now: number, covered: boolean): boolean {
	if (!live(state)) return false;
	if (state.vm === "closing" || state.gone) return true;
	return state.vm === "open"
		&& (!covered || !!state.lease && now - state.lease.at >= POOL_RUNNER_MAX_LIFE_MS);
}

/**
 * Whether a runner's idle Planner holds files it hasn't saved (its last turn not saved, or not
 * known saved) on a machine still there: it keeps its runner, and its turns run there even as the
 * runner closes, until a save covers them, so a close never drops them nor leaves its document
 * waiting for a runner it can't have.
 */
export function keepsTurns(state: RunnerState): boolean {
	return live(state) && !state.gone && state.planner === "idle" && !state.saved;
}

/**
 * Whether a runner's Planner that keeps it (`keepsTurns`) waits for its client's word on whether
 * its last turn is saved, at `mono` on the monotonic clock (`POOL_RUNNER_SAVE_WAIT_MS`).
 */
export function awaitsSaveWord(state: RunnerState, mono: number): boolean {
	return keepsTurns(state) && state.saveWordDue !== undefined && mono < state.saveWordDue;
}

/**
 * The deadline, on the monotonic clock, of the wait for a runner's Planner's word on its last turn,
 * while that wait is under way and the Planner keeps the runner (`keepsTurns`): the wait a check held
 * for that word is held for. None otherwise.
 */
export function saveWordWait(state: RunnerState): number | undefined {
	return keepsTurns(state) ? state.saveWordDue : undefined;
}

/**
 * Whether a turn asked of a runner's Planner waits: the runner starts nothing new now
 * (`closingAt`), and its Planner doesn't keep it (`keepsTurns`), so the turn waits for its
 * document's next runner; or the Planner keeps it but its word on its last turn is due
 * (`awaitsSaveWord`), so the turn waits for that word, `mono` being the monotonic clock's now.
 */
export function turnHeldAt(
	state: RunnerState,
	now: number,
	covered: boolean,
	mono: number = now,
): boolean {
	return closingAt(state, now, covered) && (!keepsTurns(state) || awaitsSaveWord(state, mono));
}

/** Whether an owed effect ends a copy of a launch taken from the VM. */
function endsCopy(effect: PendingEffect): boolean {
	return effect.type === "end-planner-copy" || effect.type === "end-run-copy";
}

/**
 * Whether an open runner has nothing of its document to do: what its idle wait counts. A Planner
 * starting while its person is signed out does nothing until they are back. A Planner counts only
 * known saved: one read back after a restart, or adopted, whose save isn't known keeps its runner
 * (its restart deadline aside).
 */
function quiet(state: RunnerState): boolean {
	return state.vm === "open" && state.runs === 0 && !state.queued
		&& (state.planner === "none" || state.planner === "idle" && state.saved
			|| state.planner === "starting" && state.signedOutSince !== undefined && state.saved);
}

/**
 * What a VM makes of what the routes see of it now (`observed`): each fact it hasn't heard yet, as
 * the event that tells it, in order.
 */
function observe(
	from: RunnerState,
	facts: RunnerFacts,
	now: number,
	releaseMs: number,
	mono: number,
): { state: RunnerState; effects: RunnerEffect[] } {
	let state = from;
	let effects: RunnerEffect[] = [];
	let hear = (event: RunnerEvent) => {
		let next = step(state, event, now, releaseMs, mono);
		state = next.state;
		effects.push(...next.effects);
	};
	if (facts.connected !== state.connected) {
		hear({ type: facts.connected ? "connected" : "disconnected" });
	}
	// A builder has no document's work to observe: only its machine revoked ends its build.
	if (state.builder) {
		if (state.vm !== "spent" && !state.gone && facts.revoked) {
			hear({ type: "gone", why: "revoked" });
		}
		return { state, effects };
	}
	if (!state.lease || state.vm === "spent") return { state, effects };
	// Its Planner's person's sign-in, which its Planner runs on.
	if (facts.signedIn === (state.signedOutSince !== undefined)) {
		hear({ type: "sign-in", live: facts.signedIn });
	}
	// Its Planner, as the line and its link say.
	if (state.planner === "none" && facts.placed && !facts.stopping) {
		hear({ type: "adopt", kind: "planner" });
	}
	if (state.planner === "starting" && facts.here && facts.attached) {
		// Saved as its client says of a turn on this link (`portable`). A link that has run no turn
		// says nothing of what the Planner did before it: it stays as its runner knew it, saved only
		// where it was placed fresh, or read back saved after a restart (`restore`); one adopted, or
		// read back not known saved, stays unsaved until a turn its link says is flushed.
		hear({
			type: "planner-attached",
			saved: facts.portable || !facts.ranTurn && state.saved,
			turn: facts.turnRunning ? "running" : "idle",
		});
	}
	let busy = facts.here && (facts.turnRunning || facts.waiting);
	// A turn that ran and ended since it last heard, its files not said to be saved.
	if (
		facts.here && !busy && state.planner === "idle" && state.saved && facts.ranTurn
		&& !facts.portable
	) {
		hear({ type: "turn-started" });
		hear({ type: "turn-ended" });
	}
	if (busy && state.planner === "idle") hear({ type: "turn-started" });
	// One starting is running from its `turn-begin` on, until it is sent or fails to be.
	if (
		!busy && !(facts.here && facts.turnStarting) && state.planner === "running-turn"
		&& !state.unsentTurn
	) {
		hear({ type: "turn-ended" });
	}
	if (facts.here && state.planner === "idle" && !state.saved && facts.portable) {
		hear({ type: "saved", flushed: true });
	}
	// Its client's word on whether the Planner's last turn is saved: due, or come (saying it isn't),
	// or not coming any more (its link went).
	if (
		facts.here && state.planner === "idle" && !state.saved && facts.saveWordAwaited
		&& state.saveWordDue === undefined && !state.saveWaitDone
	) {
		hear({ type: "save-awaited" });
	}
	if (state.saveWordDue !== undefined && !(facts.here && facts.saveWordAwaited)) {
		hear({ type: "saved", flushed: false });
	}
	// One that left another way (moved, yielded, nobody uses it) has its copy ended by what moved
	// it; one read back after a restart that hasn't attached again waits for its deadline.
	if (
		state.planner !== "none" && !facts.placed && !state.stopping && !facts.stopping
		&& state.restoredAt === undefined
	) {
		hear({ type: "planner-left" });
	}
	// Its builds and investigations there.
	for (let counted = state.runs; counted < facts.runs; counted++) {
		hear({ type: "adopt", kind: "run" });
		// One that adopts nothing more (it is gone, or being spent) stops here.
		if (state.runs === counted) break;
	}
	while (!state.gone && state.runs > facts.runs) hear({ type: "run-ended" });
	if (state.runs > 0 && !state.started && facts.runStarted) hear({ type: "run-started" });
	hear({ type: "queue", queued: facts.queued });
	// Only once it knows what of its document is there: whether it closes, or is gone.
	if (facts.claimed && state.vm === "open" && !state.claimed) state = { ...state, claimed: true };
	if (!state.gone && facts.revoked) hear({ type: "gone", why: "revoked" });
	if (facts.drained) hear({ type: "drained" });
	if (!facts.covered) hear({ type: "needs-changed", covered: false });
	return { state, effects };
}

/** Events of its document being used: one used again is no longer `unused`. */
const USED = new Set<RunnerEvent["type"]>(["admit", "turn-asked", "turn-begin", "turn-started"]);

/**
 * What `event` makes of a VM at `now` on the server's clock, which leases and life are timed on,
 * and `mono` on this process's monotonic clock, which its waits are timed on (`mono` is `now` where
 * a caller has one clock, as a test may).
 */
export function step(
	from: RunnerState,
	event: RunnerEvent,
	now: number,
	releaseMs = POOL_RUNNER_RELEASE_MS.linux,
	mono = now,
): { state: RunnerState; effects: RunnerEffect[] } {
	let state: RunnerState = {
		...from,
		...(from.lease ? { lease: { ...from.lease } } : {}),
		pending: [...from.pending],
	};
	let effects: RunnerEffect[] = [];
	/** Owe an effect until its caller says it is done. */
	let owe = (effect: PendingEffect) => {
		state.pending.push(effect);
		effects.push(effect);
	};
	let stopping = () => state.pending.some(effect => effect.type === "end-planner-copy");
	/**
	 * End the Planner's copy here: it stops, and what it hadn't saved may go with it. Its people are
	 * told whenever its last turn isn't known saved, whatever ended it.
	 */
	let stop = (dropped: boolean) => {
		if (state.planner === "none" || stopping()) return;
		owe({ type: "end-planner-copy", withdraw: PLANNER_COPY });
		let saved = state.unsentTurn?.saved ?? state.saved;
		let unknown = state.unsentTurn ? state.unsentTurn.savedUnknown : state.savedUnknown;
		if (dropped || !saved || unknown) {
			effects.push({
				type: "notice",
				// One its caller didn't say was dropped, that never attached here, is one Chopin couldn't
				// confirm, whatever closed its runner.
				notice: unknown || !dropped && state.planner === "starting"
					? "unconfirmed-dropped"
					: "unsaved-dropped",
				...(state.closeWhy ? { why: state.closeWhy } : {}),
			});
		}
	};
	/** Its credentials revoked, then its spend written: owed once nothing holds anything live here. */
	let oweSpend = () => {
		owe({ type: "revoke-credentials", withdraw: VM_CREDENTIALS });
		owe({ type: "persist-spend" });
	};
	/** Spent, once nothing of its document holds anything live here. */
	let spend = () => {
		if (state.vm === "spent" || !state.lease && !state.builder || spending(state)) return;
		// Read back after a restart: what still runs there may not be adopted yet, unless it is gone.
		if (
			!state.gone && state.loadedAt !== undefined && mono - state.loadedAt < POOL_RUNNER_RECOVERY_MS
		) return;
		if (state.vm !== "closing" && !state.gone) return;
		if (state.planner !== "none" || state.pending.some(endsCopy)) return;
		if (state.runs > 0 && !state.gone) return;
		oweSpend();
	};
	/** It closes: nothing new starts here, and its Planner stops once it may. */
	let close = (why: CloseWhy) => {
		state.vm = "closing";
		state.closeWhy = why;
		state.queued = false;
		delete state.quietSince;
		effects.push({ type: "announce" });
		// One read back after a restart waits to attach again, saying whether a turn runs on it, or
		// for its deadline; one adopted here, whose save isn't known, waits to attach and say; one
		// dispatched here that never ran (saved), or idle and saved, stops now.
		if (
			state.planner === "starting" && state.restoredAt === undefined && state.saved
			|| state.planner === "idle" && state.saved
		) stop(false);
		spend();
	};
	let startingHere = () => startingDispatched(state);
	/**
	 * It didn't start here, by its deadline or as its backend exited first: the runner closes, so
	 * its copy ends and its document takes a fresh VM.
	 */
	let startMissed = (notice: "start-deadline" | "start-failed") => {
		close("start-deadline");
		effects.push({ type: "notice", notice });
	};
	/** Its life is up by the clock: an open runner closes. */
	let lifeUp = () => {
		if (state.vm !== "open" || !state.lease || now - state.lease.at < POOL_RUNNER_MAX_LIFE_MS) {
			return false;
		}
		close("max-life");
		return true;
	};
	/**
	 * The wait for the Planner's word on its last turn ended with no save: once, what it held may run
	 * there now.
	 */
	let endSaveWait = () => {
		delete state.saveWordDue;
		state.saveWaitDone = true;
		effects.push({ type: "resume-turns" });
	};
	/**
	 * A turn of the Planner runs or ends, or it attaches on a new link: what was waited for of a turn
	 * before is over, and a wait still under way ends with no save.
	 */
	let forgetSaveWait = () => {
		if (state.saveWordDue !== undefined) effects.push({ type: "resume-turns" });
		delete state.saveWordDue;
		delete state.saveWaitDone;
	};
	/**
	 * A turn asked of its Planner: one a runner that starts nothing new holds (g), unless its Planner
	 * keeps it (`keepsTurns`) and its word on its last turn isn't due (`awaitsSaveWord`), and an idle
	 * saved Planner there stops. True where it is held.
	 */
	let askTurn = () => {
		state.turnAsked = true;
		if (state.vm !== "closing" && !state.gone) return false;
		// A Planner that keeps its closing runner runs the turn there, once its word on its last turn
		// isn't due: until then the turn is held, and nothing stops or is spent, as the save may land.
		if (keepsTurns(state)) {
			let due = state.saveWordDue;
			if (due === undefined || !awaitsSaveWord(state, mono)) return false;
			effects.push({ type: "hold-turn", saveWordDue: due });
			return true;
		}
		effects.push({ type: "hold-turn" });
		if (state.planner === "idle" && state.saved) stop(false);
		spend();
		return true;
	};
	if (USED.has(event.type)) delete state.unused;
	// The wait for the Planner's word on its last turn passed with none: it ends first, whatever this
	// step is, so what it held is told before a turn is admitted, though no tick came between. What
	// is observed is heard step by step, each of which does so.
	if (event.type !== "observed" && state.saveWordDue !== undefined && mono >= state.saveWordDue) {
		endSaveWait();
	}
	switch (event.type) {
		case "connected":
			state.connected = true;
			delete state.awaySince;
			effects.push({ type: "announce" });
			break;
		case "disconnected":
			state.connected = false;
			state.awaySince ??= mono;
			effects.push({ type: "announce" });
			break;
		case "lease":
			if (state.vm !== "spare" || !state.connected || state.draining || state.gone) break;
			state.vm = "open";
			if (event.kind === "builder") {
				// Its one build, which ends it.
				state.builder = { id: event.builder, at: now };
				state.runs = 1;
				effects.push({ type: "persist-lease", builder: event.builder }, { type: "announce" });
				break;
			}
			state.lease = { key: event.key, document: event.document, userId: event.userId, at: now };
			effects.push({ type: "persist-lease" });
			if (event.kind === "planner") {
				state.planner = "starting";
				state.saved = true;
				effects.push({ type: "persist-placed" });
				state.startingSince = mono;
				delete state.startFault;
			} else state.runs++;
			effects.push({ type: "announce" });
			break;
		case "admit":
			// Its life up by the clock, it closes before it takes anything, as a turn's start does.
			if (lifeUp() || !admits(state)) break;
			if (event.kind === "planner") {
				if (state.planner !== "none") break;
				state.planner = "starting";
				state.saved = true;
				effects.push({ type: "persist-placed" });
				state.startingSince = mono;
				delete state.startFault;
			} else state.runs++;
			effects.push({ type: "announce" });
			break;
		case "adopt":
			if (state.vm === "spent" || spending(state) || state.gone || !state.lease) break;
			if (event.kind === "planner") {
				if (state.planner !== "none") break;
				state.planner = "starting";
				state.saved = false;
			} else state.runs++;
			break;
		case "planner-attached":
			if (state.planner !== "starting" || !state.connected) break;
			delete state.restoredAt;
			delete state.reported;
			delete state.startingSince;
			delete state.startFault;
			// A turn already running when it attaches, even on a closing runner, is bound as running:
			// (g) refuses new turns, never one under way.
			state.planner = event.turn === "running" ? "running-turn" : "idle";
			delete state.unsentTurn;
			state.saved = event.turn === "running" ? false : event.saved;
			state.attachedAt = mono;
			forgetSaveWait();
			if (state.saved) delete state.savedUnknown;
			// One that attaches idle and saved to a runner that closes, or is gone, stops now.
			if ((state.vm === "closing" || state.gone) && state.planner === "idle" && state.saved) {
				stop(false);
			}
			state.idleSince = mono;
			state.started = true;
			effects.push({ type: "planner-started" }, { type: "announce" });
			break;
		case "run-started":
			if (state.runs === 0 || !state.connected || state.started) break;
			state.started = true;
			effects.push({ type: "announce" });
			break;
		case "run-ended":
			if (state.runs === 0) break;
			state.runs--;
			// A builder's one build ended: it closes and is spent at once, never waiting out a release.
			if (state.builder && state.vm === "open") close("built");
			spend();
			break;
		case "turn-asked":
			askTurn();
			break;
		case "turn-begin":
			lifeUp();
			if (askTurn() || state.planner !== "idle" || state.vm !== "open" && !keepsTurns(state)) break;
			if (event.turn !== undefined) {
				state.unsentTurn = {
					id: event.turn,
					saved: state.saved,
					savedUnknown: state.savedUnknown,
					turnEndedAt: state.turnEndedAt,
					idleSince: state.idleSince,
					...(state.saveWordDue === undefined ? {} : { saveWordDue: state.saveWordDue }),
					...(state.saveWaitDone ? { saveWaitDone: true as const } : {}),
				};
			}
			state.planner = "running-turn";
			state.saved = false;
			state.turnAsked = false;
			forgetSaveWait();
			break;
		case "turn-unsent":
			if (state.gone || state.planner !== "running-turn" || state.unsentTurn?.id !== event.turn) {
				break;
			}
			state.planner = "idle";
			state.saved = state.unsentTurn.saved;
			state.savedUnknown = state.unsentTurn.savedUnknown;
			state.turnEndedAt = state.unsentTurn.turnEndedAt;
			state.idleSince = state.unsentTurn.idleSince;
			// The wait for the word on the turn before goes on as it was: one over isn't waited for again.
			if (state.unsentTurn.saveWordDue !== undefined) {
				state.saveWordDue = state.unsentTurn.saveWordDue;
			}
			if (state.unsentTurn.saveWaitDone) state.saveWaitDone = true;
			delete state.unsentTurn;
			break;
		case "turn-sent":
			delete state.unsentTurn;
			break;
		case "turn-started":
			// A closing runner starts no turn (g), but one of a Planner that keeps it (`keepsTurns`).
			if (state.gone || state.planner !== "idle" || state.vm !== "open" && !keepsTurns(state)) {
				break;
			}
			state.planner = "running-turn";
			state.saved = false;
			state.turnAsked = false;
			forgetSaveWait();
			break;
		case "turn-ended":
			if (state.planner !== "running-turn") break;
			state.planner = "idle";
			state.saved = false;
			delete state.unsentTurn;
			delete state.savedUnknown;
			state.turnEndedAt = mono;
			state.idleSince = mono;
			forgetSaveWait();
			break;
		case "save-awaited":
			if (
				state.planner !== "idle" || state.saved || state.saveWordDue !== undefined
				|| state.saveWaitDone
			) break;
			state.saveWordDue = mono + POOL_RUNNER_SAVE_WAIT_MS;
			break;
		case "saved":
			if (state.planner !== "idle") break;
			state.saved = event.flushed || state.saved;
			if (state.saved) {
				// Saved, what was held waits for the document's next runner: nothing is resumed here.
				delete state.saveWordDue;
				state.saveWaitDone = true;
			} else if (state.saveWordDue !== undefined) endSaveWait();
			if (state.saved) delete state.savedUnknown;
			if (state.vm === "closing" && state.saved) stop(false);
			spend();
			break;
		case "queue":
			state.queued = state.vm === "open" && event.queued;
			break;
		case "needs-changed":
			if (event.covered || state.vm !== "open") break;
			close("needs-change");
			break;
		case "drained":
			if (state.vm !== "open") break;
			close("drain");
			break;
		case "tick": {
			if (state.vm === "spent") break;
			// Away past the recovery time: gone.
			if (
				(state.lease || state.builder) && !state.gone && !state.connected
				&& state.awaySince !== undefined && mono - state.awaySince >= POOL_RUNNER_RECOVERY_MS
			) {
				return step(state, { type: "gone", why: "away" }, now, releaseMs, mono);
			}
			if (lifeUp()) break;
			// A builder whose lease storage's clock says has ended: built, its base recorded, as its
			// report would have closed it; or over, as what it still builds can't be recorded. One whose
			// time is up by this process's clock alone waits for storage's word (`builderDue`).
			if (state.builder?.ended === "built" && state.vm === "open") {
				state.runs = 0;
				close("built");
				break;
			}
			if (state.builder?.ended === "over" && state.vm === "open") {
				state.runs = 0;
				close("max-life");
				break;
			}
			// A Planner dispatched here that hasn't attached by its deadline: the runner closes, so its
			// copy ends and its document takes a fresh VM, saying so. Not while the machine is away: a
			// miss counts against its document and the pool, and it may only be changing connections.
			// Nor while its person is signed out, unless its machine said it failed to start it: it
			// can't start without them, which says nothing of the machine.
			if (
				startingHere() && state.connected
				&& (state.signedOutSince === undefined || state.startFault)
				&& mono - state.startingSince! >= POOL_RUNNER_START_DEADLINE_MS
			) {
				startMissed("start-deadline");
				break;
			}
			// A Planner read back that hasn't attached again by the deadline: its copy is ended again,
			// so its document's next turn may start here.
			if (
				state.planner === "starting" && state.restoredAt !== undefined
				&& mono - state.restoredAt
					>= (state.reported ? POOL_RUNNER_START_DEADLINE_MS : POOL_RUNNER_RECOVERY_MS)
			) {
				delete state.restoredAt;
				delete state.reported;
				stop(false);
			}
			// Released once quiet for its release time: quiet needs its Planner's files saved, so one
			// holding files it hasn't saved is never let go for being idle, however long.
			if (state.vm === "open" && state.runs === 0 && !state.queued) {
				// Its release time runs from when it went quiet, or from when its person signed out if
				// that was sooner: a Planner waiting for them waits out one release time in all.
				let quietFrom = state.quietSince === undefined
					? undefined
					: Math.min(state.quietSince, state.signedOutSince ?? state.quietSince);
				let released = quietFrom !== undefined
					&& (state.unused || mono - quietFrom >= releaseMs);
				if (released) {
					state.vm = "closing";
					state.closeWhy = "idle";
					delete state.quietSince;
					delete state.unused;
					effects.push({ type: "announce" });
					// Let go while its person wasn't signed in: its people hear why.
					if (state.signedOutSince !== undefined) {
						effects.push({ type: "notice", notice: "signed-out" });
					}
					stop(false);
					effects.push({ type: "released" });
					spend();
					break;
				}
			}
			// A closing runner's Planner idle and saved stops, whichever event came last. One that
			// hasn't saved waits for its save, however long: closing never drops what it hadn't saved.
			if (state.vm === "closing" && state.planner === "idle" && state.saved) stop(false);
			// A spend that couldn't be carried out yet is asked again.
			spend();
			break;
		}
		case "effect-done": {
			// One not done stays owed, and is carried out again; its spend only after its revocation.
			let at = state.pending.findIndex(effect => effect.type === event.effect);
			if (!event.ok || at < 0) break;
			if (event.effect === "persist-spend" && state.pending.slice(0, at).length) break;
			state.pending.splice(at, 1);
			if (event.effect === "end-planner-copy") {
				state.planner = "none";
				state.saved = true;
				delete state.savedUnknown;
				delete state.idleSince;
				delete state.restoredAt;
				delete state.reported;
				delete state.startingSince;
				delete state.startFault;
			}
			if (event.effect === "persist-spend") {
				state.vm = "spent";
				effects.push({ type: "announce" });
			}
			spend();
			break;
		}
		case "unused":
			if (state.vm === "open") state.unused = true;
			break;
		case "focused":
			if (!awake(state)) break;
			delete state.unused;
			if (state.quietSince !== undefined) state.quietSince = Math.max(state.quietSince, mono);
			break;
		case "planner-left":
			if (state.planner === "none" || stopping()) break;
			state.planner = "none";
			state.saved = true;
			delete state.savedUnknown;
			delete state.idleSince;
			delete state.restoredAt;
			delete state.reported;
			delete state.startingSince;
			delete state.startFault;
			spend();
			break;
		case "gone":
			if (state.vm === "spent" || state.gone) break;
			if (!state.lease && !state.builder) {
				// A spare that goes serves nobody: it is spent.
				state.gone = event.why;
				oweSpend();
				effects.push({ type: "announce" });
				break;
			}
			state.gone = event.why;
			state.closeWhy = "gone";
			if (state.vm === "open") state.vm = "closing";
			state.queued = false;
			delete state.quietSince;
			if (state.builder) {
				// Its build went with it: nothing of a document's to end or report.
				state.runs = 0;
				effects.push({ type: "announce" });
				spend();
				break;
			}
			effects.push({ type: "requeue-or-report" });
			// What its Planner hadn't saved goes with it, said, as its record here knows it, read back
			// after a restart included.
			stop(state.planner !== "none" && !(state.unsentTurn?.saved ?? state.saved));
			for (; state.runs > 0; state.runs--) owe({ type: "end-run-copy", withdraw: RUN_COPY });
			effects.push({ type: "announce" });
			spend();
			break;
		case "runs-lost":
			if (!plannerAwaits(state) || state.runs === 0) break;
			effects.push({ type: "requeue-or-report", kind: "run" });
			for (; state.runs > 0; state.runs--) owe({ type: "end-run-copy", withdraw: RUN_COPY });
			break;
		case "drain-requested":
			if (live(state)) effects.push({ type: "answer", status: 409, error: "machine-leased" });
			else {
				state.draining = true;
				effects.push({ type: "persist-drain", draining: true }, { type: "answer", status: 204 });
			}
			break;
		case "undrain-requested":
			if (state.draining && state.vm === "spare" && event.currentSize) {
				state.draining = false;
				effects.push({ type: "persist-drain", draining: false });
			}
			effects.push({ type: "answer", status: 204 });
			break;
		case "retire-requested":
			effects.push(
				mayRetire(state, event.draining)
					? { type: "answer", status: 204 }
					: live(state) || state.pending.length
					? { type: "answer", status: 409, error: "machine-leased" }
					: { type: "answer", status: 409, error: "machine-not-drained" },
			);
			break;
		case "observed":
			return observe(state, event.facts, now, releaseMs, mono);
		case "start-failed":
			if (startingHere()) startMissed("start-failed");
			break;
		case "build-failed":
			if (!state.builder || state.vm !== "open" || state.gone) break;
			state.runs = 0;
			close("start-deadline");
			break;
		case "builder-lease":
			if (!state.builder || state.vm !== "open" || state.builder.ended) break;
			if ("endsAt" in event) {
				state.builder = { ...state.builder, at: event.endsAt - POOL_BUILDER_LIFE_MS };
				break;
			}
			state.builder = { ...state.builder, ended: event.ended };
			return step(state, { type: "tick" }, now, releaseMs, mono);
		case "start-fault":
			if (startingHere()) state.startFault = true;
			break;
		case "sign-in":
			if (event.live) {
				if (state.signedOutSince === undefined) break;
				delete state.signedOutSince;
				// It can start only once its person is back: its deadline runs from now.
				if (startingHere()) state.startingSince = mono;
			} else if (state.vm === "open" && state.planner !== "none") {
				// Only a Planner runs on its person's sign-in here: a build's runner waits for nobody's.
				// Once set it stays, so a Planner whose copy ends here meanwhile still waits it out.
				state.signedOutSince ??= mono;
			}
			break;
		case "planner-reported": {
			let lease = runnerLease(state);
			if (!lease || !adoptable(state)) break;
			effects.push({ type: "adopt-reported", lease });
			if (state.planner === "starting") state.reported = true;
			break;
		}
	}
	// A turn of its Planner or a run under way here, or one that ended in this step, holds the wait
	// for its person's sign-in back: it counts only from when that work has ended, as the idle wait
	// does.
	let working = (value: RunnerState) => value.planner === "running-turn" || value.runs > 0;
	if (state.signedOutSince !== undefined && (working(state) || working(from))) {
		state.signedOutSince = mono;
	}
	if (state.planner !== "running-turn") delete state.unsentTurn;
	if (quiet(state)) state.quietSince ??= mono;
	else delete state.quietSince;
	state.stopping = stopping();
	state.copies = state.pending.filter(endsCopy).length;
	if (from.vm === "open" && state.vm === "closing" && state.closeWhy) {
		if (state.lease) {
			effects.push({
				type: "closed",
				why: state.closeWhy,
				document: state.lease.document,
				leasedMs: now - state.lease.at,
				...state.attachedAt === undefined ? {} : { attachedMs: mono - state.attachedAt },
			});
		} else if (state.builder) {
			effects.push({
				type: "closed",
				why: state.closeWhy,
				builder: state.builder.id,
				leasedMs: now - state.builder.at,
			});
		}
	}
	// What its caller needs to carry an effect out, so it reads nothing of the state itself.
	let lease = state.lease ?? from.lease;
	for (let effect of effects) {
		if (effect.type === "persist-lease" && state.lease) {
			effect.lease = {
				key: state.lease.key,
				document: state.lease.document,
				userId: state.lease.userId,
			};
		}
		if (
			effect.type === "notice" || effect.type === "released" || effect.type === "announce"
			|| effect.type === "planner-started" || effect.type === "resume-turns"
		) {
			effect.document ??= lease?.document;
		}
	}
	return { state, effects };
}
