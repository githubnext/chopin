import type { AllowedTeamRecord, Lease } from "../model";
import type { AllowedTeamStore } from "../port";

function copy(value: AllowedTeamRecord): AllowedTeamRecord {
	return { ...value, boundAt: new Date(value.boundAt) };
}

export class MemoryAllowedTeamStore implements AllowedTeamStore {
	#teams = new Map<string, AllowedTeamRecord>();
	constructor(private deps: { assertLease: (lease: Lease) => void }) {}
	async list() {
		return [...this.#teams.values()].map(copy);
	}
	async bind(lease: Lease, team: AllowedTeamRecord) {
		this.deps.assertLease(lease);
		if (!this.#teams.has(team.entry)) this.#teams.set(team.entry, copy(team));
		return copy(this.#teams.get(team.entry)!);
	}
	async forget(lease: Lease, entry: string) {
		this.deps.assertLease(lease);
		this.#teams.delete(entry);
	}
}
