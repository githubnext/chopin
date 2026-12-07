import type { ResourcesReport } from "@chopin/protocol/connector";
import { conflict, missing, PoolImageProofRequired, PoolVmMappingMissing } from "../errors";

import {
	machineUser,
	POOL_IMAGE_CHALLENGE_CAP,
	POOL_IMAGE_MACHINE_CHALLENGE_CAP,
	POOL_IMAGE_NONCE_QUARANTINE_MS,
} from "../model";
import type {
	BaseAsk,
	BasePush,
	BaseRecorded,
	BasesCollection,
	BuilderLeaseRecord,
	CollectionItem,
	CollectionScope,
	CreateMachine,
	DocumentCollection,
	EarlierRunner,
	ForkCopy,
	ForkStarted,
	KeptGeneration,
	Lease,
	MachineTokens,
	MachineVmProblem,
	MemoryImage,
	PendingMachineToken,
	PlannerRecord,
	PoolImageChallenge,
	PoolImageChallengeUse,
	PoolImageReservation,
	PoolKeyChallenge,
	PoolOs,
	SnapshotAccess,
	SnapshotAttachState,
	SnapshotBase,
	SnapshotChange,
	SnapshotDeployment,
	SnapshotGeneration,
	SnapshotKeyPurpose,
	SnapshotState,
	SnapshotUsage,
	SnapshotView,
	StoredMachine,
	StoredSnapshotBaseKey,
	StoredSnapshotKey,
	UnfinishedCollection,
	WantedBase,
} from "../model";
import type { MachineStore, MachineWithRefusal } from "../port";
import { inventoryTime, poolWorkOf, type PoolWorkRevoke, type PoolWorkRow } from "../pool-work";

function copy(value: StoredMachine): StoredMachine {
	return structuredClone(value);
}

function hex(value: Uint8Array): string {
	return Buffer.from(value).toString("hex");
}

/**
 * Whether `token`, which asks for a write, is still the machine's token, or its pending one issued
 * after `token.pendingAfter`; any write asks without one.
 */
function asks(found: StoredMachine, token?: { hash: Uint8Array; pendingAfter: Date }) {
	return !token || hex(found.tokenHash) === hex(token.hash)
		|| !!found.pendingToken && hex(found.pendingToken.hash) === hex(token.hash)
			&& found.pendingToken.issuedAt > token.pendingAfter;
}

/** Whether a machine's token and pending token are `expected`'s. */
function holds(found: StoredMachine, expected: MachineTokens) {
	return hex(found.tokenHash) === hex(expected.tokenHash)
		&& (found.pendingToken && hex(found.pendingToken.hash))
			=== (expected.pendingHash && hex(expected.pendingHash));
}

/** The scope of a collection of a repository's bases. */
function basesScope(repositoryId: string) {
	return `bases:${repositoryId}`;
}

