/**
 * Build plan presses kept until their document's Planner runs.
 *
 * A press on a document whose Planner sleeps asks for a runner and is kept in storage (a hold),
 * one per document, which another press joins. Once the Planner attaches, the server drafts the
 * tasks and queues the build as the presser's request, through the same `startPlanBuild` that MCP
 * `build_plan` uses, whether or not anyone still has the document open, and after a restart or a
 * hand-over too. A hold ends exactly once: built once its build is queued, or without one, with
 * why: cancelled, refused, or not started within `BUILD_HOLD_MS`. Chat says why a hold ended
 * without a build.
 *
 * Every step for one document runs in turn in this process, the only one serving (the writer
 * lease). Before a hold ends without a build, the plan's one-click request is forgotten under the
 * plan's lock, where `queueBuild` checks it, so a draft already under way never queues a build for
 * it afterwards; and a hold whose build is already queued counts as built instead.
 */

import type { HostedRepository } from "../agent/repository";
import type { BuildHold, BuildHoldOptions, ChannelRecord, Lease } from "../storage/model";
import type { BuildHoldStore } from "../storage/port";
import { BUILD_DIDNT_START } from "./start-build";
import type { DraftedBuild, StartPlanBuildInput, StartPlanBuildResult } from "./start-build";
import type { HeldBuild } from "@chopin/protocol/implementation";
import type { Refusal } from "@chopin/protocol/reasons";

/** How long a held press waits for its document's Planner to run before it gives up. */
export const BUILD_HOLD_MS = 60 * 60_000;
/** How soon a hold whose presser's access couldn't be read is looked at again. */
export const BUILD_HOLD_RETRY_MS = 60_000;
/**
 * How long a kept request's draft turn may go without any output before the request ends, as a CI
 * job with no output for that long does. Any output starts it again, so a slow draft goes on.
 */
export const DRAFT_SILENCE_MS = 10 * 60_000;

/** Why a hold ended without a build, each a clause that follows "Build didn’t start: ". */
export const HOLD_TIMED_OUT =
	"it waited an hour without starting. Select Build plan once this session is running";
export const HOLD_ARCHIVED = "the document was archived";
export const DRAFT_SILENT =
	"Chopin stopped answering while drafting tasks; nothing was built. Select Build plan to try again";
/** Why the silent draft's turn was stopped, as its Chat line says. */
export const DRAFT_STOPPED = "Chopin stopped this draft: it produced nothing for 10 minutes";

/** Why a kept press's build didn't start: the document changed after it was pressed. */
export const REVISION_CHANGED = "the document changed after Build plan was pressed. "
	+ "Select Build plan to build it as it is now";

/** Why a Build plan press was refused when its presser's sign-in ended while it was admitted. */
export const PRESSER_SIGNED_OUT = "You were signed out of Chopin as you pressed Build plan. "
	+ "Sign in again, then select Build plan.";

/**
 * What Chat says, whole, of a kept press whose presser was signed out everywhere after pressing
 * Build: its build is never queued.
 */
export const SIGNED_OUT_AFTER_PRESS = "This build didn't start because you signed out everywhere "
	+ "after pressing Build. Press Build again to start it.";

/** Why a Build plan press was refused when the document changed between its read and the press. */
export const DOCUMENT_CHANGED_AS_PRESSED = "The document changed as you pressed Build plan. "
	+ "Select Build plan to build it as it is now.";

