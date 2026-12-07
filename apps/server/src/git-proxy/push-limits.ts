/**
 * Per-launch push rate and branch-creation caps for the git proxy (`docs/hosted-endpoints-design.md`):
 * - 30 pushes per minute per launch (sliding 60-second window);
 * - 50 branches created per launch.
 */

export const MAX_PUSHES_PER_MINUTE = 30;
export const PUSH_WINDOW_MS = 60_000;
export const MAX_BRANCHES_PER_LAUNCH = 50;
const MAX_TRACKED_LAUNCHES = 4096;

export type BranchReservation = {
	/** Charges the reserved branch creation permanently (confirmed creation or unknown outcome). */
	commit(): void;
	/** Releases the reservation after a confirmed refusal or pre-forward abort. */
	release(): void;
};

export class PushLimits {
	#pushes = new Map<string, number[]>();
	#created = new Map<string, number>();
	#reserved = new Map<string, number>();
	#maxPushesPerMinute: number;
	#windowMs: number;
	#maxBranchesPerLaunch: number;
	#now: () => number;

	constructor(options: {
		maxPushesPerMinute?: number;
		windowMs?: number;
		maxBranchesPerLaunch?: number;
		now?: () => number;
	} = {}) {
		this.#maxPushesPerMinute = options.maxPushesPerMinute ?? MAX_PUSHES_PER_MINUTE;
		this.#windowMs = options.windowMs ?? PUSH_WINDOW_MS;
		this.#maxBranchesPerLaunch = options.maxBranchesPerLaunch ?? MAX_BRANCHES_PER_LAUNCH;
		this.#now = options.now ?? Date.now;
	}

	/** Admits one push for `launchKey`, or returns how many seconds until a slot opens. */
	allowPush(launchKey: string): { ok: true } | { ok: false; retryAfterSeconds: number } {
		let now = this.#now();
		let cutoff = now - this.#windowMs;
		let times = (this.#pushes.get(launchKey) ?? []).filter(t => t > cutoff);
		if (times.length >= this.#maxPushesPerMinute) {
			let oldest = times[0]!;
			let waitMs = Math.max(1_000, oldest + this.#windowMs - now);
			this.#pushes.set(launchKey, times);
			return { ok: false, retryAfterSeconds: Math.ceil(waitMs / 1_000) };
		}
		times.push(now);
		this.#pushes.delete(launchKey);
		this.#pushes.set(launchKey, times);
		if (this.#pushes.size > MAX_TRACKED_LAUNCHES) {
			this.#pushes.delete(this.#pushes.keys().next().value!);
		}
		return { ok: true };
	}

	/** How many more branches `launchKey` may still create (counting committed and in-flight). */
	branchesRemaining(launchKey: string): number {
		let used = (this.#created.get(launchKey) ?? 0) + (this.#reserved.get(launchKey) ?? 0);
		return Math.max(0, this.#maxBranchesPerLaunch - used);
	}

	/**
	 * Synchronously reserves one branch-creation slot for `launchKey` before any async I/O so
	 * concurrent pushes cannot exceed the cap. Call `commit()` on confirmed creation or unknown
	 * outcome, or `release()` on confirmed refusal / pre-forward abort. Both are idempotent.
	 */
	reserveBranch(launchKey: string): BranchReservation | undefined {
		let used = (this.#created.get(launchKey) ?? 0) + (this.#reserved.get(launchKey) ?? 0);
		if (used >= this.#maxBranchesPerLaunch) return undefined;
		this.#reserved.set(launchKey, (this.#reserved.get(launchKey) ?? 0) + 1);
		let settled = false;
		const dropReservation = () => {
			let left = (this.#reserved.get(launchKey) ?? 1) - 1;
			if (left > 0) this.#reserved.set(launchKey, left);
			else this.#reserved.delete(launchKey);
		};
		return {
			commit: () => {
				if (settled) return;
				settled = true;
				dropReservation();
				this.recordBranchesCreated(launchKey, 1);
			},
			release: () => {
				if (settled) return;
				settled = true;
				dropReservation();
			},
		};
	}

	/** Records `count` confirmed or conservatively charged branch creations for `launchKey`. */
	recordBranchesCreated(launchKey: string, count: number): void {
		if (count <= 0) return;
		let next = (this.#created.get(launchKey) ?? 0) + count;
		this.#created.delete(launchKey);
		this.#created.set(launchKey, next);
		if (this.#created.size > MAX_TRACKED_LAUNCHES) {
			for (let oldest of this.#created.keys()) {
				if (this.#reserved.has(oldest)) continue;
				this.#created.delete(oldest);
				if (this.#created.size <= MAX_TRACKED_LAUNCHES) break;
			}
		}
	}
}
