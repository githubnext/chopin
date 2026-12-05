import type { Session } from "@chopin/protocol";
import type { StartCode } from "@chopin/protocol/reasons";

import { ordinal } from "./delivery";

/** Where a machine that cannot be connected to is explained, and what to do about it. */
export const PLANNER_HOW_TO_FIX =
	"https://github.com/githubnext/chopin/blob/main/docs/chopin-cli.md#troubleshoot-a-planner-that-cant-start";

/**
 * What the document says about its session when it is not simply running, which says nothing at
 * all: chopin's presence, the page's live region (see `connection-phase.ts`) and the fix-it steps
 * (`machine-fix.ts`) start from it, in the words the session's strip uses (`session-status.ts`).
 *
 * Plain words, with none of Chopin's own terms (no Planner, attach, hold, pool or Decisions): the
 * session as the subject, and its machine where it runs. `starting` is starting on a machine, or
 * waiting its turn in the line, with its place; `cant-start` is not being able to, with why as the
 * machine reported it (or, from one that cannot say, what Chopin saw of it) and when it was last
 * tried, never how often (`attempt` and `attempts` are for the rules, not the words);
 * `disconnected` and `held` say the work is kept; `none` says a machine is needed. No machine is
 * named in the words; `where` names it for the steps. `status-copy.test.tsx` keeps it so.
 */
export type PlannerStatus =
	| { kind: "starting"; text: string }
	| {
		kind: "cant-start";
		title: string;
		/** Why its start failed, as a code (`START_REASONS`), where the server says. */
		code?: StartCode;
		reason: string;
		detail: string;
		attempts: number;
		/** The machine, as the words name it, and its owner's login. */
		where: string;
		login: string;
	}
	| { kind: "disconnected"; text: string; where: string; login: string; seen?: string }
	| { kind: "held"; text: string }
	| { kind: "none"; text: string };

/** A time of day in the viewer's own clock, as the rest of Chat writes it. */
export function clockTime(iso: string): string {
	return new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/** When a machine was last seen: the time of day on `now`'s day, with its date on any other. */
function seenAt(iso: string, now: number): string {
	let at = new Date(iso);
	return at.toDateString() === new Date(now).toDateString()
		? clockTime(iso)
		: at.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

export const NO_MACHINE = "No machine is running this session yet.";

/**
 * Whether the status of `planner` is only withheld: it is starting or has dropped, and `machine`
 * is `null`, so which machine is not known yet and nothing is said until it is.
 */
export function plannerWithheld(
	planner: Session.PlannerAttachment | undefined,
	machine: string | null | undefined,
): boolean {
	return machine === null && (planner?.state === "starting" || planner?.state === "disconnected");
}

/**
 * `machine` names the document's own machine where the Planner is on it; without one the status
 * says whose machine it is by login. `null` says the machine a starting or disconnected Planner
 * is on is not known yet, and nothing is said until it is. `noMachineFor` is the OS the server's
 * pool has no machine of at all, which a Planner waiting in line waits for.
 */
export function plannerStatus(
	planner: Session.PlannerAttachment | undefined,
	machine?: string | null,
	lastSeen?: string,
	now = Date.now(),
	noMachineFor?: Session.Runner["os"],
): PlannerStatus | undefined {
	if (!planner || planner.state === "attached") return undefined;
	if (planner.state === "none") return { kind: "none", text: NO_MACHINE };
	if (plannerWithheld(planner, machine)) return undefined;
	let where = machine
		?? (planner.state === "starting" && planner.pool ? "the pool" : `@${planner.login}'s machine`);
	if (planner.state === "held") {
		return {
			kind: "held",
			text: `This session's machine stepped away. Your work is kept until ${
				clockTime(planner.until)
			}.`,
		};
	}
	if (planner.state === "disconnected") {
		let seen = lastSeen ? seenAt(lastSeen, now) : undefined;
		return {
			kind: "disconnected",
			text: `This session's machine is offline${
				seen ? `, last seen ${seen}.` : ". Your work is kept."
			}`,
			where,
			login: planner.login,
			...(seen ? { seen } : {}),
		};
	}
	// Any machine with room may take it: none is named, unless none of its OS exists.
	if (planner.waiting !== undefined && noMachineFor) {
		let os = noMachineFor === "windows" ? "Windows" : "Linux";
		return { kind: "starting", text: `This server has no ${os} machines yet` };
	}
	if (planner.waiting !== undefined) {
		return { kind: "starting", text: `Waiting for a machine, ${ordinal(planner.waiting)} in line` };
	}
	let failure = planner.failure;
	if (!failure) {
		return { kind: "starting", text: "Starting on a machine" };
	}
	return {
		kind: "cant-start",
		attempts: failure.attempts,
		where,
		login: planner.login,
		title: "This session can't start",
		...(failure.code ? { code: failure.code } : {}),
		// Chopin's words for the kind of failure and how it ended (`startFailureSaid`): the line the
		// machine printed stays in its log, which `chopin status` names, as it can echo a key.
		reason: failure.reason,
		// When, never how often: a person sees only that it connects or that it can't.
		detail: failure.attempts === 0
			// Nothing has been tried and ended yet: the machine has only not answered.
			? `Waiting since ${clockTime(failure.at)}.`
			: `Last tried at ${clockTime(failure.at)}.`,
	};
}

/** The status as one sentence a name, a tooltip, a strip or a screen reader can carry. */
export function plannerSentence(status: PlannerStatus): string {
	return status.kind === "cant-start" ? `${status.title}.` : status.text;
}

/**
 * chopin's presence where Slack shows an app's, on its row of the `@` menu and on the chip: active
 * while its machine is attached, connecting while it starts, a warning where it can't, and away
 * otherwise. Nothing where the document has no remote Planner, or while its status is withheld.
 */
export type PlannerPresence = "active" | "connecting" | "failing" | "away";

export function plannerPresence(
	attachment: Session.PlannerAttachment | undefined,
	status: PlannerStatus | undefined,
): PlannerPresence | undefined {
	if (attachment?.state === "attached") return "active";
	if (!status) return undefined;
	return status.kind === "starting"
		? "connecting"
		: status.kind === "cant-start"
		? "failing"
		: "away";
}

/** The presence in words, as a screen reader hears it beside chopin's name. */
export const PRESENCE_WORDS: Record<PlannerPresence, string> = {
	active: "Active",
	connecting: "Starting",
	failing: "Can't start",
	away: "Away",
};
