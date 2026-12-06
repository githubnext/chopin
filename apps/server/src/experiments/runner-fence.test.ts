import { describe, expect, it } from "bun:test";

import { LIVE_RUNNER_RETRY_MS, runnerFence, TOKENS_RETRY_MS } from "./runner-fence";

import type { EarlierRunner } from "../storage/model";

const WRITER = 7;

describe("whether a waking runner's guest may have the network", () => {
	it("opens with no earlier runner of its key", () => {
		expect(runnerFence([], { fencing: WRITER, settled: () => false })).toEqual({ open: true });
	});

	/**
	 * One earlier runner, every case: open exactly when it is spent and either its tokens are recorded
	 * ended, or this writer leased it and settled its tokens. No time enters the decision.
	 */
	it("on every case of one earlier runner, opens exactly when it is spent and its tokens are known ended", () => {
		let cases = 0;
		for (let spent of [false, true]) {
			for (let leaseFencing of [WRITER, WRITER - 1, undefined]) {
				for (let settled of [false, true]) {
					for (let tokensEnded of [false, true]) {
						let runner: EarlierRunner = {
							id: "M_old",
							spent,
							...leaseFencing === undefined ? {} : { leaseFencing },
							tokensEnded,
						};
						let fence = runnerFence([runner], { fencing: WRITER, settled: () => settled });
						let open = spent && (tokensEnded || (leaseFencing === WRITER && settled));
						expect(fence.open).toBe(open);
						if (!fence.open) {
							expect(fence).toEqual({
								open: false,
								waiting: spent ? "earlier-runner-tokens" : "earlier-runner-live",
								runner: "M_old",
								retryAfterMs: spent ? TOKENS_RETRY_MS : LIVE_RUNNER_RETRY_MS,
							});
						}
						cases++;
					}
				}
			}
		}
		expect(cases).toBe(24);
	});

	it("stays closed for a runner a release that doesn't record its writer leased, however settled this process thinks it is", () => {
		expect(runnerFence([{ id: "M_fallback", spent: true, tokensEnded: false }], {
			fencing: WRITER,
			settled: () => true,
		})).toMatchObject({ open: false, waiting: "earlier-runner-tokens", runner: "M_fallback" });
	});

	it("reports a live earlier runner before any whose tokens aren't known ended", () => {
		let writer = { fencing: WRITER, settled: () => false };
		expect(runnerFence([
			{ id: "M_1", spent: true, tokensEnded: false },
			{ id: "M_live", spent: false, tokensEnded: false },
		], writer)).toMatchObject({ open: false, waiting: "earlier-runner-live", runner: "M_live" });
		expect(runnerFence([
			{ id: "M_1", spent: true, tokensEnded: true },
			{ id: "M_2", spent: true, tokensEnded: true },
		], writer)).toEqual({ open: true });
	});
});
