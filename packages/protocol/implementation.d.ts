import type { ClassifiedReason } from "./agent-failure";
import type { Frame, Request } from "./index";
import type { Plan } from "./plan";

type KIND<K extends string> = Frame & { kind: K };

export type CheckoutContext = { repository: string; branch?: string; commit: string };
/** Where a plan revision's files were pushed: a branch and the commit on it that holds them. */
export type PlanSource = { revision: number; branch: string; commit: string };
export type BuildRequest = {
	id: string;
	retryOf?: string;
	/** The person who asked for the build. */
	user: string;
	/**
	 * Whose machine runs it, when it is not `user`'s: the owner of the teammate's shared machine
	 * `user` chose for the document. That machine runs the agent with its owner's GitHub account.
	 */
	machineOwner?: string;
	connectionId: string;
	/** The paired machine it runs on; builds stored before machines were recorded have none. */
	machineId?: string;
	/** That machine's connection ran as a background service. */
	machineService?: true;
	repositoryId: string;
	checkout: CheckoutContext;
	/**
	 * The commit holding the plan's files that the Planner pushed for plan revision `revision`,
	 * which `checkout` starts from; absent when the build started from the builder's checkout.
	 */
	planSource?: PlanSource;
	planRevision: number;
	graphVersion: number;
	graphRevision: number;
	createdAt: string;
	/** Its person's sign-out generation as it was asked for; none on a build kept before it was. */
	signOutGeneration?: number;
	/** When it stopped or failed; a build that finished before this was recorded has none. */
	finishedAt?: string;
	expiresAt: number;
	state: "queued" | "starting" | "running" | "stopped" | "failed";
	session?: string;
	error?: ClassifiedReason;
	/**
	 * A failed build's: when the wait its agent's model provider asked for ends, in milliseconds since
	 * the epoch. A build started before then fails the same way, so Retry waits for it.
	 */
	retryAt?: number;
	/** Latest coding-agent activity; `at` changes when its description changes. */
	activity?: { text: string; at: string };
	/** A human Stop suppresses automatic work for edits up through this document revision. */
	stoppedAtRevision?: number;
	/** The login of the person who pressed Stop in Chopin, for builds stopped since it was recorded. */
	stoppedBy?: string;
	/** The connector's key for the report that set `state`, so a retry of it is recognized. */
	reportKey?: string;
	/**
	 * Claimed with a run credential Chopin can check again after it restarts, by a connector that
	 * names the document as it reports, so its machine can carry on with it after a restart.
	 */
	resumable?: true;
	/** A rebuild carries edits since `baseRevision` onto a live build's pull requests. */
	kind?: "rebuild";
	baseRevision?: number;
	targetRevision?: number;
};
/** A living document's last delivered build and its sync state, without the built source. */
export type LiveSnapshot = {
	buildId: string;
	user: string;
	repositoryId: string;
	/** The builder's checkout; sent only to the builder. */
	checkout?: CheckoutContext;
	baseRevision: number;
	/** The pull requests builds keep up to date: open ones, as far as Chopin knows. */
	pullRequests: string[];
	/**
	 * Pull requests a person closed or merged on GitHub. Builds never push to them again; their
	 * work goes on new pull requests.
	 */
	closedPullRequests?: Array<{ url: string; state: "closed" | "merged"; at: string }>;
	/** Tasks the first build stopped short of; the next rebuild finishes them. */
	outstanding?: string[];
	/**
	 * The outstanding tasks still unfinished, with any blocker. Only an edit starts the rebuild
	 * that retries them, so an in-sync document with any of these needs attention.
	 */
	outstandingTasks?: Array<{
		id: string;
		title: string;
		state: "queued" | "in_progress" | "blocked";
		blocker?: string;
	}>;
	/** Rebuilds that landed with no commit or task: the document needed no code change. */
	noChange?: Array<{ buildId: string; revision: number; summary: string; at: string }>;
	commits: Array<{
		pullRequest: string;
		sha: string;
		message: string;
		/** The document revision this commit brought its pull request up to. */
		revision: number;
		at: string;
	}>;
	/** The first build's tasks, then every rebuild's, each with its last reported progress. */
	tasks: Array<
		NonNullable<ImplementationSnapshot["graph"]>["definition"]["tasks"][number] & {
			progress?: Plan.ImplementationProgress["tasks"][number];
		}
	>;
	/**
	 * The latest rebuild; its state distinguishes building from failed. Only the builder sees
	 * which connection, checkout and session ran it.
	 */
	rebuild?: BuildRequest | LiveRebuild;
	/** The current document differs from the source last built onto the pull requests. */
	outOfSync: boolean;
	/** Top-level blocks added, removed or changed since that source; at least 1 when out of sync. */
	changes?: number;
};
/** The machine a build runs or ran on, as everyone who can see the build sees it. */
export type BuildMachine = {
	/** The machine's paired name, as its owner last renamed it. */
	label: string;
	/** Whose machine it is, when the line placed the build on a teammate's machine. */
	owner?: string;
	/** It is one of the server's pool machines, or the build waits in the line for any machine. */
	pool?: true;
	/** It ran as a background service rather than an interactive session. */
	service: boolean;
	/**
	 * Whether the machine is connected now. Sent only to the build's own starter, so others never
	 * learn when someone's machine is online.
	 */
	connected?: boolean;
};
/** A rebuild as people other than its builder see it. */
export type LiveRebuild = Omit<BuildRequest, "connectionId" | "checkout" | "session">;
/** A plan's draft or ready mark, as the Build view shows it. */
export type PlanStateView = {
	state: "draft" | "ready";
	reason: string;
	revision: number;
	by: { kind: "planner" } | { kind: "member"; login: string };
	at: string;
	/** Counts the document's marks from 1; an agent's ready names the one it read. */
	seq: number;
	/** The member whose Convert to draft holds until a member marks it ready or asks the Planner to. */
	heldBy?: { login: string };
	changedSince?: { readyRevision: number; currentRevision: number };
	checking?: true;
};