export type BuildHoldDeps = {
	store: BuildHoldStore;
	lease: () => Lease;
	now: () => Date;
	/**
	 * Now on the database's clock, which signing a person out everywhere is stamped on
	 * (`signedOutSince`): when a Build plan press is made. `now` where there is none.
	 */
	storedNow?: () => Promise<Date>;
	/** A person's sign-out generation now (`signOutGeneration`), read with `storedNow`. */
	signOutGeneration?: (userId: string) => Promise<number>;
	/** Whether the document's Planner is attached and may take a turn now. */
	attached: (channelId: string) => Promise<boolean>;
	/** Asks for a runner for the document's Planner, as the press does (cause `build`). */
	ask: (channelId: string, userId: string) => Promise<void>;
	/** Whether the presser may still edit the document; undefined while that can't be read. */
	writes: (hold: BuildHold) => Promise<boolean | undefined>;
	channel: (channelId: string) => Promise<ChannelRecord | undefined>;
	/** `startPlanBuild`, run as a person's request for the Planner. */
	start: (input: StartPlanBuildInput) => Promise<StartPlanBuildResult>;
	/**
	 * Whether the document's build history holds a build after the hold's `afterBuild`, by anyone:
	 * its order there, never a clock, says so.
	 */
	built: (hold: BuildHold) => Promise<boolean>;
	/**
	 * Under the plan's lock: `built` as `built` says; otherwise forgets the presser's one-click
	 * request, so nothing queues one for it.
	 */
	forget: (hold: BuildHold) => Promise<"built" | "forgotten">;
	/** Settles once the document's running Planner turn ends; undefined while none runs. */
	busy: (channelId: string) => Promise<unknown> | undefined;
	/**
	 * Gives up the runner request a press made for the document's Planner, unless other work, such
	 * as a message waiting in line, still asks for it.
	 */
	withdraw: (channelId: string) => Promise<void>;
	/**
	 * Stops the draft turn `draftId` names, which went silent, as a CI system ends a job that
	 * produced nothing; nothing when that draft's turn isn't the one running.
	 */
	stopDraft?: (channelId: string, draftId: string, cause: string) => void;
	/** Says in the document's Chat why its Build didn't start. */
	notice: (channelId: string, text: string) => Promise<void>;
	/** The document's hold changed: its people read its build again. */
	changed: (channelId: string) => void;
	/**
	 * Whether the Chopin login `sessionId` is still signed in: a sign-out, of it or everywhere, ends
	 * it for good, and a later sign-in is another login, so nothing compares any clock. `undefined`
	 * while that can't be told, as for a login storage keeps signed in that this process hasn't opened
	 * yet (`Sessions.standing`): a kept request waits and is asked about again.
	 */
	sessionLive: (sessionId: string) => Promise<boolean | undefined>;
	/**
	 * Whether `userId` was signed out everywhere since `asked`, a Build plan press's time on the
	 * database's clock, with `generation` their sign-out generation read then, or while that
	 * sign-out is still being finished (`signedOutSince`). A press kept with no time of its own, as
	 * one an earlier release kept, counts as made before any such sign-out.
	 */
	signedOutEverywhere?: (userId: string, asked?: Date, generation?: number) => Promise<boolean>;
	/** Runs `action` after `ms`; the function it returns stops it. */
	after?: (ms: number, action: () => void) => () => void;
	/** A clock that only moves forward, in milliseconds, that a draft's silence is timed on. */
	monotonic?: () => number;
};

export type BuildPress = {
	channelId: string;
	/** The press's request id. */
	id: string;
	userId: string;
	handle: string;
	repository: HostedRepository;
	planRevision: number;
	/** What the request asks of its build; a Build plan press builds a stopped build's tasks again. */
	options?: BuildHoldOptions;
	/** When it was asked for, which its authorization dates from; now when not given. */
	at?: Date;
};

/** How a Build plan press on a document whose Planner isn't attached was admitted (`admit`). */
export type Admission =
	/** Kept: `hold` as stored, which is the press `pressed` unless it joined one kept before it. */
	| { kind: "held"; held: HeldBuild; hold: BuildHold; pressed: string }
	/** The page read the document before an edit: nothing was asked or kept. */
	| { kind: "stale" }
	/** Nothing would ever start its session: the session's own reason, and nothing kept. */
	| { kind: "refused"; refusal: Refusal }
	/** The login it was pressed under is no longer signed in: nothing was kept. */
	| { kind: "signed-out" };

export type BuildHolds = ReturnType<typeof buildHolds>;

