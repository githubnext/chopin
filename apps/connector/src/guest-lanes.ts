import type { Duplex } from "node:stream";
import { background, later } from "./background";

/** What a lane says once it is open, before anything else: which lane protocol it speaks. */
export const LANE_PREAMBLE = "chopin-lane 1\n";

/** How many lanes wait for a host connection at once, and how many are open at most. */
export const IDLE_LANES = 2;
export const MOST_LANES = 4;

/** How long after a lane couldn't be opened, or ended before it carried anything, one is tried again, at most. */
const RETRY_MOST_MS = 30_000;

export type Lanes = {
	/** Lanes waiting for a host connection, and lanes carrying one. */
	counts(): { idle: number; paired: number };
	/** Opens no more lanes; those open stay until they end. */
	close(): void;
};

/**
 * Keeps `IDLE_LANES` lanes open to the bridge that carries the host's connections into a guest, as
 * `open` opens one (its server already checked), each told `LANE_PREAMBLE` and then left alone: the
 * bridge gives a lane one host connection, whose first byte is the host's, and from then on the lane
 * is that connection, which `serve` serves until it ends. A lane is never used for another; a new one
 * opens as one is taken or ends, up to `MOST_LANES` in all. One that can't be opened, or that ends
 * before it carried a byte (the bridge refused it, or stopped), is tried again later, longer each
 * time it happens again.
 */
export function serveLanes(options: {
	open: () => Promise<Duplex>;
	serve: (lane: Duplex) => void;
	log?: (line: string) => void;
	/** The first wait before a lane is tried again, in ms; doubled each time, to `RETRY_MOST_MS`. */
	retryMs?: number;
}): Lanes {
	let log = options.log ?? (() => {});
	let idle = new Set<Duplex>();
	let paired = new Set<Duplex>();
	let opening = 0;
	let closed = false;
	let first = options.retryMs ?? 500;
	let wait = first;
	let waiting: ReturnType<typeof later> | undefined;
	/** Lanes are opened again only after `wait`, which grows while they keep failing. */
	let failed = (why: string) => {
		log(`a lane to the bridge failed (${why}); trying again in ${wait} ms`);
		if (waiting || closed) return;
		waiting = later("open lanes to the bridge again", wait, () => {
			waiting = undefined;
			fill();
		});
		waiting.unref?.();
		wait = Math.min(wait * 2, RETRY_MOST_MS);
	};
	let fill = () => {
		if (closed || waiting) return;
		while (
			idle.size + opening < IDLE_LANES && idle.size + paired.size + opening < MOST_LANES
		) {
			opening++;
			background(
				"open a lane to the bridge",
				options.open().then(
					lane => {
						opening--;
						if (closed) {
							lane.destroy();
							return;
						}
						idle.add(lane);
						lane.on("error", () => lane.destroy());
						lane.once("close", () => {
							let carried = paired.delete(lane);
							if (idle.delete(lane)) failed("it ended before it carried a connection");
							else if (carried) fill();
						});
						lane.once("data", (chunk: Buffer) => {
							idle.delete(lane);
							paired.add(lane);
							wait = first;
							// The host's first bytes go back for the server to read first.
							lane.pause();
							lane.unshift(chunk);
							options.serve(lane);
							lane.resume();
							fill();
						});
						lane.write(LANE_PREAMBLE);
					},
					error => {
						opening--;
						failed((error as Error).message);
					},
				),
			);
		}
	};
	fill();
	return {
		counts: () => ({ idle: idle.size, paired: paired.size }),
		close() {
			closed = true;
			clearTimeout(waiting);
		},
	};
}