/**
 * A build waiting in the pool's line only for the room its document's Planner holds on the
 * document's machine, which the two share: the Planner gives it up once it stops, at once when it
 * is idle with its last reply saved. `replying` while its reply runs or waits on a question.
 * `unsaved` while, between replies, it keeps files its last reply didn't save on that machine: it
 * keeps its room until a reply saves them. `closingBy` is when the machine's life ends: it takes
 * no new work from then at the latest, sooner when it is lost. It closes once its last reply there
 * is done and saved, or not, and drops the files still unsaved then; no time is a promise that they
 * are kept until it. The build then moves to another machine.
 */
export type WaitingForPlanner = { replying?: true; unsaved?: true; closingBy?: string };

export type ImplementationSnapshot = {
	revision: number;
	planRevision: number;
	graph?: {
		number: number;
		revision: number;
		planRevision: number;
		state: "draft" | "approved" | "locked" | "superseded";
		approvedBy?: string;
		operationKey?: string;
		definition: {
			tasks: Array<{
				id: string;
				title: string;
				context: string;
				goal: string;
				acceptance: string[];
				dependsOn: string[];
			}>;
		};
	};
	build?: BuildRequest;
	/** The GitHub login of whoever requested `build`, when it is still known. */
	startedBy?: string;
	/** The GitHub login of the living document's builder (`live.user`), when it is still known. */
	builtBy?: string;
	/**
	 * Where `build`, `live.rebuild` and the live build (`live.buildId`) run or ran, by build id. A
	 * build stored before machines were recorded, or whose machine record is gone, has no entry.
	 */
	buildMachines?: Record<string, BuildMachine>;
	blockers: string[];
	/** Required investigations, with concrete reasons; completion still needs evidence review. */
	buildInvestigations?: Array<{ id: string; brief: string; reason: string }>;
	/**
	 * No accepted changes awaiting plan changes and no required investigations. Open decisions never
	 * make it false.
	 */
	buildReady: boolean;
	/** `build` is queued on a connection that starts it once its running prototype finishes. */
	waitingForPrototype?: true;
	/**
	 * `build` is queued behind other work. In the line every machine takes from (its connection is
	 * `POOL_CHOICE`), `ahead` counts what the line serves before it, and there is no `running`. On a
	 * machine, it waits behind other documents' builds there, which runs as many builds at once as
	 * its builds at once allow, and starts when one of them finishes: `title` names the other
	 * document when exactly one holds the machine and it is known, `ahead` counts the builds queued
	 * there before this one, and `running` the builds the machine holds now.
	 */
	waitingForDocument?: { title?: string; ahead?: number; running?: number };
	/** `build` waits in the line only for the room its document's Planner holds on its machine. */
	waitingForPlanner?: WaitingForPlanner;
	/**
	 * Whether the plan is a draft or ready to build, as a pull request is a draft or ready for
	 * review; absent while the document's plan was never marked, which builds as it always did.
	 * Ready belongs to the revision it was marked on: `changedSince` is set when the document
	 * changed after that, and the plan reads as a draft until it is marked ready again. `checking`
	 * says the Planner was asked to check the new revision.
	 */
	planState?: PlanStateView;
	/**
	 * A one-click Build plan is waiting for its tasks: `by` (a user id) pressed it at `revision`.
	 * It survives a reload, and any blocker that remains, until the build starts or is cancelled.
	 */
	buildRequested?: { by: string; revision: number };
	/**
	 * A Build plan press kept until the document's session runs: the server drafts the tasks and
	 * starts the build then, with or without the page open. The last one stays here after it ended,
	 * built or saying why it didn't, until the next press replaces it.
	 */
	buildHeld?: HeldBuild;
	lifecycle: Pick<Plan.Lifecycle, "execution" | "activity" | "history">;
	live?: LiveSnapshot;
};