export function buildHolds(deps: BuildHoldDeps) {
	let after = deps.after ?? ((ms: number, action: () => void) => {
		let timer = setTimeout(action, ms);
		timer.unref?.();
		return () => clearTimeout(timer);
	});
	/** Each document's steps, run in turn. */
	let chains = new Map<string, Promise<void>>();
	/** The hold whose draft this process runs now, by document: its outcome ends the hold. */
	let drafting = new Map<string, string>();
	/** Each live hold's expiry, or its next look after an unread access, by document. */
	let timers = new Map<string, () => void>();
	let monotonic = deps.monotonic ?? (() => performance.now());
	/**
	 * Each drafting hold's silence watch, by document: when its draft last produced output, on the
	 * monotonic clock, and how to stop the watch.
	 */
	let silences = new Map<
		string,
		{ hold: string; draft?: string; heard: number; stop: () => void }
	>();

	/**
	 * Watches a hold's draft for silence: one that produces no output for `DRAFT_SILENCE_MS` ends
	 * the hold, saying so; any output starts the time again (`heard`).
	 */
	function watch(hold: BuildHold, draft?: string): void {
		let { channelId } = hold;
		silences.get(channelId)?.stop();
		let watching = {
			hold: hold.id,
			...(draft !== undefined ? { draft } : {}),
			heard: monotonic(),
			stop: () => {},
		};
		let check = () => {
			if (silences.get(channelId) !== watching) return;
			let quiet = monotonic() - watching.heard;
			if (quiet < DRAFT_SILENCE_MS) {
				watching.stop = after(DRAFT_SILENCE_MS - quiet, check);
				return;
			}
			silences.delete(channelId);
			void serial(channelId, async () => {
				let kept = await deps.store.get(channelId);
				if (!kept || kept.endedAt || kept.id !== hold.id) return;
				if (drafting.get(channelId) === hold.id) drafting.delete(channelId);
				// Its own draft's turn stops too, once this very hold ended for its silence: it won't
				// build anything now. A later draft, or any other turn, runs on.
				let ended = await end(kept, DRAFT_SILENT);
				if (ended === "ended" && watching.draft !== undefined) {
					deps.stopDraft?.(channelId, watching.draft, DRAFT_STOPPED);
				}
			}).catch(err => {
				console.error(`chopin: a held Build of ${channelId} could not end -`, err);
				arm(channelId, BUILD_HOLD_RETRY_MS);
			});
		};
		watching.stop = after(DRAFT_SILENCE_MS, check);
		silences.set(channelId, watching);
	}

	/**
	 * Whether the hold's person may still start its work: write access to the document, and their
	 * standing as `stillSignedIn` reads it. Asked before a draft starts and again as its build is
	 * queued (`mayQueue`). `undefined` where either can't be told now.
	 */
	async function mayStart(hold: BuildHold): Promise<boolean | undefined> {
		let signedIn = await stillSignedIn(hold);
		if (signedIn !== true) return signedIn;
		let writes = await deps.writes(hold);
		// The App can still read write access after a sign-out: the sign-in is the last thing read.
		if (writes !== true) return writes;
		return await stillSignedIn(hold);
	}

	/**
	 * For an agent's request: whether the very login its caller asked under is still signed in, so a
	 * sign-out since, even one followed by a new sign-in, refuses it, and, where it was asked for at a
	 * known time, whether its person was not signed out everywhere since. For a Build plan press: whether
	 * its presser was not signed out everywhere since they pressed (`asked`), a sign-out still being
	 * finished included, so its build is never queued after one; an ordinary sign-out of a browser
	 * leaves it be. A press kept with no time of its own, as an earlier release kept one, counts as
	 * made before any such sign-out. `undefined` while whether that login is signed in can't be told.
	 */
	async function stillSignedIn(hold: BuildHold): Promise<boolean | undefined> {
		let asked = hold.options?.asked;
		let since = asked === undefined ? undefined : new Date(asked);
		let generation = since === undefined ? undefined : hold.options?.generation;
		if (!hold.options?.signIn) {
			if (!deps.signedOutEverywhere) return true;
			return !await deps.signedOutEverywhere(hold.userId, since, generation);
		}
		let sessionId = hold.options.sessionId;
		if (sessionId === undefined) return false;
		let live = await deps.sessionLive(sessionId);
		if (live !== true) return live;
		// Nor signed out everywhere since it was asked for, whatever login it is kept on now.
		return since === undefined || !deps.signedOutEverywhere
			|| !await deps.signedOutEverywhere(hold.userId, since, generation);
	}

	/** Why the hold's person may not start its work: signed out, or no longer able to edit. */
	async function notAllowed(hold: BuildHold): Promise<string> {
		if (await stillSignedIn(hold) === true) return lostAccess(hold);
		return hold.options?.signIn ? signedOut(hold) : SIGNED_OUT_AFTER_PRESS;
	}

	function unwatch(channelId: string): void {
		silences.get(channelId)?.stop();
		silences.delete(channelId);
	}

	/**
	 * Runs `action` after every step for the document before it, answering its own outcome; a step
	 * that fails doesn't stop the ones after it.
	 */
	function serial<T>(channelId: string, action: () => Promise<T>): Promise<T> {
		let previous = chains.get(channelId) ?? Promise.resolve();
		let result = previous.then(action);
		let next = result.then(() => {}, () => {});
		chains.set(channelId, next);
		void next.then(() => {
			if (chains.get(channelId) === next) chains.delete(channelId);
		});
		return result;
	}

	/** Looks at the document's hold again after `ms`. */
	function arm(channelId: string, ms: number): void {
		timers.get(channelId)?.();
		timers.set(
			channelId,
			after(Math.max(0, ms), () => {
				timers.delete(channelId);
				void run(channelId);
			}),
		);
	}

	function disarm(channelId: string): void {
		timers.get(channelId)?.();
		timers.delete(channelId);
	}

	/**
	 * Ends the live hold: built (no reason), or with `reason`, which Chat then says. Its runner
	 * request goes too unless `keepRunner`. A hold whose build is already on record ends as
	 * built whatever the reason. Answers how it ended, or `gone` when it had ended already; a
	 * failure to save the end is thrown, the hold staying live.
	 */
	async function end(
		hold: BuildHold,
		reason?: string,
		keepRunner = false,
	): Promise<"built" | "ended" | "gone"> {
		let { channelId } = hold;
		if (reason !== undefined && await deps.forget(hold) === "built") reason = undefined;
		if (!await deps.store.end(deps.lease(), channelId, hold.id, deps.now(), reason)) return "gone";
		disarm(channelId);
		unwatch(channelId);
		deps.changed(channelId);
		if (!keepRunner) {
			await deps.withdraw(channelId).catch(err =>
				console.error("chopin: could not give up a held Build's runner request -", err)
			);
		}
		if (reason === undefined) return "built";
		await deps.notice(channelId, endedText(reason)).catch(err =>
			console.error("chopin: could not say why a held Build didn't start -", err)
		);
		return "ended";
	}

	/** The draft a hold started ended: its hold ends as its build did. */
	function settle(hold: BuildHold, outcome: DraftedBuild): Promise<void> {
		return serial(hold.channelId, async () => {
			if (drafting.get(hold.channelId) === hold.id) drafting.delete(hold.channelId);
			if (silences.get(hold.channelId)?.hold === hold.id) unwatch(hold.channelId);
			let kept = await deps.store.get(hold.channelId);
			if (!kept || kept.endedAt) return;
			// Another press replaced it meanwhile: that one may draft now.
			if (kept.id !== hold.id) return void run(hold.channelId);
			if (outcome.kind === "queued") return void await end(kept);
			if (outcome.kind === "not-allowed") return void await end(kept, await notAllowed(kept));
			if (outcome.kind === "unchecked") {
				// Its tasks are drafted: once its presser's access can be read, its build starts.
				arm(kept.channelId, BUILD_HOLD_RETRY_MS);
				deps.changed(kept.channelId);
				return;
			}
			await end(kept, outcome.reason);
		}).catch(err => {
			console.error(`chopin: a held Build of ${hold.channelId} could not end -`, err);
			arm(hold.channelId, BUILD_HOLD_RETRY_MS);
		});
	}

	/**
	 * One look at the document's hold: end it, leave it waiting, or start its draft. While its
	 * Planner isn't attached it asks for its runner, as its press did, once its presser's access is
	 * read, so a Planner that left or a restart doesn't leave it waiting for nothing.
	 */
	async function step(channelId: string): Promise<void> {
		let hold = await deps.store.get(channelId);
		if (!hold || hold.endedAt || drafting.has(channelId)) return;
		// A build of the document since the press, by anyone, is the build it asked for.
		if (await deps.built(hold)) return void await end(hold);
		let channel = await deps.channel(channelId);
		if (!channel) return;
		if (channel.archivedAt) return void await end(hold, HOLD_ARCHIVED);
		let left = () => hold.expiresAt.getTime() - deps.now().getTime();
		if (left() <= 0) return void await end(hold, HOLD_TIMED_OUT);
		let writes = await mayStart(hold);
		// The read can take a while: the hour is looked at again just before acting on it.
		if (left() <= 0) return void await end(hold, HOLD_TIMED_OUT);
		if (writes === false) return void await end(hold, await notAllowed(hold));
		if (writes === undefined) {
			arm(channelId, Math.min(BUILD_HOLD_RETRY_MS, left()));
			return;
		}
		if (!await deps.attached(channelId)) {
			// The hour stays armed whatever the ask does; a failed ask is tried again within it.
			arm(channelId, left());
			await deps.ask(channelId, hold.userId);
			return;
		}
		if (left() <= 0) return void await end(hold, HOLD_TIMED_OUT);
		drafting.set(channelId, hold.id);
		deps.changed(channelId);
		// A press made before requests kept their options builds stopped tasks again, as Build plan.
		let options = hold.options ?? { retry: true };
		/** The draft of tasks this start began, which a silence ends. */
		let draftId: string | undefined;
		let result: StartPlanBuildResult;
		try {
			result = await deps.start({
				channel,
				repository: hold.repository,
				user: { id: hold.userId, login: hold.handle },
				// What was pressed is that revision of the document: a later one isn't built for it.
				planRevision: hold.planRevision,
				// What the request asked of its build, as it asked it.
				...(options.requireSettledDecisions !== undefined
					? { requireSettledDecisions: options.requireSettledDecisions }
					: {}),
				...(options.operationKey !== undefined ? { idempotencyKey: options.operationKey } : {}),
				...(options.retry !== undefined ? { retry: options.retry } : {}),
				// A press counts from when it was made, however long it was kept.
				...(options.asked !== undefined ? { asked: new Date(options.asked) } : {}),
				...(options.generation !== undefined ? { signOutGeneration: options.generation } : {}),
				settled: outcome => void settle(hold, outcome),
				mayQueue: () => mayStart(hold),
				drafting: id => {
					draftId = id;
				},
			});
		} catch (err) {
			drafting.delete(channelId);
			console.error("chopin: a held Build could not start -", err);
			return void await end(hold, BUILD_DIDNT_START);
		}
		if (result.status === "drafting") {
			// Kept, so a restart still times the draft's silence; then watched for it here.
			await deps.store.drafting(deps.lease(), channelId, hold.id, deps.now()).catch(err =>
				console.error("chopin: could not record that a held Build's draft started -", err)
			);
			watch(hold, draftId);
			return;
		}
		drafting.delete(channelId);
		deps.changed(channelId);
		if (result.status !== "refused") return void await end(hold);
		switch (result.code) {
			case "planner-not-attached":
				// It left again: the hold waits for it to come back.
				arm(channelId, left());
				return;
			case "build-not-allowed":
				await end(hold, await notAllowed(hold));
				return;
			case "build-access-unchecked":
				// Its tasks are ready: once its presser's access can be read, its build starts.
				arm(channelId, Math.min(BUILD_HOLD_RETRY_MS, left()));
				return;
			case "graph-required":
			case "graph-stale": {
				// Its Planner is busy with another turn: the hold drafts once that ends. One whose draft
				// started before a restart may be that turn, so its silence is timed from now.
				if (hold.draftedAt && !silences.has(channelId)) watch(hold);
				let busy = deps.busy(channelId) ?? new Promise(done => after(1_000, () => done(undefined)));
				void busy.catch(() => {}).then(() => run(channelId));
				return;
			}
			default:
				await end(hold, refusalReason(result));
		}
	}

	/**
	 * Looks at the document's hold, after every step for it before has run. A look that fails, as
	 * storage or a runner request can, is tried again in a while; that look ends a hold past its hour.
	 */
	function run(channelId: string): Promise<void> {
		return serial(channelId, () => step(channelId)).catch(err => {
			console.error(`chopin: a held Build of ${channelId} could not move on -`, err);
			arm(channelId, BUILD_HOLD_RETRY_MS);
		});
	}

	/**
	 * Keeps a press on a document whose Planner isn't attached, or joins the live hold of the same
	 * or a newer revision (it adds no consent of its own to that one), and answers the hold kept.
	 * A live hold of an older revision ends for it, as the document it was pressed for is no
	 * longer the one people see. `planRevision` is the revision the presser saw, kept as it is.
	 * The press has already asked for a runner. An attach that came before the hold was kept found
	 * nothing to run, so the hold is looked at once it is kept.
	 */
	async function pressHold(input: BuildPress): Promise<BuildHold> {
		let hold = await serial(input.channelId, async () => {
			let kept = await deps.store.get(input.channelId);
			if (kept && !kept.endedAt && kept.planRevision < input.planRevision) {
				await end(kept, replaced(input.handle), true);
			}
			let { at, ...press } = input;
			let now = at ?? deps.now();
			return deps.store.hold(deps.lease(), {
				...press,
				createdAt: now,
				expiresAt: new Date(now.getTime() + BUILD_HOLD_MS),
			});
		});
		deps.changed(input.channelId);
		void run(input.channelId);
		return hold;
	}

	/**
	 * Follows a request whose start already answered `drafting` as the document's kept request:
	 * kept as drafting, watched for silence with the draft it started (`draftId`; none for one it
	 * joined, which isn't its to stop), and ended as its draft's build ends. Undefined when a request
	 * for the same or a newer revision is kept already, which goes on as it was.
	 */
	async function follow(
		press: BuildPress,
		draftId: string | undefined,
	): Promise<BuildHold | undefined> {
		return serial(press.channelId, async () => {
			let kept = await deps.store.get(press.channelId);
			if (kept && !kept.endedAt) {
				if (kept.planRevision >= press.planRevision) return undefined;
				await end(kept, replaced(press.handle), true);
			}
			let { at, ...request } = press;
			let now = at ?? deps.now();
			let hold = await deps.store.hold(deps.lease(), {
				...request,
				createdAt: now,
				expiresAt: new Date(now.getTime() + BUILD_HOLD_MS),
			});
			if (hold.id !== press.id || hold.endedAt) return undefined;
			await deps.store.drafting(deps.lease(), press.channelId, hold.id, deps.now());
			drafting.set(press.channelId, hold.id);
			watch(hold, draftId);
			deps.changed(press.channelId);
			return hold;
		});
	}

	/** The document's hold as its people read it, or nothing. */
	async function view(channelId: string): Promise<HeldBuild | undefined> {
		let hold = await deps.store.get(channelId);
		if (!hold) return undefined;
		return {
			id: hold.id,
			seq: hold.seq,
			by: hold.userId,
			until: hold.expiresAt.toISOString(),
			...(hold.ended
				? { state: "ended" as const, ended: endedText(hold.ended) }
				: hold.endedAt
				? { state: "built" as const }
				: {
					state: drafting.get(channelId) === hold.id ? "drafting" as const : "waiting" as const,
				}),
		};
	}

	/**
	 * When a press is made, on the database's clock, and its presser's sign-out generation then
	 * (`BuildHoldOptions.asked`, `generation`): read as the press is handled, before its sign-in is
	 * checked again for the Build, so the build it leads to counts from before that check and the
	 * login's last one at admission, and signing its presser out everywhere after it ends the press.
	 */
	async function pressedAt(userId: string): Promise<{ asked: string; generation?: number }> {
		let asked = (deps.storedNow ? await deps.storedNow() : deps.now()).toISOString();
		let generation = await deps.signOutGeneration?.(userId);
		return { asked, ...(generation === undefined ? {} : { generation }) };
	}

	/**
	 * Admits a press on a document whose Planner isn't attached: what is kept is consent to build
	 * the revision the presser saw (`press.planRevision`), checked against the document's
	 * (`current`) before anything waits, and kept as it is, however the document moves on while
	 * the press asks for its runner (`ask`) and reads its session's reason (`refusal`); the build's
	 * own revision check ends the hold once the document has. A press nothing would ever start (no
	 * machine for the session, or no agent client on a server without machines) is refused with
	 * the session's reason.
	 */
	async function admit(input: {
		press: BuildPress;
		current: () => number | Promise<number>;
		ask: () => Promise<void>;
		refusal: () => Promise<Refusal | undefined>;
		/** The Chopin login it was pressed under, read again last, just before it is kept. */
		sessionId?: string;
	}): Promise<Admission> {
		// A press read as it was handled (`pressedAt`), before its sign-in was checked again, or an
		// agent's request asked for earlier, keeps its own time and the generation read with it. Else
		// it is made as of now, before its login is read again below: the build it leads to counts from
		// here, so signing its presser out everywhere from here on refuses it.
		let given = input.press.options?.asked;
		let now = given === undefined ? await pressedAt(input.press.userId) : undefined;
		let asked = given ?? now!.asked;
		let generation = given !== undefined ? input.press.options?.generation : now!.generation;
		let press: BuildPress = {
			...input.press,
			options: {
				...input.press.options ?? { retry: true },
				asked,
				...(generation === undefined ? {} : { generation }),
			},
		};
		if (press.planRevision !== await input.current()) return { kind: "stale" };
		await input.ask();
		let refused = await input.refusal();
		if (refused?.reason === "no-machine" || refused?.reason === "no-client") {
			return { kind: "refused", refusal: refused };
		}
		if (input.sessionId !== undefined && await deps.sessionLive(input.sessionId) !== true) {
			return { kind: "signed-out" };
		}
		let hold = await pressHold(press);
		return {
			kind: "held",
			hold,
			pressed: press.id,
			held: await view(press.channelId) ?? {
				id: hold.id,
				seq: hold.seq,
				by: hold.userId,
				until: hold.expiresAt.toISOString(),
				state: "waiting",
			},
		};
	}

	return {
		press: pressHold,

		pressedAt,

		admit,

		/**
		 * Starts a build for an agent's request (MCP `build_plan`, `orchestrate build`) as `start` does,
		 * except that a request refused only because its session isn't running is kept until it runs,
		 * as a Build plan press is, and answered `held`; asking again while one is kept answers it
		 * without starting anything. `read` gives the document's revision and last build now.
		 */
		async startOrKeep(
			input: StartPlanBuildInput,
			around: {
				read: () => Promise<{ revision: number; lastBuild?: string }>;
				refusal: () => Promise<Refusal | undefined>;
			},
		): Promise<StartPlanBuildResult> {
			let channelId = input.channel.id;
			// The login it was asked under, as it arrived, before anything waits: it is kept on that
			// login alone, so a sign-out while it is admitted, even one followed by a new sign-in,
			// leaves it unkept.
			let anchor = deps.now();
			let sessionId = input.session?.session.id;
			let before = await around.read();
			// Only a request kept for the revision this one asks for answers it.
			let asked = input.planRevision ?? before.revision;
			let kept = await deps.store.get(channelId);
			if (kept && !kept.endedAt && kept.planRevision === asked && asked === before.revision) {
				// It answers this request only when it builds as this one asks.
				if (!sameTerms(kept.options, input)) {
					return {
						status: "refused",
						code: "implementation-active",
						message: KEPT_OTHERWISE,
					};
				}
				let shown = await view(channelId);
				if (shown) return { status: "held", held: shown };
			}
			// What lets it be kept is the login it was asked under: with none, or one signed out
			// since, nothing is kept or followed.
			let live = sessionId !== undefined && await deps.sessionLive(sessionId) === true;
			let press = (planRevision: number): BuildPress => ({
				channelId,
				id: crypto.randomUUID(),
				userId: input.user.id,
				handle: input.user.login,
				repository: input.repository,
				planRevision,
				...(before.lastBuild ? { afterBuild: before.lastBuild } : {}),
				at: anchor,
				options: {
					...(input.requireSettledDecisions !== undefined
						? { requireSettledDecisions: input.requireSettledDecisions }
						: {}),
					...(input.idempotencyKey !== undefined ? { operationKey: input.idempotencyKey } : {}),
					retry: input.retry ?? false,
					signIn: true,
					...(sessionId !== undefined ? { sessionId } : {}),
					// When it was asked for, before its caller was checked again, and their sign-out
					// generation then: its build counts from them, kept or followed, as one started at once
					// does.
					...(input.asked !== undefined ? { asked: input.asked.toISOString() } : {}),
					...(input.asked !== undefined && input.signOutGeneration !== undefined
						? { generation: input.signOutGeneration }
						: {}),
				},
			});
			// A request whose start drafts is followed as a kept request (`follow`), so its draft is
			// watched for silence and `read_implementation` says how it ends. Its build's outcome can
			// come before it is kept; one not followed after all is said in Chat, as it was before.
			let followed: BuildHold | false | undefined;
			let outcome: DraftedBuild | undefined;
			let draftId: string | undefined;
			let told = (ended: DraftedBuild) => {
				if (followed) void settle(followed, ended);
				else if (followed === false && ended.kind === "ended") {
					void deps.notice(channelId, endedText(ended.reason)).catch(err =>
						console.error("chopin: could not say why a Build didn't start -", err)
					);
				} else outcome = ended;
			};
			// Asked for at a known time: nothing is queued for it once its person was signed out
			// everywhere since, whether it starts now, drafts first, or is kept.
			let askedAt = input.asked;
			let cutoff = askedAt === undefined || !deps.signedOutEverywhere
				? input.mayQueue
				: async () => {
					let theirs = input.mayQueue ? await input.mayQueue() : true;
					if (theirs !== true) return theirs;
					return !await deps.signedOutEverywhere!(input.user.id, askedAt, input.signOutGeneration);
				};
			let started = cutoff ? { ...input, mayQueue: cutoff } : input;
			let result = await deps.start(
				live
					? {
						...started,
						settled: ended => {
							input.settled?.(ended);
							told(ended);
						},
						drafting: id => {
							input.drafting?.(id);
							draftId = id;
						},
					}
					: started,
			);
			// Kept on the login it was asked under alone: a sign-out while it started leaves it unkept.
			let wrapped = live;
			live &&= await deps.sessionLive(sessionId!) === true;
			if (live && result.status === "drafting") {
				followed = await follow(press(result.planRevision), draftId).catch(err => {
					console.error("chopin: could not follow a Build's draft -", err);
					return undefined;
				}) ?? false;
				if (outcome) told(outcome);
				return result;
			}
			// Not followed after all: how its draft's build ended, now or later, is said in Chat.
			if (wrapped) {
				followed = false;
				if (outcome) told(outcome);
			}
			if (
				result.status !== "refused" || result.code !== "planner-not-attached"
				|| result.planRevision === undefined
			) {
				return result;
			}
			if (!live) return result;
			let admitted = await admit({
				press: press(result.planRevision),
				current: async () => (await around.read()).revision,
				// Its start asked for the runner already, as the request's own cause.
				ask: async () => {},
				refusal: around.refusal,
			});
			if (admitted.kind === "held") {
				// Another request may have been kept first, meanwhile: it answers this one only when it
				// is for the same revision and builds as this one asks.
				let won = admitted.hold;
				if (
					won.id !== admitted.pressed
					&& (won.planRevision !== result.planRevision || !sameTerms(won.options, input))
				) {
					return { status: "refused", code: "implementation-active", message: KEPT_OTHERWISE };
				}
				return { status: "held", held: admitted.held };
			}
			if (admitted.kind === "stale") {
				return {
					status: "refused",
					code: "revision-conflict",
					revision: (await around.read()).revision,
				};
			}
			return result;
		},

		/** The document's Planner turn produced output: a draft watched for silence goes on. */
		heard(channelId: string): void {
			let watching = silences.get(channelId);
			if (watching) watching.heard = monotonic();
		},

		run,

		/**
		 * Cancels the document's live hold, as `login` asked: `cancelled` once that is saved, `built`
		 * when its build was already queued, or `none` when no hold was live. A failure to save the
		 * cancel is thrown, and the hold stays.
		 */
		cancel(channelId: string, login: string): Promise<"cancelled" | "built" | "none"> {
			return serial(channelId, async () => {
				let hold = await deps.store.get(channelId);
				if (!hold || hold.endedAt) return "none" as const;
				let ended = await end(hold, `@${login} cancelled it`);
				return ended === "ended" ? "cancelled" as const : ended === "built" ? "built" : "none";
			});
		},

		/**
		 * At start-up, after a restart or hand-over: looks at each live hold, which asks for its
		 * runner again once its presser's access is read, unless it has run out of time.
		 */
		async resume(): Promise<void> {
			for (let hold of await deps.store.live()) void run(hold.channelId);
		},

		view,
	};
}

