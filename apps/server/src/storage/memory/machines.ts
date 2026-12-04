import type { ResourceLimits, ResourcesReport } from "@chopin/protocol/connector";
import { conflict, missing } from "../errors";

import { machineUser } from "../model";
import type {
	CreateMachine,
	Lease,
	MachineCredentials,
	MachineRepository,
	MachineTokens,
	MachineVmProblem,
	PendingMachineToken,
	StoredMachine,
} from "../model";
import type { MachineStore } from "../port";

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

export class MemoryMachineStore implements MachineStore {
	/** Each Azure VM that paired by its attestation, with its machine, or was fenced. */
	#attestations = new Map<string, { machineId?: string }>();
	#machines = new Map<string, StoredMachine>();
	#tokens = new Map<string, string>();
	constructor(
		private userExists: (id: string) => boolean,
		/** Throws unless `lease` is held now, as a revocation must be written under it. */
		private assertLease: (lease: Lease) => void,
		/** Told once a machine is revoked, before its caller hears so. */
		private revoked: () => void,
	) {}
	async create(input: CreateMachine) {
		let userId = machineUser(input);
		if (userId !== undefined && !this.userExists(userId)) {
			throw missing(`user ${userId} does not exist`);
		}
		if (this.#machines.has(input.id) || this.#tokens.has(hex(input.tokenHash))) {
			throw conflict(`machine ${input.id} already exists`);
		}
		if (input.resourceId !== undefined && this.#attestations.has(input.resourceId)) {
			throw conflict(`${input.resourceId} paired or was fenced already`);
		}
		this.#machines.set(input.id, copy(input));
		this.#tokens.set(hex(input.tokenHash), input.id);
		if (input.resourceId !== undefined) {
			this.#attestations.set(input.resourceId, { machineId: input.id });
		}
	}
	async fenceResource(resourceId: string, _now: Date) {
		let found = this.#attestations.get(resourceId);
		if (!found) this.#attestations.set(resourceId, {});
		let paired = found?.machineId === undefined ? undefined : this.#machines.get(found.machineId);
		return paired && !paired.revokedAt ? { machineId: paired.id } : {};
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
	async seen(id: string, now: Date, tokenHash?: Uint8Array) {
		if (this.holds(id, tokenHash)) this.#machines.get(id)!.lastSeenAt = new Date(now);
	}
	async rotate(
		id: string,
		expectedRevision: number,
		credentials: StoredMachine["credentials"] & {},
	) {
		if (credentials.revision !== expectedRevision + 1) {
			throw conflict("invalid credential revision");
		}
		let found = this.#machines.get(id);
		if (!found || found.revokedAt || found.credentials?.revision !== expectedRevision) return false;
		found.credentials = structuredClone(credentials);
		return true;
	}
	async reauthorize(id: string, expectedRevision: number, now: Date) {
		let found = this.#machines.get(id);
		if (!found || found.revokedAt || found.credentials?.revision !== expectedRevision) return false;
		delete found.credentials;
		found.reauthorizeAt = new Date(now);
		return true;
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
		expected: MachineTokens & { pendingHash: Uint8Array; issuedAfter: Date; revision?: number },
		credentials?: MachineCredentials,
	) {
		if (
			(credentials === undefined) !== (expected.revision === undefined)
			|| credentials && credentials.revision !== expected.revision! + 1
		) throw conflict("invalid credential revision");
		let found = this.#machines.get(id);
		if (
			!found || found.revokedAt || !found.pendingToken || !holds(found, expected)
			|| found.pendingToken.issuedAt <= expected.issuedAfter
			|| found.credentials?.revision !== expected.revision
		) return false;
		this.#tokens.delete(hex(found.tokenHash));
		found.tokenHash = new Uint8Array(found.pendingToken.hash);
		found.tokenIssuedAt = new Date(found.pendingToken.issuedAt);
		delete found.pendingToken;
		if (credentials) found.credentials = structuredClone(credentials);
		return true;
	}
	async rename(id: string, userId: string, label: string) {
		let found = this.#machines.get(id);
		if (!found || machineUser(found) !== userId || found.revokedAt) return false;
		found.label = label;
		return true;
	}
	async vmProblem(id: string, problem?: MachineVmProblem, tokenHash?: Uint8Array) {
		let found = this.#machines.get(id);
		if (!found || !this.holds(id, tokenHash)) return;
		if (problem) found.vmProblem = { ...problem };
		else delete found.vmProblem;
	}
	async limitResources(id: string, userId: string, limits: ResourceLimits) {
		let found = this.#machines.get(id);
		if (!found || machineUser(found) !== userId || found.revokedAt) return false;
		if (!Object.keys(limits).length) delete found.resourceLimits;
		else found.resourceLimits = structuredClone(limits);
		return true;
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
			!found || found.revokedAt || found.owner.kind !== "pool" || found.lease || found.spentAt
			|| found.drainingAt
		) return false;
		for (let other of this.#machines.values()) {
			// A revoked one is no live runner: nothing it ran there may run on.
			if (other.lease?.key === runner.key && !other.spentAt && !other.revokedAt) return false;
		}
		found.lease = { ...runner, at: new Date(now) };
		return true;
	}
	async spend(id: string, now: Date) {
		let found = this.#machines.get(id);
		if (!found || found.owner.kind !== "pool" || found.spentAt) return false;
		found.spentAt = new Date(now);
		return true;
	}
	async plannerTurn(id: string, turn: number, saved: boolean | undefined, turnId?: string) {
		let found = this.#machines.get(id);
		if (!found || found.owner.kind !== "pool") return;
		found.plannerTurn = turn;
		if (saved === undefined) delete found.plannerSaved;
		else found.plannerSaved = saved;
		if (turnId === undefined) delete found.plannerTurnId;
		else found.plannerTurnId = turnId;
	}
	async plannerSaved(id: string, turn: number, saved: boolean) {
		let found = this.#machines.get(id);
		if (!found || found.owner.kind !== "pool" || found.plannerTurn !== turn) return false;
		found.plannerSaved = saved;
		return true;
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
	#revoke(found: StoredMachine, now: Date) {
		delete found.credentials;
		found.revokedAt = new Date(now);
		this.revoked();
		return true;
	}
	async serve(id: string, repository: MachineRepository, tokenHash?: Uint8Array) {
		let found = this.#machines.get(id);
		if (!found || !this.holds(id, tokenHash)) return;
		if (found.repositories.some(value => value.repositoryId === repository.repositoryId)) return;
		found.repositories.push(structuredClone(repository));
	}
}
