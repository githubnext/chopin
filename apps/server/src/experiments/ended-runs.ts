/** How long a run this process saw end stays marked: far longer than any check that hands out a credential. */
const KEPT_MS = 60 * 60_000;

/**
 * The runs this process saw end, each marked as its end is written: a credential for a run is
 * handed out only if its run didn't end here since the check that let it out began. A check takes
 * `mark()` before its first read and asks `endedSince` after its last one, with nothing awaited
 * between that and handing the credential out.
 */
export class EndedRuns {
	readonly #ended = new Map<string, { mark: number; at: number }>();
	#marks = 0;

	constructor(private readonly now: () => number = Date.now) {}

	/** Where the marks are now, for `endedSince`. */
	mark(): number {
		return this.#marks;
	}

	/** The run, a build or an investigation, ended here. */
	ended(runId: string): void {
		let at = this.now();
		for (let [id, ended] of this.#ended) {
			if (at - ended.at < KEPT_MS) break;
			this.#ended.delete(id);
		}
		this.#ended.delete(runId);
		this.#ended.set(runId, { mark: ++this.#marks, at });
	}

	/** Whether the run ended here after `mark` was taken. */
	endedSince(runId: string, mark: number): boolean {
		return (this.#ended.get(runId)?.mark ?? 0) > mark;
	}
}