/** Why an agent's request isn't answered by a kept one of the same revision that builds otherwise. */
/** Why a kept request ended when one for a newer revision of its document came. */
function replaced(handle: string): string {
	return `the document changed after it was pressed. @${handle} pressed Build plan again for it `
		+ "as it is now";
}

export const KEPT_OTHERWISE = "A build of this revision is already kept for this document with "
	+ "other terms (its decisions gate or retry). Wait for it, or cancel it, then ask again.";

/**
 * Whether a kept request builds as `input` asks: the same decisions gate and the same retry (none
 * asked is false). Its operation key is only a label on the approval, so it needn't match.
 */
function sameTerms(
	options: BuildHoldOptions | undefined,
	input: Pick<StartPlanBuildInput, "requireSettledDecisions" | "retry">,
): boolean {
	let kept = options ?? { retry: true };
	return !!kept.requireSettledDecisions === !!input.requireSettledDecisions
		&& !!kept.retry === !!input.retry;
}

/** What Chat and the page say of a hold that ended without a build, for `reason`. */
function endedText(reason: string): string {
	return reason === SIGNED_OUT_AFTER_PRESS ? reason : `Build didn’t start: ${reason}.`;
}

/** Its presser can no longer edit the document. */
function lostAccess(hold: BuildHold): string {
	return `@${hold.handle} can no longer edit this document`;
}

