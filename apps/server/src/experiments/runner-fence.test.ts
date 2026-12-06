import { describe, expect, it } from "bun:test";

import { LIVE_RUNNER_RETRY_MS, RUNNER_TOKEN_WAIT_MS, runnerFence } from "./runner-fence";

import type { EarlierRunner } from "../storage/model";

const WRITER = 7;

/** A spent earlier runner with `waitLeftMs` of its wait left. */
function spent(id: string, waitLeftMs: number): EarlierRunner {
	return { id, spent: true, waitLeftMs };
}

describe("whether a waking runner's guest may have the network", () => {
	it("opens with no earlier runner of its key", () => {
		expect(runnerFence([], { fencing: WRITER, settled: () => false })).toEqual({ open: true });
	});

	/**
	 * One earlier runner, every case: open exactly when it is spent and either this writer leased it
	 * and settled its tokens, or the wait since its spend is over.
	 */
	it("on every case of one earlier runner, opens exactly when it is spent and its tokens are known ended", () => {
		let cases = 0;
		for (let spent of [false, true]) {
			for (let leaseFencing of [WRITER, WRITER - 1, undefined]) {
				for (let settled of [false, true]) {
					for (let waitLeftMs of [0, 90_000, undefined]) {
						let runner: EarlierRunner = {
							id: "M_old",
							spent,
							...leaseFencing === undefined ? {} : { leaseFencing },
							...waitLeftMs === undefined ? {} : { waitLeftMs },
						};
						let fence = runnerFence([runner], { fencing: WRITER, settled: () => settled });
						let open = spent
							&& ((leaseFencing === WRITER && settled) || waitLeftMs === 0);
						expect(fence.open).toBe(open);
						if (!fence.open) {
							expect(fence.waiting).toBe(spent ? "earlier-runner-tokens" : "earlier-runner-live");
							expect(fence.retryAfterMs).toBe(
								spent ? Math.min(waitLeftMs ?? RUNNER_TOKEN_WAIT_MS, 30_000) : LIVE_RUNNER_RETRY_MS,
							);
						}
						cases++;
					}
				}
			}
		}
		expect(cases).toBe(36);
	});

	it("waits out the hour for a runner a release that doesn't record its writer leased, however settled this process thinks it is", () => {
		let fence = runnerFence(
			[{ id: "M_fallback", spent: true, waitLeftMs: 3_000_000 }],
			{ fencing: WRITER, settled: () => true },
		);
		expect(fence).toEqual({
			open: false,
			waiting: "earlier-runner-tokens",
			runner: "M_fallback",
			waitMs: 3_000_000,
			retryAfterMs: 30_000,
		});
	});

	it("reports the longest token wait among several earlier runners, and a live one before any wait", () => {
		let writer = { fencing: WRITER, settled: () => false };
		let fence = runnerFence([spent("M_1", 10_000), spent("M_2", 600_000), spent("M_3", 0)], writer);
		expect(fence).toMatchObject({ open: false, runner: "M_2", waitMs: 600_000 });
		expect(runnerFence([spent("M_1", 600_000), { id: "M_live", spent: false }], writer))
			.toMatchObject({
				open: false,
				waiting: "earlier-runner-live",
				runner: "M_live",
			});
	});
});
