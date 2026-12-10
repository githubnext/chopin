/**
 * Every reason Chopin gives people for where a session runs, why it isn't running, and why a run
 * ended: a stable code each, which a client reads instead of words, and the words for it, one
 * table per place people read them. The words are the only copy of them: nothing else writes a
 * reason's words, so a change of words changes nothing a client or a test decides by. A run's
 * reason stored by a past release is read back to its code by `reasonOf`.
 */

import { GITHUB_LOGIN } from "./github-login";

/**
 * Why a message to a session's Planner was refused (`Session.Failure.reason`, beside
 * `planner-not-attached`). A refused message is never kept, so each says why (`why`), then that it
 * wasn't sent, then the one thing to do (`todo`).
 */
export const REFUSALS = {
	/** The server's pool has no machine for it at all. */
	"no-machine": () => ({
		why: "No machine for this session yet",
		todo: "Ask whoever runs this Chopin server to add runners.",
	}),
	/** No agent client is attached, on a server that runs no machines of its own. */
	"no-client": (url: string, repository: string) => ({
		why: "This session has no agent client yet",
		todo: `Connect an agent client to ${url} over the agent connection, from a checkout of `
			+ `${repository}.`,
	}),
	/** Its machine went offline. */
	offline: () => ({
		why: "This session's machine is offline",
		todo: "Send it again once it's back.",
	}),
	/** A process that just took over waits for its machine's connection to come back. */
	reconnecting: () => ({
		why: "This session is reconnecting to its machine",
		todo: "Send it again in a moment.",
	}),
	/** It waits in line for a machine with room, at `position` (from 1). */
	waiting: (position: number) => ({
		why: `This session is waiting for a machine, ${ordinal(position)} in line`,
		todo: "Send it again once it's running.",
	}),
	/** A machine is starting it. */
	"still-starting": () => ({
		why: "This session is still starting",
		todo: "Send it again in a moment.",
	}),
	/** It can't start, for `reason` (`START_REASONS`). */
	"cant-start": (reason: string) => ({
		why: `This session can't start: ${lowered(reason)}`,
		todo: "Send it again to try once more.",
	}),
	/** It didn't start on 2 machines in a row: a message clears that, so sending again tries again. */
	"start-stalled": () => ({
		why: "This session didn't start on 2 machines in a row",
		todo: "Send it again to try once more.",
	}),
	/** The pool's start breaker holds it back: sending again changes nothing now. */
	"pool-start-paused": () => ({
		why: "Chopin paused new sessions after several in a row failed to start",
		todo: "Send it again once this session is running.",
	}),
	/** Its runner closes, so its next turn starts on another machine. */
	"runner-moving": () => ({
		why: "This session is moving to another machine",
		todo: "Send it again in a moment.",
	}),
	/** Chopin couldn't record the turn's start with its runner. */
	"turn-unrecorded": () => ({
		why: "Chopin couldn't save this message",
		todo: "Send it again in a moment.",
	}),
} satisfies Record<string, (...values: never[]) => { why: string; todo: string }>;

export type RefusalCode = keyof typeof REFUSALS;

/** A refused message: its code, and the words people read for it. */
export type Refusal = { reason: RefusalCode; message: string };

/** The words of the refusal `reason`: why, that the message wasn't sent, and what to do. */
export function refusalWords<C extends RefusalCode>(
	reason: C,
	...values: Parameters<(typeof REFUSALS)[C]>
): string {
	let { why, todo } = (REFUSALS[reason] as (...values: unknown[]) => { why: string; todo: string })(
		...values,
	);
	return `${why}${NOT_SENT}${todo}`;
}

/** What follows a refusal's why in its words (`refusalWords`). */
const NOT_SENT = ", so this message wasn't sent. ";

/** A refusal's why alone (`REFUSALS`' `why`), for words that go on from it differently. */
export function refusalWhy(refusal: Refusal): string {
	let end = refusal.message.indexOf(NOT_SENT);
	return end === -1 ? refusal.message : refusal.message.slice(0, end);
}

/**
 * A refusal's words for a Retry, which retries a reply rather than sending a message: why, that the
 * reply wasn't retried, and what to do, with Retry to press where a message would be sent again.
 */
