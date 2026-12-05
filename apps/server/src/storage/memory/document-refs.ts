import type { DocumentRefOwner, GitStagingRef, Lease } from "../model";
import type { DocumentRefStore, RepositoryRef } from "../port";

type PullRequestBranch = {
	documentId: string;
	repositoryId: string;
	pullRequest: number;
	ref: string;
};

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
	#taken = new Map<string, { holder: string; until: Date }>();
	#epoch = 0;
	constructor(
		private deps: { channelExists: (id: string) => boolean; assertLease: (lease: Lease) => void },
	) {}
	#leave(ref: RepositoryRef, keep: (branch: PullRequestBranch) => boolean) {
		this.#pullRequests = this.#pullRequests.filter(branch =>
			branch.repositoryId !== ref.repositoryId || branch.ref !== ref.ref || keep(branch)
		);
	}
	#owns(input: RepositoryRef & { documentId: string; epoch?: number }) {
		let owner = this.#owners.get(key(input));
		return !!owner && owner.documentId === input.documentId
			&& (input.epoch === undefined || owner.epoch === input.epoch);
	}
	/** Whether `holder` has `ref`; if so, lets it go. */
	#letGo(ref: RepositoryRef & { holder: string }) {
		if (this.#taken.get(key(ref))?.holder !== ref.holder) return false;
		this.#taken.delete(key(ref));
		return true;
	}
	async owner(ref: RepositoryRef) {
		let owner = this.#owners.get(key(ref));
		return owner && { ...owner };
	}
	async take(lease: Lease, input: RepositoryRef & { holder: string; now: Date; until: Date }) {
		this.deps.assertLease(lease);
		let taken = this.#taken.get(key(input));
		if (taken && taken.holder !== input.holder && taken.until > input.now) return false;
		this.#taken.set(key(input), { holder: input.holder, until: new Date(input.until) });
		return true;
	}
	async release(lease: Lease, input: RepositoryRef & { holder: string }) {
		this.deps.assertLease(lease);
		this.#letGo(input);
	}
	async created(
		lease: Lease,
		input: RepositoryRef & { holder: string; documentId: string; sha: string },
	) {
		this.deps.assertLease(lease);
		if (!this.deps.channelExists(input.documentId)) {
			throw new Error(`document ${input.documentId} does not exist`);
		}
		if (!this.#letGo(input)) return undefined;
		let owner = { documentId: input.documentId, sha: input.sha, epoch: ++this.#epoch };
		this.#owners.set(key(input), owner);
		this.#leave(input, branch => branch.documentId === input.documentId);
		return { ...owner };
	}
	async updated(
		lease: Lease,
		input: RepositoryRef & {
			holder: string;
			documentId: string;
			old: string;
			sha: string;
			epoch: number;
		},
	) {
		this.deps.assertLease(lease);
		if (!this.#letGo(input)) return false;
		let owner = this.#owners.get(key(input));
		if (!this.#owns(input) || owner!.sha !== input.old) return false;
		this.#owners.set(key(input), { ...owner!, sha: input.sha });
		return true;
	}
	async deleted(
		lease: Lease,
		input: RepositoryRef & { holder: string; documentId: string; old: string; epoch: number },
	) {
		this.deps.assertLease(lease);
		if (!this.#letGo(input)) return;
		if (this.#owns(input) && this.#owners.get(key(input))!.sha === input.old) {
			this.#owners.delete(key(input));
		}
		this.#leave(input, branch => branch.documentId !== input.documentId);
	}
	async unknown(
		lease: Lease,
		input: RepositoryRef & {
			documentId: string;
			command: "create" | "update" | "delete";
			epoch?: number;
		},
	) {
		this.deps.assertLease(lease);
		if (input.command === "create") {
			this.#owners.delete(key(input));
			this.#leave(input, () => false);
			return;
		}
		if (input.epoch !== undefined && this.#owns({ ...input, epoch: input.epoch })) {
			this.#owners.delete(key(input));
		}
		if (input.command === "delete") {
			this.#leave(input, branch => branch.documentId !== input.documentId);
		}
	}
	async addPullRequestBranch(
		lease: Lease,
		input: RepositoryRef & { documentId: string; pullRequest: number; epoch?: number },
	) {
		this.deps.assertLease(lease);
		if (!this.#owns(input)) return false;
		this.#pullRequests = this.#pullRequests.filter(branch =>
			branch.documentId !== input.documentId || branch.repositoryId !== input.repositoryId
			|| branch.pullRequest !== input.pullRequest
		);
		this.#pullRequests.push({
			documentId: input.documentId,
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
		return this.#owns(input)
			|| this.#pullRequests.some(branch =>
				branch.documentId === input.documentId && branch.repositoryId === input.repositoryId
				&& branch.ref === input.ref
			);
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
