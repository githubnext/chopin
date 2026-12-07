/**
 * Per-launch push rate and branch-creation caps for the git proxy (`docs/hosted-endpoints-design.md`):
 * - 30 pushes per minute per launch (sliding 60-second window);
 * - 50 branches created per launch.
 */

export const MAX_PUSHES_PER_MINUTE = 30;
export const PUSH_WINDOW_MS = 60_000;
export const MAX_BRANCHES_PER_LAUNCH = 50;
const MAX_TRACKED_LAUNCHES = 4096;

export class PushLimits {
	#pushes = new Map<string, number[]>();
	#created = new Map<string, number>();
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

	/** How many more branches `launchKey` may still create. */
	branchesRemaining(launchKey: string): number {
		let used = this.#created.get(launchKey) ?? 0;
		return Math.max(0, this.#maxBranchesPerLaunch - used);
	}

	/** Records `count` confirmed branch creations for `launchKey`. */
	recordBranchesCreated(launchKey: string, count: number): void {
		if (count <= 0) return;
		let next = (this.#created.get(launchKey) ?? 0) + count;
		this.#created.delete(launchKey);
		this.#created.set(launchKey, next);
		if (this.#created.size > MAX_TRACKED_LAUNCHES) {
			this.#created.delete(this.#created.keys().next().value!);
		}
	}
}