export function retryRefusalWords(refusal: Refusal): string {
	let end = refusal.message.indexOf(NOT_SENT);
	if (end === -1) return refusal.message;
	let todo = refusal.message.slice(end + NOT_SENT.length).replace(
		/^Send it again/,
		"Select Retry again",
	);
	return `${refusal.message.slice(0, end)}, so the reply wasn't retried. ${todo}`;
}

/** The refusal `reason`, in its words. */
export function refusal<C extends RefusalCode>(
	reason: C,
	...values: Parameters<(typeof REFUSALS)[C]>
): Refusal {
	return { reason, message: refusalWords(reason, ...values) };
}

/** `n` as an ordinal: 1st, 2nd, 3rd, 4th, 11th, 21st. */
function ordinal(n: number) {
	let tens = n % 100;
	let suffix = tens >= 11 && tens <= 13
		? "th"
		: n % 10 === 1
		? "st"
		: n % 10 === 2
		? "nd"
		: n % 10 === 3
		? "rd"
		: "th";
	return `${n}${suffix}`;
}

/** A failed start's words: what failed and how it ended, then where its machine's log is. */
const said = (what: string) => (how?: string) =>
	`${what}${how ? ` (${how})` : ""}. The machine's log has the details`;

/** Chopin's own word for a start its machine's connector can't say why failed. */
export type SilentStart = "stopped-silently" | "not-connected-yet" | "not-answering";
const SILENT: Record<SilentStart, string> = {
	"stopped-silently": "It started and stopped again before it connected",
	"not-connected-yet": "It started but hasn't connected yet",
	"not-answering": "It hasn't answered yet",
};

/**
 * Why a session's Planner isn't starting, as its status says it (`PlannerStartFailure.code` and
 * `.reason`), as a clause a sentence ends. The kinds a machine reports (`StartFailureKind`) take
 * how its backend ended; Chopin's own word, where its connector can't say, takes none.
 */
export const START_REASONS = {
	"not-found": said("Its program wasn't found"),
	"not-allowed": said("It isn't allowed to run its program"),
	"missing-path": said("A file or folder it needs is missing"),
	auth: said("Its AI provider refused the sign-in or key it was given"),
	"rate-limited": said("Its AI provider's rate limit was reached"),
	quota: said("Its AI provider's quota or usage limit was reached"),
	/** Its machine's sandbox launcher failed before its program could start. */
	sandbox: said("Its machine's sandbox couldn't start it"),
	other: said("It stopped before it connected"),
	/** Chopin saw two or more launches end without connecting. */
	"stopped-silently": () => SILENT["stopped-silently"],
	/** Chopin saw one launch that hasn't connected yet. */
	"not-connected-yet": () => SILENT["not-connected-yet"],
	/** Its machine hasn't asked to launch it. */
	"not-answering": () => SILENT["not-answering"],
	/** Chopin's own word (`silent`), from a machine whose chopin can't say why: its image is old. */
	"image-outdated": (silent: SilentStart, version: string, image: string): string =>
		`${SILENT[silent]}. It runs chopin ${version}, which can't say why: make its image again with `
		+ image,
	/** It didn't start on 2 pool machines in a row, and why it last didn't, where its machine said. */
	"start-stalled": (why?: string) =>
		`It didn't start on 2 machines in a row${why ? `: ${lowered(why)}` : ""}`,
	/** The start breaker of its OS's pool holds every Planner of that OS back. */
	"pool-start-paused": (os?: "linux" | "windows") => {
		if (!os) {
			return "Several sessions in a row failed to start, so Chopin paused new starts and tries again by "
				+ "itself in a few minutes";
		}
		let name = os === "windows" ? "Windows" : "Linux";
		return `${name} sessions are temporarily unavailable: several in a row failed to start, so Chopin `
			+ `paused new ${name} sessions and tries again by itself in a few minutes`;
	},
} satisfies Record<string, (...values: never[]) => string>;

export type StartCode = keyof typeof START_REASONS;

/**
 * Why a session waits for a VM (`Session.Runner.reason`), beside its phase: its OS has no pool VM
 * at all, none at the pool's current size for it, or the pool's start breaker holds it back. The
 * client words these itself.
 */
