/**
 * `githubAsApp(launch)`: the one place a pool launch's GitHub writes happen. It opens and edits
 * draft pull requests in the launch's own repository as Chopin's GitHub App, crediting the person,
 * only on branches and pull requests the document owns by Chopin's records. It mints a narrow
 * installation token for each kind of call and keeps it on the server: no tool result carries one.
 */

import { isGitHubLogin } from "@chopin/protocol/github-login";
import { randomUUID } from "node:crypto";

import { requestedByNote, withNote } from "./attribution";
import { GitHubError } from "./client";
import { GitHubRefusal, REQUEST_TIMEOUT_MS } from "./pull-requests";

import type { AppPermissions, GitHubApp, InstallationToken } from "./app";
import type { Lease } from "../storage/model";
import type { DocumentRefStore } from "../storage/port";
import type {
	BranchRule,
	CheckRun,
	CombinedStatus,
	PullRequestApi,
	PullRequestView,
	RepositoryName,
	WorkflowRun,
} from "./pull-requests";

/**
 * Chopin's records of which branches and pull requests a document owns, kept by the git proxy and
 * by `open_pull_request`. Refs are full names, `refs/heads/<branch>`.
 */
export type PullRequestRefs = {
	/**
	 * The document whose push last set `ref`, by the proxy's compare-and-swap records: the commit it
	 * pushed, and `epoch`, which every creation of the ref the proxy saw succeed moves on.
	 */
	owner(input: { repositoryId: string; ref: string }): Promise<
		{ documentId: string; sha: string; epoch?: number } | undefined
	>;
	/**
	 * The branch `open_pull_request` recorded for pull request `pullRequest` of this document, while
	 * the document still has it: none once another document created that branch, or this one
	 * deleted it.
	 */
	pullRequestBranch(input: {
		documentId: string;
		repositoryId: string;
		pullRequest: number;
	}): Promise<{ ref: string } | undefined>;
	/** Forgets that pull request `pullRequest` is this document's. */
	dropPullRequestBranch(input: {
		documentId: string;
		repositoryId: string;
		pullRequest: number;
	}): Promise<void>;
	/**
	 * Holds the branch for one pull request write of `documentId`, as the git proxy holds it for each
	 * push, until `until` (milliseconds since the epoch): false while another holder has it.
	 */
	take(input: {
		repositoryId: string;
		ref: string;
		holder: string;
		documentId: string;
		epoch?: number;
		until: number;
	}): Promise<boolean>;
	/**
	 * Holds the branch longer, until `until`, only while `holder` still holds it unbroken for the
	 * same document and epoch: false once its hold lapsed, even if nobody holds the branch now.
	 */
	renew(input: {
		repositoryId: string;
		ref: string;
		holder: string;
		documentId: string;
		epoch?: number;
		until: number;
	}): Promise<boolean>;
	/** Nothing reached GitHub, or GitHub answered: lets the branch go. */
	release(input: { repositoryId: string; ref: string; holder: string }): Promise<void>;
	/** GitHub's answer was lost: the hold stays until it lapses, and claims stay as they were. */
	unknown(input: { repositoryId: string; ref: string; holder: string }): Promise<void>;
	/**
	 * Records pull request `pullRequest` as the held document's, only while it still owns the branch
	 * in the epoch the hold names, and ends the hold; whether it recorded.
	 */
	addPullRequestBranch(input: {
		repositoryId: string;
		ref: string;
		holder: string;
		pullRequest: number;
	}): Promise<boolean>;
};

/**
 * Chopin's stored branch records as the tools use them: each write is fenced by the server's writer
 * lease, and the branch's lock lapses on the server's clock.
 */
export function storedPullRequestRefs(
	store: DocumentRefStore,
	lease: () => Lease,
	clock: () => Date,
): PullRequestRefs {
	return {
		owner: input => store.owner(input),
		pullRequestBranch: input => store.pullRequestBranch(input),
		dropPullRequestBranch: input => store.dropPullRequestBranch(lease(), input),
		take: ({ until, ...input }) =>
			store.take(lease(), {
				...input,
				operation: "pull-request",
				now: clock(),
				until: new Date(until),
			}),
		renew: ({ until, ...input }) =>
			store.renew(lease(), {
				...input,
				operation: "pull-request",
				now: clock(),
				until: new Date(until),
			}),
		release: input => store.release(lease(), input),
		unknown: input => store.unknown(lease(), input),
		addPullRequestBranch: input => store.addPullRequestBranch(lease(), input),
	};
}

