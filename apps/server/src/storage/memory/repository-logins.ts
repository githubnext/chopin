import { conflict, missing } from "../errors";

import type { Lease, StoredRepositoryLogin } from "../model";
import type { RepositoryLoginStore } from "../port";

function copy(value: StoredRepositoryLogin): StoredRepositoryLogin {
	return {
		...value,
		slot: { ...value.slot },
		ciphertext: new Uint8Array(value.ciphertext),
		expiresAt: new Date(value.expiresAt),
		createdAt: new Date(value.createdAt),
	};
}

export class MemoryRepositoryLoginStore implements RepositoryLoginStore {
	#records = new Map<string, StoredRepositoryLogin>();
	constructor(
		private deps: {
			machineExists: (id: string) => boolean;
			assertLease: (lease: Lease) => void;
			/** Throws where a value about to be written is sealed under a fenced form. */
			admit?: (bytes: Uint8Array, kept: readonly Uint8Array[]) => void;
		},
	) {}
	#slot(key: string) {
		return [...this.#records.values()].find(value => value.key === key);
	}
	async claim(lease: Lease, record: StoredRepositoryLogin) {
		this.deps.assertLease(lease);
		if (!this.deps.machineExists(record.machineId)) {
			throw missing(`machine ${record.machineId} does not exist`);
		}
		let kept = this.#slot(record.key);
		if (kept) return copy(kept);
		if (this.#records.has(record.role)) throw conflict(`role ${record.role} is another slot's`);
		this.deps.admit?.(record.ciphertext, []);
		this.#records.set(record.role, copy(record));
		return copy(record);
	}
	async get(role: string) {
		let found = this.#records.get(role);
		return found && copy(found);
	}
	async bySlot(key: string) {
		let found = this.#slot(key);
		return found && copy(found);
	}
	async put(lease: Lease, record: StoredRepositoryLogin, revision: number) {
		this.deps.assertLease(lease);
		let kept = this.#records.get(record.role);
		if (!kept || kept.revision !== revision) return false;
		let other = this.#slot(record.key);
		if (other && other.role !== record.role) throw conflict(`slot ${record.key} has another login`);
		this.deps.admit?.(record.ciphertext, [kept.ciphertext]);
		this.#records.set(record.role, copy(record));
		return true;
	}
	async delete(lease: Lease, role: string, revision: number) {
		this.deps.assertLease(lease);
		let kept = this.#records.get(role);
		if (!kept || kept.revision !== revision) return false;
		return this.#records.delete(role);
	}
	/**
	 * Writes `bytes` in place of role `role`'s sealed login only while it is exactly `old`, changing
	 * nothing else of it (`CredentialFormStore.move`). True where it wrote it.
	 */
	move(role: string, old: Uint8Array, bytes: Uint8Array): boolean {
		let kept = this.#records.get(role);
		if (!kept || !Buffer.from(kept.ciphertext).equals(old)) return false;
		this.#records.set(role, { ...kept, ciphertext: new Uint8Array(bytes) });
		return true;
	}
	async list() {
		return [...this.#records.values()]
			.sort((a, b) => a.role < b.role ? -1 : a.role > b.role ? 1 : 0)
			.map(copy);
	}
}