export const RUNNER_REASONS = [
	"no-machine-for-os",
	"no-machine-of-size",
	"pool-start-paused",
	"restoring-snapshots",
] as const;
export type RunnerReason = (typeof RUNNER_REASONS)[number];

/**
 * Why a session's Planner is starting again (`PlannerAttachment.again`): its last machine didn't
 * start it in time (`start-moved`), its backend stopped before it started there (`start-failed`),
 * or its machine was lost (`machine-lost`).
 */
export const AGAIN_REASONS = ["start-moved", "start-failed", "machine-lost"] as const;
export type AgainReason = (typeof AGAIN_REASONS)[number];

/** `text`, then `why`, as a sentence of its own, where there is one. */
const withWhy = (text: string, why: string | undefined) => (why ? `${text} ${why}.` : text);

/**
 * One thing a session's machine said it hadn't saved, as its Planner's last `flushed: false` names
 * it (`omitted`): why, and the file (its repository-relative path), the commits or the stash it is.
 */
export type UnsavedThing = { reason: string; path?: string; bytes?: number; commits?: number };

/** The most dropped files a notice names; the rest are counted. */
export const DROPPED_FILES_SHOWN = 5;
/** The most characters of a dropped file's path a notice shows. */
export const DROPPED_PATH_CHARS = 200;

/**
 * Why a session's files weren't saved, in Chopin's words, by the reason its machine gave: the
 * machine's own words are never shown. A reason not here gets the generic sentence.
 */
const UNSAVED_WHY: Record<string, string> = {
	"snapshots-off": "Saving was off on this machine.",
	"store-unavailable": "Chopin couldn't reach the store this session's files are saved to.",
	"background-work": "Work this session started in the background was still running.",
	uncaptured: "Its latest changes weren't in a save.",
	"not-stored": "This session wasn't saved where another machine could pick it up.",
	"not-closed": "This session didn't close on its machine in time to save.",
	"save-unchanged": "Its machine's save didn't cover the last reply.",
	"head-advanced": "Another machine had saved this session's files since.",
	"head-missing": "This session's last save was missing from the store.",
	"snapshot-conflict": "The files on its machine didn't match the save Chopin recorded.",
	"credential-in-image": "A save would have held a credential, so its machine refused it.",
	"keys-unreadable":
		"Its machine couldn't hand its snapshot engine the keys this session's files are sealed under.",
	"image-too-large": "Its files were too large to save.",
	"checkpoint-failed": "Its machine couldn't capture the files to save them.",
	"checkpoint-not-confirmed": "Its machine couldn't confirm the files it captured.",
	"save-failed": "Saving failed on its machine.",
	"capture-timed-out": "Saving took too long.",
	"save-timed-out": "Saving took too long.",
	"turn-not-issued": "Its machine asked to save for a reply Chopin never sent.",
};
const UNSAVED_WHY_GENERIC = "Chopin couldn't confirm they were saved.";
/** The things a machine names that are the work itself, never why it wasn't saved. */
const UNSAVED_WORK = new Set(["changed", "untracked", "unpushed", "stash"]);

/**
 * Whether `path` is shown as a dropped file: a repository-relative path, with no control or format
 * character and no line or paragraph separator (which could make it read as another name), no
 * backtick (which would end its code span), no leading `/` or `\` (a root, or on Windows a network
 * share), drive or `..` segment.
 */
function showablePath(path: string): boolean {
	return path.length > 0 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}`]/u.test(path) && !/^[\\/]/.test(path)
		&& !/^[A-Za-z]:/.test(path) && !path.split(/[\\/]/).includes("..");
}

/** `path` as inline code, cut to `DROPPED_PATH_CHARS` characters, never inside one. */
const pathCode = (path: string) => {
	let characters = Array.from(path);
	let shown = characters.length > DROPPED_PATH_CHARS
		? `${characters.slice(0, DROPPED_PATH_CHARS - 1).join("")}…`
		: path;
	return `\`${shown}\``;
};

/** `items` as a sentence's list: `a`, `a and b`, `a, b and c`. */
const listed = (items: string[]) =>
	items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