/** The launch a tool call came from, as the chokepoint needs it. */
export type AppActor = {
	/** The launch's document's repository: GitHub's node ID, owner and name. */
	repository: { id: string; owner: string; name: string };
	documentId: string;
	documentUrl: string;
	/**
	 * The person the work is for, credited in the pull request: a run's starter, or the person whose
	 * Planner turn made the call. None for a Planner's call outside a live turn, which can't write.
	 */
	person?: { id: string; login: string };
	launch: { kind: "planner" } | { kind: "run"; runId: string; readOnly: boolean };
	machineId: string;
};

export type GitHubAsAppDeps = {
	app: GitHubApp;
	clock?: () => number;
	/** A fresh holder ID for a branch's hold. */
	holder?: () => string;
	/** Whether the launch the tools act for is still live, asked before each GitHub write. */
	live?: () => Promise<boolean>;
	api: PullRequestApi;
	refs: PullRequestRefs;
	/** The App's bot login, `<slug>[bot]`, never asked to review its own pull request. */
	bot: string;
	tokens: AppTokens;
	log?: (line: string) => void;
};

export type ToolRefusal = { kind: "refused"; code: RefusalCode; message: string };

export type RefusalCode =
	| "turn-required"
	| "read-only-run"
	| "repository-mismatch"
	| "repository-moved"
	| "invalid-branch"
	| "same-branch"
	| "branch-not-owned"
	| "branch-moved"
	| "pull-request-not-found"
	| "not-this-documents"
	| "branch-changed"
	| "app-not-installed"
	| "app-cannot-write"
	| "person-cannot-push"
	| "github-refused"
	| "github-unavailable"
	| "branch-busy"
	| "hold-lapsed"
	| "tools-unavailable";

export type Outcome<T> = { kind: "done"; value: T } | ToolRefusal;

export type OpenPullRequestInput = {
	head: string;
	base: string;
	title: string;
	body?: string;
	reviewers?: string[];
};

export type OpenedPullRequest = {
	number: number;
	url: string;
	draft: true;
	head: string;
	base: string;
	/** Whether Chopin recorded it as the document's own, so `update_pull_request` may edit it. */
	recorded: boolean;
	reviewers: { requested: string[] } | { requested: []; message: string };
	note?: string;
};

export type UpdatePullRequestInput = { pullNumber: number; title?: string; body?: string };

export type PullRequestSummary = {
	number: number;
	url: string;
	title: string;
	state: "open" | "closed";
	draft: boolean;
	merged: boolean;
	head: string;
	base: string;
};

export type PullRequestReport = PullRequestSummary & {
	mergeable: boolean | null;
	mergeableState: string;
	headSha: string;
	author?: string;
	checkRuns: CheckRun[] | { unavailable: string };
	status: CombinedStatus | { unavailable: string };
	workflowRuns: WorkflowRun[] | { unavailable: string };
};

export type GitHubTools = {
	/** The repository every call acts in: the launch's document's. */
	repository: RepositoryName;
	openPullRequest(input: OpenPullRequestInput): Promise<Outcome<OpenedPullRequest>>;
	updatePullRequest(input: UpdatePullRequestInput): Promise<Outcome<PullRequestSummary>>;
	readPullRequest(input: { pullNumber: number }): Promise<Outcome<PullRequestReport>>;
	readBranchRules(
		input: { branch: string },
	): Promise<Outcome<{ branch: string; rules: BranchRule[] }>>;
};

/**
 * Opens and edits pull requests, and reads a branch's tip to check it is the document's own push:
 * never `contents: write`.
 */
const WRITE: AppPermissions = { pull_requests: "write", contents: "read", metadata: "read" };
const READ: AppPermissions = { pull_requests: "read", metadata: "read" };
const RULES: AppPermissions = { metadata: "read" };
/** What a read adds where the installation grants it, each read-only. */
const CI_READS = ["checks", "statuses", "actions"] as const;
/** The most reviewers one call asks for; GitHub's own cap per request is larger. */
export const REVIEWERS_LIMIT = 15;
/**
 * How long one hold on a branch lasts: renewed right before each GitHub write, and longer than
 * GitHub's answer can take (15 seconds), so a write never runs past its hold, and a lost answer
 * keeps the branch from other writes until GitHub has surely acted.
 */
