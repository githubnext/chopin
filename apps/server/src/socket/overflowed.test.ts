/**
 * A page from before the editor sent its backlog a window at a time can send more frames, after an outage, than the
 * server's intake holds while the document opens. The intake closes its socket (4429), and the page reconnects at once
 * and sends the same again, every half second, for as long as it stays open. Its tab is turned away for a while
 * instead, with an answer to try again later: its connection waits longer each time and keeps its edits.
 */

import { REFUSAL_HEADER } from "@chopin/protocol/restart";
import { describe, expect, it } from "bun:test";

import { inTurn } from "../conversation-plan/intake";
import { buildOf, cooling, Overflowed, pageOf } from "./overflowed";

import type { Intake } from "../conversation-plan/intake";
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
	it("is turned away with a 503 to try again later, which another person on the same page isn't", async () => {
		let time = clock();
		let overflowed = new Overflowed({ now: time.now });
		// An older page's backlog, a frame an update, sent while the document still opens: the intake refuses frame 257.
		let socket: Intake = {};
		let opening = Promise.withResolvers<void>();
		let refusedAt: number | undefined;
		let frames = Array.from({ length: 300 }, (_, i) =>
			inTurn(socket, 1_024, async () => {
				await opening.promise;
				return true;
			}, async () => {}).then(taken => {
				if (!taken && refusedAt === undefined) {
					refusedAt = i;
					overflowed.add(tab);
				}
			}));
		opening.resolve();
		await Promise.all(frames);
		expect(refusedAt).toBe(256);

		// Its next probe and upgrade: try again later. Never a 4xx, which a page takes as final.
		let answer = cooling(overflowed, tab)!;
		expect(answer.status).toBe(503);
		expect(answer.headers.get("retry-after")).toBe("60");
		expect(answer.headers.get(REFUSAL_HEADER)).toBe("1");
		expect(await answer.text()).toBe(
			"This tab sent more than Chopin takes at once while its document opens. It can connect again in 60 s.",
		);
		time.pass(45_500);
		expect(cooling(overflowed, tab)!.headers.get("retry-after")).toBe("15");
		// Nobody else is turned away: not another person on the same page and document, not the same person on another
		// sign-in, not the tab on another document, and not the tab reloaded, which runs another build.
		expect(cooling(overflowed, { ...tab, principalId: "U_bo", sessionId: "S_bo" })).toBeUndefined();
		expect(cooling(overflowed, { ...tab, sessionId: "S_ana_phone" })).toBeUndefined();
		expect(cooling(overflowed, { ...tab, room: "doc-2" })).toBeUndefined();
		expect(cooling(overflowed, { ...tab, build: "/assets/index-new.js" })).toBeUndefined();
	});

	it("never locks out a page of the current build or of none: it is let in again 60 s after it last sent too much", () => {
		for (let build of ["/assets/index-current.js", undefined]) {
			let time = clock();
			let overflowed = new Overflowed({ now: time.now });
			let page = { ...tab, build };
			overflowed.add(page);
			time.pass(59_999);
			expect(cooling(overflowed, page)?.status).toBe(503);
			time.pass(1);
			expect(cooling(overflowed, page)).toBeUndefined();
			expect(overflowed.size).toBe(0);
		}
	});

	it("keeps at most its limit of tabs under a flood of distinct ones, letting the oldest go first", () => {
		let overflowed = new Overflowed({ limit: 1_000 });
		for (let i = 0; i < 20_000; i++) {
			overflowed.add({ ...tab, principalId: `U_${i}` });
			expect(overflowed.size).toBeLessThanOrEqual(1_000);
		}
		// The 1,000 newest stay.
		expect(overflowed.left({ ...tab, principalId: "U_0" })).toBeUndefined();
		expect(overflowed.left({ ...tab, principalId: "U_18999" })).toBeUndefined();
		expect(overflowed.left({ ...tab, principalId: "U_19000" })).toBeDefined();
		expect(overflowed.left({ ...tab, principalId: "U_19999" })).toBeDefined();
	});

	it("keeps at most 8 tabs of one person, so one person can't fill the list others share", () => {
		let overflowed = new Overflowed();
		for (let i = 0; i < 50; i++) overflowed.add({ ...tab, room: `doc-${i}` });
		expect(overflowed.size).toBe(8);
		expect(overflowed.left({ ...tab, room: "doc-41" })).toBeUndefined();
		expect(overflowed.left({ ...tab, room: "doc-42" })).toBeDefined();
		expect(overflowed.left({ ...tab, room: "doc-49" })).toBeDefined();
		overflowed.add({ ...tab, principalId: "U_bo" });
		expect(overflowed.size).toBe(9);
	});

	it("counts toward a person's 8 only their tabs still kept, not those let go by the overall limit or by time", () => {
		let time = clock();
		let overflowed = new Overflowed({ limit: 10, now: time.now });
		for (let i = 0; i < 8; i++) overflowed.add({ ...tab, room: `a-${i}` });
		// Ten others' tabs push all of hers out.
		for (let i = 0; i < 10; i++) overflowed.add({ ...tab, principalId: `U_${i}` });
		for (let i = 0; i < 8; i++) overflowed.add({ ...tab, room: `b-${i}` });
		for (let i = 0; i < 8; i++) expect(overflowed.left({ ...tab, room: `b-${i}` })).toBeDefined();
		// Her time passes, the tabs are read and let go, and eight new ones are all kept.
		time.pass(60_000);
		for (let i = 0; i < 8; i++) expect(overflowed.left({ ...tab, room: `b-${i}` })).toBeUndefined();
		for (let i = 0; i < 8; i++) overflowed.add({ ...tab, room: `c-${i}` });
		for (let i = 0; i < 8; i++) expect(overflowed.left({ ...tab, room: `c-${i}` })).toBeDefined();
	});

	it("lets a page of the current build in at once when it is loaded again, while the page that sent too much waits", () => {
		let overflowed = new Overflowed();
		let page = { ...tab, build: "/assets/index-current.js", page: "0123456789abcdef" };
		overflowed.add(page);

		expect(cooling(overflowed, page)?.status).toBe(503);
		expect(cooling(overflowed, { ...page, page: "fedcba9876543210" })).toBeUndefined();
	});

	it("takes a page load only as a page names it, and none otherwise", () => {
		expect(pageOf("0123456789abcdef")).toBe("0123456789abcdef");
		for (
			let raw of [
				null,
				"",
				"0123456789ABCDEF",
				"0123456789abcde",
				"0123456789abcdef0",
				"0123456789abcdeg",
			]
		) {
			expect(pageOf(raw)).toBeUndefined();
		}
	});

	it("takes a page's build only as a page names it, short, and no build otherwise", () => {
		expect(buildOf("/assets/index-Bx3k_9aZ.js")).toBe("/assets/index-Bx3k_9aZ.js");
		for (
			let raw of [
				null,
				"",
				"index.js",
				"/assets/../x.js",
				"/assets/a b.js",
				`/assets/${"a".repeat(130)}.js`,
				"https://x/assets/i.js",
			]
		) {
			expect(buildOf(raw)).toBeUndefined();
		}
	});

	it("turns away exactly the tabs a plain list would, for every short sequence of overflows and waits", () => {
		// Every sequence of 5 steps over 4 tabs (2 people x 2 builds), with a limit of 2 and 60 s, against a list kept by
		// hand: a tab is turned away while its last overflow is under 60 s old and it is among the 2 newest.
		let tabs = [tab, { ...tab, principalId: "U_bo" }, { ...tab, build: "/assets/b.js" }, {
			...tab,
			principalId: "U_bo",
			build: "/assets/b.js",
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
					expect(overflowed.left(each) !== undefined).toBe(expected);
				}
				list = list.filter(entry => time.now() - entry.at < 60_000);
				expect(overflowed.size).toBeLessThanOrEqual(2);
			}
		}
	});
});