/**
 * The sentence that says which files a session's machine dropped, and why, from what its Planner
 * last said it hadn't saved; the plain one when it named nothing. Paths show as inline code, at most
 * `DROPPED_FILES_SHOWN` of them, and one Chopin won't show is counted with the rest.
 */
export function droppedFiles(unsaved: readonly UnsavedThing[] | undefined): string {
	let things = unsaved ?? [];
	let files = things.filter(thing => thing.path !== undefined);
	let shown = files.filter(thing => showablePath(thing.path!)).slice(0, DROPPED_FILES_SHOWN);
	let more = files.length - shown.length;
	let fileList = shown.length
		? `${shown.map(thing => pathCode(thing.path!)).join(", ")}${more ? ` and ${more} more` : ""}`
		: more
		? `${more} file${more === 1 ? "" : "s"}`
		: undefined;
	let commits = things.find(thing => thing.reason === "unpushed" && (thing.commits ?? 0) > 0)
		?.commits;
	let rest = [
		...commits ? [`${commits} commit${commits === 1 ? "" : "s"} not pushed`] : [],
		...things.some(thing => thing.reason === "stash") ? ["a stash"] : [],
	];
	let named = fileList ? `${fileList}${rest.length ? `, plus ${listed(rest)}` : ""}` : listed(rest);
	let why = things.find(thing => thing.path === undefined && !UNSAVED_WORK.has(thing.reason))
		?.reason;
	if (!named && why === undefined) return "Files it hadn't saved there were dropped.";
	let reason = why === undefined
		? ""
		: ` ${Object.hasOwn(UNSAVED_WHY, why) ? UNSAVED_WHY[why] : UNSAVED_WHY_GENERIC}`;
	return `Files it hadn't saved there were dropped${named ? `: ${named}` : ""}.${reason}`;
}

/**
 * What a document's Chat is told of its session's machine: what happened, then what it means for
 * the person or what happens next.
 */
export const NOTICES = {
	/**
	 * Its runner's Planner stopped before it saved, as after a restart that couldn't confirm the save,
	 * with the files it hadn't saved (`droppedFiles`). Idle time, a runner's life, a drain or a change
	 * of needs never stop a Planner with files it hasn't saved, so none of them says this.
	 */
	"closed-unsaved": (unsaved?: readonly UnsavedThing[]) =>
		`This session's machine closed before it saved. ${droppedFiles(unsaved)}`,
	/**
	 * Chopin couldn't tell whether its files were saved before its session stopped there, as after a
	 * restart, or for a session it found running that never attached.
	 */
	"restart-unconfirmed": () =>
		"Chopin couldn't confirm this session's files were saved before it stopped. Anything unsaved "
		+ "there was dropped.",
	/** It didn't start on its runner in time, and why, where its machine said. */
	"start-moved": (why?: string) =>
		withWhy(
			"This session didn't connect to its machine within 10 minutes, so it moved to another one.",
			why,
		),
	/** Its backend stopped before it started there, and why, where its machine said. */
	"start-failed": (why?: string) =>
		withWhy(
			"This session stopped before it connected to its machine, so it moved to another one.",
			why,
		),
	/** It didn't start on 2 pool machines in a row, and why it last didn't, where its machine said. */
	"start-stalled": (why?: string) =>
		`${withWhy("This session didn't start on 2 machines in a row.", why)} Send a message, or `
		+ "press Retry, to try again.",
	/** Its machine stopped before saving a turn. */
	"machine-lost-unsaved": () =>
		"This session's machine stopped before the last reply's file changes were saved. Its "
		+ "conversation is kept.",
	/** Its machine stopped, and another takes it. */
	"machine-lost": () => "This session's machine stopped. Another one is picking it up.",
	/** Chopin moved it off the machine it ran on. */
	"moved-off": () =>
		"Chopin moved this session off its machine. Its next reply starts on another one.",
	/**
	 * Its repository's base was built without its setup, as the setup's step number `step` failed
	 * with exit code `exitCode`: new sessions start from a plain clone.
	 */
	"base-setup-failed": (step: number, exitCode: number) =>
		`Chopin couldn't prepare this repository: step ${step} of its setup failed (exit ${exitCode}). `
		+ "New sessions start from a plain clone of the repository until its setup is fixed.",
	/** Its repository's base was built without its setup, as the setup didn't finish in time. */
	"base-setup-timed-out": () =>
		"Chopin couldn't prepare this repository: its setup didn't finish in time. New sessions start "
		+ "from a plain clone of the repository until its setup is fixed.",
	/**
	 * Its repository's base was built without its setup, as the setup couldn't be used: its blueprint
	 * isn't valid (`invalid`), a step uses an action Chopin can't run (`unsupported`), or it failed
	 * another way (`failed`).
	 */
	"base-setup-unusable": (why: "invalid" | "unsupported" | "failed") =>
		`Chopin couldn't prepare this repository: ${
			why === "invalid"
				? "its setup file, .atomic/blueprint.yaml, isn't valid"
				: why === "unsupported"
				? "its setup uses an action Chopin can't run"
				: "its setup couldn't run"
		}. New sessions start from a plain clone of the repository until its setup is fixed.`,
	/**
	 * Its repository's base at commit `commit` (shortened), on its pool image, was too large for the
	 * pool image helper to check: none is built until the default branch or the image changes. The
	 * helper's own words, with the size and the limit, stay on the pool machine.
	 */
	"base-too-large": (commit: string) =>
		`Chopin couldn't build this repository's base at commit ${commit}: the machine image's helper `
		+ "found it too large to check. New sessions start from a plain clone of the repository until "
		+ "its default branch moves to another commit or the machine image changes. The log of the "
		+ "machine that built it has the size and the limit.",
	/**
	 * Its runner let it go after waiting, as for an idle one, for `login`, whose sign-in it runs on,
	 * to sign in to Chopin again, at `origin`, the server's configured one.
	 */
	"signed-out": (login: string, origin: string) =>
		`This session let its machine go because @${login} isn't signed in to Chopin, and it runs on `
		+ `their sign-in. Once they sign in again at ${origin}, a message starts it again.`,
} satisfies Record<string, (...values: never[]) => string>;

