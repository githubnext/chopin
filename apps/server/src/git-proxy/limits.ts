/**
 * What one launch may have the git proxy do at once: at most 4 git requests in flight, as the
 * design's per-launch caps say. A launch is its machine and its Planner credential or run.
 */

import type { AccessContext } from "./access";

/** The most git requests one launch has in flight at once. */
export const CONCURRENT_PER_LAUNCH = 4;

/**
 * The key a launch's caps are counted under. A Planner's credential rotates while it stays live,
 * so a Planner is keyed by `(machineId, documentId)` rather than its credential digest; a run is
 * keyed by `(machineId, runId)`.
 */
export function launchKey(
	context: Pick<AccessContext, "machineId" | "documentId" | "launch">,
): string {
	let { launch } = context;
	return `${context.machineId}\n${launch.kind}\n${
		launch.kind === "planner" ? context.documentId : launch.runId
	}`;
}

export class LaunchLimits {
	#inFlight = new Map<string, number>();
	#max: number;

	constructor(max = CONCURRENT_PER_LAUNCH) {
		this.#max = max;
	}

	/**
	 * A slot for one request of the launch `key`, with the function that gives it back (once), or
	 * undefined while the launch already has its most requests in flight.
	 */
	enter(key: string): (() => void) | undefined {
		let count = this.#inFlight.get(key) ?? 0;
		if (count >= this.#max) return undefined;
		this.#inFlight.set(key, count + 1);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			let left = (this.#inFlight.get(key) ?? 1) - 1;
			if (left > 0) this.#inFlight.set(key, left);
			else this.#inFlight.delete(key);
		};
	}

	/** How many requests the launch `key` has in flight. */
	inFlight(key: string): number {
		return this.#inFlight.get(key) ?? 0;
	}
}
