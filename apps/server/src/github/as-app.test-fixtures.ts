import { GitHubError } from "./client";
import { GitHubRefusal } from "./pull-requests";
import { githubAsApp } from "./as-app";
import { AppSigner } from "./app-signer";

import type { GitHubApp } from "./app";
import type { AppActor, GitHubAsAppDeps, PullRequestRefs } from "./as-app";
import type { PullRequestApi, PullRequestView } from "./pull-requests";

export const REPOSITORY = { id: "R_score", owner: "octo-org", name: "score" };
export const FORK_ID = "R_score_fork";
export const DOCUMENT = "doc-a";
export const OTHER = "doc-b";
export const MONA = { id: "U_mona", login: "mona" };
export const DOCUMENT_URL = "https://chopin.test/documents/octo-org/score/release";
export const NOW = Date.parse("2026-12-05T12:00:00Z");

type Pull = PullRequestView & { body: string; reviewers: string[] };

function row(documentId: string, pullRequest: number): string {
	return `${documentId}#${pullRequest}`;
}

/**
 * One repository on GitHub, Chopin's branch records for it, and every call made: enough of each to
 * run the pull request tools end to end without the network.
 */
export function world(options: { permissions?: Record<string, string>; installed?: boolean } = {}) {
	let branches = new Map<string, string>();
	/** Each commit and the commits it descends from, itself included. */
	let history = new Map<string, Set<string>>();
	let pulls = new Map<number, Pull>();
	let owned = new Map<string, { documentId: string; sha: string; epoch: number }>();
	let rows = new Map<string, string>();
	let locks = new Map<
		string,
		{ holder: string; until: number; documentId?: string; epoch?: number }
	>();
	let epochs = new Map<string, number>();
	let minted: Array<{ token: string; permissions: Record<string, string>; by: "name" | "id" }> = [];
	let revoked: string[] = [];
	/** GitHub's number for the repository and the node ID its name leads to now. */
	let named = { id: 4242, nodeId: REPOSITORY.id };
	let clock = { now: NOW };
	let writes: Array<{ op: string; token: string; body?: Record<string, unknown> }> = [];
	let pushers = new Set([MONA.login]);
	let nodeIds = new Map([[MONA.login, MONA.id]]);
	let permissions = options.permissions
		?? {
			pull_requests: "write",
			contents: "write",
			metadata: "read",
			checks: "read",
			statuses: "read",
			actions: "read",
		};
	let hooks: {
		beforeOpen?: () => void;
		open?: () => Promise<void>;
		/** Runs as the tool asks to hold a branch, or to hold it longer, before the store answers. */
		beforeTake?: () => void;
		/** Runs once the hold is granted or renewed, as a slow store answering late. */
		afterTake?: () => void;
		add?: () => boolean;
		/** The head commit GitHub's create answer names, as when the branch moved meanwhile. */
		openedAt?: string;
		/** What GitHub's create answer says instead of the pull request it opened. */
		answer?: (opened: PullRequestView) => PullRequestView;
	} = {};
	let next = 1;

	let commit = (sha: string, parent?: string) => {
		history.set(sha, new Set([sha, ...(parent ? history.get(parent) ?? [] : [])]));
		return sha;
	};
	let free = (ref: string, holder?: string) => {
		let lock = locks.get(ref);
		return !lock || lock.until <= clock.now || lock.holder === holder;
	};

	let app: GitHubApp = {
		async installation() {
			return options.installed === false
				? undefined
				: { id: "77", suspended: false, permissions };
		},
		async token(installation, name, wanted) {
			let token = `ghs_${installation}_${name}_${minted.length + 1}`;
			minted.push({ token, permissions: wanted, by: "name" });
			// GitHub's tokens last an hour from when they are asked for, by the clock that judges them.
			return { token, expiresAt: Date.now() + 3_600_000, permissions: wanted };
		},
		async writeToken(installation, id, wanted) {
			let token = `ghs_${installation}_${id}_${minted.length + 1}`;
			minted.push({ token, permissions: wanted, by: "id" });
			return { token, expiresAt: Date.now() + 3_600_000, permissions: wanted };
		},
		// GitHub's number for the repository at that name, while its node ID is the one asked about.
		async repositoryNumber(_installation, _owner, _name, nodeId) {
			return named.nodeId === nodeId ? named.id : undefined;
		},
		async revoke(token) {
			revoked.push(token);
		},
		async account(_token, login) {
			let nodeId = nodeIds.get(login);
			return nodeId ? { login, id: 1, nodeId } : undefined;
		},
		async canPush(_token, _owner, _name, login) {
			return pushers.has(login);
		},
		async repositoryFor() {
			return undefined;
		},
		async memberOf() {
			return undefined;
		},
	};

	let view = (pull: Pull): PullRequestView => {
		let { body: _body, reviewers: _reviewers, ...rest } = pull;
		return {
			...rest,
			head: {
				...rest.head,
				// GitHub moves an open pull request's head with its branch; a closed one keeps its last.
				sha: pull.head.repositoryId === FORK_ID || pull.state === "closed"
					? pull.head.sha
					: branches.get(pull.head.ref) ?? pull.head.sha,
			},
		};
	};

	let api: PullRequestApi = {
		async repository() {
			return named.nodeId ? { id: named.id, nodeId: named.nodeId } : undefined;
		},
		async open(token, _repository, input) {
			hooks.beforeOpen?.();
			writes.push({ op: "open", token, body: { ...input, draft: true } });
			await hooks.open?.();
			let sha = hooks.openedAt ?? branches.get(input.head);
			if (!sha) throw new GitHubRefusal(422, "Validation Failed: head invalid");
			let number = next++;
			let pull: Pull = {
				number,
				url: `https://github.com/octo-org/score/pull/${number}`,
				title: input.title,
				state: "open",
				draft: true,
				merged: false,
				mergeable: null,
				mergeableState: "unknown",
				head: { ref: input.head, sha, repositoryId: REPOSITORY.id },
				base: { ref: input.base, repositoryId: REPOSITORY.id },
				author: "chopin-test[bot]",
				body: input.body,
				reviewers: [],
			};
			pulls.set(number, pull);
			let opened = view(pull);
			let answered = { ...opened, head: { ...opened.head, sha } };
			return hooks.answer ? hooks.answer(answered) : answered;
		},
		async branchTip(_token, _repository, branch) {
			return branches.get(branch);
		},
		async descends(_token, _repository, ancestor, sha) {
			return history.get(sha)?.has(ancestor) ?? false;
		},
		async requestReviewers(token, _repository, number, reviewers) {
			writes.push({ op: "reviewers", token, body: { reviewers } });
			if (reviewers.includes("stranger")) {
				throw new GitHubRefusal(422, "Reviews may only be requested from collaborators.");
			}
			pulls.get(number)!.reviewers.push(...reviewers);
		},
		async close(token, _repository, number) {
			writes.push({ op: "close", token, body: { number, state: "closed" } });
			pulls.get(number)!.state = "closed";
		},
		async get(_token, _repository, number) {
			let pull = pulls.get(number);
			return pull && view(pull);
		},
		async update(token, _repository, number, input) {
			writes.push({ op: "update", token, body: { ...input } });
			let pull = pulls.get(number)!;
			if (input.title !== undefined) pull.title = input.title;
			if (input.body !== undefined) pull.body = input.body;
			return view(pull);
		},
		async checkRuns() {
			return [{ name: "test", status: "completed", conclusion: "success" }];
		},
		async combinedStatus() {
			return { state: "success", statuses: [] };
		},
		async workflowRuns() {
			return [{
				name: "ci",
				status: "completed",
				conclusion: "success",
				event: "pull_request",
				url: "https://github.com/octo-org/score/actions/runs/1",
			}];
		},
		async branchRules(_token, _repository, branch) {
			return branch === "main"
				? [{ type: "pull_request", parameters: { required_approving_review_count: 1 } }]
				: [];
		},
	};

	let refs: PullRequestRefs = {
		async owner({ ref }) {
			return owned.get(ref);
		},
		async pullRequestBranch({ documentId, pullRequest }) {
			let ref = rows.get(row(documentId, pullRequest));
			return ref ? { ref } : undefined;
		},
		async dropPullRequestBranch({ documentId, pullRequest }) {
			rows.delete(row(documentId, pullRequest));
		},
		async take({ ref, holder, until, documentId, epoch }) {
			hooks.beforeTake?.();
			if (!free(ref, holder)) return false;
			locks.set(ref, { holder, until, documentId, ...(epoch === undefined ? {} : { epoch }) });
			hooks.afterTake?.();
			return true;
		},
		async renew({ ref, holder, until, documentId, epoch }) {
			hooks.beforeTake?.();
			let lock = locks.get(ref);
			if (
				lock?.holder !== holder || lock.until <= clock.now || lock.documentId !== documentId
				|| lock.epoch !== epoch
			) return false;
			lock.until = Math.max(lock.until, until);
			hooks.afterTake?.();
			return true;
		},
		async release({ ref, holder }) {
			if (locks.get(ref)?.holder === holder) locks.delete(ref);
		},
		async unknown() {},
		async addPullRequestBranch({ ref, holder, pullRequest }) {
			let hold = locks.get(ref);
			if (hold?.holder !== holder) return false;
			locks.delete(ref);
			if (hooks.add) return hooks.add();
			let owner = owned.get(ref);
			if (!owner || owner.documentId !== hold.documentId) return false;
			if (hold.epoch !== undefined && owner.epoch !== hold.epoch) return false;
			rows.set(row(hold.documentId!, pullRequest), ref);
			return true;
		},
	};

	/** A push through Chopin's git proxy that creates or moves `branch`, as the proxy records it. */
	function push(documentId: string, branch: string, sha: string): boolean {
		let ref = `refs/heads/${branch}`;
		if (!free(ref)) return false;
		let before = branches.get(branch);
		commit(sha, before);
		branches.set(branch, sha);
		if (before === undefined) {
			let epoch = (epochs.get(ref) ?? 0) + 1;
			epochs.set(ref, epoch);
			owned.set(ref, { documentId, sha, epoch });
			for (let [key, value] of rows) {
				if (value === ref && !key.startsWith(`${documentId}#`)) rows.delete(key);
			}
		} else {
			owned.set(ref, { ...owned.get(ref)!, sha });
		}
		return true;
	}

	/** Changes on GitHub that Chopin's proxy never sees. */
	let outside = {
		push(branch: string, sha: string) {
			commit(sha, branches.get(branch));
			branches.set(branch, sha);
		},
		delete(branch: string) {
			branches.delete(branch);
			for (let pull of pulls.values()) if (pull.head.ref === branch) pull.state = "closed";
		},
		recreate(branch: string, sha: string) {
			commit(sha);
			branches.set(branch, sha);
		},
		reopen(number: number) {
			let pull = pulls.get(number)!;
			pull.state = "open";
			pull.head.sha = branches.get(pull.head.ref) ?? pull.head.sha;
		},
		open(branch: string, repositoryId = REPOSITORY.id, sha = branches.get(branch)!) {
			let number = next++;
			pulls.set(number, {
				number,
				url: `https://github.com/octo-org/score/pull/${number}`,
				title: "A person's change",
				state: "open",
				draft: false,
				merged: false,
				mergeable: true,
				mergeableState: "clean",
				head: { ref: branch, sha, repositoryId },
				base: { ref: "main", repositoryId: REPOSITORY.id },
				author: "octocat",
				body: "",
				reviewers: [],
			});
			return number;
		},
	};

	commit("base");
	branches.set("main", "base");

	/** The one signer, as the server has: it shares an `mcp` launch's token across calls. */
	let signer = new AppSigner({ app, workflowEdits: () => false, clock: () => NOW });
	let logs: string[] = [];
	let tools = (actor: Partial<AppActor> = {}, extra: Partial<GitHubAsAppDeps> = {}) =>
		githubAsApp(
			{
				app,
				api,
				refs,
				bot: "chopin-test[bot]",
				signer,
				clock: () => clock.now,
				holder: () => "holder-1",
				log: line => logs.push(line),
				...extra,
			},
			{
				repository: REPOSITORY,
				documentId: DOCUMENT,
				documentUrl: DOCUMENT_URL,
				person: MONA,
				launch: { kind: "run", runId: "run-1", readOnly: false },
				machineId: "machine-1",
				...actor,
			},
		);

	return {
		app,
		api,
		refs,
		tools,
		push,
		outside,
		branches,
		pulls,
		rows,
		locks,
		minted,
		writes,
		pushers,
		nodeIds,
		hooks,
		logs,
		named,
		clock,
		revoked,
		unavailable: () => new GitHubError("GitHub API is unavailable"),
	};
}