export type NoticeCode = keyof typeof NOTICES;

/**
 * Why a build or investigation ended, as Chopin stores it with the run (`BuildRequest.error`, a
 * failed investigation's `progress`), besides a connector's own sentences and a failed turn's.
 */
export const RUN_REASONS = {
	/** The server restarted and forgot a build claimed before. */
	restarted: () => "Chopin restarted, so this build ended.",
	/** Its machine's connection ended, and it has no other. */
	"machine-disconnected": () => "Your local agent disconnected.",
	/** Its heartbeat stopped while its machine may still be connected. */
	"machine-unresponsive": () => "Your local agent stopped responding.",
	/** The machine a queued build waited for was disconnected from Chopin before it started. */
	"machine-gone": () => "The machine this build waited for was disconnected from Chopin.",
	/** The pool machine running it stopped: it may have pushed commits already. */
	"machine-lost": () =>
		"The machine running this build stopped. Its branch may have commits; try again to continue.",
	/** The pool machine running an investigation stopped. */
	"machine-lost-investigation": () =>
		"The machine running this stopped. Propose a new attempt to retry.",
	/** No machine has what its document came to need. */
	"no-capable": () =>
		"No machine has what this document needs. Change what it needs, or ask whoever runs this Chopin "
		+ "server to add a runner that has it.",
	/** Its machine had no room for its agent in time; it goes back to its place in the line. */
	"no-room": () =>
		"Not run: its machine had no room for its agent in time. Try again once it has room.",
	/**
	 * Its machine's memory ran out while it ran, and the machine ended it, whole: a build or an
	 * investigation, as its connector says, which the kernel ends before its document's Planner
	 * unless it lowered its own out-of-memory score.
	 */
	"out-of-memory": () =>
		"Ran out of memory: its machine's memory was full, so chopin stopped it. Start it again; if it "
		+ "runs out again, ask whoever runs this Chopin server for larger runners.",
	/** Its document was archived before it started. */
	archived: () => "The document was archived before this build started.",
	/** Its machine stopped taking it, as Chopin said before every machine took work from one line. */
	withdrawn: () =>
		"The machine stopped taking this build: it is no longer shared, its owner can no longer push to "
		+ "this repository, or another machine was chosen.",
	/** A person stopped it in Chopin, `by` whom where said. */
	"stopped-in-chopin": (
		by?: string,
	) => (by ? `Stopped in Chopin by @${by}.` : "Stopped in Chopin."),
	/** A rebuild's agent ended its turn without reporting the rebuild. */
	"rebuild-unreported": () => "The agent finished without reporting the rebuild.",
	/** Its machine's owner can no longer push to its repository, named where said. */
	"owner-cannot-push": (repository?: string) =>
		`This machine's owner can no longer push to ${repository ?? "this repository"}.`,
	/** Its machine stopped its agent at its time limit, after it ran for `span`. */
	"agent-timed-out": (span: string) => `Its agent ran for ${span}, so chopin stopped it.`,
	/** Its machine was gone before the investigation started. */
	unstarted: () => "The local agent disconnected before it could start.",
	/** Its document changed before the investigation started. */
	"document-changed": () =>
		"The document changed before your local agent started. Propose a retry.",
} satisfies Record<string, (...values: never[]) => string>;

