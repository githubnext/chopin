import { PLANNER_NAME } from "@chopin/editor/people";
import { ago } from "./build-model";

import type { PlanStateView } from "@chopin/protocol/implementation";

export type PlanState = PlanStateView["state"];

/**
 * What a member can do to the plan's state: the state it sets, the button's words, and why it can't
 * be pressed now, which greys it out.
 */
export type PlanStateAction = { state: PlanState; label: string; disabled?: string };

/** A build of the plan that is running, and whether the reader may stop it: they started it. */
export type RunningBuild = { stoppable: boolean };

/** What the Build view shows of the plan's state, as a pull request shows Draft or Ready. */
export type PlanStateLook = {
	state: PlanState;
	label: "Draft" | "Ready";
	/** The plan was marked ready, then changed: it reads as a draft until it is checked again. */
	changed: boolean;
	/** Why it is in this state, in the words of whoever set it, or what changed. */
	reason: string;
	/** Who set the state, at which revision and how long ago. */
	byline: string;
	/** The Planner was asked to check the changed plan and has not answered yet. */
	checking: boolean;
	/** A member's Convert to draft holds the plan against the Planner, said in plain words. */
	held?: string;
	action?: PlanStateAction;
};

function who(view: PlanStateView): string {
	return view.by.kind === "member" ? `@${view.by.login}` : PLANNER_NAME;
}

/**
 * The plan's state as the Build view shows it, by the server's rule: a ready mark counts only for the
 * revision it was set on. `canEdit` decides whether it offers an action. While a build runs, the
 * server refuses a draft, so Convert to draft is greyed out and says why.
 */
export function planStateLook(
	view: PlanStateView,
	currentRevision: number,
	now: number,
	canEdit: boolean,
	building?: RunningBuild,
): PlanStateLook {
	let changedSince = view.changedSince
		?? (view.state === "ready" && view.revision !== currentRevision
			? { readyRevision: view.revision, currentRevision }
			: undefined);
	let changed = changedSince !== undefined;
	let state: PlanState = changed ? "draft" : view.state;
	let when = ago(view.at, now);
	let set = view.state === "ready"
		? "Marked ready"
		: view.by.kind === "member"
		? "Converted to draft"
		: "Marked as draft";
	let head = `${set} by ${who(view)}`;
	return {
		state,
		label: state === "ready" ? "Ready" : "Draft",
		changed,
		// A member's mark with no words of their own reads only in the byline.
		reason: changedSince
			? `The plan changed after it was marked ready at revision ${changedSince.readyRevision}. `
				+ `It stays a draft until ${PLANNER_NAME} checks revision ${changedSince.currentRevision}.`
			: view.reason === head
			? ""
			: view.reason,
		byline: `${head} at revision ${view.revision}${when ? `, ${when}` : ""}`,
		checking: changed && view.checking === true,
		...(state === "draft" && view.heldBy
			? {
				held:
					`Held as a draft by @${view.heldBy.login} until a member marks it ready or asks the Planner to.`,
			}
			: {}),
		...(canEdit
			? {
				action: state === "ready"
					? {
						state: "draft",
						label: "Convert to draft…",
						...(building
							? {
								disabled: building.stoppable
									? "A build is running. Stop it first to convert the plan to a draft."
									: "A build is running. Convert the plan to a draft once it ends.",
							}
							: {}),
					}
					: { state: "ready", label: "Mark ready…" },
			}
			: {}),
	};
}

/** What the confirm dialog says before a member sets the plan's state. */
export function planStatePrompt(
	view: PlanStateView,
	to: PlanState,
	currentRevision: number,
): { title: string; body: string; confirm: string } {
	if (to === "draft") {
		return {
			title: "Convert the plan to a draft?",
			body: "Build plan stays off until the plan is marked ready again. "
				+ "Chat records that you converted it.",
			confirm: "Convert to draft",
		};
	}
	let why = view.state === "ready"
		? `It changed after it was marked ready at revision ${view.revision}, and `
			+ `${PLANNER_NAME} hasn’t checked revision ${currentRevision} yet.`
		: `${who(view)} left it a draft: “${view.reason}”.`;
	return {
		title: "Mark the plan ready to build?",
		body: `${why} Marking it ready lets anyone build revision ${currentRevision} now. `
			+ "Chat records that you marked it.",
		confirm: "Mark ready",
	};
}

/** What a refused change of state means to the person who asked for it. */
export function planStateRefusal(error: string | undefined): string {
	if (error === "stale-revision" || error === "revision-conflict") {
		return "The plan changed meanwhile. Check the latest version, then try again.";
	}
	if (error === "building") {
		return "A build started meanwhile. Convert the plan to a draft once it ends.";
	}
	return "Couldn’t change the plan’s state. Check your connection, then try again.";
}