/**
 * A Build plan press kept until the document's session runs (`ImplementationSnapshot.buildHeld`).
 * One per document: a press while it waits joins it. It gives up an hour after it was pressed if
 * its draft hasn't started by then.
 */
export type HeldBuild = {
	/** The `requestId` of the press that started it. */
	id: string;
	/** Its place among the document's kept presses, from 1: a later one has a greater `seq`. */
	seq: number;
	/** Who pressed it (a user id), whose request its draft and build are. */
	by: string;
	/** When it gives up if its draft hasn't started, as an ISO time. */
	until: string;
	/** `waiting` for the session, `drafting` its tasks, `built` (its build queued), or `ended` without one. */
	state: "waiting" | "drafting" | "built" | "ended";
	/** Why it ended without a build, as people read it in Chat. */
	ended?: string;
};

/**
 * Asking the Planner for implementation tasks.
 *
 * Opening Build asks for them. The request starts a Planner turn without a
 * member message: Chat records only a system notice of who asked, as it does
 * for an accepted comment. One request per document is live at a time;
 * asking again while it is running returns it. A request made while another turn runs is
 * refused, not held.
 */
export declare namespace Implementation {
	export type Incoming = Request<Draft>;
	export type Outgoing = Drafted | Held | Drafting | Readiness;

	/** Draft or revise the tasks for the document as it now stands. */
	export type Draft = KIND<"implementation:draft"> & {
		/** UUIDv4 for this attempt. */
		requestId: string;
		/** The revision the asker saw; the server drafts against its current revision. */
		planRevision: number;
		/** Asked by the one-click Build plan, which starts the tasks once they are drafted. */
		build?: true;
	};

	/** The document's live request, new or `existing`; `ended` if its turn finished first. */
	export type Drafted = KIND<"implementation:draft"> & {
		id: string;
		planRevision: number;
		state: "running" | "ended";
		existing: boolean;
	};

	/**
	 * The answer to a Build plan press (`build: true`) while the document's session isn't running:
	 * the press is kept, or joined the one kept, until it runs.
	 */
	export type Held = KIND<"implementation:draft"> & { held: HeldBuild };

	/** Broadcast as a request's turn starts and ends; `ended` says nothing of whether tasks arrived. */
	export type Drafting = KIND<"implementation:drafting"> & {
		id: string;
		planRevision: number;
		state: "running" | "ended";
	};

	/** Broadcast when a document's build readiness judgement changes; read the snapshot again. */
	export type Readiness = KIND<"implementation:readiness"> & {
		planRevision: number;
		ready: boolean;
	};
}
