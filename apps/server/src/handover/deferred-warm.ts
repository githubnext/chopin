/**
 * Defers speculative background warmups (such as pre-computing each person's AI account model list
 * when their room socket opens) during a handover takeover burst so those reads do not compete
 * with document opens and edits for the database connection pool.
 */
export class DeferredWarm {
	readonly #warm: (key: string) => void;
	readonly #maxKeys: number;
	#deferring = false;
	readonly #queued = new Set<string>();
	#timer: ReturnType<typeof setTimeout> | undefined;

	constructor(warm: (key: string) => void, maxKeys = 1_000) {
		this.#warm = warm;
		this.#maxKeys = Math.max(1, maxKeys);
	}

	/**
	 * Queue speculative warm requests for `delayMs` milliseconds, then drain them. When `stepMs`
	 * is positive, queued keys drain one per `stepMs` so flushing never creates a second burst.
	 */
	defer(delayMs: number, stepMs = 0): void {
		if (this.#timer !== undefined) clearTimeout(this.#timer);
		this.#timer = undefined;
		if (!Number.isFinite(delayMs) || delayMs <= 0) {
			this.flush();
			return;
		}
		let pace = Number.isFinite(stepMs) && stepMs > 0 ? Math.floor(stepMs) : 0;
		this.#deferring = true;
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			if (pace <= 0) {
				this.flush();
				return;
			}
			this.#drainPaced(pace);
		}, delayMs);
		this.#timer.unref?.();
	}

	/** Warm `key` now, or record it while deferring (deduplicated and bounded). */
	request(key: string): void {
		if (!this.#deferring) {
			this.#warm(key);
			return;
		}
		if (this.#queued.size < this.#maxKeys) this.#queued.add(key);
	}

	/** Flush every queued key once and return to immediate warming. */
	flush(): void {
		if (this.#timer !== undefined) clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#deferring = false;
		if (!this.#queued.size) return;
		let keys = Array.from(this.#queued);
		this.#queued.clear();
		for (let key of keys) this.#warm(key);
	}

	/** Stop deferring and drop any queued keys without warming (used on drain/shutdown). */
	cancel(): void {
		if (this.#timer !== undefined) clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#deferring = false;
		this.#queued.clear();
	}

	#drainPaced(stepMs: number): void {
		let next = this.#queued.values().next();
		if (next.done) {
			this.#deferring = false;
			return;
		}
		let key = next.value;
		this.#queued.delete(key);
		try {
			this.#warm(key);
		} catch (err) {
			console.error("chopin: deferred warm failed -", err);
		} finally {
			if (this.#deferring) {
				if (!this.#queued.size) {
					this.#deferring = false;
				} else if (this.#timer === undefined) {
					this.#timer = setTimeout(() => {
						this.#timer = undefined;
						this.#drainPaced(stepMs);
					}, stepMs);
					this.#timer.unref?.();
				}
			}
		}
	}
}