export class MemoryMachineStore implements MachineStore {
	/** Each Azure VM that paired by its attestation, with its machine, or was fenced. */
	#attestations = new Map<
		string,
		{ machineId?: string; fencedAt?: Date; supersededVmId?: string; windowsFenced?: true }
	>();
	#machines = new Map<string, StoredMachine>();
	#tokens = new Map<string, string>();
	#poolImageChallenges = new Map<string, PoolKeyChallenge & { consumed?: true }>();
	#usedPairNonces = new Map<string, Date>();
	#poolVmMappings = new Map<string, { vmId: string; consumed: boolean; scaleSet?: string }>();
	#poolVmTombstones = new Set<string>();
	#snapshotState = new Map<string, SnapshotState>();
	/** Each document's recorded generations, by chain, in the order recorded. */
	#generations = new Map<string, Array<SnapshotGeneration & { chain: string }>>();
	/** The collections under way, by scope (a document's id, or `bases:` and a repository's id). */
	#collections = new Map<
		string,
		{ epoch: number; scope: CollectionScope; plan?: CollectionItem[] }
	>();
	#collectionEpochs = 0;
	#usage = new Map<string, SnapshotUsage & { epoch: number }>();
	/** Each document's snapshot data keys, wrapped. */
	#keys = new Map<string, StoredSnapshotKey[]>();
	/** Memory images consumed, by their memory file's digest: kept whatever generations are deleted. */
	#consumedMemory = new Map<string, { document: string; machineId: string }>();
	/** Which runner each memory key version was issued to, by `document\u0000version`: kept for good. */
	#memoryWriteKeys = new Map<string, string>();
	/** By the same key, the memory file digest of the one image recorded under that version. */
	#memoryKeyImages = new Map<string, string>();
	/** The place in the snapshot storage issued with each memory key version, by `document\0version`. */
	#memorySnapshotIds = new Map<string, string>();
	/** By the same key, the ID of the key issued with that version, as the engine reports it. */
	#memoryKeyIds = new Map<string, string>();
	/** Each fork copy, by its ID. */
	#copies = new Map<string, ForkCopy>();
	/** Each repository's snapshot base keys, by repository ID. */
	#baseKeys = new Map<string, StoredSnapshotBaseKey[]>();
	/** The deployment's ID, once minted. */
	#deployment: string | undefined;
	#builderLeases = new Map<string, BuilderLeaseRecord>();
	/** The builder leases whose build ended as the base was too large to check (`endBuilder`). */
	#tooLarge = new Set<string>();
	/** When each builder lease's build ended with no base, as its builder reported (`endBuilder`). */
	#builderEnded = new Map<string, Date>();
	/** Builder leases whose machine was spent or revoked while they were open: lost, not run out. */
	#builderLost = new Set<string>();
	/** Each base recorded, by id, in the order recorded. */
	#bases = new Map<string, SnapshotBase>();
	#asks = new Map<string, BaseAsk>();
	#pushes = new Map<string, BasePush & { takenAt?: Date }>();
	#wanted = new Map<string, Omit<WantedBase, "sinceStartMs">>();
	#wantedRevision = 0;
	/** The writer lease's fencing token each pool machine was leased as a runner under. */
	#leaseFencing = new Map<string, number>();
	/** The spent pool machines whose GitHub App tokens are recorded ended. */
	#tokensEnded = new Set<string>();
	constructor(
		private userExists: (id: string) => boolean,
		/** Throws unless `lease` is held now, as a revocation must be written under it. */
		private assertLease: (lease: Lease) => void,
		/** Told once a machine is revoked, before its caller hears so. */
		private revoked: () => void,
		private snapshotChain: (document: string) => string | undefined,
		/** Whether the pool scaler token with this digest is live now. */
		private scalerLive: (digest: Uint8Array) => boolean = () => false,
		/** GitHub's refusal of a person, as `GitHubRefusalStore.refusal` reads it, read at once. */
		private refusal: (userId: string) => Omit<MachineWithRefusal, "machine"> = () => ({}),
		/** Whether a Planner credential is still live for this machine (as stored now) and document. */
		private credentialLive: (
			credential: NonNullable<SnapshotAccess["credential"]>,
			machine: StoredMachine,
			document: string,
		) => boolean = () => false,
		/** The work other stores record on a machine (`PoolWorkRow`), all but its runner lease. */
		private workOn: (machineId: string) => PoolWorkRow[] = () => [],
		/** A document that exists, archived or not: its repository and its Planner's current chain. */
		private documentOf: (document: string) => { repositoryId: string; chain: string } | undefined =
			() => undefined,
	) {}
	async create(
		input: CreateMachine,
		challenge?: PoolImageChallengeUse,
		snapshotEnrollment = false,
	) {
		if (
			snapshotEnrollment && !challenge && input.resourceId
			&& this.#poolVmMappings.has(input.resourceId)
		) throw new PoolImageProofRequired();
		let userId = machineUser(input);
		if (userId !== undefined && !this.userExists(userId)) {
			throw missing(`user ${userId} does not exist`);
		}
		if (this.#machines.has(input.id) || this.#tokens.has(hex(input.tokenHash))) {
			throw conflict(`machine ${input.id} already exists`);
		}
		let prior = input.resourceId ? this.#attestations.get(input.resourceId) : undefined;
		let previous = prior?.machineId ? this.#machines.get(prior.machineId) : undefined;
		if (
			prior && (prior.windowsFenced || !challenge || (previous && !previous.revokedAt)
				|| (!previous?.vmId && prior.supersededVmId !== input.vmId))
		) {
			throw conflict(`${input.resourceId} paired or was fenced already`);
		}
		if (challenge) {
			let mapping = this.#poolVmMappings.get(input.resourceId ?? "");
			if (
				!mapping?.vmId || mapping.vmId !== input.vmId || mapping.consumed
				|| this.#poolVmTombstones.has(mapping.vmId)
			) {
				throw new PoolVmMappingMissing();
			}
			if (!this.#consumePairNonce(challenge, input.createdAt)) {
				throw conflict("pool image challenge no longer usable");
			}
			mapping.consumed = true;
			this.#poolVmTombstones.add(mapping.vmId);
			for (let machine of this.#machines.values()) {
				if (machine.resourceId === input.resourceId && machine.revokedAt) delete machine.resourceId;
			}
		}
		this.#machines.set(input.id, copy(input));
		this.#tokens.set(hex(input.tokenHash), input.id);
		if (input.resourceId !== undefined) {
			this.#attestations.set(input.resourceId, { ...prior, machineId: input.id });
		}
	}
	#consumePairNonce(challenge: PoolImageChallengeUse, now: Date): boolean {
		if (challenge.expiresAt <= now || challenge.documentExpiresAt <= now) return false;
		let cutoff = now.getTime() - POOL_IMAGE_NONCE_QUARANTINE_MS;
		let deleted = 0;
		for (let [nonce, expiresAt] of this.#usedPairNonces) {
			if (expiresAt.getTime() <= cutoff && this.#usedPairNonces.delete(nonce) && ++deleted === 64) {
				break;
			}
		}
		if (this.#usedPairNonces.has(challenge.nonce)) return false;
		this.#usedPairNonces.set(challenge.nonce, new Date(challenge.expiresAt));
		return true;
	}
	async poolVmCanPair(resourceId: string) {
		let ready = this.#poolVmMappings.get(resourceId);
		let current = this.#attestations.get(resourceId)?.machineId;
		return !!ready && !ready.consumed && (!current || !!this.#machines.get(current)?.revokedAt);
	}
	#availablePoolImageChallenge(nonce: string, now: Date) {
		let issued = this.#poolImageChallenges.get(nonce);
		return issued && !issued.consumed && issued.expiresAt > now ? issued : undefined;
	}
	#consumePoolImageChallenge(challenge: PoolImageChallengeUse, now: Date): boolean {
		let issued = this.#availablePoolImageChallenge(challenge.nonce, now);
		if (
			!issued || issued.purpose !== challenge.purpose || issued.payload !== challenge.payload
			|| challenge.documentExpiresAt <= now
		) return false;
		issued.consumed = true;
		return true;
	}
	async poolImageChallenge(nonce: string, now: Date): Promise<PoolImageChallenge | undefined> {
		return structuredClone(this.#availablePoolImageChallenge(nonce, now));
	}
	async reservePoolImageChallenge(
		challenge: PoolKeyChallenge,
		now: Date,
	): Promise<PoolImageReservation> {
		let deleted = 0;
		let active = 0;
		let machineActive = 0;
		let oldestGlobal = Infinity;
		let oldestMachine = Infinity;
		let reclaimBefore = now.getTime() - POOL_IMAGE_NONCE_QUARANTINE_MS;
		for (let [nonce, issued] of this.#poolImageChallenges) {
			if (issued.expiresAt > now) {
				active++;
				oldestGlobal = Math.min(oldestGlobal, issued.expiresAt.getTime());
				if (!issued.consumed && issued.machineId === challenge.machineId) {
					machineActive++;
					oldestMachine = Math.min(oldestMachine, issued.expiresAt.getTime());
				}
			} else if (deleted < 64 && issued.expiresAt.getTime() <= reclaimBefore) {
				this.#poolImageChallenges.delete(nonce);
				deleted++;
			}
		}
		let availableAt = Math.max(
			active >= POOL_IMAGE_CHALLENGE_CAP ? oldestGlobal : 0,
			machineActive >= POOL_IMAGE_MACHINE_CHALLENGE_CAP ? oldestMachine : 0,
		);
		if (availableAt > now.getTime()) {
			return { retryAfter: Math.ceil((availableAt - now.getTime()) / 1000) };
		}
		if (this.#poolImageChallenges.has(challenge.nonce)) return "collision";
		this.#poolImageChallenges.set(challenge.nonce, structuredClone(challenge));
		return "reserved";
	}
	async registerPoolVm(
		scaler: Uint8Array,
		resourceId: string,
		vmId: string,
		createdAt?: Date,
		scaleSet?: string,
	) {
		if (!this.scalerLive(scaler)) return "unauthorized" as const;
		if (this.#poolVmTombstones.has(vmId)) return "vm-used" as const;
		let prior = this.#attestations.get(resourceId);
		let previous = prior?.machineId ? this.#machines.get(prior.machineId) : undefined;
		if (prior?.windowsFenced || (previous && !previous.revokedAt)) return false;
		let legacyFence = previous?.vmId
			? 0
			: Math.max(prior?.fencedAt?.getTime() ?? 0, previous?.revokedAt?.getTime() ?? 0);
		if (legacyFence && (!createdAt || createdAt.getTime() <= legacyFence)) return false;
		let found = this.#poolVmMappings.get(resourceId);
		if (found) {
			if (found.vmId !== vmId || found.consumed) return false;
			// Fixed when first said: a repeat says the same, or is refused.
			if (found.scaleSet !== scaleSet) return "scale-set-fixed" as const;
		} else {
			if ([...this.#poolVmMappings.values()].some(mapping => mapping.vmId === vmId)) return false;
			this.#poolVmMappings.set(resourceId, {
				vmId,
				consumed: false,
				...(scaleSet === undefined ? {} : { scaleSet }),
			});
		}
		if (prior && legacyFence) prior.supersededVmId = vmId;
		return true;
	}
	async poolVmScaleSet(machineId: string) {
		let machine = this.#machines.get(machineId);
		let mapping = machine?.resourceId ? this.#poolVmMappings.get(machine.resourceId) : undefined;
		return mapping?.consumed && mapping.vmId === machine?.vmId ? mapping.scaleSet : undefined;
	}
	async removePoolVm(scaler: Uint8Array, resourceId: string, vmId: string) {
		if (!this.scalerLive(scaler)) return "unauthorized" as const;
		let resource = this.#attestations.get(resourceId);
		if (resource?.machineId && !this.#machines.get(resource.machineId)?.revokedAt) return false;
		let found = this.#poolVmMappings.get(resourceId);
		if (found && found.vmId !== vmId) return false;
		if ([...this.#poolVmMappings].some(([id, entry]) => id !== resourceId && entry.vmId === vmId)) {
			return false;
		}
		this.#poolVmTombstones.add(vmId);
		this.#poolVmMappings.delete(resourceId);
		return true;
	}
	async bindPoolImageKey(
		machine: Pick<StoredMachine, "id" | "tokenHash">,
		vmId: string,
		publicKey: string,
		challenge: PoolImageChallengeUse,
		now: Date,
	) {
		let found = this.#machines.get(machine.id);
		if (
			!found || found.owner.kind !== "pool" || found.vmId !== vmId || found.revokedAt
			|| found.lease || found.builder || found.spentAt
			|| (found.helperPublicKey !== undefined && found.helperPublicKey !== publicKey)
			|| hex(found.tokenHash) !== hex(machine.tokenHash)
		) {
			return false;
		}
		if (!this.#consumePoolImageChallenge(challenge, now)) {
			throw conflict("pool image challenge no longer usable");
		}
		found.helperPublicKey = publicKey;
		return true;
	}
	async fenceResource(resourceId: string, now: Date, windows = false) {
		if (windows && this.#poolVmMappings.has(resourceId)) return { uuidRequired: true as const };
		let found = this.#attestations.get(resourceId);
		let paired = found?.machineId === undefined ? undefined : this.#machines.get(found.machineId);
		if (paired && !paired.revokedAt) return { machineId: paired.id };
		if (windows) {
			this.#attestations.set(resourceId, {
				...found,
				windowsFenced: true,
				fencedAt: found?.fencedAt ?? new Date(now),
			});
		} else if (!found) this.#attestations.set(resourceId, { fencedAt: new Date(now) });
		return {};
	}
	has(id: string): boolean {
		return this.#machines.has(id);
	}
	isRevoked(id: string): boolean {
		return !!this.#machines.get(id)?.revokedAt;
	}
	async get(id: string) {
		let found = this.#machines.get(id);
		return found && copy(found);
	}
	async getWithRefusal(id: string, userId: string): Promise<MachineWithRefusal> {
		let found = this.#machines.get(id);
		return found ? { machine: copy(found), ...this.refusal(userId) } : {};
	}
	async byToken(tokenHash: Uint8Array) {
		let id = this.#tokens.get(hex(tokenHash));
		return id ? this.get(id) : undefined;
	}
	async list(userId: string) {
		return [...this.#machines.values()]
			.filter(value => machineUser(value) === userId && !value.revokedAt)
			.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
			.map(copy);
	}
	/** Whether `id` is a live machine whose token, with `tokenHash`, is still that one. */
	holds(id: string, tokenHash?: Uint8Array) {
		let found = this.#machines.get(id);
		return !!found && !found.revokedAt && (!tokenHash || hex(found.tokenHash) === hex(tokenHash));
	}
	/** Whether machine `id` is there and the saved files it signed are still trusted. */
	signerStands(id: string) {
		let found = this.#machines.get(id);
		return !!found && !found.snapshotSignerRevokedAt;
	}
	runnerHolds(machineId: string, documentId: string, tokenHash: string) {
		let machine = this.#machines.get(machineId);
		return machine?.owner.kind === "pool" && machine.lease?.document === documentId
			&& !machine.revokedAt && !machine.spentAt && hex(machine.tokenHash) === tokenHash;
	}
	async seen(id: string, now: Date, tokenHash?: Uint8Array) {
		if (this.holds(id, tokenHash)) this.#machines.get(id)!.lastSeenAt = new Date(now);
	}
	async issueToken(id: string, expected: MachineTokens, pending: PendingMachineToken) {
		let found = this.#machines.get(id);
		if (!found || found.revokedAt || !holds(found, expected)) return false;
		if (this.#tokens.has(hex(pending.hash))) throw conflict("machine token already exists");
		if (found.pendingToken) this.#tokens.delete(hex(found.pendingToken.hash));
		found.pendingToken = structuredClone(pending);
		this.#tokens.set(hex(pending.hash), id);
		return true;
	}
	async replaceToken(
		id: string,
		expected: MachineTokens & { pendingHash: Uint8Array; issuedAfter: Date },
	) {
		let found = this.#machines.get(id);
		if (
			!found || found.revokedAt || !found.pendingToken || !holds(found, expected)
			|| found.pendingToken.issuedAt <= expected.issuedAfter
		) return false;
		this.#tokens.delete(hex(found.tokenHash));
		found.tokenHash = new Uint8Array(found.pendingToken.hash);
		found.tokenIssuedAt = new Date(found.pendingToken.issuedAt);
		delete found.pendingToken;
		return true;
	}
	async vmProblem(id: string, problem?: MachineVmProblem, tokenHash?: Uint8Array) {
		let found = this.#machines.get(id);
		if (!found || !this.holds(id, tokenHash)) return;
		if (problem) found.vmProblem = { ...problem };
		else delete found.vmProblem;
	}
	async reportResources(id: string, report?: ResourcesReport, tokenHash?: Uint8Array) {
		let found = this.#machines.get(id);
		if (!found || !this.holds(id, tokenHash)) return;
		if (report) found.resourceReport = structuredClone(report);
		else delete found.resourceReport;
	}
	async drain(id: string, at?: Date) {
		let found = this.#machines.get(id);
		if (!found || found.revokedAt || found.owner.kind !== "pool") return false;
		if (at) found.drainingAt = new Date(at);
		else delete found.drainingAt;
		return true;
	}
	async lease(
		lease: Lease,
		id: string,
		runner: { key: string; document: string; userId: string },
		now: Date,
	) {
		this.assertLease(lease);
		let found = this.#machines.get(id);
		if (
			!found || found.revokedAt || found.owner.kind !== "pool" || found.lease || found.builder
			|| found.spentAt || found.drainingAt
		) return false;
		for (let other of this.#machines.values()) {
			// A revoked one is no live runner: nothing it ran there may run on.
			if (other.lease?.key === runner.key && !other.spentAt && !other.revokedAt) return false;
		}
		found.lease = { ...runner, at: new Date(now) };
		this.#leaseFencing.set(id, lease.fencing);
		return true;
	}
	async leaseBuilder(
		lease: Lease,
		builder: BuilderLeaseRecord,
		now: Date,
		tokenHash: Uint8Array,
		everyMs?: number,
	) {
		this.assertLease(lease);
		// No builder is leased while the repository's bases are being collected.
		if (this.#collections.has(basesScope(builder.repositoryId))) return false;
		let found = this.#machines.get(builder.machineId);
		let since = everyMs === undefined ? undefined : now.getTime() - everyMs;
		if (
			!found || found.revokedAt || found.owner.kind !== "pool" || found.lease || found.builder
			|| found.spentAt || found.drainingAt || !found.helperPublicKey
			|| hex(found.tokenHash) !== hex(tokenHash)
			|| this.#builderLeases.has(builder.id)
			|| [...this.#builderLeases.values()].some(value =>
				value.baseId === builder.baseId
				|| since !== undefined && value.repositoryId === builder.repositoryId
					&& value.os === builder.os && value.image === builder.image
					&& value.leasedAt.getTime() > since
			)
			|| builder.expiresAt <= builder.leasedAt
		) return false;
		// Its lease runs from this storage's clock, the caller's, for as long as it was asked for.
		let length = builder.expiresAt.getTime() - builder.leasedAt.getTime();
		found.builder = { id: builder.id, at: new Date(now) };
		this.#builderLeases.set(builder.id, {
			...structuredClone(builder),
			leasedAt: new Date(now),
			expiresAt: new Date(now.getTime() + length),
		});
		return true;
	}
	async builderLease(id: string) {
		let found = this.#builderLeases.get(id);
		return found && structuredClone(found);
	}
	async builderLeaseState(
		id: string,
		now: Date,
	): Promise<{ recorded: true } | { leftMs: number } | undefined> {
		let builder = this.#builderLeases.get(id);
		let machine = builder && this.#machines.get(builder.machineId);
		if (!builder) return undefined;
		if ([...this.#bases.values()].some(value => value.builderLease === id)) {
			return { recorded: true };
		}
		let leftMs = builder.expiresAt.getTime() - now.getTime();
		return machine?.builder?.id === id && !machine.spentAt && !machine.revokedAt && leftMs > 0
			? { leftMs }
			: undefined;
	}
	async builderHolds(id: string, tokenHash: Uint8Array, now: Date) {
		let open = this.#builderOpen(id, tokenHash, now);
		return open ? this.#builderLeases.get(id)!.expiresAt.getTime() - now.getTime() : undefined;
	}
	async endBuilder(
		lease: Lease,
		id: string,
		now: Date,
		tokenHash: Uint8Array,
		reason?: "too-large",
	) {
		this.assertLease(lease);
		let machine = this.#builderOpen(id, tokenHash, now);
		if (!machine) return false;
		machine.spentAt = new Date(now);
		this.#builderEnded.set(id, new Date(now));
		if (reason) this.#tooLarge.add(id);
		return true;
	}
	/**
	 * Machine `id`'s open builder lease, if it holds one with no base and no reported end, was lost:
	 * the machine is spent or revoked before the lease ran out, at `now`.
	 */
	#builderLostWith(id: string, now: Date) {
		for (let builder of this.#builderLeases.values()) {
			if (
				builder.machineId === id && !this.#builderEnded.has(builder.id) && builder.expiresAt > now
				&& ![...this.#bases.values()].some(base => base.builderLease === builder.id)
			) this.#builderLost.add(builder.id);
		}
	}
	async baseRetryLeft(
		key: { repositoryId: string; os: PoolOs; image: string },
		retryMs: number,
		now: Date,
	) {
		let [newest] = [...this.#builderLeases.values()]
			.filter(value =>
				value.repositoryId === key.repositoryId && value.os === key.os && value.image === key.image
			)
			.toSorted((a, b) => b.leasedAt.getTime() - a.leasedAt.getTime());
		if (!newest || [...this.#bases.values()].some(base => base.builderLease === newest.id)) {
			return undefined;
		}
		let ended = this.#builderEnded.get(newest.id)
			?? (!this.#builderLost.has(newest.id) && newest.expiresAt <= now
				? newest.expiresAt
				: undefined);
		let leftMs = ended && ended.getTime() + retryMs - now.getTime();
		if (leftMs === undefined || !(leftMs > 0)) return undefined;
		return {
			leftMs,
			...newest.wantedRevision === undefined ? {} : { wantedRevision: newest.wantedRevision },
		};
	}
	async baseTooLarge(key: { repositoryId: string; os: PoolOs; image: string }, commit: string) {
		let at = [...this.#builderLeases.values()].filter(value =>
			value.repositoryId === key.repositoryId && value.os === key.os && value.image === key.image
			&& value.commit === commit
		);
		let recorded = at.filter(value =>
			[...this.#bases.values()].some(base => base.builderLease === value.id)
		);
		// Each attested pool VM counts once, however often it was paired again.
		let vms = new Set(
			at.filter(value =>
				this.#tooLarge.has(value.id)
				&& !recorded.some(later => later.leasedAt.getTime() > value.leasedAt.getTime())
			).flatMap(value => {
				let vm = this.#machines.get(value.machineId)?.vmId;
				return vm ? [vm] : [];
			}),
		);
		return vms.size >= 2;
	}
	/** The machine of builder lease `id`, where that lease is open as `builderHolds` says. */
	#builderOpen(id: string, tokenHash: Uint8Array, now: Date) {
		let builder = this.#builderLeases.get(id);
		let machine = builder && this.#machines.get(builder.machineId);
		if (
			!builder || !machine || machine.builder?.id !== id || machine.spentAt || machine.revokedAt
			|| hex(machine.tokenHash) !== hex(tokenHash) || builder.expiresAt <= now
			|| [...this.#bases.values()].some(value => value.builderLease === id)
		) return undefined;
		return machine;
	}
	async recordBase(
		lease: Lease,
		base: SnapshotBase,
		now: Date,
		tokenHash: Uint8Array,
	): Promise<BaseRecorded> {
		this.assertLease(lease);
		if ([...this.#bases.values()].some(value => value.builderLease === base.builderLease)) {
			return "already";
		}
		// No base is recorded while the repository's bases are being collected.
		if (this.#collections.has(basesScope(base.repositoryId))) return "refused";
		let builder = this.#builderLeases.get(base.builderLease);
		let machine = builder && this.#machines.get(builder.machineId);
		if (
			!builder || !machine || machine.builder?.id !== builder.id || machine.spentAt
			|| machine.revokedAt || hex(machine.tokenHash) !== hex(tokenHash)
			|| builder.expiresAt <= now || base.id !== builder.baseId
			|| base.repositoryId !== builder.repositoryId || base.os !== builder.os
			|| base.image !== builder.image || base.machineId !== builder.machineId
			|| base.keyId !== builder.keyId || this.#bases.has(base.id)
		) return "refused";
		this.#bases.set(base.id, { ...structuredClone(base), recordedAt: new Date(now) });
		return "recorded";
	}
	async currentBase(repositoryId: string, os: PoolOs, image: string) {
		let found = this.#currentBase(repositoryId, os, image);
		return found && structuredClone(found);
	}
	#currentBase(repositoryId: string, os: PoolOs, image: string) {
		let recorded = [...this.#bases.values()].filter(value =>
			value.repositoryId === repositoryId && value.os === os && value.image === image
		);
		// In the order they were recorded: the last with its setup, else the last plain clone.
		return recorded.findLast(value => value.kind === "blueprint") ?? recorded.at(-1);
	}
	async currentBaseDue(
		repositoryId: string,
		os: PoolOs,
		image: string,
		everyMs: number,
		now: Date,
	) {
		let base = await this.currentBase(repositoryId, os, image);
		return base && { base, due: now.getTime() - base.recordedAt.getTime() >= everyMs };
	}
	async base(id: string) {
		let found = this.#bases.get(id);
		return found && structuredClone(found);
	}
	async baseAsked(lease: Lease, ask: BaseAsk) {
		this.assertLease(lease);
		let key = `${ask.repositoryId}\n${ask.os}\n${ask.image}`;
		// The later call is the newer ask, as one process makes them all.
		this.#asks.set(key, structuredClone(ask));
	}
	async baseAsks(now: Date, activeMs: number, repositoryId?: string) {
		let since = now.getTime() - activeMs;
		return [...this.#asks.values()]
			.filter(ask =>
				ask.askedAt.getTime() >= since
				&& (repositoryId === undefined || ask.repositoryId === repositoryId)
			)
			.map(ask => structuredClone(ask));
	}
	async basePushed(push: BasePush, activeMs: number) {
		let key = `${push.repositoryId}\n${push.push}`;
		if (this.#pushes.has(key)) return "duplicate" as const;
		let since = push.receivedAt.getTime() - activeMs;
		let asked = [...this.#asks.values()].some(ask =>
			ask.repositoryId === push.repositoryId && ask.askedAt.getTime() >= since
		);
		if (!asked) return "unasked" as const;
		this.#pushes.set(key, structuredClone(push));
		return "recorded" as const;
	}
	async takeBasePushes(lease: Lease, now: Date, activeMs: number, forgetMs: number) {
		this.assertLease(lease);
		let since = new Date(now.getTime() - activeMs);
		for (let [key, push] of this.#pushes) {
			if (push.takenAt && push.receivedAt.getTime() < now.getTime() - forgetMs) {
				this.#pushes.delete(key);
			}
		}
		let taken = [...this.#pushes.values()].filter(push => !push.takenAt);
		for (let push of taken) {
			push.takenAt = new Date(now);
			for (let ask of this.#asks.values()) {
				if (ask.repositoryId !== push.repositoryId || ask.askedAt < since) continue;
				this.#wanted.set(`${ask.repositoryId}\n${ask.os}\n${ask.image}`, {
					repositoryId: ask.repositoryId,
					os: ask.os,
					image: ask.image,
					repositoryOwner: push.repositoryOwner,
					repositoryName: push.repositoryName,
					revision: ++this.#wantedRevision,
					wantedAt: new Date(now),
				});
			}
		}
		return taken.length;
	}
	async wantedBases(now: Date) {
		return [...this.#wanted.values()].map(wanted => {
			let started = [...this.#builderLeases.values()]
				.filter(lease =>
					lease.repositoryId === wanted.repositoryId && lease.os === wanted.os
					&& lease.image === wanted.image
				)
				.map(lease => lease.leasedAt.getTime());
			return {
				...structuredClone(wanted),
				...started.length ? { sinceStartMs: now.getTime() - Math.max(...started) } : {},
			};
		});
	}
	async fulfilBase(
		lease: Lease,
		key: { repositoryId: string; os: PoolOs; image: string },
		revision: number,
	) {
		this.assertLease(lease);
		let text = `${key.repositoryId}\n${key.os}\n${key.image}`;
		if (this.#wanted.get(text)?.revision === revision) this.#wanted.delete(text);
	}
	async baseBuilds(now: Date) {
		let bases = [...this.#bases.values()];
		return [...this.#builderLeases.values()].map(lease => {
			let machine = this.#machines.get(lease.machineId);
			let base = bases.find(value => value.builderLease === lease.id);
			return {
				lease: structuredClone(lease),
				...base ? { base: structuredClone(base) } : {},
				open: lease.expiresAt > now && machine?.builder?.id === lease.id && !machine.spentAt
					&& !machine.revokedAt,
			};
		});
	}
	async spend(lease: Lease, id: string, now: Date) {
		this.assertLease(lease);
		let found = this.#machines.get(id);
		if (!found || found.owner.kind !== "pool" || found.spentAt) return false;
		found.spentAt = new Date(now);
		this.#builderLostWith(id, now);
		return true;
	}
	async earlierRunners(key: string, exceptId: string) {
		let runners: EarlierRunner[] = [];
		for (let machine of this.#machines.values()) {
			if (machine.id === exceptId || machine.lease?.key !== key) continue;
			let fencing = this.#leaseFencing.get(machine.id);
			runners.push({
				id: machine.id,
				spent: !!machine.spentAt,
				...fencing === undefined ? {} : { leaseFencing: fencing },
				tokensEnded: this.#tokensEnded.has(machine.id),
			});
		}
		return runners;
	}
	async markTokensEnded(lease: Lease, id: string) {
		this.assertLease(lease);
		let found = this.#machines.get(id);
		if (
			!found?.spentAt || this.#leaseFencing.get(id) !== lease.fencing || this.#tokensEnded.has(id)
		) return false;
		this.#tokensEnded.add(id);
		return true;
	}
	async markMachineDeleted(lease: Lease, id: string, now: Date, scaler?: Uint8Array) {
		this.assertLease(lease);
		if (scaler && !this.scalerLive(scaler)) return "unauthorized" as const;
		let found = this.#machines.get(id);
		if (!found || found.owner.kind !== "pool") return undefined;
		if (!found.revokedAt && !found.spentAt) return "not-retired" as const;
		found.deletedAt ??= new Date(now);
		return "recorded" as const;
	}
	async plannerRecord(lease: Lease, id: string, record: PlannerRecord, ifTurn: number | undefined) {
		this.assertLease(lease);
		let found = this.#machines.get(id);
		if (!found || found.owner.kind !== "pool" || found.plannerTurn !== ifTurn) return false;
		delete found.plannerTurnId;
		delete found.plannerSaved;
		delete found.plannerJobs;
		delete found.plannerUnsaved;
		let { plannerJobs, plannerUnsaved, ...rest } = record;
		Object.assign(
			found,
			rest,
			plannerJobs && Object.keys(plannerJobs).length ? { plannerJobs: { ...plannerJobs } } : {},
			plannerUnsaved?.length
				? { plannerUnsaved: plannerUnsaved.map(thing => ({ ...thing })) }
				: {},
		);
		return true;
	}
	async snapshotAttachState(
		document: string,
		machineId: string,
	): Promise<SnapshotAttachState | undefined> {
		let chain = this.snapshotChain(document);
		if (!chain) return undefined;
		let state = this.#snapshotState.get(document);
		let current = this.#machines.get(machineId);
		if (current?.owner.kind !== "pool" || current.lease?.document !== document) current = undefined;
		return {
			chain,
			state: structuredClone(state),
			machine: current && {
				id: current.id,
				owner: structuredClone(current.owner),
				...(current.revokedAt ? { revokedAt: new Date(current.revokedAt) } : {}),
				...(current.spentAt ? { spentAt: new Date(current.spentAt) } : {}),
				...(current.lease ? { lease: structuredClone(current.lease) } : {}),
				...(current.snapshotMode ? { snapshotMode: { ...current.snapshotMode } } : {}),
			},
		};
	}
	async editSnapshots<T>(
		lease: Lease,
		document: string,
		machineId: string | undefined,
		change: (view: SnapshotView) => SnapshotChange<T>,
		access?: SnapshotAccess,
	): Promise<T | undefined> {
		this.assertLease(lease);
		let chain = this.snapshotChain(document);
		if (!chain) return undefined;
		let state = this.#snapshotState.get(document);
		let id = machineId ?? state?.machineId;
		let current = id === undefined ? undefined : this.#machines.get(id);
		if (current?.owner.kind !== "pool" || current.lease?.document !== document) current = undefined;
		if (
			access?.credential && (!current || !this.credentialLive(access.credential, current, document))
		) {
			return undefined;
		}
		let prior = state && state.machineId !== id && !state.loss
			? this.#machines.get(state.machineId)
			: undefined;
		let signerRevoked = [
			access?.baseSignerId,
			state?.chain === chain ? state.head?.signerMachineId : undefined,
			state?.chain === chain ? state.rollback?.record.signerMachineId : undefined,
			// The saved point a fork starts from, signed in another document's chain.
			state?.chain === chain ? state.fork?.record.signerMachineId : undefined,
		]
			.some(originId => {
				if (!originId) return false;
				let origin = this.#machines.get(originId);
				return !origin || !!origin.snapshotSignerRevokedAt;
			});
		let repositoryId = this.documentOf(document)?.repositoryId;
		let pin = access?.pinBase;
		let issue = current
			&& [...this.#memoryWriteKeys].find(([found, runner]) =>
				runner === current.id && found.startsWith(`${document}\u0000`)
			)?.[0];
		let image = issue === undefined ? undefined : this.#memoryKeyImages.get(issue);
		let next = change({
			chain,
			state: structuredClone(state),
			machine: current && copy(current),
			priorLeaseActive: !!prior && !prior.spentAt && !prior.revokedAt,
			signerRevoked,
			...(issue === undefined
				? {}
				: {
					memoryKey: {
						version: Number(issue.slice(document.length + 1)),
						snapshotId: this.#memorySnapshotIds.get(issue)!,
						keyId: this.#memoryKeyIds.get(issue)!,
						...(image === undefined ? {} : { image }),
					},
				}),
			...(this.#collections.has(document) ? { collecting: true as const } : {}),
			...(pin && repositoryId !== undefined
				? {
					basePinnable: !this.#collections.has(basesScope(repositoryId))
						&& (this.#currentBase(repositoryId, pin.os, pin.image))?.id === pin.id,
				}
				: {}),
			// This storage's clock is its one process's, as `credentialLive` reads it.
			...(access?.credential
				? {
					credentialEnds: performance.now() + access.credential.expiresAt.getTime() - Date.now(),
				}
				: {}),
		});
		if (next.state) {
			let head = next.state.head;
			if (head && head.generation !== state?.head?.generation) {
				if (head.memory) {
					this.#bindMemoryKey(document, head.memory.keyVersion, head.memory.memory.digest);
				}
				let recorded = this.#generations.get(document) ?? [];
				recorded.push({ ...structuredClone(head), chain: next.state.chain });
				this.#generations.set(document, recorded);
			}
			this.#snapshotState.set(document, structuredClone(next.state));
		}
		if (current && next.mode && current.snapshotMode?.chain !== chain) {
			current.snapshotMode = { chain, kind: next.mode };
		}
		if (current && next.planner) {
			await this.plannerRecord(lease, current.id, next.planner, current.plannerTurn);
		}
		let consume = next.consume;
		if (consume) {
			if (this.#consumedMemory.has(consume.digest)) return consume.consumed(false);
			this.#consumedMemory.set(consume.digest, { document, machineId: consume.machineId });
			// The image's key goes with its consumption.
			let kept = this.#keys.get(document) ?? [];
			let issue = `${document}\u0000${consume.keyVersion}`;
			// Only the version issued to the runner that saved this exact image.
			let boundToImage = this.#memoryWriteKeys.get(issue) === consume.signer
				&& this.#memoryKeyImages.get(issue) === consume.digest;
			let at = boundToImage
				? kept.findIndex(key => key.purpose === "memory" && key.version === consume.keyVersion)
				: -1;
			let [key] = at === -1 ? [] : kept.splice(at, 1);
			if (!key) return consume.consumed(true);
			let snapshotId = this.#memorySnapshotIds.get(`${document}\u0000${consume.keyVersion}`)!;
			return consume.consumed(true, { key: structuredClone(key), snapshotId });
		}
		return next.result;
	}
	/** The issued version is `digest`'s image's from its first recording: no other image is recorded under it. */
	#bindMemoryKey(document: string, version: number, digest: string) {
		let issue = `${document}\u0000${version}`;
		let bound = this.#memoryKeyImages.get(issue) ?? digest;
		if (!this.#memoryWriteKeys.has(issue) || bound !== digest) {
			throw new Error(`memory key version ${version} of document ${document} is another image's`);
		}
		this.#memoryKeyImages.set(issue, digest);
	}
	async startFork(
		lease: Lease,
		document: string,
		source: string,
		generation: number,
		options: { by?: string; sealed?: boolean } = {},
	): Promise<ForkStarted | undefined> {
		this.assertLease(lease);
		let chain = this.snapshotChain(document);
		let target = this.documentOf(document);
		if (!chain || !target) return undefined;
		let from = this.documentOf(source);
		if (!from || source === document || from.repositoryId !== target.repositoryId) return "unknown";
		if (this.#collections.has(document) || this.#collections.has(source)) return "busy";
		if (this.#snapshotState.has(document) || this.#generations.get(document)?.length) {
			return "started";
		}
		let found = (this.#generations.get(source) ?? []).find(recorded =>
			recorded.chain === from.chain && recorded.generation === generation
		);
		if (!found) return "unknown";
		let { chain: _, ...record } = structuredClone(found);
		let kept = this.#snapshotState.get(source);
		let baseContent = kept?.chain === from.chain && kept.baseId === record.baseId
			? kept.baseContent
			: undefined;
		this.#snapshotState.set(document, {
			chain,
			machineId: "",
			baseId: record.baseId,
			...(baseContent ? { baseContent: structuredClone(baseContent) } : {}),
			fork: {
				document: source,
				chain: from.chain,
				record,
				...(options.by === undefined ? {} : { by: options.by }),
			},
			...(options.sealed ? { sealed: true as const } : {}),
		});
		return "forked";
	}
	/** Whether the machine that signed a saved point is gone, or its signing revoked. */
	#signerRevoked(signerMachineId: string) {
		let signer = this.#machines.get(signerMachineId);
		return !signer || !!signer.snapshotSignerRevokedAt;
	}
	async leaseCopier(
		lease: Lease,
		copy: { id: string; destination: string; machineId: string; forMs: number },
	): Promise<"leased" | "busy"> {
		this.assertLease(lease);
		let state = this.#snapshotState.get(copy.destination);
		let machine = this.#machines.get(copy.machineId);
		let copies = [...this.#copies.values()];
		if (
			!state?.fork || state.head || !state.sealed
			|| this.snapshotChain(copy.destination) !== state.chain
			|| copies.some(found =>
				found.machineId === copy.machineId
				|| (found.destination === copy.destination && !found.outcome)
			)
			|| !machine || machine.owner.kind !== "pool" || machine.revokedAt || machine.spentAt
			// Never leased as a runner or a builder: a copier runs nothing else, before or after.
			|| machine.lease
			|| [...this.#builderLeases.values()].some(builder => builder.machineId === machine.id)
			|| this.#signerRevoked(state.fork.record.signerMachineId)
		) return "busy";
		let leasedAt = new Date();
		this.#copies.set(copy.id, {
			id: copy.id,
			destination: copy.destination,
			machineId: copy.machineId,
			leasedAt,
			expiresAt: new Date(leasedAt.getTime() + copy.forMs),
		});
		return "leased";
	}
	async openCopy(machineId: string, tokenHash?: Uint8Array) {
		let machine = this.#machines.get(machineId);
		if (tokenHash && (!this.holds(machineId, tokenHash) || machine?.spentAt)) return undefined;
		let found = [...this.#copies.values()].find(copy =>
			copy.machineId === machineId && !copy.outcome
		);
		let fork = found && this.#snapshotState.get(found.destination)?.fork;
		return found && fork
			? {
				...structuredClone(found),
				fork: structuredClone(fork),
				leftMs: Math.max(0, found.expiresAt.getTime() - Date.now()),
				signerRevoked: this.#signerRevoked(fork.record.signerMachineId),
			}
			: undefined;
	}
	async copiesWaiting() {
		let open = new Set(
			[...this.#copies.values()].filter(copy => !copy.outcome).map(copy => copy.destination),
		);
		return [...this.#snapshotState].flatMap(([destination, state]) =>
			state.fork && !state.head && state.sealed && !open.has(destination)
				&& this.snapshotChain(destination) === state.chain
				&& !this.#signerRevoked(state.fork.record.signerMachineId)
				? [{ destination, fork: structuredClone(state.fork) }]
				: []
		);
	}
	async expiredCopies(now: Date) {
		return [...this.#copies.values()].filter(copy =>
			!copy.outcome && copy.expiresAt.getTime() <= now.getTime()
		).map(copy => structuredClone(copy));
	}
	async endCopy(
		lease: Lease,
		id: string,
		machineId: string,
		outcome: "recorded" | "failed" | "expired",
		head?: SnapshotGeneration,
		tokenHash?: Uint8Array,
	) {
		this.assertLease(lease);
		let copy = this.#copies.get(id);
		if (!copy || copy.outcome || copy.machineId !== machineId) return undefined;
		if (tokenHash && !this.holds(machineId, tokenHash)) return undefined;
		let state = this.#snapshotState.get(copy.destination);
		if (outcome === "recorded") {
			if (!state?.fork || state.head || !head || head.generation !== 1) return undefined;
			// Past its time, or its saved point's signer revoked meanwhile: no copy is recorded.
			if (copy.expiresAt.getTime() <= Date.now()) outcome = "expired";
			else if (this.#signerRevoked(state.fork.record.signerMachineId)) outcome = "failed";
		}
		if (outcome === "recorded" && state?.fork && head) {
			let { fork, ...rest } = state;
			this.#snapshotState.set(copy.destination, {
				...rest,
				head: structuredClone(head),
				forkedFrom: { document: fork.document, generation: fork.record.generation },
			});
			let recorded = this.#generations.get(copy.destination) ?? [];
			recorded.push({ ...structuredClone(head), chain: state.chain });
			this.#generations.set(copy.destination, recorded);
		}
		copy.outcome = outcome;
		let machine = this.#machines.get(machineId);
		if (machine && !machine.spentAt) machine.spentAt = new Date();
		return outcome;
	}
	async forkCopies(destination: string) {
		// Kept in the order they were leased.
		return [...this.#copies.values()].filter(copy => copy.destination === destination).map(
			copy => ({
				...structuredClone(copy),
				erased: !!this.#machines.get(copy.machineId)?.deletedAt,
			}),
		);
	}
	async revokeSnapshotSigner(lease: Lease, id: string, now: Date) {
		this.assertLease(lease);
		let found = this.#machines.get(id);
		if (found?.owner.kind === "pool") found.snapshotSignerRevokedAt ??= new Date(now);
	}
	async snapshotPlacement() {
		let helpers = [...this.#machines.values()].filter(machine =>
			machine.owner.kind === "pool"
			&& machine.helperPublicKey && !machine.revokedAt && !machine.snapshotSignerRevokedAt
			&& !machine.spentAt
		).map(machine => machine.id);
		let documents = [...this.#snapshotState].flatMap(([document, state]) =>
			this.snapshotChain(document) === state.chain
				&& (state.head || state.fork || state.loss && !state.loss.settled)
				? [{ document, chain: state.chain }]
				: []
		);
		return { helpers, documents };
	}
	async snapshotNoticeDocuments() {
		return [...this.#snapshotState].filter(([document, state]) =>
			state.notices?.length && this.snapshotChain(document)
		)
			.map(([document]) => document);
	}
	forgetSnapshotState(document: string) {
		this.#snapshotState.delete(document);
		this.#generations.delete(document);
		this.#keys.delete(document);
	}
	async beginDocumentCollection(
		lease: Lease,
		repositoryId: string,
		document: string,
	): Promise<DocumentCollection | "busy"> {
		this.assertLease(lease);
		let found = this.documentOf(document);
		// Another repository's document by this id isn't this prefix's to judge.
		if (found && found.repositoryId !== repositoryId) return "busy";
		let leased = [...this.#machines.values()].some(machine =>
			machine.owner.kind === "pool" && machine.lease?.document === document && !machine.spentAt
			&& !machine.revokedAt
		);
		let state = this.#snapshotState.get(document);
		if (leased || this.#collections.has(document) || (state?.loss && !state.loss.settled)) {
			return "busy";
		}
		let chain = found?.chain;
		let generations: KeptGeneration[] = chain
			? (this.#generations.get(document) ?? []).filter(recorded => recorded.chain === chain)
				.map(({ chain, generation, snapshotId, manifestSha256 }) => ({
					chain,
					generation,
					snapshotId,
					manifestSha256,
				}))
			: [];
		// What another document's fork waits to copy from this one, whatever this one holds now: a
		// fork its document's current chain still waits on, until it records its first generation.
		for (let [forking, state] of this.#snapshotState) {
			if (state.fork?.document !== document || this.documentOf(forking)?.chain !== state.chain) {
				continue;
			}
			let { chain, record } = state.fork;
			generations.push({
				chain,
				generation: record.generation,
				snapshotId: record.snapshotId,
				manifestSha256: record.manifestSha256,
			});
		}
		let epoch = ++this.#collectionEpochs;
		this.#collections.set(document, {
			epoch,
			scope: { kind: "document", repositoryId, document },
		});
		let memory = chain && state?.chain === chain ? state.head?.memory : undefined;
		return {
			epoch,
			...(chain ? { chain } : {}),
			generations,
			...(memory ? { memoryKeyVersion: memory.keyVersion } : {}),
		};
	}
	async beginBasesCollection(
		lease: Lease,
		repositoryId: string,
	): Promise<BasesCollection | "busy"> {
		this.assertLease(lease);
		let recorded = new Set([...this.#bases.values()].map(base => base.builderLease));
		let building = [...this.#builderLeases.values()].some(builder => {
			let machine = this.#machines.get(builder.machineId);
			return builder.repositoryId === repositoryId && machine?.builder?.id === builder.id
				&& !machine.spentAt && !machine.revokedAt && !recorded.has(builder.id);
		});
		let scope = basesScope(repositoryId);
		if (building || this.#collections.has(scope)) return "busy";
		let kept = new Set<string>();
		for (let base of this.#bases.values()) {
			if (base.repositoryId !== repositoryId) continue;
			let current = this.#currentBase(repositoryId, base.os, base.image);
			if (current) kept.add(current.id);
		}
		for (let [document, state] of this.#snapshotState) {
			if (this.documentOf(document)?.repositoryId === repositoryId) kept.add(state.baseId);
		}
		for (let [document, recordedGenerations] of this.#generations) {
			let found = this.documentOf(document);
			if (found?.repositoryId !== repositoryId) continue;
			for (let generation of recordedGenerations) {
				if (generation.chain === found.chain) kept.add(generation.baseId);
			}
		}
		let epoch = ++this.#collectionEpochs;
		this.#collections.set(scope, { epoch, scope: { kind: "bases", repositoryId } });
		return { epoch, bases: [...kept] };
	}
	async planCollection(lease: Lease, epoch: number, plan: CollectionItem[]) {
		this.assertLease(lease);
		let found = [...this.#collections.values()].find(collection => collection.epoch === epoch);
		if (!found || found.plan) return false;
		found.plan = plan.map(item => ({ ...item }));
		return true;
	}
	async endCollection(lease: Lease, epoch: number) {
		this.assertLease(lease);
		for (let [scope, collection] of this.#collections) {
			if (collection.epoch === epoch) this.#collections.delete(scope);
		}
	}
	async unfinishedCollections(): Promise<UnfinishedCollection[]> {
		return [...this.#collections.values()].sort((a, b) => a.epoch - b.epoch).map(collection =>
			structuredClone({
				epoch: collection.epoch,
				scope: collection.scope,
				...(collection.plan ? { plan: collection.plan } : {}),
			})
		);
	}
	async recordSnapshotUsage(lease: Lease, epoch: number, usage: SnapshotUsage) {
		this.assertLease(lease);
		let found = this.#usage.get(usage.document);
		if (found && found.epoch >= epoch) return;
		this.#usage.set(usage.document, { ...usage, epoch, measuredAt: new Date() });
	}
	async snapshotGenerations(document: string) {
		let chain = this.documentOf(document)?.chain;
		if (chain === undefined) return undefined;
		let generations = (this.#generations.get(document) ?? [])
			.filter(recorded => recorded.chain === chain)
			.map(({ chain: _, ...recorded }) => structuredClone(recorded));
		return { chain, generations };
	}
	async snapshotKey(document: string, purpose: SnapshotKeyPurpose) {
		let found = (this.#keys.get(document) ?? []).filter(key => key.purpose === purpose)
			.sort((a, b) => b.version - a.version)[0];
		return found && structuredClone(found);
	}
	async addSnapshotKey(lease: Lease, key: StoredSnapshotKey) {
		this.assertLease(lease);
		if (!this.documentOf(key.document)) return undefined;
		let kept = this.#keys.get(key.document) ?? [];
		if (!kept.some(found => found.purpose === key.purpose && found.version === key.version)) {
			kept.push(structuredClone(key));
		}
		this.#keys.set(key.document, kept);
		return this.snapshotKey(key.document, key.purpose);
	}
	async nextMemoryKeyVersion(document: string) {
		let issued = [...this.#memoryWriteKeys.keys()]
			.filter(key => key.startsWith(`${document}\u0000`))
			.map(key => Number(key.slice(document.length + 1)));
		let kept = (this.#keys.get(document) ?? []).filter(key => key.purpose === "memory")
			.map(key => key.version);
		return Math.max(0, ...issued, ...kept) + 1;
	}
	async issueMemoryWriteKey(
		lease: Lease,
		key: StoredSnapshotKey,
		machineId: string,
		{ snapshotId, keyId }: { snapshotId: string; keyId: string },
	) {
		this.assertLease(lease);
		if (!this.documentOf(key.document)) return "gone" as const;
		let issue = `${key.document}\u0000${key.version}`;
		let kept = this.#keys.get(key.document) ?? [];
		let hasOne = [...this.#memoryWriteKeys].some(([found, runner]) =>
			runner === machineId && found.startsWith(`${key.document}\u0000`)
		);
		if (
			hasOne || this.#memoryWriteKeys.has(issue)
			|| [...this.#memorySnapshotIds.values()].includes(snapshotId)
			|| kept.some(found => found.purpose === "memory" && found.version === key.version)
		) return "taken" as const;
		this.#memoryWriteKeys.set(issue, machineId);
		this.#memorySnapshotIds.set(issue, snapshotId);
		this.#memoryKeyIds.set(issue, keyId);
		kept.push(structuredClone({ ...key, purpose: "memory" as const }));
		this.#keys.set(key.document, kept);
		return "issued" as const;
	}
	async memoryWriteKeyOf(document: string, machineId: string) {
		for (let [issue, runner] of this.#memoryWriteKeys) {
			if (runner !== machineId || !issue.startsWith(`${document}\u0000`)) continue;
			let version = Number(issue.slice(document.length + 1));
			let key = (this.#keys.get(document) ?? []).find(found =>
				found.purpose === "memory" && found.version === version
			);
			return {
				version,
				snapshotId: this.#memorySnapshotIds.get(issue)!,
				...(key ? { key: structuredClone(key) } : {}),
			};
		}
		return undefined;
	}
	async memoryImages(document: string): Promise<MemoryImage[]> {
		let kept = this.#keys.get(document) ?? [];
		return [...this.#memorySnapshotIds]
			.filter(([issue]) => issue.startsWith(`${document}\u0000`))
			.map(([issue, snapshotId]) => {
				let keyVersion = Number(issue.slice(document.length + 1));
				let image = this.#memoryKeyImages.get(issue) ?? null;
				return {
					snapshotId,
					keyVersion,
					image,
					erased: !kept.some(key => key.purpose === "memory" && key.version === keyVersion),
					consumed: image !== null && this.#consumedMemory.has(image),
				};
			})
			.sort((a, b) => a.keyVersion - b.keyVersion);
	}
	async eraseUnresumableMemoryKeys(lease: Lease) {
		this.assertLease(lease);
		let erased = 0;
		for (let [document, kept] of this.#keys) {
			// Only the current chain's head, while some runner could resume its image (as `memoryResume` decides):
			// a reset leaves the old chain's image for no wake, and one that doesn't reseed, was saved without a
			// known CPU, or whose signer was revoked never resumes.
			let state = this.#snapshotState.get(document);
			let current = state?.chain === this.documentOf(document)?.chain ? state?.head : undefined;
			let memory = current?.memory;
			let head = memory?.reseeds && memory.compatibility.cpuFeatures !== null
					&& this.signerStands(current!.signerMachineId)
				? memory.keyVersion
				: undefined;
			let keep = kept.filter(key => {
				if (key.purpose !== "memory" || key.version === head) return true;
				let runner = this.#memoryWriteKeys.get(`${document}\u0000${key.version}`);
				let machine = runner === undefined ? undefined : this.#machines.get(runner);
				return !!machine && !machine.spentAt && !machine.revokedAt;
			});
			erased += kept.length - keep.length;
			this.#keys.set(document, keep);
		}
		return erased;
	}
	async snapshotDeployment(): Promise<SnapshotDeployment> {
		if (this.#deployment !== undefined) return { id: this.#deployment };
		return { baseKeys: this.#baseKeys.size > 0 };
	}
	async mintSnapshotDeployment(lease: Lease, id: string) {
		this.assertLease(lease);
		// Read and written with no wait between, as two servers' mints are one at a time.
		if (this.#deployment !== undefined) return this.#deployment;
		if (this.#baseKeys.size > 0) return undefined;
		this.#deployment = id;
		return id;
	}
	async snapshotBaseKey(repositoryId: string) {
		let found =
			[...this.#baseKeys.get(repositoryId) ?? []].sort((a, b) => b.version - a.version)[0];
		return found && structuredClone(found);
	}
	async addSnapshotBaseKey(lease: Lease, key: StoredSnapshotBaseKey) {
		this.assertLease(lease);
		let kept = this.#baseKeys.get(key.repositoryId) ?? [];
		if (!kept.some(found => found.version === key.version)) kept.push(structuredClone(key));
		this.#baseKeys.set(key.repositoryId, kept);
		return (await this.snapshotBaseKey(key.repositoryId))!;
	}
	async snapshotBaseKeysToRewrap(wrapperId: string, limit: number) {
		return [...this.#baseKeys.values()].flat().filter(key => key.wrapperId !== wrapperId)
			.slice(0, limit).map(key => structuredClone(key));
	}
	async rewrapSnapshotBaseKey(
		lease: Lease,
		key: StoredSnapshotBaseKey,
		next: { wrapperId: string; wrapped: Uint8Array },
	) {
		this.assertLease(lease);
		let found = this.#baseKeys.get(key.repositoryId)?.find(kept =>
			kept.version === key.version && kept.wrapperId === key.wrapperId
			&& Buffer.from(kept.wrapped).equals(Buffer.from(key.wrapped))
		);
		if (!found) return false;
		found.wrapperId = next.wrapperId;
		found.wrapped = new Uint8Array(next.wrapped);
		return true;
	}
	async snapshotKeysToRewrap(wrapperId: string, limit: number) {
		return [...this.#keys.values()].flat().filter(key => key.wrapperId !== wrapperId)
			.slice(0, limit).map(key => structuredClone(key));
	}
	async rewrapSnapshotKey(
		lease: Lease,
		key: StoredSnapshotKey,
		next: { wrapperId: string; wrapped: Uint8Array },
	) {
		this.assertLease(lease);
		let found = this.#keys.get(key.document)?.find(kept =>
			kept.purpose === key.purpose && kept.version === key.version
			&& kept.wrapperId === key.wrapperId
			&& Buffer.from(kept.wrapped).equals(Buffer.from(key.wrapped))
		);
		if (!found) return false;
		found.wrapperId = next.wrapperId;
		found.wrapped = new Uint8Array(next.wrapped);
		return true;
	}
	async snapshotUsage(): Promise<SnapshotUsage[]> {
		return [...this.#usage.values()]
			.filter(usage => this.documentOf(usage.document))
			.sort((a, b) => b.bytes - a.bytes || a.document.localeCompare(b.document))
			.map(({ epoch: _, ...usage }) => usage);
	}
	async reportCapabilities(id: string, capabilities?: string[], tokenHash?: Uint8Array) {
		let found = this.#machines.get(id);
		if (!found || !this.holds(id, tokenHash)) return;
		if (capabilities) found.capabilities = [...capabilities];
		else delete found.capabilities;
	}
	async pool() {
		return [...this.#machines.values()]
			.filter(value => value.owner.kind === "pool" && !value.revokedAt)
			.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
			.map(copy);
	}
	async revoke(
		lease: Lease,
		id: string,
		userId: string,
		now: Date,
		token?: { hash: Uint8Array; pendingAfter: Date },
	) {
		this.assertLease(lease);
		let found = this.#machines.get(id);
		if (!found || machineUser(found) !== userId || found.revokedAt || !asks(found, token)) {
			return false;
		}
		return this.#revoke(found, now);
	}
	async revokePool(
		lease: Lease,
		id: string,
		now: Date,
		token?: { hash: Uint8Array; pendingAfter: Date },
	) {
		this.assertLease(lease);
		let found = this.#machines.get(id);
		if (!found || found.owner.kind !== "pool" || found.revokedAt || !asks(found, token)) {
			return false;
		}
		return this.#revoke(found, now);
	}
	async poolWork(id: string) {
		let found = this.#machines.get(id);
		if (!found || found.owner.kind !== "pool" || found.revokedAt) return undefined;
		return poolWorkOf(this.#poolWorkRows(found));
	}
	async revokePoolIfWork(
		lease: Lease,
		id: string,
		now: Date,
		expectWorkHash: string,
		signer: boolean,
	): Promise<PoolWorkRevoke> {
		this.assertLease(lease);
		let found = this.#machines.get(id);
		if (!found || found.owner.kind !== "pool" || found.revokedAt) {
			return { revoked: false, reason: "not-found" };
		}
		let work = poolWorkOf(this.#poolWorkRows(found));
		if (work.workHash !== expectWorkHash) {
			return { revoked: false, reason: "work-changed", ...work };
		}
		if (signer) found.snapshotSignerRevokedAt ??= new Date(now);
		this.#revoke(found, now);
		return { revoked: true, ...work };
	}
	#poolWorkRows(found: StoredMachine): PoolWorkRow[] {
		let lease = found.lease
			? [{ id: `lease:${found.lease.document}@${inventoryTime(found.lease.at)}`, active: true }]
			: [];
		return [...this.workOn(found.id), ...lease];
	}
	#revoke(found: StoredMachine, now: Date) {
		delete found.credentials;
		found.revokedAt = new Date(now);
		this.#builderLostWith(found.id, now);
		this.revoked();
		return true;
	}
}
