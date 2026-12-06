import { AGENT_TIMED_OUT } from "@chopin/protocol/agent-failure";
import { noAiAccountRun } from "@chopin/protocol/ai-credentials";
import { POOL_CHOICE } from "@chopin/protocol/connector";
import { clockTime } from "@chopin/protocol/provider-wait";
import { PLANNER_NAME } from "@chopin/editor/people";

import { runEnded } from "./run-ended";
import { SESSION_NOT_RUNNING } from "./session-status";

import type { RefusalCode } from "@chopin/protocol/reasons";
import type {
	BuildRequest,
	ImplementationSnapshot,
	PlanStateView,
} from "@chopin/protocol/implementation";

type Snapshot = ImplementationSnapshot;
type Progress = NonNullable<Snapshot["lifecycle"]["activity"]>;
export type TaskState = Progress["tasks"][number]["state"];

/** What the Build view shows: one status line, at most one action, then the tasks. */
export type BuildPhase =
	| { kind: "loading" }
	/** Tasks are missing, out of date or were returned; `draft` is the Planner request to send. */
	| { kind: "drafting"; draft: "prepare" | "revise" | "returned" }
	/** `stale` when there are no tasks for the current revision to show beneath the blockers. */
	| { kind: "blocked"; comments: boolean; stale: boolean }
	| { kind: "review" }
	| { kind: "building" }
	/** The build ended before it claimed the tasks; a retry is safe. */
	| { kind: "failed" }
	/** The build ended while its run still holds the tasks and the document lock. */
	| { kind: "stopped" }
	/** `noChange` counts tasks that needed no code change, so have no pull request. */
	| { kind: "done"; pullRequests: number; noChange?: number }
	/** A living document: its pull requests follow later edits. */
	| { kind: "live"; sync: SyncStatus };

/**
 * Whether a living document's pull requests match it. `out-of-sync` says why:
 * `pending` waits for the builder's connected agent to pick the edits up,
 * `waiting` for that agent to connect, and `failed` that the last rebuild failed.
 * `outstanding` counts tasks an earlier build left unfinished; only an edit retries
 * them, so a document otherwise in sync with any `needs-attention`.
 */
export type SyncStatus =
	| { kind: "building" }
	| { kind: "in-sync" }
	| { kind: "needs-attention"; outstanding: number }
	| { kind: "out-of-sync"; reason: "pending" | "failed"; outstanding: number };

const RUNNING = new Set(["queued", "starting", "running"]);

/**
 * The living document's sync status, or `undefined` before its first build has delivered.
 * The snapshot's `build` is the first build, or nothing once a rebuild adds a task version,
 * so a running rebuild is read from `live.rebuild`.
 */
export function syncStatus(snapshot: Snapshot | undefined): SyncStatus | undefined {
	let live = snapshot?.live;
	if (!snapshot || !live) return;
	if (
		live.rebuild && RUNNING.has(live.rebuild.state)
		|| snapshot.build && RUNNING.has(snapshot.build.state)
		|| snapshot.lifecycle.execution.state === "active"
	) return { kind: "building" };
	let outstanding = live.outstandingTasks?.length ?? 0;
	if (!live.outOfSync) {
		return outstanding ? { kind: "needs-attention", outstanding } : { kind: "in-sync" };
	}
	if (live.rebuild?.state === "failed") {
		return { kind: "out-of-sync", reason: "failed", outstanding };
	}
	return { kind: "out-of-sync", reason: "pending", outstanding };
}

/** The longest blocker a tooltip quotes; the Build view's task row shows all of it. */
const BLOCKER_CHARS = 120;

