import type { Chat as Wire, Session } from "@chopin/protocol";
import type { PlannerStatus } from "./chat/planner-status";

/**
 * Where a session runs, as a person sees it: one closed union of every state a person can see of
 * its placement and start, with one status for each.
 *
 * A session is chopin at work for a document: its Planner, or a build or investigation of it. It
 * runs on a machine of the server's pool, which Chopin starts and stops. `running`, `idle` and
 * `away` say nothing: the session runs, nothing has asked for it, or its machine dropped for a
 * moment and comes back by itself. Every other state says what happened and what comes next.
 * `unplaced` is a session no machine will start: asking for it found none to ask.
 */
export type SessionState =
	| { kind: "running" }
	| { kind: "idle" }
	| { kind: "away" }
	| { kind: "starting"; stopped?: string }
	| { kind: "restoring" }
	| { kind: "moved"; why: "start-moved" | "start-failed" }
	| { kind: "resumed" }
	| { kind: "machine-coming"; os: Os }
	| { kind: "waiting"; position: number }
	| { kind: "no-machine"; os: Os }
	| { kind: "no-machine-of-size"; os: Os }
	| { kind: "failed-after-retries"; reason?: string }
	| { kind: "breaker-open"; os?: Os }
	| { kind: "reconnecting" }
	| { kind: "no-capable"; missing: string }
	| { kind: "unplaced" };

export type Os = "linux" | "windows";

/** How a status is drawn: neutral while things take their course, warning or danger when not. */
export type SessionTone = "neutral" | "warning" | "danger";

/** The glyph a status leads with, one meaning each. */
export type SessionGlyph = "clock" | "connecting" | "server" | "moved" | "resumed" | "warning";

/**
 * One state's status: its tone and glyph, the one fact (`text`), what comes next or what to do
 * (`next`), and at most one action. `passing` marks something that happened, which goes once the
 * session moves on.
 */
export type SessionStatus = {
	tone: SessionTone;
	glyph: SessionGlyph;
	text: string;
	next: string;
	action?: "retry" | "runners";
	passing?: true;
};

const OS_NAME: Record<Os, string> = { linux: "Linux", windows: "Windows" };

/** 1st, 2nd, 3rd, 4th, 11th, 21st. */
export function ordinal(n: number): string {
	let tens = n % 100;
	if (tens >= 11 && tens <= 13) return `${n}th`;
	return `${n}${["th", "st", "nd", "rd"][n % 10] ?? "th"}`;
}

/**
 * The status of `state`, or nothing where there is nothing to say. Exhaustive: a state without a
 * status is a type error here, and `session-status.test.ts` runs every one.
 */
