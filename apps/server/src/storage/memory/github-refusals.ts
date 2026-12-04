import type { GitHubRefusalStore } from "../port";

export class MemoryGitHubRefusalStore implements GitHubRefusalStore {
	#people = new Map<string, { refusedAt?: Date; signedInAt?: Date }>();
	constructor(private deps: { userExists: (id: string) => boolean }) {}
	async refuse(userId: string, at: Date, signedInAt: Date) {
		if (!this.deps.userExists(userId)) return false;
		let person = this.#people.get(userId) ?? {};
		if (person.signedInAt && person.signedInAt > signedInAt) return false;
		this.#people.set(userId, { ...person, refusedAt: new Date(at) });
		return true;
	}
	async refusedAt(userId: string) {
		let at = this.#people.get(userId)?.refusedAt;
		return at && new Date(at);
	}
	async signedIn(userId: string, at: Date) {
		if (!this.deps.userExists(userId)) return;
		let before = this.#people.get(userId)?.signedInAt;
		this.#people.set(userId, { signedInAt: new Date(before && before > at ? before : at) });
	}
}
