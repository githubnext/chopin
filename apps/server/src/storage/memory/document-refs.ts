import type { DocumentRefOwner, GitStagingRef, Lease } from "../model";
import type {
	DocumentRefStore,
	HoldMatch,
	RefHold,
	RepositoryRef,
	StagingSweepClaimResult,
} from "../port";

type PullRequestBranch = {
	documentId: string;
	repositoryId: string;
	pullRequest: number;
	ref: string;
};
type Held = RefHold & { until: Date; resolved: boolean; generation: number };
type StagedEntry = GitStagingRef & {
	generation: number;
	sweepClaim?: string;
	sweepClaimFencing?: number;
	sweepClaimedAt?: Date;
	sweepAttempts: number;
	nextSweepAt?: Date;
};

function key(ref: RepositoryRef) {
	return JSON.stringify([ref.repositoryId, ref.ref]);
}

function orderTime(entry: StagedEntry) {
	return (entry.nextSweepAt ?? entry.createdAt).getTime();
}

function copyStaged(staged: GitStagingRef): GitStagingRef {
	return {
		repositoryId: staged.repositoryId,
		owner: staged.owner,
		name: staged.name,
		ref: staged.ref,
		createdAt: new Date(staged.createdAt),
	};
}

export class MemoryDocumentRefStore implements DocumentRefStore {
	#owners = new Map<string, DocumentRefOwner>();
	#pullRequests: PullRequestBranch[] = [];
	#staged = new Map<string, StagedEntry>();
	#holds = new Map<string, Held>();
	#epoch = 0;
	#holdGeneration = 0;
	#stagingGeneration = 0;
	constructor(
		private deps: { channelExists: (id: string) => boolean; assertLease: (lease: Lease) => void },
	) {}
	#leave(ref: RepositoryRef, keep: (branch: PullRequestBranch) => boolean) {
		this.#pullRequests = this.#pullRequests.filter(branch =>
			branch.repositoryId !== ref.repositoryId || branch.ref !== ref.ref || keep(branch)
		);
	}
	/** The unsettled hold `holder` has on `ref`, matching optional exact identity fields. */
	#held(
		ref: RepositoryRef & { holder: string } & HoldMatch,
		operation?: RefHold["operation"][],
	) {
		let held = this.#holds.get(key(ref));
		if (!held || held.holder !== ref.holder || held.resolved) return undefined;
		if (operation && !operation.includes(held.operation)) return undefined;
		if (ref.generation !== undefined && held.generation !== ref.generation) return undefined;
		if (ref.documentId !== undefined && held.documentId !== ref.documentId) return undefined;
		if (ref.matchEpoch && held.epoch !== ref.epoch) return undefined;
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
		return Boolean(await this.takeHold(lease, hold));
	}
	async takeHold(lease: Lease, hold: RefHold & { now: Date; until: Date }) {
		this.deps.assertLease(lease);
		let held = this.#holds.get(key(hold));
		if (held && held.holder === hold.holder) {
			if (
				held.resolved || held.until <= hold.now || held.documentId !== hold.documentId
				|| held.operation !== hold.operation || held.epoch !== hold.epoch
			) return undefined;
			if (hold.until > held.until) held.until = new Date(hold.until);
			return { generation: held.generation };
		}
		if (held && held.until > hold.now) return undefined;
		if (held && !held.resolved) this.#settleUnknown(held);
		let { now: _, ...kept } = hold;
		let generation = ++this.#holdGeneration;
		this.#holds.set(key(hold), {
			...kept,
			until: new Date(hold.until),
			resolved: false,
			generation,
		});
		return { generation };
	}
	async renew(lease: Lease, hold: RefHold & { now: Date; until: Date; generation?: number }) {
		this.deps.assertLease(lease);
		let held = this.#holds.get(key(hold));
		// Judged by this store's own clock too: a caller's time read before a stall says nothing.
		let now = Math.max(hold.now.getTime(), Date.now());
		if (
			!held || held.holder !== hold.holder || held.resolved || held.until.getTime() <= now
			|| held.documentId !== hold.documentId || held.operation !== hold.operation
			|| held.epoch !== hold.epoch
			|| (hold.generation !== undefined && held.generation !== hold.generation)
		) return false;
		if (hold.until > held.until) held.until = new Date(hold.until);
		return true;
	}
	async release(lease: Lease, input: RepositoryRef & { holder: string } & HoldMatch) {
		this.deps.assertLease(lease);
		if (this.#held(input)) this.#holds.delete(key(input));
	}
	async created(
		lease: Lease,
		input: RepositoryRef & { holder: string; sha: string } & HoldMatch,
	) {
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
	async updated(
		lease: Lease,
		input: RepositoryRef & { holder: string; old: string; sha: string } & HoldMatch,
	) {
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
	async deleted(
		lease: Lease,
		input: RepositoryRef & { holder: string; old: string } & HoldMatch,
	) {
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
	async unknown(lease: Lease, input: RepositoryRef & { holder: string } & HoldMatch) {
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
	async recordStagingForHold(
		lease: Lease,
		input: GitStagingRef & {
			holdRef: string;
			holder: string;
			documentId: string;
			holdGeneration: number;
			now: Date;
		},
	) {
		this.deps.assertLease(lease);
		let held = this.#holds.get(key({ repositoryId: input.repositoryId, ref: input.holdRef }));
		if (
			!held || held.resolved || held.until <= input.now || held.holder !== input.holder
			|| held.documentId !== input.documentId || held.generation !== input.holdGeneration
		) return undefined;
		let stagedKey = key(input);
		if (this.#staged.has(stagedKey)) return undefined;
		let generation = ++this.#stagingGeneration;
		this.#staged.set(stagedKey, { ...copyStaged(input), generation, sweepAttempts: 0 });
		return { generation };
	}
	async claimStagingSweep(
		lease: Lease,
		input: RepositoryRef & {
			holder?: string;
			now: Date;
			before: Date;
			claim: string;
			claimTtlMs: number;
		},
	): Promise<StagingSweepClaimResult> {
		this.deps.assertLease(lease);
		let row = this.#staged.get(key(input));
		if (!row || row.createdAt >= input.before) return { status: "gone" };
		if (
			row.sweepClaim !== undefined && row.sweepClaim !== input.claim
			&& row.sweepClaimFencing !== undefined && row.sweepClaimFencing >= lease.fencing
			&& row.sweepClaimedAt !== undefined
			&& row.sweepClaimedAt.getTime() + input.claimTtlMs > input.now.getTime()
		) return { status: "claimed" };
		if (input.holder && await this.hasActiveHold(input.repositoryId, input.holder, input.now)) {
			return { status: "skip" };
		}
		row.sweepClaim = input.claim;
		row.sweepClaimFencing = lease.fencing;
		row.sweepClaimedAt = new Date(input.now);
		return { status: "claim", generation: row.generation, claim: input.claim };
	}
	async confirmStagingSweepClaim(
		lease: Lease,
		input: RepositoryRef & { generation: number; claim: string; holder?: string; now: Date },
	) {
		this.deps.assertLease(lease);
		let row = this.#staged.get(key(input));
		if (
			!row || row.generation !== input.generation || row.sweepClaim !== input.claim
			|| row.sweepClaimFencing !== lease.fencing
		) return false;
		if (input.holder && await this.hasActiveHold(input.repositoryId, input.holder, input.now)) {
			return false;
		}
		return true;
	}
	async releaseStagingSweepClaim(
		lease: Lease,
		input: RepositoryRef & {
			generation: number;
			claim: string;
			backoff?: { now: Date; baseMs: number; maxMs: number };
		},
	) {
		this.deps.assertLease(lease);
		let row = this.#staged.get(key(input));
		if (
			row && row.generation === input.generation && row.sweepClaim === input.claim
			&& row.sweepClaimFencing === lease.fencing
		) {
			delete row.sweepClaim;
			delete row.sweepClaimFencing;
			delete row.sweepClaimedAt;
			if (input.backoff) {
				let delay = Math.min(
					input.backoff.maxMs,
					input.backoff.baseMs * 2 ** Math.min(row.sweepAttempts, 10),
				);
				row.sweepAttempts += 1;
				row.nextSweepAt = new Date(input.backoff.now.getTime() + delay);
			}
		}
	}
	async staging(lease: Lease, staged: GitStagingRef) {
		this.deps.assertLease(lease);
		if (!this.#staged.has(key(staged))) {
			this.#staged.set(key(staged), {
				...copyStaged(staged),
				generation: ++this.#stagingGeneration,
				sweepAttempts: 0,
			});
		}
	}
	async unstaged(lease: Lease, ref: RepositoryRef & { generation?: number; claim?: string }) {
		this.deps.assertLease(lease);
		let row = this.#staged.get(key(ref));
		if (!row) return;
		if (ref.generation !== undefined && row.generation !== ref.generation) return;
		if (ref.claim !== undefined) {
			if (row.sweepClaim !== ref.claim || row.sweepClaimFencing !== lease.fencing) return;
		} else if (ref.generation !== undefined && row.sweepClaim !== undefined) {
			return;
		}
		this.#staged.delete(key(ref));
	}
	async stagedBefore(before: Date, limit: number, now?: Date) {
		return [...this.#staged.values()]
			.filter(staged =>
				staged.createdAt < before
				&& (now === undefined || staged.nextSweepAt === undefined || staged.nextSweepAt <= now)
			)
			.sort((a, b) =>
				orderTime(a) - orderTime(b)
				|| a.createdAt.getTime() - b.createdAt.getTime()
				|| (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0)
			)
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
