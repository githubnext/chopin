import type { CopilotAnswerRecord, Lease } from "../model";
import type { CopilotAnswerStore } from "../port";

function copy(value: CopilotAnswerRecord): CopilotAnswerRecord {
	return {
		...structuredClone(value),
		answeredAt: new Date(value.answeredAt),
		expiresAt: new Date(value.expiresAt),
	};
}

export class MemoryCopilotAnswerStore implements CopilotAnswerStore {
	#answers = new Map<string, CopilotAnswerRecord>();
	constructor(private deps: { assertLease: (lease: Lease) => void }) {}
	async put(lease: Lease, answer: CopilotAnswerRecord, lasts?: number) {
		this.deps.assertLease(lease);
		let kept = copy(answer);
		if (lasts !== undefined) {
			kept.expiresAt = new Date(Math.min(Date.now() + lasts, answer.expiresAt.getTime()));
		}
		this.#answers.set(answer.key, kept);
	}
	async get(key: string) {
		let found = this.#answers.get(key);
		return found && copy(found);
	}
	async lasting(key: string, at = new Date()) {
		let found = this.#answers.get(key);
		let left = found ? found.expiresAt.getTime() - at.getTime() : 0;
		return found && left > 0 ? { answer: copy(found), left } : undefined;
	}
	async delete(lease: Lease, key: string) {
		this.deps.assertLease(lease);
		this.#answers.delete(key);
	}
	async deleteExpired(before: Date) {
		let removed = 0;
		for (let [key, value] of this.#answers) {
			if (value.expiresAt >= before) continue;
			this.#answers.delete(key);
			removed++;
		}
		return removed;
	}
}