/** The agent's caller it was kept for has no Chopin sign-in here any more. */
function signedOut(hold: BuildHold): string {
	return `@${hold.handle} signed out of Chopin, so nothing new starts for them. `
		+ "They can sign in again and ask again";
}

/**
 * Whether a document's build history holds a build after the one named `after` (any build, with
 * none), by anyone: its order, never a clock. History keeps builds in the order they were asked for;
 * one leaves it only as an ended rebuild making room, and then any build counts as after it.
 */
export function builtAfter(builds: readonly { id: string }[], after: string | undefined): boolean {
	let index = after === undefined ? -1 : builds.findIndex(build => build.id === after);
	return index < builds.length - 1;
}

/** Why `startPlanBuild` refused a held press, as a clause that follows "Build didn’t start: ". */
function refusalReason(result: Extract<StartPlanBuildResult, { status: "refused" }>): string {
	switch (result.code) {
		case "document-archived":
			return HOLD_ARCHIVED;
		case "revision-conflict":
			return REVISION_CHANGED;
		case "implementation-active":
			return "another build of this document is running";
		case "not-ready":
			return `resolve ${(result.blockers ?? []).join(" and ")} first`;
		case "already-built":
			return "this revision of the document is already built";
		case "no-workspace":
			return "no machine can take this document’s build. "
				+ "Ask whoever runs this Chopin server to add runners";
		default:
			return result.message
				? result.message.charAt(0).toLowerCase() + result.message.slice(1).replace(/\.$/, "")
				: BUILD_DIDNT_START;
	}
}
