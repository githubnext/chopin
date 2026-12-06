/** How long a launch this process ended stays marked: far longer than any check before a write. */
const KEPT_MS = 60 * 60_000;

/**
 * The AI launches this process ended, each marked as its end is asked, before storage has it: a
 * write made for a Planner's turn goes out only if the turn's launch didn't end here since the
 * check that let it out began. A check takes `mark()` before its first read and asks `endedSince`
 * after its last one, with nothing awaited between that and the write.
 */
export class EndedLaunches {
	readonly #ended = new Map<string, { mark: number; at: number }>();
	#marks = 0;

	constructor(private readonly now: () => number = Date.now) {}

	/** Where the marks are now, for `endedSince`. */
	mark(): number {
		return this.#marks;
	}

	/** The launch ended here, or its end was asked. */
	ended(launchId: string): void {
		let at = this.now();
		for (let [id, ended] of this.#ended) {
			if (at - ended.at < KEPT_MS) break;
			this.#ended.delete(id);
		}
		this.#ended.delete(launchId);
		this.#ended.set(launchId, { mark: ++this.#marks, at });
	}

	/** Whether the launch ended here after `mark` was taken. */
	endedSince(launchId: string, mark: number): boolean {
		return (this.#ended.get(launchId)?.mark ?? 0) > mark;
	}
}