export function sessionStatus(state: SessionState): SessionStatus | undefined {
	switch (state.kind) {
		case "running":
		case "idle":
		case "away":
			return undefined;
		case "starting":
			return {
				tone: "neutral",
				glyph: "connecting",
				text: "Starting on a machine",
				next: state.stopped
					? `It stopped before it connected: ${lowerFirst(state.stopped)}. Chopin is trying again.`
					: "It takes messages once it's running.",
			};
		case "restoring":
			return {
				tone: "neutral",
				glyph: "connecting",
				text: "Restoring saved files",
				next: "The session starts after its machine restores the files.",
			};
		case "moved":
			return {
				tone: "neutral",
				glyph: "moved",
				text: "Starting on another machine",
				next: state.why === "start-moved"
					? "The last one didn't connect within 10 minutes."
					: "It stopped on the last one before it connected.",
				passing: true,
			};
		case "resumed":
			return {
				tone: "neutral",
				glyph: "resumed",
				text: "Starting on another machine",
				next: "Its last machine stopped. Its conversation is kept.",
				passing: true,
			};
		case "machine-coming":
			return {
				tone: "neutral",
				glyph: "server",
				text: `Every ${OS_NAME[state.os]} machine is busy`,
				next: "Another one is starting for it.",
			};
		case "waiting":
			return {
				tone: "neutral",
				glyph: "clock",
				text: `Waiting for a machine, ${ordinal(state.position)} in line`,
				next: "It starts as soon as one is free.",
			};
		case "no-machine":
			return {
				tone: "warning",
				glyph: "server",
				text: `This server has no ${OS_NAME[state.os]} machines yet`,
				next: `Ask whoever runs this Chopin server to add ${OS_NAME[state.os]} runners.`,
				action: "runners",
			};
		case "no-machine-of-size":
			return {
				tone: "neutral",
				glyph: "server",
				text: `${OS_NAME[state.os]} machines are changing size`,
				next: "It starts once a machine of the new size is ready.",
			};
		case "failed-after-retries":
			return {
				tone: "danger",
				glyph: "warning",
				text: "This session couldn't start",
				next: state.reason ? sentence(state.reason) : "It didn't start on 2 machines in a row.",
				action: "retry",
			};
		case "breaker-open":
			return state.os
				? {
					tone: "warning",
					glyph: "warning",
					text: `${OS_NAME[state.os]} sessions are temporarily unavailable`,
					next: `Several ${
						OS_NAME[state.os]
					} sessions in a row failed to start, so Chopin paused new ones. It tries again by itself.`,
				}
				: {
					tone: "warning",
					glyph: "warning",
					text: "No session can start right now",
					next:
						"Several in a row failed to start, so Chopin paused new starts. It tries again by itself.",
				};
		case "reconnecting":
			return {
				tone: "neutral",
				glyph: "connecting",
				text: "Reconnecting to its machine",
				next: "It takes messages again once it reconnects.",
			};
		case "no-capable":
			return {
				tone: "warning",
				glyph: "server",
				text: `No machine here can run ${state.missing}`,
				next:
					`Remove ${state.missing} from this document's needs, or ask an operator for a runner that has it.`,
				action: "runners",
			};
		case "unplaced":
			return {
				tone: "warning",
				glyph: "server",
				text: "No machine for this session yet",
				next: "Ask whoever runs this Chopin server to add runners.",
				action: "runners",
			};
	}
}

/** What asking for the session (`chat:wake`) answered. */
export type SessionAsked = Pick<Wire.Woke, "asked" | "why">;

/**
 * Where the session stands by the answer to asking for it, while the room says nothing of it: a
 * machine was asked, so it starts; none was, because no machine will start it (`unplaced`), or
 * because the room already says why (it runs, or its machine is away or reconnecting).
 */
export function askedState(answer: SessionAsked): SessionState {
	if (answer.asked) return { kind: "starting" };
	switch (answer.why) {
		case "attached":
			return { kind: "running" };
		case "disconnected":
			return { kind: "away" };
		case "held":
			return { kind: "reconnecting" };
		case "no-machine":
		case "unavailable":
		case undefined:
			return { kind: "unplaced" };
	}
}

/**
 * Where the session stands as the strip on Chat's composer and Build plan say it: the room's word
 * of it, or, while the room says nothing and no machine holds its Planner (`unheld`), what asking
 * for it last answered.
 */
export function shownState(
	room: SessionState,
	unheld: boolean,
	asked?: SessionAsked,
): SessionState {
	if (sessionStatus(room) || !unheld || !asked) return room;
	return askedState(asked);
}

/** Why work that needs the session waits while it isn't running, where the strip says nothing. */
export const SESSION_NOT_RUNNING = "This session isn't running yet";

/**
 * Why Build plan waits for the session: the strip's own fact for where it stands, so the two never
 * disagree, or, where the strip says nothing, that it isn't running. Nothing while it runs.
 */
export function sessionReason(state: SessionState): string | undefined {
	if (state.kind === "running") return undefined;
	if (state.kind === "away") return "This session's machine is offline";
	return sessionStatus(state)?.text ?? SESSION_NOT_RUNNING;
}