export const BRANCH_HOLD_MS = 60_000;
/**
 * The least of a hold a GitHub write may start with: GitHub's request timeout and 10 seconds for
 * clocks that disagree a little, so the write ends, answered or abandoned, while the hold lasts.
 */
export const DISPATCH_MARGIN_MS = REQUEST_TIMEOUT_MS + 10_000;
/** A token is used until this long before it expires, then a fresh one is minted. */
const TOKEN_MARGIN_MS = 5 * 60_000;

/**
 * Installation tokens the server keeps and reuses, one per installation, repository (by GitHub's
 * number for it) and set of permissions, until shortly before each expires. None of them leaves
 * the server.
 */
export class AppTokens {
	readonly #clock: () => number;
	readonly #held = new Map<string, { repository: number; token: Promise<InstallationToken> }>();

	constructor(clock: () => number = Date.now) {
		this.#clock = clock;
	}

	async token(
		mint: (permissions: AppPermissions) => Promise<InstallationToken>,
		installation: string,
		repository: number,
		permissions: AppPermissions,
	): Promise<string> {
		let key = JSON.stringify([installation, repository, Object.entries(permissions).sort()]);
		let held = this.#held.get(key);
		if (held) {
			let known = await held.token.catch(() => undefined);
			if (known && known.expiresAt - TOKEN_MARGIN_MS > this.#clock()) return known.token;
			if (this.#held.get(key) === held) this.#held.delete(key);
		}
		let entry = { repository, token: mint(permissions) };
		this.#held.set(key, entry);
		entry.token.catch(() => {
			if (this.#held.get(key) === entry) this.#held.delete(key);
		});
		return (await entry.token).token;
	}

	/** Forgets every token kept for repository `repository`, as when GitHub stopped accepting one. */
	forget(repository: number): void {
		for (let [key, held] of this.#held) {
			if (held.repository === repository) this.#held.delete(key);
		}
	}
}

/** A branch name a pull request can name: one ref under `refs/heads/`, as `git check-ref-format` allows. */
export function isBranchName(name: string): boolean {
	return name.length > 0 && name.length <= 255 && !name.startsWith("refs/")
		&& ![...name].some(character =>
			character <= " " || character === "\u007f" || "~^:?*[\\".includes(character)
		)
		&& !name.includes("..") && !name.includes("@{")
		&& !name.includes("//") && !name.startsWith("/") && !name.endsWith("/")
		&& !name.endsWith(".") && name !== "@"
		&& name.split("/").every(part =>
			part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock")
		);
}

function refused(code: RefusalCode, message: string): ToolRefusal {
	return { kind: "refused", code, message };
}

/** A hold that lapsed, or was taken over, before a write: nothing was sent. */
class HoldLapsed extends Error {}

function summary(pull: PullRequestView): PullRequestSummary {
	return {
		number: pull.number,
		url: pull.url,
		title: pull.title,
		state: pull.state,
		draft: pull.draft,
		merged: pull.merged,
		head: pull.head.ref,
		base: pull.base.ref,
	};
}

/** The chokepoint for one launch's GitHub calls. */
export function githubAsApp(deps: GitHubAsAppDeps, actor: AppActor): GitHubTools {
	let repository: RepositoryName = { owner: actor.repository.owner, name: actor.repository.name };
	let full = `${repository.owner}/${repository.name}`;
	let clock = deps.clock ?? Date.now;
	let who = actor.launch.kind === "run" ? `run ${actor.launch.runId}` : "planner";
	let audit = (tool: string, what: string) =>
		(deps.log ?? console.info)(
			`chopin: ${tool} for ${who} on machine ${actor.machineId} in ${full}, document `
				+ `${actor.documentId}, for ${actor.person?.login ?? "nobody"}: ${what}`,
		);
	/** GitHub's number for the launch's repository, once its node ID was matched; per call. */
	let numbered: number | undefined;

	/**
	 * The token for `permissions`, with what the installation grants of `extra`, read-only. It reaches
	 * only the repository whose node ID is the document's: GitHub's number for it is read first, so a
	 * repository renamed, or another made under its old name, is refused rather than reached.
	 */
	async function token(
		permissions: AppPermissions,
		extra: readonly string[] = [],
	): Promise<{ token: string; granted: Record<string, string>; id: number } | ToolRefusal> {
		let app = deps.app;
		let mintFor = app.repositoryToken?.bind(app);
		if (!mintFor) {
			return refused(
				"tools-unavailable",
				"This Chopin can't mint a token for one repository by its number, so its pull request "
					+ "tools are off.",
			);
		}
		let installation = await app.installation(repository.owner, repository.name);
		if (!installation || installation.suspended) {
			return refused(
				"app-not-installed",
				`Chopin's GitHub App isn't installed on ${full}, or its installation is suspended. A `
					+ "repository admin installs or resumes it, then this works.",
			);
		}
		let granted = installation.permissions;
		let missing = Object.entries(permissions).filter(([name, level]) =>
			granted[name] !== "write" && !(level === "read" && granted[name] === "read")
		);
		if (missing.length) {
			return refused(
				"app-cannot-write",
				`Chopin's GitHub App on ${full} lacks ${
					missing.map(([name, level]) => `${name}: ${level}`).join(" and ")
				}. A repository admin grants it in the App's installation settings.`,
			);
		}
		if (numbered === undefined) {
			let lookup = await app.token(installation.id, repository.name, RULES);
			let found;
			try {
				found = await deps.api.repository(lookup.token, repository);
			} finally {
				await app.revoke(lookup.token).catch(() => {});
			}
			if (found?.nodeId !== actor.repository.id) {
				return refused(
					"repository-moved",
					`${full} on GitHub is no longer this document's repository: it was renamed, moved or `
						+ "replaced. Chopin acts only in the repository the document was made for.",
				);
			}
			numbered = found.id;
		}
		let wanted: AppPermissions = { ...permissions };
		for (let name of extra) {
			if (granted[name] === "read" || granted[name] === "write") wanted[name] = "read";
		}
		let id = numbered;
		return {
			token: await deps.tokens.token(
				asked => mintFor(installation.id, id, asked),
				installation.id,
				id,
				wanted,
			),
			granted,
			id,
		};
	}

	/** What a write needs before it is made: a person to credit, a launch that writes, push access. */
	async function writer(): Promise<
		{ token: string; person: { id: string; login: string } } | ToolRefusal
	> {
		let person = actor.person;
		if (!person) {
			return refused(
				"turn-required",
				"This call wasn't made in a Planner turn Chopin can name a person for, so it can't open "
					+ "or edit a pull request: Chopin credits each one to the person whose turn asked. Make "
					+ "it from within a turn.",
			);
		}
		if (actor.launch.kind === "run" && actor.launch.readOnly) {
			return refused(
				"read-only-run",
				"A prototype run only reads its repository, so it can't open or edit pull requests.",
			);
		}
		let issued = await token(WRITE);
		if ("kind" in issued) return issued;
		if (!await deps.app.canPush(issued.token, repository.owner, repository.name, person.login)) {
			return refused(
				"person-cannot-push",
				`${person.login} can't push to ${full}, so Chopin opens and edits no pull request there `
					+ "for them. A repository admin gives them write access, then this works.",
			);
		}
		let account = await deps.app.account(issued.token, person.login);
		// A login can change hands; the stored GitHub node ID is who the work is for.
		if (!account || account.nodeId !== person.id) {
			return refused(
				"person-cannot-push",
				`GitHub's account ${person.login} is no longer the person this work is for, so Chopin `
					+ "opens and edits no pull request for it. They sign in to Chopin again, then this works.",
			);
		}
		return { token: issued.token, person };
	}

	/** GitHub's own failures, as a refusal the agent can act on: never a 401 of the caller's. */
	async function guarded<T>(run: () => Promise<Outcome<T>>): Promise<Outcome<T>> {
		try {
			return await run();
		} catch (error) {
			if (error instanceof GitHubRefusal) {
				return refused(
					"github-refused",
					`GitHub refused this in ${full}${error.detail ? `: ${error.detail}` : "."}`,
				);
			}
			if (error instanceof GitHubError) {
				if (error.status === 401 && numbered !== undefined) deps.tokens.forget(numbered);
				return refused(
					"github-unavailable",
					error.status === 429 || error.status >= 500
						? `GitHub is busy or unavailable for ${full}. Try again in a minute.`
						: `GitHub refused Chopin's GitHub App in ${full} (${error.status}). Try again in a `
							+ "minute; if it keeps failing, a repository admin checks the App's installation.",
				);
			}
			throw error;
		}
	}

	let branch = (name: string, role: string): ToolRefusal | undefined =>
		isBranchName(name)
			? undefined
			: refused(
				"invalid-branch",
				`${role} must be one branch of ${full}, named as git names it, such as chopin/my-change, `
					+ "with no owner: prefix and no refs/heads/ prefix.",
			);

	let notOurs = (number: number) =>
		refused(
			"not-this-documents",
			`Pull request #${number} isn't this document's: it edits only pull requests it opened with `
				+ "open_pull_request, or whose branch and latest commit are its own push. Open one from "
				+ "this document's own branch instead.",
		);

	let notOwned = (name: string) =>
		refused(
			"branch-not-owned",
			`This document doesn't own ${name}: it opens pull requests only from branches it pushed `
				+ "through Chopin. Push the work to a new branch, then open the pull request from that "
				+ "branch.",
		);

	let ours = (pull: PullRequestView) =>
		pull.head.repositoryId === actor.repository.id
		&& pull.base.repositoryId === actor.repository.id;

	type Send = <R>(call: () => Promise<R>) => Promise<R>;
	type Hold = {
		send: Send;
		record(pullRequest: number): Promise<boolean>;
		/** Whether the hold has lasted, unbroken, until now. */
		intact(): boolean;
	};

	async function open(
		input: OpenPullRequestInput,
		checked: { documentId: string; sha: string; epoch?: number },
		write: { token: string; person: { id: string; login: string } },
		hold: Hold,
	): Promise<Outcome<OpenedPullRequest>> {
		// Read again while held: a push through Chopin may have moved the branch before the hold.
		let owner = await deps.refs.owner({
			repositoryId: actor.repository.id,
			ref: `refs/heads/${input.head}`,
		});
		if (owner?.documentId !== actor.documentId) return notOwned(input.head);
		if (owner.sha !== checked.sha || owner.epoch !== checked.epoch) {
			return refused(
				"branch-moved",
				`${input.head} moved while Chopin checked it, so nothing was opened. Try again.`,
			);
		}
		// GitHub opens a pull request from a branch by name, so its tip is checked first: a commit
		// pushed there outside Chopin isn't this document's work.
		let tip = await deps.api.branchTip(write.token, repository, input.head);
		if (tip !== owner.sha) {
			return refused(
				"branch-moved",
				`${input.head} has commits this document didn't push through Chopin, or it was deleted, `
					+ "so the document no longer owns what is there. Push the work to a new branch, then "
					+ "open the pull request from that branch.",
			);
		}
		let note = requestedByNote(write.person.login, actor.documentUrl);
		let pull = await hold.send(() =>
			deps.api.open(write.token, repository, {
				head: input.head,
				base: input.base,
				title: input.title,
				body: withNote(input.body ?? "", note),
			})
		);
		// Only a pull request from this branch into this base, both in the document's repository, is
		// the one this call asked for: any other GitHub's answer names isn't this call's to close or
		// record, and is left alone.
		if (!ours(pull) || pull.head.ref !== input.head || pull.base.ref !== input.base) {
			audit("open_pull_request", `answer named #${pull.number}, not the one asked for`);
			return refused(
				"github-unavailable",
				`GitHub's answer to opening a pull request from ${input.head} into ${input.base} named `
					+ `pull request #${pull.number}, which isn't one from that branch into that base in `
					+ `${full}, so Chopin closed and recorded nothing. Look for the pull request on GitHub `
					+ "before trying again.",
			);
		}
		// GitHub opened it from the branch by name: when its head isn't the commit just checked, the
		// branch changed in between and the pull request isn't the document's work. It is closed and
		// nothing is recorded.
		if (pull.head.sha !== owner.sha) {
			let closed = await hold.send(() => deps.api.close(write.token, repository, pull.number))
				.then(() => true, () => false);
			audit(
				"open_pull_request",
				`#${pull.number} opened at another commit, ${closed ? "closed" : "not closed"}`,
			);
			return refused(
				"branch-moved",
				`${input.head} changed while the pull request was being opened, so it isn't this `
					+ `document's work. ${
						closed
							? `Chopin closed pull request #${pull.number}.`
							: `Chopin couldn't close pull request #${pull.number}; close it on GitHub.`
					} Try again; if it keeps happening, push the work to a new branch and open the pull `
					+ "request from that branch.",
			);
		}
		// The call may have outlived its hold, or another write may have moved the branch's record:
		// then the pull request isn't the document's work, and it is closed and not recorded.
		let still = hold.intact()
			? await deps.refs.owner({
				repositoryId: actor.repository.id,
				ref: `refs/heads/${input.head}`,
			})
			: undefined;
		if (
			still?.documentId !== actor.documentId || still.epoch !== owner.epoch
			|| still.sha !== owner.sha
		) {
			// The hold is gone, so this close isn't held: it is only ever the pull request this call's
			// own open just created, in the repository the token is scoped to by number.
			let closed = await deps.api.close(write.token, repository, pull.number)
				.then(() => true, () => false);
			audit(
				"open_pull_request",
				`#${pull.number} opened after its hold ended, ${closed ? "closed" : "not closed"}`,
			);
			return refused(
				"hold-lapsed",
				`Chopin's hold on ${input.head} ended while GitHub opened pull request #${pull.number}, so `
					+ `it isn't recorded as this document's. ${
						closed
							? `Chopin closed pull request #${pull.number}.`
							: `Chopin couldn't close pull request #${pull.number}; close it on GitHub.`
					} Try again.`,
			);
		}
		audit("open_pull_request", `#${pull.number} opened`);
		let wanted = [...new Set([...(input.reviewers ?? []), write.person.login])]
			.filter(login => login.toLowerCase() !== deps.bot.toLowerCase());
		let reviewers: OpenedPullRequest["reviewers"] = { requested: [] };
		if (wanted.length) {
			try {
				await hold.send(() =>
					deps.api.requestReviewers(write.token, repository, pull.number, wanted)
				);
				reviewers = { requested: wanted };
			} catch (error) {
				if (!(error instanceof GitHubError) && !(error instanceof HoldLapsed)) throw error;
				reviewers = {
					requested: [],
					message: `The pull request is open, but GitHub didn't add the reviewers ${
						wanted.join(", ")
					}${
						error instanceof GitHubRefusal && error.detail ? `: ${error.detail}` : "."
					} Each reviewer must be a collaborator on ${full}.`,
				};
			}
		}
		let recorded = await hold.record(pull.number);
		if (!recorded) {
			// The record is the last check, in one step with the hold and the branch's epoch: a pull
			// request it refuses isn't the document's, and is closed.
			let closed = await deps.api.close(write.token, repository, pull.number)
				.then(() => true, () => false);
			audit(
				"open_pull_request",
				`#${pull.number} not recorded, ${closed ? "closed" : "not closed"}`,
			);
			return refused(
				"hold-lapsed",
				`This document's record of ${input.head} changed while pull request #${pull.number} `
					+ `was opened, so it isn't recorded as the document's. ${
						closed
							? `Chopin closed pull request #${pull.number}.`
							: `Chopin couldn't close pull request #${pull.number}; close it on GitHub.`
					} Try again.`,
			);
		}
		return {
			kind: "done",
			value: {
				number: pull.number,
				url: pull.url,
				draft: true,
				head: input.head,
				base: input.base,
				recorded,
				reviewers,
			},
		};
	}

	async function update(
		input: UpdatePullRequestInput,
		write: { token: string; person: { id: string; login: string } },
		before: PullRequestView,
		hold: Hold,
	): Promise<Outcome<PullRequestSummary>> {
		// Read again while held: the pull request and its branch as they are now.
		let pull = await deps.api.get(write.token, repository, before.number);
		if (!pull) {
			return refused("pull-request-not-found", `${full} has no pull request #${before.number}.`);
		}
		if (!ours(pull) || pull.head.ref !== before.head.ref) return notOurs(pull.number);
		let ref = `refs/heads/${pull.head.ref}`;
		let key = {
			documentId: actor.documentId,
			repositoryId: actor.repository.id,
			pullRequest: pull.number,
		};
		let recorded = await deps.refs.pullRequestBranch(key);
		let owner = await deps.refs.owner({ repositoryId: actor.repository.id, ref });
		let tip = await deps.api.branchTip(write.token, repository, pull.head.ref);
		if (recorded?.ref === ref) {
			// The document keeps a pull request it opened only while the branch still holds its work:
			// the branch exists, and both its tip and the pull request's head descend from the
			// document's last push there.
			let holds = owner?.documentId === actor.documentId && tip !== undefined
				&& await deps.api.descends(write.token, repository, owner.sha, tip)
				&& await deps.api.descends(write.token, repository, owner.sha, pull.head.sha);
			if (!holds) {
				await deps.refs.dropPullRequestBranch(key);
				return refused(
					"branch-changed",
					`${pull.head.ref} changed outside Chopin since this document pushed it: it was deleted, `
						+ `or its commits are no longer the document's work. Pull request #${pull.number} is no `
						+ "longer this document's, so it can't edit it. Open a new pull request from a branch "
						+ "this document pushes.",
				);
			}
		} else if (
			owner?.documentId !== actor.documentId || tip !== owner.sha || pull.head.sha !== owner.sha
		) {
			// Without its own record, a pull request is the document's only while its branch and head
			// commit are exactly the document's own last push.
			return notOurs(pull.number);
		}
		let body = input.body === undefined
			? undefined
			: withNote(input.body, requestedByNote(write.person.login, actor.documentUrl));
		let updated = await hold.send(() =>
			deps.api.update(write.token, repository, pull.number, {
				...(input.title === undefined ? {} : { title: input.title }),
				...(body === undefined ? {} : { body }),
			})
		);
		audit(
			"update_pull_request",
			`#${pull.number} updated${hold.intact() ? "" : ", answered after its hold ended"}`,
		);
		return { kind: "done", value: summary(updated) };
	}

	/**
	 * Runs `write` holding branch `name` for one pull request write of the document, as the git proxy
	 * holds a branch for each push, so no write through Chopin to that branch happens between this
	 * call's checks and its record. Every GitHub write goes through `send`, which first checks the
	 * hold never lapsed, renews it for another `BRANCH_HOLD_MS` and checks the launch is still live,
	 * and sends nothing otherwise. `record` records the pull request and ends the hold. Otherwise
	 * the hold ends once GitHub answered, and stays until it lapses after a lost answer, when GitHub
	 * may still act on it.
	 */
	async function held<T>(
		name: string,
		epoch: number | undefined,
		write: (hold: Hold) => Promise<Outcome<T>>,
	): Promise<Outcome<T>> {
		let key = { repositoryId: actor.repository.id, ref: `refs/heads/${name}` };
		let holder = deps.holder?.()
			?? `${actor.documentId}/${
				actor.launch.kind === "run" ? actor.launch.runId : "planner"
			}/${randomUUID()}`;
		/** Until when the hold is surely this call's, unbroken since it was taken. */
		let heldUntil = 0;
		/** Takes the branch, or with `again`, only renews this call's hold while it is unbroken. */
		let take = async (again = false) => {
			let until = clock() + BRANCH_HOLD_MS;
			let hold = {
				...key,
				holder,
				documentId: actor.documentId,
				...(epoch === undefined ? {} : { epoch }),
				until,
			};
			let taken = await (again ? deps.refs.renew(hold) : deps.refs.take(hold));
			if (taken) heldUntil = until;
			return taken;
		};
		if (!await take()) {
			return refused(
				"branch-busy",
				`Another push or pull request write to ${name} is under way. Try again in a moment.`,
			);
		}
		let lost = false;
		let settled = false;
		let send = async <R>(call: () => Promise<R>): Promise<R> => {
			// A hold that lapsed even for a moment may have let another write through: nothing is sent.
			// Nor is it sent with less of the hold left than the write can take.
			if (
				clock() >= heldUntil || !await take(true) || (deps.live && !await deps.live())
				|| clock() + DISPATCH_MARGIN_MS > heldUntil
			) throw new HoldLapsed();
			lost = true;
			try {
				let result = await call();
				lost = false;
				return result;
			} catch (error) {
				if (error instanceof GitHubError && error.status < 500) lost = false;
				throw error;
			}
		};
		let record = (pullRequest: number) => {
			settled = true;
			return deps.refs.addPullRequestBranch({ ...key, holder, pullRequest });
		};
		let intact = () => clock() < heldUntil;
		try {
			return await write({ send, record, intact });
		} catch (error) {
			if (!(error instanceof HoldLapsed)) throw error;
			return refused(
				"hold-lapsed",
				`Chopin's hold on ${name} lapsed, or the launch ended, before GitHub was asked, so nothing `
					+ "was sent. Try again.",
			);
		} finally {
			if (!settled) {
				await (lost ? deps.refs.unknown({ ...key, holder }) : deps.refs.release({ ...key, holder }))
					.catch(error =>
						(deps.log ?? console.info)(
							`chopin: the hold on ${name} in ${full} wasn't settled, so it lapses on its own: ${
								error instanceof Error ? error.message : "unknown error"
							}`,
						)
					);
			}
		}
	}

	return {
		repository,
		openPullRequest: input =>
			guarded(async () => {
				let invalid = branch(input.head, "head") ?? branch(input.base, "base");
				if (invalid) return invalid;
				if (input.head === input.base) {
					return refused("same-branch", "head and base must be different branches.");
				}
				let owner = await deps.refs.owner({
					repositoryId: actor.repository.id,
					ref: `refs/heads/${input.head}`,
				});
				if (owner?.documentId !== actor.documentId) return notOwned(input.head);
				let write = await writer();
				if ("kind" in write) return write;
				return held(input.head, owner.epoch, hold => open(input, owner, write, hold));
			}),

		updatePullRequest: input =>
			guarded(async () => {
				let write = await writer();
				if ("kind" in write) return write;
				let pull = await deps.api.get(write.token, repository, input.pullNumber);
				if (!pull) {
					return refused(
						"pull-request-not-found",
						`${full} has no pull request #${input.pullNumber}.`,
					);
				}
				if (!ours(pull)) return notOurs(pull.number);
				let owner = await deps.refs.owner({
					repositoryId: actor.repository.id,
					ref: `refs/heads/${pull.head.ref}`,
				});
				let epoch = owner?.documentId === actor.documentId ? owner.epoch : undefined;
				return held(pull.head.ref, epoch, hold => update(input, write, pull, hold));
			}),

		readPullRequest: input =>
			guarded(async () => {
				let issued = await token(READ, CI_READS);
				if ("kind" in issued) return issued;
				let pull = await deps.api.get(issued.token, repository, input.pullNumber);
				if (!pull) {
					return refused(
						"pull-request-not-found",
						`${full} has no pull request #${input.pullNumber}.`,
					);
				}
				if (pull.base.repositoryId !== actor.repository.id) {
					return refused(
						"repository-moved",
						`${full} on GitHub is no longer this document's repository.`,
					);
				}
				let sha = pull.head.sha;
				let lacking = (permission: string) => ({
					unavailable: `Chopin's GitHub App on ${full} can't read ${permission}; a repository `
						+ `admin grants ${permission}: read in the App's installation settings.`,
				});
				let readable = (permission: string) =>
					issued.granted[permission] === "read" || issued.granted[permission] === "write";
				let [checkRuns, status, workflowRuns] = await Promise.all([
					readable("checks")
						? deps.api.checkRuns(issued.token, repository, sha)
						: Promise.resolve(lacking("checks")),
					readable("statuses")
						? deps.api.combinedStatus(issued.token, repository, sha)
						: Promise.resolve(lacking("statuses")),
					readable("actions")
						? deps.api.workflowRuns(issued.token, repository, sha)
						: Promise.resolve(lacking("actions")),
				]);
				return {
					kind: "done",
					value: {
						...summary(pull),
						mergeable: pull.mergeable,
						mergeableState: pull.mergeableState,
						headSha: sha,
						...(pull.author ? { author: pull.author } : {}),
						checkRuns,
						status,
						workflowRuns,
					},
				};
			}),

		readBranchRules: input =>
			guarded(async () => {
				let invalid = branch(input.branch, "branch");
				if (invalid) return invalid;
				let issued = await token(RULES);
				if ("kind" in issued) return issued;
				let rules = await deps.api.branchRules(issued.token, repository, input.branch);
				return { kind: "done", value: { branch: input.branch, rules } };
			}),
	};
}

/** Whether every entry of `reviewers` is a GitHub login, and there are at most `REVIEWERS_LIMIT`. */
export function validReviewers(reviewers: unknown): reviewers is string[] {
	return Array.isArray(reviewers) && reviewers.length <= REVIEWERS_LIMIT
		&& reviewers.every(login => typeof login === "string" && isGitHubLogin(login));
}