/** Labels an agent puts before its reason, which the row already says: "Blocked: …". */
const BLOCKER_LABEL = /^\s*(?:blocked|blocker)\s*[:–—-]\s*/i;
const LINK = /https?:\/\/[^\s<>()"“”]+[^\s<>()"“”.,;:!?'’]/g;

/** An agent's blocker without the "Blocked:" labels it stacked in front. */
export function blockerText(raw: string): string {
	let text = raw.trim();
	while (BLOCKER_LABEL.test(text)) text = text.replace(BLOCKER_LABEL, "");
	return text;
}

/** Whether a reason opens with its own short label, such as "Awaiting review: …". */
export function blockerLabelled(text: string): boolean {
	return /^[^\s:][^:.?!]{0,40}:\s/.test(text) && !/^https?:/.test(text);
}

/** A GitHub pull request or issue link as `owner/repo#N`, noting a link to one comment. */
export function shortUrl(url: string): string | undefined {
	let match = url.match(
		/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:pull|issues)\/(\d+)(?:[/?#](\S*))?$/,
	);
	if (!match) return;
	let comment = /(?:^|[#&])(?:issuecomment|discussion_r|pullrequestreview)-?\d/.test(
		match[3] ?? "",
	);
	return `${match[1]}#${match[2]}${comment ? " comment" : ""}`;
}

/** Prose with its links split out, each labelled for reading. */
export function linkParts(text: string): Array<{ text: string; href?: string }> {
	let parts: Array<{ text: string; href?: string }> = [];
	let last = 0;
	for (let match of text.matchAll(LINK)) {
		if (match.index > last) parts.push({ text: text.slice(last, match.index) });
		parts.push({ text: shortUrl(match[0]) ?? match[0], href: match[0] });
		last = match.index + match[0].length;
	}
	if (last < text.length) parts.push({ text: text.slice(last) });
	return parts;
}

/** One line of an agent's text for a tooltip: links shortened, capped at a word boundary. */
function quote(raw: string): string {
	let text = linkParts(blockerText(raw)).map(part => part.text).join("")
		.replace(/\s+/g, " ").replace(/\.+$/, "");
	return text.length > BLOCKER_CHARS
		? `${text.slice(0, BLOCKER_CHARS).replace(/\s+\S*$/, "")}…`
		: text;
}

/**
 * Why an ended build stopped, when Chopin knows: Ctrl-C in the connector terminal, the connector
 * disconnecting, its agent going quiet while the machine stayed connected, or Chopin restarting.
 * Other failures keep the phase's own words.
 */
/**
 * What a built document's card says besides its pull requests: rebuilds' commits since, pull
 * requests a person closed or merged, and an agent that was stopped after its last task. A build
 * that delivered every task is built, but its agent's end is not hidden.
 */
export function builtDetail(snapshot: Snapshot | undefined): string | undefined {
	if (!snapshot) return;
	let notes: string[] = [];
	let commits = snapshot.live?.commits.length ?? 0;
	if (commits > 0) notes.push(`${plural(commits, "commit", "commits")} since first build`);
	let closed = snapshot.live?.closedPullRequests ?? [];
	if (closed.length) {
		let numbers = closed.map(item => {
			let number = pullRequestNumber(item.url);
			return number === undefined ? "A pull request" : `#${number}`;
		});
		let merged = closed.every(item => item.state === "merged");
		notes.push(
			`${numbers.join(", ")} ${
				merged ? "merged" : "closed"
			} on GitHub, so builds open new pull requests instead`,
		);
	}
	let build = snapshot.build;
	let ran = build?.state === "failed" && build.error
		? AGENT_TIMED_OUT.exec(build.error)
		: undefined;
	if (ran) {
		notes.push(`Every task finished, then its session ran for ${ran[1]} and Chopin stopped it`);
	}
	return notes.length ? notes.join(". ") : undefined;
}

export function endedReason(build: { error?: string } | undefined): string | undefined {
	let error = build?.error;
	// It never started: Chopin had no AI account of its starter's to run it on, and says so.
	if (noAiAccountRun(error)) return error;
	if (error === "Stopped from the connector terminal.") {
		return "Build stopped on its machine.";
	}
	let ended = runEnded(error);
	if (ended) return `Build stopped: ${ended}.`;
	// Builds that ended before Chopin told these apart.
	if (error?.startsWith("Workspace disconnected")) {
		return "Build stopped: its session disconnected or stopped responding.";
	}
}

/** Why a run ended as a sentence of a session's words, where `runEnded` has them. */
function endedSentence(error: string): string | undefined {
	let ended = runEnded(error);
	return ended && `${ended.charAt(0).toUpperCase()}${ended.slice(1)}.`;
}

const AGAIN = "Build plan builds it again.";
const UNFINISHED = "The build stopped before it finished.";

/** `text` as a sentence, ending with one full stop unless it ends a sentence already. */
function said(text: string): string {
	let trimmed = text.replace(/\s+/g, " ").trim();
	return /[.?!…]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/**
 * A failed build's wait on its agent's model provider while it lasts: why it failed and when to try
 * again, on the reader's clock. Before then a build fails the same way, so nothing offers Retry.
 */
export function providerWait(
	build: { state?: string; error?: string; retryAt?: number } | undefined,
	now = Date.now(),
): string | undefined {
	if (build?.state !== "failed" || build.retryAt === undefined || now >= build.retryAt) return;
	let why = build.error ? `${said(build.error)} ` : "";
	return `${why}Try again at ${clockTime(build.retryAt, now)}.`;
}

/**
 * The Build view's card for a first build whose run ended with it: who stopped it in Chopin and
 * when, the task its agent blocked and why, why it failed, or that its agent or a reviewer
 * returned it for changes. Each says what Chat's end line and the machine's terminal say.
 */
export function endedCard(snapshot: Snapshot, now = Date.now()): { title: string; detail: string } {
	let build = snapshot.build;
	let run = latestRun(snapshot);
	if (build?.stoppedBy) {
		let at = build.finishedAt
			? new Date(build.finishedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
			: undefined;
		return { title: `Stopped by @${build.stoppedBy}`, detail: at ? `At ${at}. ${AGAIN}` : AGAIN };
	}
	let blocked = build?.state === "stopped"
		? run?.progress.tasks.find(task => task.state === "blocked" && task.blocker?.trim())
		: undefined;
	// The blocked task's row, open beneath, names it; the card's one line leads with why.
	if (blocked?.blocker) {
		return { title: "Blocked", detail: `${said(blockerText(blocked.blocker))} ${AGAIN}` };
	}
	if (build?.state === "failed" && build.error === "Stopped from the connector terminal.") {
		return { title: "Stopped on its machine", detail: AGAIN };
	}
	if (build?.state === "failed") {
		let waiting = providerWait(build, now);
		return {
			title: "Build failed",
			detail: waiting
				? `${waiting} ${AGAIN}`
				: build.error
				? `${said(endedSentence(build.error) ?? build.error)} ${AGAIN}`
				: AGAIN,
		};
	}
	let reason = run?.outcome.kind === "revision_requested" ? run.outcome.reason : undefined;
	if (!reason || reason === UNFINISHED) {
		return { title: "Stopped before it finished", detail: AGAIN };
	}
	return { title: "Returned for changes", detail: `${said(reason)} ${AGAIN}` };
}

/**
 * Why a task the build left unfinished stopped: the agent's last report, or where it
 * stopped when it said nothing.
 */
export function unfinishedReason(
	progress: { summary?: string; pullRequest?: unknown } | undefined,
): string {
	let summary = progress?.summary?.trim();
	if (summary) return summary;
	return progress?.pullRequest
		? "The session stopped before finishing this task"
		: "The session stopped before opening a pull request";
}

/**
 * What an unfinished task is stuck on, and that an edit retries it. `brief` names only the
 * task to retry, for the Build view, whose task row already says why.
 */
export function attentionHint(
	snapshot: Snapshot | undefined,
	brief = false,
): string | undefined {
	let tasks = snapshot?.live?.outstandingTasks ?? [];
	if (!tasks.length) return;
	let first = tasks.find(task => task.blocker) ?? tasks[0]!;
	if (brief) {
		let others = tasks.length > 1 ? ` and ${plural(tasks.length - 1, "other", "others")}` : "";
		return `Edit the document to retry “${first.title}”${others}`;
	}
	let progress = snapshot?.live?.tasks.find(task => task.id === first.id)?.progress;
	let reason = first.blocker
		? `“${first.title}” is blocked: ${quote(first.blocker)}`
		: `“${first.title}” didn’t finish: ${
			quote(unfinishedReason(progress)).replace(/^The session/, "the session")
		}`;
	let more = tasks.length > 1 ? ` (and ${plural(tasks.length - 1, "other", "others")})` : "";
	let said = `${reason}${more}`;
	return `${said}${/[?!…]$/.test(said) ? "" : "."} Edit the document to retry ${
		tasks.length > 1 ? "them" : "it"
	}.`;
}

/**
 * How a living document's task row reads: a task the first build left unfinished shows
 * as needing attention, not as queued, until a rebuild picks it up again.
 */
export function liveTaskState(
	state: TaskState,
	outstanding: boolean,
	rebuilding: boolean,
): TaskState {
	return outstanding && !rebuilding && state === "queued" ? "blocked" : state;
}

/**
 * A built document's tasks split at its first build: the tasks it started with, then the
 * ones each later rebuild added. The server names a rebuild's tasks `rebuild-<version>-<n>`.
 */
export function liveTaskGroups<T extends { id: string }>(tasks: T[]): { first: T[]; since: T[] } {
	let since = tasks.filter(task => task.id.startsWith("rebuild-"));
	return { first: tasks.filter(task => !since.includes(task)), since };
}

/**
 * Why a first build has not started yet: it waits in the line every machine takes from for one
 * with room, the work the line serves first included, or for the room its document's Planner holds
 * on the document's machine; or, on a machine already, that machine is finishing a prototype, or
 * other documents' builds hold it, the builds queued before this one included.
 */
export function startingHint(
	snapshot: Snapshot | undefined,
	now = Date.now(),
): string | undefined {
	if (snapshot?.build?.state !== "queued") return;
	let other = snapshot.waitingForDocument;
	let planner = snapshot.waitingForPlanner;
	if (snapshot.build.connectionId === POOL_CHOICE && planner) {
		let shared = "They share one machine, and the Planner starts again the next time you use it";
		if (planner.unsaved && planner.closingBy) {
			return "Starts when this document’s Planner saves the files its last reply left on its "
				+ "machine. Its next reply may save them: send it a message now if you need them, or "
				+ "stop the build. Its machine stops taking work by "
				+ `${clockTime(Date.parse(planner.closingBy), now)}, or sooner if it’s lost; files still `
				+ "unsaved when it then closes are dropped, and the build moves to another machine";
		}
		return planner.replying
			? `Starts when this document’s Planner finishes its reply. ${shared}`
			: `Starts when this document’s Planner stops. ${shared}`;
	}
	if (snapshot.build.connectionId === POOL_CHOICE) {
		return other?.ahead
			? `Starts when a machine is free (${other.ahead} ahead)`
			: "Starts when a machine is free";
	}
	if (other) {
		let running = other.running ?? 1;
		if (other.ahead) return `Starts when a build on your agent finishes (${other.ahead} ahead)`;
		if (running > 1) return `Starts when one of the ${running} builds on your agent finishes`;
		return `Starts when your agent finishes ${
			other.title ? `“${other.title}”` : "another document"
		}`;
	}
	return snapshot.waitingForPrototype ? "Starts when the current prototype finishes" : undefined;
}

/** One pull request's living-document commits, newest first. */
export function pullRequestCommits(snapshot: Snapshot | undefined, url: string) {
	return (snapshot?.live?.commits ?? []).map((commit, index) => ({ commit, index }))
		.filter(item => item.commit.pullRequest === url)
		.sort((a, b) => Date.parse(b.commit.at) - Date.parse(a.commit.at) || b.index - a.index)
		.map(item => item.commit);
}

/** "just now", "5m ago", "3h ago" or "2d ago". */
export function ago(at: string, now: number): string | undefined {
	let start = Date.parse(at);
	if (!Number.isFinite(start)) return;
	let minutes = Math.max(0, Math.floor((now - start) / 60_000));
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes}m ago`;
	let hours = Math.floor(minutes / 60);
	return hours < 24 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}

/**
 * How long ago a build ran: a running one from when it was asked for, a finished one from when it
 * finished. A queued build has not started, and one that finished before its finish was recorded
 * has no time to show rather than a wrong one.
 */
export function buildAgo(
	build: { state: BuildRequest["state"]; createdAt?: string; finishedAt?: string } | undefined,
	now: number,
): string | undefined {
	if (!build || build.state === "queued") return;
	let at = build.state === "stopped" || build.state === "failed"
		? build.finishedAt
		: build.createdAt;
	return at ? ago(at, now) : undefined;
}

/**
 * Where a build's code started when the Planner pushed the plan's files for it: the plan revision
 * and the branch at the commit's short SHA.
 */
export function planSourceLine(
	build: Pick<BuildRequest, "state" | "planSource"> | undefined,
): string | undefined {
	if (!build?.planSource) return;
	let source = build.planSource;
	let active = ["queued", "starting", "running"].includes(build.state);
	return `${
		active ? "Building" : "Built"
	} from plan revision ${source.revision} at ${source.branch}@${source.commit.slice(0, 7)}`;
}

function latestRun(snapshot: Snapshot) {
	let graph = snapshot.graph;
	return snapshot.lifecycle.history.findLast(item =>
		item.run.graphVersion === graph?.number && item.run.graphRevision === graph?.revision
	);
}

/** The task progress to show: the live run, else the last finished run of these tasks. */
export function buildProgress(snapshot: Snapshot | undefined): Progress | undefined {
	if (!snapshot) return;
	return snapshot.lifecycle.activity ?? latestRun(snapshot)?.progress;
}

export function buildPhase(snapshot: Snapshot | undefined): BuildPhase {
	if (!snapshot) return { kind: "loading" };
	let sync = syncStatus(snapshot);
	if (sync) return { kind: "live", sync };
	let run = latestRun(snapshot);
	let active = snapshot.lifecycle.execution.state === "active";
	let build = snapshot.build;
	let ended = build?.state === "failed" || build?.state === "stopped";
	if (run?.outcome.kind === "implemented" || run?.outcome.kind === "delivered") {
		let tasks = buildProgress(snapshot)?.tasks ?? [];
		let urls = new Set(tasks.flatMap(task => task.pullRequest ? [task.pullRequest.url] : []));
		let noChange = tasks.filter(task => task.state === "completed" && task.noChange).length;
		return { kind: "done", pullRequests: urls.size, ...(noChange ? { noChange } : {}) };
	}
	if (active) return ended ? { kind: "stopped" } : { kind: "building" };
	if (build && !ended) return { kind: "building" };
	if (snapshot.blockers.length > 0) {
		return {
			kind: "blocked",
			comments: snapshot.blockers.includes("accepted comments awaiting plan changes"),
			stale: !snapshot.graph || snapshot.graph.planRevision !== snapshot.planRevision,
		};
	}
	let graph = snapshot.graph;
	if (!graph) return { kind: "drafting", draft: "prepare" };
	if (graph.planRevision !== snapshot.planRevision) return { kind: "drafting", draft: "revise" };
	if (run?.outcome.kind === "revision_requested") return { kind: "drafting", draft: "returned" };
	if (ended) return { kind: "failed" };
	return { kind: "review" };
}

export function pullRequestNumber(url: string): number | undefined {
	let match = url.match(/\/pull\/(\d+)(?:[/?#]|$)/);
	return match ? Number(match[1]) : undefined;
}

/** Whole minutes or hours and minutes, e.g. "38m" or "1h 5m". */
export function elapsed(since: string, now: number): string | undefined {
	let start = Date.parse(since);
	if (!Number.isFinite(start)) return;
	let minutes = Math.max(0, Math.floor((now - start) / 60_000));
	if (minutes < 60) return `${minutes}m`;
	let hours = Math.floor(minutes / 60);
	let rest = minutes % 60;
	return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

export const TASK_STATE_LABEL: Record<TaskState, string> = {
	queued: "queued",
	in_progress: "in progress",
	blocked: "blocked",
	completed: "done",
};

/** A finished task's state for a screen reader, saying when it needed no change. */
export function taskStateLabel(state: TaskState, noChange: boolean): string {
	return state === "completed" && noChange ? "done, no change needed" : TASK_STATE_LABEL[state];
}

/**
 * A task row's accessible name: the title as shown (`inlineText`), then its state. Given as a
 * label, since a name read from the row's content gains a space before the comma: browsers set
 * a visually hidden, absolutely positioned state apart from the title with one.
 */
export function taskRowName(title: string, state: TaskState, noChange: boolean): string {
	let text = title.replace(/\s+/g, " ").trim();
	let label = taskStateLabel(state, noChange);
	return text ? `${text}, ${label}` : label;
}

/** Active and blocked rows start open; so does a linked task. */
export function taskStartsOpen(state: TaskState, linked: boolean): boolean {
	return linked || state === "in_progress" || state === "blocked";
}

export function plural(count: number, one: string, many: string): string {
	return `${count} ${count === 1 ? one : many}`;
}

/** Who a build in progress is attributed to: the viewer, a login, or nobody known. */
export function startedBy(snapshot: Snapshot | undefined, userId: string): string | undefined {
	if (!snapshot?.build) return;
	if (snapshot.build.user === userId) return "you";
	return snapshot.startedBy;
}

/** Why work found no machine to take it: the server's pool has none that could. */
export const NO_MACHINE =
	"No machine can run this. Ask whoever runs this Chopin server to add runners";
/**
 * Why Build plan couldn't have its tasks drafted, by why its session refused the request
 * (`REFUSALS` in `@chopin/protocol/reasons`), with what to do about the build.
 */
const SESSION_REFUSED_DRAFT: Record<RefusalCode, string> = {
	"no-machine":
		"No machine for this session yet. Ask whoever runs this Chopin server to add runners.",
	"no-client": "This session has no agent client yet. Connect one, then select Build plan.",
	offline: "This session's machine is offline. Select Build plan once it's back.",
	reconnecting: "This session is reconnecting to its machine. Try again in a moment.",
	waiting: "This session is waiting for a machine. Select Build plan once it's running.",
	"still-starting": "This session is still starting. Try again in a moment.",
	"cant-start": "This session can't start. Select Build plan to try once more.",
	"start-stalled":
		"This session didn't start on 2 machines in a row. Select Build plan to try once more.",
	"pool-start-paused":
		"Chopin paused new sessions after several in a row failed to start. Select Build plan once this session is running.",
	"runner-moving": "This session is moving to another machine. Try again in a moment.",
	"turn-unrecorded": "Chopin couldn't save this request. Try again in a moment.",
};

/**
 * Plain copy for a refusal the server explains, or `undefined` for one it does
 * not, which reads as Chopin failing to draft. A refusal for want of its session is read by its
 * `reason`, never by its words.
 */
export function draftRefusalCopy(
	message: string,
	code?: string,
	reason?: RefusalCode,
): string | undefined {
	if (code === "planner-not-attached") {
		// A code a newer server added has no words here yet: it reads as a session not running.
		return (reason && SESSION_REFUSED_DRAFT[reason])
			?? `${SESSION_NOT_RUNNING}. Select Build plan once it's running.`;
	}
	if (/accepted comments/.test(message)) {
		return "Update the document for accepted comments first.";
	}
	// The server's own sentence: the document moved on between the read and the press.
	if (message.startsWith("The document changed as you pressed Build plan.")) return message;
	if (/implementation is already active/.test(message)) return "A build is already running.";
	if (/queue is full|too many/.test(message)) {
		return `${PLANNER_NAME} is busy with other requests. Try again shortly.`;
	}
	if (/(?:Planner|Chopin) is not running/i.test(message)) {
		return `${PLANNER_OFF}.`;
	}
	if (/write access|authorization expired/.test(message)) {
		return "You need write access to this repository to build.";
	}
	if (/cannot be built/.test(message)) return "This document can’t be built.";
}

/**
 * Plain copy for a refused build start or rebuild. The server answers with terse
 * internal reasons; a person sees what happened and what to do. Anything unknown
 * reads as a generic failure rather than the raw reason.
 */
/** The server's blocker for a plan that is a draft, the words a refused build answers with. */
export function isPlanStateBlocker(message: string | undefined): boolean {
	return !!message && (message.startsWith("The plan is a draft: ")
		|| message.startsWith("The plan changed after it was marked ready at revision "));
}

export function buildRefusalCopy(message: string): string {
	if (isPlanStateBlocker(message)) return message;
	let draft = draftRefusalCopy(message);
	if (draft) return draft.replace(/\.$/, "");
	if (/^no-workspace$/.test(message)) return NO_MACHINE;
	let offline = /^(.+ is offline)\. /.exec(message);
	if (offline) return offline[1]!;
	if (message.startsWith("Can't read your machine choice")) return message.replace(/\.$/, "");
	if (/offline or busy/.test(message)) return "Your local agent is offline or busy with other work";
	if (/nothing to build/.test(message)) return "There are no changes to build";
	if (/busy/i.test(message)) return "Your local agent is busy with another document";
	if (message === "plan-source-unavailable") {
		return "The plan’s commit isn’t on GitHub. Ask chopin to push it again";
	}
	if (/plan source has changed/.test(message)) return "The plan’s files changed. Try again";
	if (/reviewed graph has changed|reviewed build has changed|stale/.test(message)) {
		return "The tasks changed. Try again";
	}
	if (/review the existing build/.test(message)) {
		return "The last build needs attention in Build first";
	}
	if (/build history is full/.test(message)) return "This document has built too many times";
	if (/archived/.test(message)) return "This document is archived";
	if (/origin is not allowed|authentication required/.test(message)) {
		return "Sign in again to build";
	}
	if (/not found/.test(message)) return "This document is no longer available";
	if (/no tasks/i.test(message)) return "There are no tasks to build yet";
	return "The build couldn’t start. Try again";
}

/** Whether this document has ever been handed to a coding agent. */
export function hasBuilt(snapshot: Snapshot): boolean {
	return !!snapshot.build || snapshot.lifecycle.execution.state === "active"
		|| snapshot.lifecycle.history.length > 0;
}

/**
 * The header's one-click first build: draft the tasks, then start them, with
 * no review in between. `failed` keeps the button so a person can try again;
 * `noMachine` says the last start found no machine to take it.
 */
export type FirstBuild =
	| { stage: "idle" }
	/** `redrafted` once an edit during the first draft made it stale and it was asked again. */
	| { stage: "drafting"; sent: boolean; redrafted?: boolean }
	/** The draft raised a blocker, or a reload found the request: continue once it clears. */
	| { stage: "waiting" }
	| { stage: "starting" }
	| { stage: "started" }
	/**
	 * The session wasn't running, so the server keeps the press (`buildHeld`, the press `id`, `seq`
	 * among the document's) and drafts and starts the build itself once it runs: this page only shows
	 * how it stands.
	 */
	| { stage: "held"; id: string; seq: number }
	| { stage: "failed"; noMachine?: boolean; message?: string };

export type FirstBuildEvent =
	| { type: "press" }
	/** The server still holds this viewer's one-click request, e.g. after a reload. */
	| { type: "resume" }
	/** The draft left the document blocked; keep the intent until the blockers clear. */
	| { type: "wait" }
	| { type: "draft-sent" }
	/**
	 * The draft turn ended; `drafted` when a fresh read then had tasks to start, `changed` when
	 * it had tasks for an older revision because the document was edited while they were drafted.
	 */
	| { type: "draft-ended"; drafted: boolean; changed?: boolean }
	| { type: "draft-refused"; message?: string }
	/** The server kept the press (`id`, `seq` among the document's) until the session runs. */
	| { type: "held"; id: string; seq: number }
	/** The kept press ended without a build, for `message`. */
	| { type: "held-ended"; message: string }
	| { type: "start" }
	| { type: "started" }
	| { type: "start-refused"; noMachine: boolean; message?: string }
	| { type: "reset" };

export function advanceFirstBuild(state: FirstBuild, event: FirstBuildEvent): FirstBuild {
	switch (event.type) {
		case "press":
			return state.stage === "idle" || state.stage === "failed"
				? { stage: "drafting", sent: false }
				: state;
		case "resume":
			return state.stage === "idle" ? { stage: "waiting" } : state;
		case "wait":
			return state.stage === "drafting" ? { stage: "waiting" } : state;
		case "draft-sent":
			return state.stage === "drafting" || state.stage === "waiting"
				? {
					stage: "drafting",
					sent: true,
					...(state.stage === "drafting" && state.redrafted ? { redrafted: true } : {}),
				}
				: state;
		case "draft-ended":
			if (state.stage !== "drafting" || !state.sent || event.drafted) return state;
			// Edits made while the tasks were drafted left them stale: draft once more, then say so.
			if (event.changed && !state.redrafted) {
				return { stage: "drafting", sent: false, redrafted: true };
			}
			return {
				stage: "failed",
				message: event.changed
					? `The document changed while ${PLANNER_NAME} was breaking it into tasks.`
					: `${PLANNER_NAME} couldn’t break the plan into tasks.`,
			};
		case "draft-refused":
			return state.stage === "drafting" ? { stage: "failed", message: event.message } : state;
		case "held":
			return state.stage === "drafting" ? { stage: "held", id: event.id, seq: event.seq } : state;
		case "held-ended":
			return state.stage === "held" ? { stage: "failed", message: event.message } : state;
		case "start":
			return state.stage === "drafting" || state.stage === "waiting" || state.stage === "failed"
				? { stage: "starting" }
				: state;
		case "started":
			return state.stage === "starting" ? { stage: "started" } : state;
		case "start-refused":
			return state.stage === "starting"
				? { stage: "failed", noMachine: event.noMachine, message: event.message }
				: state;
		case "reset":
			return { stage: "idle" };
	}
}

/**
 * Whether Build plan's press is still under way, and the one step the browser
 * should take next, if any.
 *
 * Once pressed it reads as `working` until the build runs or the attempt ends;
 * `reset` hands any later state back to the snapshot. A draft that raises a
 * blocker does not drop the press: it reads `waiting` until the blockers
 * clear, then drafts again if the tasks are stale and starts them. The server
 * keeps the press (`buildRequested`), so a reload `resume`s it. A build that
 * failed before it claimed its tasks starts again from the same tasks.
 */
export function firstBuildStep(
	snapshot: Snapshot | undefined,
	state: FirstBuild,
	userId?: string,
): {
	view: "idle" | "working" | "waiting" | "held";
	next?: "draft" | "start" | "reset" | "resume" | "wait" | "held-ended";
} {
	if (!snapshot) {
		return { view: state.stage === "idle" || state.stage === "failed" ? "idle" : "working" };
	}
	let phase = buildPhase(snapshot);
	if (phase.kind === "building") {
		return { view: "working", ...(state.stage === "idle" ? {} : { next: "reset" as const }) };
	}
	// The server keeps a press until the session runs, then drafts and starts it: no page steps in.
	let held = snapshot.buildHeld;
	if (held?.state === "waiting" || held?.state === "drafting") return { view: "held" };
	if (state.stage === "held") {
		// How this press's hold ended, by its id alone: built, or why not.
		if (held?.id === state.id) {
			return held.state === "ended"
				? { view: "idle", next: "held-ended" }
				: { view: "idle", next: "reset" };
		}
		// A later press's hold took its place; an earlier one, or none, is a read from before it was kept.
		return held && held.seq > state.seq ? { view: "idle", next: "reset" } : { view: "held" };
	}
	let requested = !!userId && snapshot.buildRequested?.by === userId && !hasBuilt(snapshot);
	let pending = phase.kind === "blocked" || phase.kind === "drafting" || phase.kind === "review";
	if (state.stage === "idle" && requested && pending) {
		return { view: phase.kind === "blocked" ? "waiting" : "working", next: "resume" };
	}
	if (state.stage === "idle" || state.stage === "failed") return { view: "idle" };
	if (state.stage === "starting") return { view: "working" };
	if (state.stage === "started") {
		return phase.kind === "review" ? { view: "working" } : { view: "idle", next: "reset" };
	}
	if (state.stage === "waiting") {
		// Cancelled, or someone else built it: nothing is left to continue.
		if (!requested) return { view: "idle", next: "reset" };
		if (phase.kind === "blocked") return { view: "waiting" };
		if (phase.kind === "drafting") return { view: "working", next: "draft" };
		if (phase.kind === "review") return { view: "working", next: "start" };
		return { view: "idle", next: "reset" };
	}
	if (phase.kind === "review" || phase.kind === "failed") return { view: "working", next: "start" };
	if (phase.kind === "drafting") {
		return { view: "working", ...(state.sent ? {} : { next: "draft" }) };
	}
	if (phase.kind === "blocked") return { view: "waiting", next: "wait" };
	return { view: "idle", next: "reset" };
}

/**
 * What the header's build slot, the Build tab's glyph and Build's headline show.
 *
 * `plan` is the Build plan button, inert with `blocked` as its reason. Every
 * other kind is the status capsule that replaces it after the first press.
 * `retry` and `build` say whether this viewer can act from the capsule.
 */
export type BuildLook =
	| { kind: "plan"; blocked?: string }
	| { kind: "tasks"; tip: string }
	/** A press the server keeps until the session runs; `cancel` when this viewer may give it up. */
	| { kind: "queued"; tip: string; cancel: boolean }
	| { kind: "building"; done: number; total: number; tip?: string }
	| { kind: "stopped"; tip: string; retry: boolean }
	| { kind: "built"; pullRequests: number; noChange?: number; tip: string }
	/** `blocked` is why Build is inert, like Build plan's reason. */
	| { kind: "stale"; changes: number; tip: string; build: boolean; blocked?: string }
	| { kind: "rebuilding"; tip: string }
	| { kind: "failed"; tip: string; retry: boolean; blocked?: string };

export type BuildContext = {
	state: FirstBuild;
	userId?: string;
	canEdit: boolean;
	connected: boolean;
	planner: boolean;
	hasContent: boolean;
	/** The time now, which a provider's wait on a failed build is held until (`providerWait`). */
	now?: number;
};

/** Tasks of the current build that have a pull request, out of all of them. */
function progressCount(snapshot: Snapshot): { done: number; total: number } {
	let tasks = buildProgress(snapshot)?.tasks ?? [];
	let total = Math.max(tasks.length, snapshot.graph?.definition.tasks.length ?? 0, 1);
	return { done: tasks.filter(task => task.state === "completed").length, total };
}

/**
 * Why Build plan is off while the plan is a draft, by the server's rule and in its words: a ready
 * mark counts only for the revision it was set on. Nothing when the plan is ready or never had a
 * state.
 */
export function planStateBlocker(
	view: PlanStateView | undefined,
	currentRevision: number,
): string | undefined {
	if (!view) return;
	let changed = view.changedSince
		?? (view.state === "ready" && view.revision !== currentRevision
			? { readyRevision: view.revision, currentRevision }
			: undefined);
	if (changed) {
		return `The plan changed after it was marked ready at revision ${changed.readyRevision}; `
			+ `it is a draft until the Planner checks revision ${changed.currentRevision}.`;
	}
	if (view.state === "draft") return `The plan is a draft: ${view.reason}`;
}

/** The required investigations, a draft plan or accepted comments that hold any build, or nothing. */
function blockerReason(snapshot: Snapshot): string | undefined {
	let investigations = snapshot.buildInvestigations?.length ?? 0;
	if (investigations) {
		return `Waiting on ${plural(investigations, "investigation", "investigations")}`;
	}
	let draft = planStateBlocker(snapshot.planState, snapshot.planRevision);
	if (draft) return draft;
	if (snapshot.blockers.includes("accepted comments awaiting plan changes")) {
		return "Update the document for accepted comments first";
	}
}

/** What a press the server keeps until the document's session runs says it waits for. */
export const QUEUED = "Waiting for this session to start. It builds once the session runs, "
	+ "or stops after an hour.";

/** Why Build plan cannot be pressed while the document has no Planner. */
export const PLANNER_OFF = `${PLANNER_NAME} isn’t running for this document`;

/** Why Build plan cannot be pressed yet, or nothing when it can. */
function planBlocker(snapshot: Snapshot | undefined, context: BuildContext): string | undefined {
	if (!context.hasContent) return "Write the document first";
	if (!context.connected || !snapshot) return "Chopin isn’t connected";
	let phase = buildPhase(snapshot);
	let reason = blockerReason(snapshot);
	if (reason) return reason;
	// The last build failed on its model provider's wait: one built before that wait ends fails the
	// same way, whether its run was returned to planning or never began.
	let waiting = providerWait(snapshot.build, context.now);
	if (waiting) return waiting;
	if (phase.kind === "blocked") return "This document can’t be built yet";
	if (phase.kind === "drafting" && !context.planner) {
		return PLANNER_OFF;
	}
}

/** Who else built a living document: their login, `""` when it is unknown, or nothing for you. */
function builder(snapshot: Snapshot, userId: string | undefined): string | undefined {
	if (!snapshot.live || snapshot.live.user === userId) return;
	return snapshot.builtBy ? `@${snapshot.builtBy}` : "";
}

export function buildLook(snapshot: Snapshot | undefined, context: BuildContext): BuildLook {
	let step = firstBuildStep(snapshot, context.state, context.userId);
	let sync = syncStatus(snapshot);
	if (snapshot && sync) {
		let who = builder(snapshot, context.userId);
		let rebuilding = !!snapshot.live?.rebuild
			&& ["queued", "starting", "running"].includes(snapshot.live.rebuild.state);
		if (sync.kind === "building" && rebuilding) {
			return { kind: "rebuilding", tip: "Committing the edits to the existing pull requests" };
		}
		if (sync.kind === "building") {
			let { done, total } = progressCount(snapshot);
			return { kind: "building", done, total, tip: `${done} of ${total} tasks built` };
		}
		if (sync.kind === "in-sync") {
			let noChange = snapshot.live!.tasks.filter(task =>
				task.progress?.state === "completed" && task.progress.noChange
			).length;
			return {
				kind: "built",
				pullRequests: snapshot.live!.pullRequests.length,
				...(noChange ? { noChange } : {}),
				tip: `${who ? `Built by ${who}. ` : ""}Every pull request matches the document`,
			};
		}
		if (sync.kind === "needs-attention") {
			return {
				kind: "failed",
				tip: attentionHint(snapshot) ?? "The last build didn’t finish",
				retry: false,
			};
		}
		let act = context.canEdit && context.connected;
		let blocked = act ? blockerReason(snapshot) : undefined;
		if (sync.reason === "failed") {
			let waiting = providerWait(snapshot.live?.rebuild, context.now);
			return {
				kind: "failed",
				tip: waiting ?? endedReason(snapshot.live?.rebuild) ?? "The last build didn’t finish",
				retry: act && !waiting,
				blocked,
			};
		}
		let build = act;
		let changes = Math.max(snapshot.live!.changes ?? 1, 1);
		let tip = who
			? `Edits since ${who} built it${build ? ". Building them runs on your agent." : ""}`
			: who === ""
			? "Edits since someone else’s build"
			: "Edits since the last build";
		return { kind: "stale", changes, tip: blocked ?? tip, build, blocked };
	}
	if (!snapshot) {
		return step.view === "idle" ? { kind: "plan", blocked: "Chopin isn’t connected" } : {
			kind: "tasks",
			tip: "Breaking the document into tasks",
		};
	}
	let phase = buildPhase(snapshot);
	let { done, total } = progressCount(snapshot);
	if (phase.kind === "building") {
		let tip = startingHint(snapshot);
		return {
			kind: "building",
			done,
			total,
			tip: tip ?? `${done} of ${total} tasks built`,
		};
	}
	// Built only once every task is complete, never between a pull request and its completion.
	if (phase.kind === "done" && done < total) {
		return { kind: "building", done, total, tip: `${done} of ${total} tasks built` };
	}
	if (phase.kind === "done") {
		return {
			kind: "built",
			pullRequests: phase.pullRequests,
			...(phase.noChange ? { noChange: phase.noChange } : {}),
			tip: phase.noChange
				? "Every task has a pull request or needed no change"
				: "Every task has a pull request",
		};
	}
	if (phase.kind === "stopped") {
		return {
			kind: "stopped",
			tip: endedReason(snapshot.build)
				?? "A task is blocked. Open Build to return it for changes.",
			retry: false,
		};
	}
	if (step.view === "held") {
		return snapshot.buildHeld?.state === "drafting"
			? { kind: "tasks", tip: "Breaking the document into tasks" }
			: { kind: "queued", tip: QUEUED, cancel: context.canEdit && context.connected };
	}
	if (step.view === "working") return { kind: "tasks", tip: "Breaking the document into tasks" };
	if (step.view === "waiting") {
		return { kind: "plan", blocked: blockerReason(snapshot) };
	}
	// A draft plan holds Retry as it holds Build plan: the header says why, beside Mark ready.
	let retry = context.canEdit && context.connected
		&& !planStateBlocker(snapshot.planState, snapshot.planRevision);
	// A press the plan's state refused reads as Build plan again, held by the draft's reason while
	// it is one and free once the plan is marked ready.
	if (context.state.stage === "failed" && isPlanStateBlocker(context.state.message)) {
		return { kind: "plan", blocked: planBlocker(snapshot, context) };
	}
	if (context.state.stage === "failed" && context.state.noMachine) {
		return { kind: "stopped", tip: `${NO_MACHINE}.`, retry };
	}
	if (context.state.stage === "failed") {
		return {
			kind: "stopped",
			tip: context.state.message ?? "The build stopped before it started",
			retry,
		};
	}
	if (phase.kind === "failed") {
		let waiting = providerWait(snapshot.build, context.now);
		return {
			kind: "stopped",
			tip: waiting ?? endedReason(snapshot.build)
				?? "The build stopped. Your agent may not be running.",
			retry: retry && !waiting,
		};
	}
	return { kind: "plan", blocked: planBlocker(snapshot, context) };
}

/** What a built document delivered: its pull requests, and apart from them any task that needed no change. */
export function builtCount(look: Extract<BuildLook, { kind: "built" }>): string {
	let noChange = look.noChange
		? plural(look.noChange, "task needed no change", "tasks needed no change")
		: undefined;
	if (noChange && !look.pullRequests) return noChange;
	let pullRequests = plural(look.pullRequests, "pull request", "pull requests");
	return noChange ? `${pullRequests}, ${noChange}` : pullRequests;
}

/** The capsule's words; Build plan has none of its own. */
export function buildLabel(look: BuildLook): string {
	switch (look.kind) {
		case "plan":
			return "Build plan";
		case "tasks":
			return "Preparing tasks";
		case "queued":
			return "Queued";
		case "building":
			return `Building ${look.done} of ${look.total}`;
		case "stopped":
			return "Build stopped";
		case "built":
			return "Built";
		case "stale":
			return look.blocked
				? look.blocked.includes("accepted comments") ? "Comments pending" : "Waiting to build"
				: `${plural(look.changes, "change", "changes")} ready`;
		case "rebuilding":
			return "Building changes…";
		case "failed":
			return "Build failed";
	}
}

/** Build opens once there is a build, or a press under way, to show. */
export function buildTabReady(snapshot: Snapshot | undefined, look: BuildLook): boolean {
	// A plan marked draft or ready opens Build before its first build, where it says why and who.
	return look.kind !== "plan" || !!snapshot && (hasBuilt(snapshot) || !!snapshot.planState);
}

/** A running build as Chat shows it, in a card under its transcript. */
export type BuildRun = {
	id: string;
	/** A first build works through its tasks; a rebuild carries edits onto its pull requests. */
	kind: "build" | "rebuild";
	state: "queued" | "building";
	done: number;
	total: number;
	/** The task being built now, by title. */
	task?: string;
	/** The coding agent's latest activity. */
	activity?: string;
	/** When it was asked for, as an ISO time. */
	started: string;
	/** Pull requests it has opened or is updating, newest last. */
	pullRequests: string[];
};

/**
 * The build Chat's build card shows while one runs, or nothing. It is read from the same snapshot
 * as Build, so the card and Build never disagree; once the build ends the card lets it go and
 * Chat's line about how it ended stays.
 */
export function buildRun(snapshot: Snapshot | undefined): BuildRun | undefined {
	if (!snapshot) return;
	let rebuild = snapshot.live?.rebuild;
	if (rebuild && RUNNING.has(rebuild.state)) {
		return {
			id: rebuild.id,
			kind: "rebuild",
			state: rebuild.state === "queued" ? "queued" : "building",
			done: 0,
			total: 0,
			...(rebuild.activity ? { activity: rebuild.activity.text } : {}),
			started: rebuild.createdAt,
			pullRequests: [...snapshot.live!.pullRequests],
		};
	}
	let build = snapshot.build;
	if (!build || !RUNNING.has(build.state)) return;
	let progress = snapshot.lifecycle.activity?.tasks ?? [];
	let tasks = snapshot.graph?.definition.tasks ?? [];
	let state = (id: string) => progress.find(task => task.id === id)?.state ?? "queued";
	let current = tasks.find(task => state(task.id) === "in_progress")
		?? tasks.find(task => state(task.id) === "queued");
	let { done, total } = progressCount(snapshot);
	return {
		id: build.id,
		kind: "build",
		state: build.state === "queued" ? "queued" : "building",
		done,
		total,
		...(current && build.state !== "queued" ? { task: current.title } : {}),
		...(build.activity ? { activity: build.activity.text } : {}),
		started: build.createdAt,
		pullRequests: [
			...new Set(progress.flatMap(task => task.pullRequest ? [task.pullRequest.url] : [])),
		],
	};
}
