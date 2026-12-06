/**
 * A page from before the editor sent its backlog a window at a time can send more frames, after an outage, than the
 * server's intake holds while the document opens. The intake closes its socket (4429), and the page reconnects at once
 * and sends the same again, every half second, for as long as it stays open. Its tab is refused for a while instead,
 * with a refusal that every page's connection takes as final, saying to reload it; a page loaded since doesn't send
 * that much.
 */

import { RELOAD_REQUIRED } from "@chopin/protocol/restart";
import { describe, expect, it } from "bun:test";

import { inTurn } from "../conversation-plan/service-opening";
import { cooling, Overflowed, tooFast } from "./overflowed";

import type { Intake } from "../conversation-plan/service-opening";
import type { Tab } from "./overflowed";

const tab: Tab = {
	principalId: "U_ana",
	sessionId: "S_ana",
	room: "doc-1",
	build: "/assets/index-old.js",
};

function clock() {
	let at = 1_000;
	return { now: () => at, pass: (ms: number) => void (at += ms) };
}

describe("a tab whose socket sent more than the intake holds", () => {
	it("is closed with 4429, then refused with the reload text, which another person on the same page isn't", async () => {
		let overflowed = new Overflowed();
		// An older page's backlog, a frame an update, sent while the document still opens: nothing is let in.
		let socket: Intake = {};
		let opening = Promise.withResolvers<void>();
		let closes: Array<[number, string]> = [];
		let ws = {
			data: tab,
			close: (code: number, reason: string) => void closes.push([code, reason]),
		};
		let refusedAt: number | undefined;
		await Promise.all(
			Array.from({ length: 300 }, (_, i) =>
				inTurn(socket, 1_024, async () => {
					await opening.promise;
					return true;
				}, async () => {}).then(taken => {
					if (!taken && refusedAt === undefined) {
						refusedAt = i;
						tooFast(ws, overflowed);
					}
				})).concat([Promise.resolve().then(() => opening.resolve())]),
		);
		expect(refusedAt).toBe(256);
		expect(closes).toEqual([[4429, "frames too fast"]]);

		// Its next probe and upgrade are refused, with what to do.
		expect(cooling(overflowed, tab)).toEqual({
			status: expect.any(Number),
			reason: RELOAD_REQUIRED,
		});
		expect(RELOAD_REQUIRED).toBe("This page is out of date. Reload it to keep editing.");
		// Nobody else is: not another person, on another sign-in, with the same page and document.
		expect(cooling(overflowed, { ...tab, principalId: "U_bo", sessionId: "S_bo" })).toBeUndefined();
		// Nor the same person's tab reloaded, which runs another build, or open on another document.
		expect(cooling(overflowed, { ...tab, build: "/assets/index-new.js" })).toBeUndefined();
		expect(cooling(overflowed, { ...tab, room: "doc-2" })).toBeUndefined();
	});

	it("is let in again 60 s after it last sent too much", () => {
		let time = clock();
		let overflowed = new Overflowed({ now: time.now });
		overflowed.add(tab);
		time.pass(59_999);
		expect(overflowed.refuses(tab)).toBe(true);
		time.pass(1);
		expect(overflowed.refuses(tab)).toBe(false);
		expect(overflowed.size).toBe(0);
	});

	it("keeps at most its limit of tabs under a flood of distinct ones, letting the oldest go first", () => {
		let overflowed = new Overflowed({ limit: 1_000 });
		for (let i = 0; i < 20_000; i++) {
			overflowed.add({ ...tab, sessionId: `S_${i}` });
			expect(overflowed.size).toBeLessThanOrEqual(1_000);
		}
		// The 1,000 newest stay.
		expect(overflowed.refuses({ ...tab, sessionId: "S_0" })).toBe(false);
		expect(overflowed.refuses({ ...tab, sessionId: "S_18999" })).toBe(false);
		expect(overflowed.refuses({ ...tab, sessionId: "S_19000" })).toBe(true);
		expect(overflowed.refuses({ ...tab, sessionId: "S_19999" })).toBe(true);
	});

	it("refuses exactly the tabs a plain list would, for every short sequence of overflows, waits and connections", () => {
		// Every sequence of 5 steps over 4 tabs (2 people x 2 builds), with a limit of 2 and 60 s, against a list kept by
		// hand: a tab is refused while its last overflow is under 60 s old and it is among the 2 newest.
		let tabs = [tab, { ...tab, principalId: "U_bo" }, { ...tab, build: "b" }, {
			...tab,
			principalId: "U_bo",
			build: "b",
		}];
		let steps = [...tabs.map((_, i) => ({ add: i })), { wait: 30_000 }, { wait: 31_000 }];
		let sequences: Array<typeof steps> = [[]];
		for (let length = 0; length < 5; length++) {
			sequences = sequences.flatMap(sequence => steps.map(step => [...sequence, step]));
		}
		for (let sequence of sequences) {
			let time = clock();
			let overflowed = new Overflowed({ limit: 2, now: time.now });
			let list: Array<{ tab: number; at: number }> = [];
			for (let step of sequence) {
				if ("wait" in step) time.pass(step.wait);
				else {
					overflowed.add(tabs[step.add]!);
					list = [...list.filter(entry => entry.tab !== step.add), {
						tab: step.add,
						at: time.now(),
					}].slice(-2);
				}
				for (let [i, each] of tabs.entries()) {
					let expected = list.some(entry => entry.tab === i && time.now() - entry.at < 60_000);
					expect(overflowed.refuses(each)).toBe(expected);
				}
				list = list.filter(entry => time.now() - entry.at < 60_000);
				expect(overflowed.size).toBeLessThanOrEqual(2);
			}
		}
	});
});