/**
 * The Planner's status as the page's one polite live region speaks it: while it starts, or can't, in
 * the words the strip draws for it (`drawn`), so a screen reader hears what is drawn, once; its
 * other states in their own words.
 */
export function spokenPlanner(
	status: PlannerStatus | undefined,
	drawn: SessionStatus | undefined,
): PlannerStatus | undefined {
	if (!status || !drawn) return status;
	if (status.kind === "starting") return { ...status, text: drawn.text };
	if (status.kind === "cant-start") return { ...status, title: drawn.text };
	return status;
}

/** `text` as a sentence: its first letter raised, and a full stop where it has none. */
function sentence(text: string): string {
	let raised = text.charAt(0).toUpperCase() + text.slice(1);
	return /[.!?]$/.test(raised) ? raised : `${raised}.`;
}

function lowerFirst(text: string): string {
	return text.charAt(0).toLowerCase() + text.slice(1);
}

/** What the room says of the document's Planner and its runner, as the session's state is read from. */
export type SessionFacts = {
	planner?: Session.PlannerAttachment | undefined;
	runner?: Pick<Session.Runner, "os" | "phase" | "position" | "reason"> | undefined;
};

/**
 * The state of a document's Planner session from the room's word of it and of its runner. The
 * runner says where placement stands (in line, a machine coming, none of its OS or size, or new
 * starts paused); the Planner says how its start went.
 */
export function plannerSessionState({ planner, runner }: SessionFacts): SessionState {
	if (!planner || planner.state === "none") return { kind: "idle" };
	if (planner.state === "attached") return { kind: "running" };
	if (planner.state === "disconnected") return { kind: "away" };
	if (planner.state === "held") return { kind: "reconnecting" };
	if (runner?.reason === "restoring-snapshots") return { kind: "restoring" };
	let code = planner.failure?.code;
	// A stalled session waits for someone to ask for it, whatever the pool's starts do meanwhile.
	if (code === "start-stalled") {
		// The server's own words for why, which say why it last didn't start where its machine said.
		let reason = planner.failure?.reason;
		return reason ? { kind: "failed-after-retries", reason } : { kind: "failed-after-retries" };
	}
	if (code === "pool-start-paused" || runner?.reason === "pool-start-paused") {
		return runner ? { kind: "breaker-open", os: runner.os } : { kind: "breaker-open" };
	}
	let placing = placementState(runner);
	// Nothing of its kind to run on is what needs someone; otherwise a move says why it starts again.
	if (
		placing && placing.kind !== "waiting" && placing.kind !== "starting"
		&& placing.kind !== "machine-coming"
	) {
		return placing;
	}
	if (planner.again === "machine-lost") return { kind: "resumed" };
	if (planner.again) return { kind: "moved", why: planner.again };
	if (placing) return placing;
	if (planner.waiting !== undefined) return { kind: "waiting", position: planner.waiting };
	return planner.failure
		? { kind: "starting", stopped: planner.failure.reason }
		: { kind: "starting" };
}

/**
 * Where a build's or investigation's session stands from its runner alone: in line, a machine
 * coming, or none of its OS or size. Nothing to say once it runs.
 */
export function placementState(runner: SessionFacts["runner"]): SessionState | undefined {
	if (!runner?.phase) return undefined;
	if (runner.phase === "waiting") {
		if (runner.reason === "no-machine-for-os") return { kind: "no-machine", os: runner.os };
		if (runner.reason === "no-machine-of-size") {
			return { kind: "no-machine-of-size", os: runner.os };
		}
		if (runner.reason === "pool-start-paused") return { kind: "breaker-open", os: runner.os };
		return runner.position === undefined
			? { kind: "starting" }
			: { kind: "waiting", position: runner.position };
	}
	if (runner.phase === "starting") return { kind: "machine-coming", os: runner.os };
	return undefined;
}
