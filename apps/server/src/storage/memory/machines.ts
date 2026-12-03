import { POOL_CHOICE } from "@chopin/protocol/connector";
import type { ResourceLimits, ResourcesReport } from "@chopin/protocol/connector";
import { conflict, missing } from "../errors";

import { machineUser } from "../model";
import type {
	CreateMachine,
	Lease,
	MachineChoice,
	MachineFavorite,
	MachineRepository,
	MachineVmProblem,
	StoredMachine,
} from "../model";
import type { MachineStore } from "../port";

function copy(value: StoredMachine): StoredMachine {
	return structuredClone(value);
}

function hex(value: Uint8Array): string {
	return Buffer.from(value).toString("hex");
}

export class MemoryMachineStore implements MachineStore {
	/** Each Azure VM that paired by its attestation, with its machine, or was fenced. */
	#attestations = new Map<string, { machineId?: string }>();
	#machines = new Map<string, StoredMachine>();
	#tokens = new Map<string, string>();
	/** Keyed by document and person. */
	#choices = new Map<string, MachineChoice>();
	/** Each person's favorite machine, by person. */
	#favorites = new Map<string, string>();
	constructor(
		private userExists: (id: string) => boolean,
		private channelExists: (id: string) => boolean,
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
		let stored = copy(input);
		if (!stored.shared) delete stored.shared;
		this.#machines.set(input.id, stored);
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
	async shared() {
		return [...this.#machines.values()]
			.filter(value => value.shared && !value.revokedAt)
			.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
			.map(copy);
	}
	async seen(id: string, now: Date) {
		let found = this.#machines.get(id);
		if (found && !found.revokedAt) found.lastSeenAt = new Date(now);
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
	async rename(id: string, userId: string, label: string) {
		let found = this.#machines.get(id);
		if (!found || machineUser(found) !== userId || found.revokedAt) return false;
		found.label = label;
		return true;
	}
	async vmProblem(id: string, problem?: MachineVmProblem) {
		let found = this.#machines.get(id);
		if (!found || found.revokedAt) return;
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
	async reportResources(id: string, report?: ResourcesReport) {
		let found = this.#machines.get(id);
		if (!found || found.revokedAt) return;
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
	async reportCapabilities(id: string, capabilities?: string[]) {
		let found = this.#machines.get(id);
		if (!found || found.revokedAt) return;
		if (capabilities) found.capabilities = [...capabilities];
		else delete found.capabilities;
	}
	async share(id: string, userId: string, shared: boolean) {
		let found = this.#machines.get(id);
		if (!found || machineUser(found) !== userId || found.revokedAt) return false;
		if (shared) found.shared = true;
		else {
			delete found.shared;
			this.#unfavor(id, userId);
		}
		return true;
	}
	async pool() {
		return [...this.#machines.values()]
			.filter(value => value.owner.kind === "pool" && !value.revokedAt)
			.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
			.map(copy);
	}
	async revoke(lease: Lease, id: string, userId: string, now: Date) {
		this.assertLease(lease);
		let found = this.#machines.get(id);
		if (!found || machineUser(found) !== userId || found.revokedAt) return false;
		return this.#revoke(found, now);
	}
	async revokePool(lease: Lease, id: string, now: Date) {
		this.assertLease(lease);
		let found = this.#machines.get(id);
		if (!found || found.owner.kind !== "pool" || found.revokedAt) return false;
		return this.#revoke(found, now);
	}
	#revoke(found: StoredMachine, now: Date) {
		let id = found.id;
		delete found.credentials;
		found.revokedAt = new Date(now);
		for (let [key, choice] of this.#choices) if (choice.machineId === id) this.#choices.delete(key);
		this.#unfavor(id);
		this.revoked();
		return true;
	}
	/** Forget everyone's favorite of a machine, except `keep`'s: its owner's own stays. */
	#unfavor(machineId: string, keep?: string) {
		for (let [userId, favorite] of this.#favorites) {
			if (favorite === machineId && userId !== keep) this.#favorites.delete(userId);
		}
	}
	async serve(id: string, repository: MachineRepository) {
		let found = this.#machines.get(id);
		if (!found || found.revokedAt) return;
		if (found.repositories.some(value => value.repositoryId === repository.repositoryId)) return;
		found.repositories.push(structuredClone(repository));
	}
	/** A deleted document takes its choices with it, as the database's cascade does. */
	deleteChannel(channelId: string) {
		for (let [key, choice] of this.#choices) {
			if (choice.channelId === channelId) this.#choices.delete(key);
		}
	}
	async choices() {
		return [...this.#choices.values()].filter(value => this.channelExists(value.channelId))
			.map(value => ({ ...value }));
	}
	async choose(choice: Omit<MachineChoice, "machineId"> & { machineId?: string }) {
		let key = `${choice.channelId}\n${choice.userId}`;
		if (!choice.machineId) {
			this.#choices.delete(key);
			return;
		}
		let found = this.#machines.get(choice.machineId);
		if (
			choice.machineId !== POOL_CHOICE
			&& (!found || found.revokedAt || machineUser(found) !== choice.userId && !found.shared)
		) {
			throw missing(`machine ${choice.machineId} is not the person's`);
		}
		if (!this.channelExists(choice.channelId)) {
			throw missing(`channel ${choice.channelId} is missing`);
		}
		this.#choices.set(key, {
			channelId: choice.channelId,
			userId: choice.userId,
			machineId: choice.machineId,
		});
	}
	async favorites() {
		return [...this.#favorites].map(([userId, machineId]) => ({ userId, machineId }));
	}
	async favor(favorite: Omit<MachineFavorite, "machineId"> & { machineId?: string }) {
		if (!favorite.machineId) {
			this.#favorites.delete(favorite.userId);
			return;
		}
		let found = this.#machines.get(favorite.machineId);
		if (
			favorite.machineId !== POOL_CHOICE
			&& (!found || found.revokedAt || machineUser(found) !== favorite.userId && !found.shared)
		) {
			throw missing(`machine ${favorite.machineId} is not the person's`);
		}
		this.#favorites.set(favorite.userId, favorite.machineId);
	}
}
