import type { GitHubRefusalStore } from "../port";

export class MemoryGitHubRefusalStore implements GitHubRefusalStore {
	#refused = new Map<string, Date>();
	constructor(private deps: { userExists: (id: string) => boolean }) {}
	async refuse(userId: string, at: Date) {
		if (this.deps.userExists(userId)) this.#refused.set(userId, new Date(at));
	}
	async refusedAt(userId: string) {
		let at = this.#refused.get(userId);
		return at && new Date(at);
	}
	async clear(userId: string) {
		this.#refused.delete(userId);
	}
}