export type RunCode = keyof typeof RUN_REASONS;

/** Every code a reason has, in any place people read one. */
export type ReasonCode =
	| RefusalCode
	| StartCode
	| RunnerReason
	| AgainReason
	| NoticeCode
	| RunCode;

/**
 * A run's reasons as past releases stored them, which a change of words must still read: each
 * stored sentence with its code. They are today's words too, until the session copy changes them.
 */
export const LEGACY: ReadonlyArray<readonly [RegExp, RunCode]> = [
	[/^Chopin restarted, so this build ended\.$/, "restarted"],
	[/^Your local agent disconnected\.$/, "machine-disconnected"],
	[/^Your local agent stopped responding\.$/, "machine-unresponsive"],
	[/^The machine this build waited for was disconnected from Chopin\.$/, "machine-gone"],
	[
		/^The machine running this build stopped\. Its branch may have commits; press Retry to continue\.$/,
		"machine-lost",
	],
	[
		/^The machine running this stopped\. Propose a new attempt to retry\.$/,
		"machine-lost-investigation",
	],
	[
		/^No machine has what this document needs now\. Change what it needs, or connect a machine that has it\.$/, // not copy: a past release's stored words, read back
		"no-capable",
	],
	[
		/^Not run: its machine had no room for its agent in time\. Build again once it has room\.$/,
		"no-room",
	],
	[
		/^Ran out of memory: its machine's memory was full, so chopin stopped it\. Start it again; if it runs out again, ask whoever runs this Chopin server for larger runners\.$/,
		"out-of-memory",
	],
	[/^The document was archived before this build started\.$/, "archived"],
	[
		/^The machine stopped taking this build: it is no longer shared, its owner can no longer push to this repository, or another machine was chosen\.$/,
		"withdrawn",
	],
	[new RegExp(`^Stopped in Chopin(?: by @${GITHUB_LOGIN})?\\.$`), "stopped-in-chopin"],
	[/^The agent finished without reporting the rebuild\.$/, "rebuild-unreported"],
	[
		/^This machine's owner can no longer push to (?:this repository|[\w.-]{1,100}\/[\w.-]{1,100})\.$/,
		"owner-cannot-push",
	],
	[/^Its agent ran for (.{1,40}), so chopin stopped it\.$/, "agent-timed-out"],
	[/^The local agent disconnected before it could start\.$/, "unstarted"],
	[
		/^The document changed before your local agent started\. Propose a retry\.$/,
		"document-changed",
	],
];

/**
 * The code of a run's stored reason: one written in today's words (`RUN_REASONS`), or as a past
 * release wrote it (`LEGACY`). Undefined for a connector's own sentence, a failed turn's, or anything
 * else, which are told by their own kind.
 */
export function reasonOf(text: string): RunCode | undefined {
	for (
		let [code, words] of Object.entries(RUN_REASONS) as Array<
			[RunCode, (...values: never[]) => string]
		>
	) {
		if (words.length === 0 && (words as () => string)() === text) return code;
	}
	return LEGACY.find(([pattern]) => pattern.test(text))?.[1];
}

/** `text` with its first letter lowered, to follow a colon. */
function lowered(text: string) {
	return `${text.charAt(0).toLowerCase()}${text.slice(1)}`;
}
