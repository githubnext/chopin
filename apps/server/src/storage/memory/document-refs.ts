import type { DocumentRefOwner, GitStagingRef, Lease } from "../model";
import type { DocumentRefStore, RefHold, RepositoryRef } from "../port";

type PullRequestBranch = {
	documentId: string;
	repositoryId: string;
	pullRequest: number;
	ref: string;
};
type Held = RefHold & { until: Date; resolved: boolean };

function key(ref: RepositoryRef) {
	return JSON.stringify([ref.repositoryId, ref.ref]);
}

function copyStaged(staged: GitStagingRef): GitStagingRef {
	return { ...staged, createdAt: new Date(staged.createdAt) };
}

export class MemoryDocumentRefStore implements DocumentRefStore {
	#owners = new Map<string, DocumentRefOwner>();
	#pullRequests: PullRequestBranch[] = [];
	#staged = new Map<string, GitStagingRef>();
	#holds = new Map<string, Held>();
	#epoch = 0;
	constructor(
		private deps: { channelExists: (id: string) => boolean; assertLease: (lease: Lease) => void },
	) {}
	#leave(ref: RepositoryRef, keep: (branch: PullRequestBranch) => boolean) {
		this.#pullRequests = this.#pullRequests.filter(branch =>
			branch.repositoryId !== ref.repositoryId || branch.ref !== ref.ref || keep(branch)
		);
	}
	/** The unsettled hold `holder` has on `ref`, if it has one. */
	#held(ref: RepositoryRef & { holder: string }, operation?: RefHold["operation"][]) {
		let held = this.#holds.get(key(ref));
		if (!held || held.holder !== ref.holder || held.resolved) return undefined;
		if (operation && !operation.includes(held.operation)) return undefined;
		return held;
	}
	/** Ends every claim an operation whose outcome nobody knows could have made stale. */
	#settleUnknown(held: Held) {
		if (held.operation === "pull-request") return;
		if (held.operation === "create") {
			this.#owners.delete(key(held));
			this.#leave(held, () => false);
			return;
		}
		if (this.#owners.get(key(held))?.documentId === held.documentId) this.#owners.delete(key(held));
		this.#leave(held, branch => branch.documentId !== held.documentId);
	}
	async owner(ref: RepositoryRef) {
		let owner = this.#owners.get(key(ref));
		return owner && { ...owner };
	}
	async take(lease: Lease, hold: RefHold & { now: Date; until: Date }) {
		this.deps.assertLease(lease);
		let held = this.#holds.get(key(hold));
		if (held && held.holder === hold.holder) {
			if (
				held.resolved || held.until <= hold.now || held.documentId !== hold.documentId
				|| held.operation !== hold.operation || held.epoch !== hold.epoch
			) return false;
			if (hold.until > held.until) held.until = new Date(hold.until);
			return true;
		}
		if (held && held.until > hold.now) return false;
		if (held && !held.resolved) this.#settleUnknown(held);
		let { now: _, ...kept } = hold;
		this.#holds.set(key(hold), { ...kept, until: new Date(hold.until), resolved: false });
		return true;
	}
	async renew(lease: Lease, hold: RefHold & { now: Date; until: Date }) {
		this.deps.assertLease(lease);
		let held = this.#holds.get(key(hold));
		// Judged by this store's own clock too: a caller's time read before a stall says nothing.
		let now = Math.max(hold.now.getTime(), Date.now());
		if (
			!held || held.holder !== hold.holder || held.resolved || held.until.getTime() <= now
			|| held.documentId !== hold.documentId || held.operation !== hold.operation
			|| held.epoch !== hold.epoch
		) return false;
		if (hold.until > held.until) held.until = new Date(hold.until);
		return true;
	}
	async release(lease: Lease, input: RepositoryRef & { holder: string }) {
		this.deps.assertLease(lease);
		if (this.#held(input)) this.#holds.delete(key(input));
	}
	async created(lease: Lease, input: RepositoryRef & { holder: string; sha: string }) {
		this.deps.assertLease(lease);
		let held = this.#held(input, ["create"]);
		if (!held) return undefined;
		this.#holds.delete(key(input));
		if (!this.deps.channelExists(held.documentId)) {
			// GitHub made the branch anew for a document that is gone: nobody's claim on it stands.
			this.#owners.delete(key(input));
			this.#leave(input, () => false);
			return undefined;
		}
		let owner = { documentId: held.documentId, sha: input.sha, epoch: ++this.#epoch };
		this.#owners.set(key(input), owner);
		this.#leave(input, branch => branch.documentId === held.documentId);
		return { ...owner };
	}
	async updated(lease: Lease, input: RepositoryRef & { holder: string; old: string; sha: string }) {
		this.deps.assertLease(lease);
		let held = this.#held(input, ["update"]);
		if (!held) return false;
		this.#holds.delete(key(input));
		let owner = this.#owners.get(key(input));
		if (
			!owner || owner.documentId !== held.documentId || owner.epoch !== held.epoch
			|| owner.sha !== input.old
		) return false;
		this.#owners.set(key(input), { ...owner, sha: input.sha });
		return true;
	}
	async deleted(lease: Lease, input: RepositoryRef & { holder: string; old: string }) {
		this.deps.assertLease(lease);
		let held = this.#held(input, ["delete"]);
		if (!held) return;
		this.#holds.delete(key(input));
		let owner = this.#owners.get(key(input));
		if (
			owner && owner.documentId === held.documentId && owner.epoch === held.epoch
			&& owner.sha === input.old
		) this.#owners.delete(key(input));
		this.#leave(input, branch => branch.documentId !== held.documentId);
	}
	async unknown(lease: Lease, input: RepositoryRef & { holder: string }) {
		this.deps.assertLease(lease);
		let held = this.#held(input);
		if (!held) return;
		this.#settleUnknown(held);
		held.resolved = true;
	}
	async addPullRequestBranch(
		lease: Lease,
		input: RepositoryRef & { holder: string; pullRequest: number },
	) {
		this.deps.assertLease(lease);
		let held = this.#held(input, ["pull-request"]);
		if (!held) return false;
		this.#holds.delete(key(input));
		let owner = this.#owners.get(key(input));
		if (!owner || owner.documentId !== held.documentId || owner.epoch !== held.epoch) return false;
		this.#pullRequests = this.#pullRequests.filter(branch =>
			branch.documentId !== held.documentId || branch.repositoryId !== input.repositoryId
			|| branch.pullRequest !== input.pullRequest
		);
		this.#pullRequests.push({
			documentId: held.documentId,
			repositoryId: input.repositoryId,
			pullRequest: input.pullRequest,
			ref: input.ref,
		});
		return true;
	}
	async dropPullRequestBranch(
		lease: Lease,
		input: { documentId: string; repositoryId: string; pullRequest: number },
	) {
		this.deps.assertLease(lease);
		this.#pullRequests = this.#pullRequests.filter(branch =>
			branch.documentId !== input.documentId || branch.repositoryId !== input.repositoryId
			|| branch.pullRequest !== input.pullRequest
		);
	}
	async pullRequestBranch(
		input: { documentId: string; repositoryId: string; pullRequest: number },
	) {
		let found = this.#pullRequests.find(branch =>
			branch.documentId === input.documentId && branch.repositoryId === input.repositoryId
			&& branch.pullRequest === input.pullRequest
		);
		return found && { ref: found.ref };
	}
	async inPullRequestBranches(input: RepositoryRef & { documentId: string }) {
		return this.#owners.get(key(input))?.documentId === input.documentId
			|| this.#pullRequests.some(branch =>
				branch.documentId === input.documentId && branch.repositoryId === input.repositoryId
				&& branch.ref === input.ref
			);
	}
	async hasActiveHold(repositoryId: string, holder: string, now: Date) {
		for (let held of this.#holds.values()) {
			if (
				held.repositoryId === repositoryId && held.holder === holder && !held.resolved
				&& held.until > now
			) return true;
		}
		return false;
	}
	async claimStagingSweep(
		lease: Lease,
		input: RepositoryRef & { holder?: string; now: Date; before: Date },
	) {
		this.deps.assertLease(lease);
		let row = this.#staged.get(key(input));
		if (!row || row.createdAt >= input.before) return "gone" as const;
		if (input.holder && await this.hasActiveHold(input.repositoryId, input.holder, input.now)) {
			return "skip" as const;
		}
		return "claim" as const;
	}
	async staging(lease: Lease, staged: GitStagingRef) {
		this.deps.assertLease(lease);
		if (!this.#staged.has(key(staged))) this.#staged.set(key(staged), copyStaged(staged));
	}
	async unstaged(lease: Lease, ref: RepositoryRef) {
		this.deps.assertLease(lease);
		this.#staged.delete(key(ref));
	}
	async stagedBefore(before: Date, limit: number) {
		return [...this.#staged.values()]
			.filter(staged => staged.createdAt < before)
			.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.ref < b.ref ? -1 : 1))
			.slice(0, limit)
			.map(copyStaged);
	}
	/** Drops a deleted document's records, as the database's foreign keys do. */
	deleteChannel(documentId: string) {
		for (let [at, owner] of this.#owners) {
			if (owner.documentId === documentId) this.#owners.delete(at);
		}
		this.#pullRequests = this.#pullRequests.filter(branch => branch.documentId !== documentId);
	}
}
