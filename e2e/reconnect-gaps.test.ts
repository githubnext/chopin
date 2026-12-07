import { describe, expect, it } from "bun:test";

import { reconnectGaps, reconnectProblems } from "./reconnect-gaps";

import type { SocketEvent } from "./reconnect-gaps";

const ROOT = "/ws?channel=root";
const CHILD = "/ws?channel=child";
const LIMIT_MS = 1_500;

const hello = (at: number, key: string): SocketEvent => ({ at, key, kind: "hello" });
const cut = (at: number, key: string): SocketEvent => ({ at, key, kind: "cut" });
const open = (at: number, key: string): SocketEvent => ({ at, key, kind: "open" });
const restarting = (at: number, key: string): SocketEvent => ({ at, key, kind: "restarting" });

describe("the gap a tab's sockets show across a hand-over", () => {
	it("is each socket's own, so a slow one is not hidden behind a quick one that closed after it", () => {
		// The root closes first and opens last, the child closes after it and opens at once: pairing
		// each open with the oldest close would give the root's open to the child's close.
		let events = [
			cut(0, ROOT),
			cut(100, CHILD),
			open(250, CHILD),
			open(1_600, ROOT),
		];
		let gaps = reconnectGaps(events);
		expect(gaps.find(gap => gap.key === ROOT)?.closeToOpenMs).toBe(1_600);
		expect(gaps.find(gap => gap.key === CHILD)?.closeToOpenMs).toBe(150);
		expect(reconnectProblems(gaps, LIMIT_MS)).toEqual([
			`${ROOT}: opened again 1600 ms after it closed, over the ${LIMIT_MS} ms allowed`,
		]);
	});

	it("is the slowest of sockets that cannot be told apart, whichever of them opened first", () => {
		let gaps = reconnectGaps([
			cut(0, ROOT),
			cut(100, ROOT),
			open(250, ROOT),
			open(1_600, ROOT),
		]);
		expect(gaps).toHaveLength(1);
		expect(gaps[0]!.closeToOpenMs).toBe(1_600);
		expect(reconnectProblems(gaps, LIMIT_MS)).toHaveLength(1);
	});

	it("passes when every socket is back within the limit, and counts only what opened after the cut", () => {
		let events = [
			open(0, ROOT),
			open(5, CHILD),
			hello(10, ROOT),
			restarting(2_000, ROOT),
			restarting(2_001, CHILD),
			cut(2_002, ROOT),
			cut(2_003, CHILD),
			open(2_900, CHILD),
			open(3_400, ROOT),
			hello(3_450, ROOT),
		];
		let gaps = reconnectGaps(events);
		expect(gaps.find(gap => gap.key === ROOT)).toMatchObject({
			closeToOpenMs: 1_398,
			restartToHelloMs: 1_450,
		});
		expect(gaps.find(gap => gap.key === CHILD)).toMatchObject({ closeToOpenMs: 897 });
		expect(reconnectProblems(gaps, LIMIT_MS)).toEqual([]);
	});

	it("fails a socket that never opened again, and a socket that opened but whose hello is slow or never came", () => {
		let gone = reconnectGaps([cut(0, ROOT)]);
		expect(reconnectProblems(gone, LIMIT_MS)).toEqual([
			`${ROOT}: closed 1 time(s) and opened again 0`,
		]);

		let slow = reconnectGaps([
			hello(0, ROOT),
			restarting(10, ROOT),
			cut(11, ROOT),
			open(300, ROOT),
			hello(1_800, ROOT),
		]);
		expect(reconnectProblems(slow, LIMIT_MS)).toEqual([
			`${ROOT}: hello came 1790 ms after the restart frame, over the ${LIMIT_MS} ms allowed`,
		]);

		let silent = reconnectGaps([
			hello(0, ROOT),
			restarting(10, ROOT),
			cut(11, ROOT),
			open(300, ROOT),
		]);
		expect(reconnectProblems(silent, LIMIT_MS)).toEqual([
			`${ROOT}: 1 restart frame(s) and 0 hello(s) after them`,
		]);
	});

	it("asks no hello of a socket that never said one, such as the sidebar's", () => {
		let gaps = reconnectGaps([
			restarting(10, "/ws/sidebar?"),
			cut(11, "/ws/sidebar?"),
			open(300, "/ws/sidebar?"),
		]);
		expect(reconnectProblems(gaps, LIMIT_MS)).toEqual([]);
	});

	it("is nothing at all when no socket was cut", () => {
		expect(reconnectGaps([open(0, ROOT), hello(5, ROOT)])).toEqual([]);
	});

	it("pairs an authoritative /ws/handover socket with the room's cut, counting early+final restart notices as one handover", () => {
		let events: SocketEvent[] = [
			{ at: 100, key: ROOT, kind: "open", path: "/ws", socket: 1 },
			{ at: 110, key: ROOT, kind: "hello", path: "/ws", socket: 1 },
			{ at: 1_635, key: ROOT, kind: "restarting", path: "/ws", socket: 1, early: true },
			{ at: 1_793, key: ROOT, kind: "restarting", path: "/ws", socket: 1, early: false },
			{ at: 1_795, key: ROOT, kind: "cut", path: "/ws", socket: 1 },
			{ at: 1_939, key: ROOT, kind: "open", path: "/ws/handover", socket: 2 },
			{ at: 1_951, key: ROOT, kind: "hello", path: "/ws/handover", socket: 2 },
		];
		let gaps = reconnectGaps(events);
		expect(gaps).toHaveLength(1);
		expect(gaps[0]).toMatchObject({
			key: ROOT,
			cuts: 1,
			reopened: 1,
			closeToOpenMs: 144,
			restarts: 1,
			hellos: 1,
			restartToHelloMs: 158,
		});
		expect(reconnectProblems(gaps, LIMIT_MS)).toEqual([]);
	});

	it("ignores a /ws/handover open that never became authoritative (no hello) so cold-reconnect failures stay detected", () => {
		let silentHandover: SocketEvent[] = [
			{ at: 100, key: ROOT, kind: "open", path: "/ws", socket: 1 },
			{ at: 110, key: ROOT, kind: "hello", path: "/ws", socket: 1 },
			{ at: 1_635, key: ROOT, kind: "restarting", path: "/ws", socket: 1, early: true },
			{ at: 1_793, key: ROOT, kind: "restarting", path: "/ws", socket: 1, early: false },
			{ at: 1_795, key: ROOT, kind: "cut", path: "/ws", socket: 1 },
			// Standby WS opened but never sent hello: must not satisfy reopen!
			{ at: 1_850, key: ROOT, kind: "open", path: "/ws/handover", socket: 2 },
		];
		expect(reconnectProblems(reconnectGaps(silentHandover), LIMIT_MS)).toEqual([
			`${ROOT}: closed 1 time(s) and opened again 0`,
			`${ROOT}: 1 restart frame(s) and 0 hello(s) after them`,
		]);

		// When the client falls back to cold /ws after a failed /ws/handover open, measure the cold /ws gap.
		let fallback: SocketEvent[] = [
			...silentHandover,
			{ at: 2_100, key: ROOT, kind: "open", path: "/ws", socket: 3 },
			{ at: 2_120, key: ROOT, kind: "hello", path: "/ws", socket: 3 },
		];
		let fallbackGaps = reconnectGaps(fallback);
		expect(fallbackGaps[0]).toMatchObject({
			closeToOpenMs: 305,
			restartToHelloMs: 327,
		});
		expect(reconnectProblems(fallbackGaps, LIMIT_MS)).toEqual([]);
	});

	it("handles zero-gap make-before-break promotion before cut (with or without a trailing 1012)", () => {
		// S2 opens and greets before S1 gets 1012.
		let beforeCut: SocketEvent[] = [
			{ at: 100, key: ROOT, kind: "open", path: "/ws", socket: 1 },
			{ at: 110, key: ROOT, kind: "hello", path: "/ws", socket: 1 },
			{ at: 1_635, key: ROOT, kind: "restarting", path: "/ws", socket: 1, early: true },
			{ at: 1_780, key: ROOT, kind: "open", path: "/ws/handover", socket: 2 },
			{ at: 1_790, key: ROOT, kind: "hello", path: "/ws/handover", socket: 2 },
			{ at: 1_793, key: ROOT, kind: "restarting", path: "/ws", socket: 1, early: false },
			{ at: 1_795, key: ROOT, kind: "cut", path: "/ws", socket: 1 },
		];
		let gapsWithCut = reconnectGaps(beforeCut);
		expect(gapsWithCut[0]).toMatchObject({ closeToOpenMs: 0, restartToHelloMs: 0 });
		expect(reconnectProblems(gapsWithCut, LIMIT_MS)).toEqual([]);

		// S2 promotes and closes S1 with 1000 so S1 never receives 1012, even after a 2 s drain:
		// budget measures replacement open -> hello (20 ms), never S1's live drain time.
		let withoutCutAfterLongDrain: SocketEvent[] = [
			{ at: 100, key: ROOT, kind: "open", path: "/ws", socket: 1 },
			{ at: 110, key: ROOT, kind: "hello", path: "/ws", socket: 1 },
			{ at: 1_000, key: ROOT, kind: "restarting", path: "/ws", socket: 1, early: true },
			{ at: 3_000, key: ROOT, kind: "open", path: "/ws/handover", socket: 2 },
			{ at: 3_020, key: ROOT, kind: "hello", path: "/ws/handover", socket: 2 },
		];
		let gapsWithoutCut = reconnectGaps(withoutCutAfterLongDrain);
		expect(gapsWithoutCut).toHaveLength(1);
		expect(gapsWithoutCut[0]).toMatchObject({ closeToOpenMs: 0, restartToHelloMs: 20 });
		expect(reconnectProblems(gapsWithoutCut, LIMIT_MS)).toEqual([]);
	});

	it("retains and fails a silent no-1012 handover replacement in a two-room page, while allowing cold fallback", () => {
		// Root completes a seamless no-1012 handover, while child's /ws/handover opens (retiring S1)
		// and never sends hello: child MUST be retained and fail reconnectProblems.
		let twoRoomsSilentChild: SocketEvent[] = [
			{ at: 100, key: ROOT, kind: "open", path: "/ws", socket: 1 },
			{ at: 110, key: ROOT, kind: "hello", path: "/ws", socket: 1 },
			{ at: 120, key: CHILD, kind: "open", path: "/ws", socket: 2 },
			{ at: 130, key: CHILD, kind: "hello", path: "/ws", socket: 2 },
			{ at: 1_000, key: ROOT, kind: "restarting", path: "/ws", socket: 1, early: true },
			{ at: 1_001, key: CHILD, kind: "restarting", path: "/ws", socket: 2, early: true },
			{ at: 1_100, key: ROOT, kind: "open", path: "/ws/handover", socket: 3 },
			{ at: 1_110, key: ROOT, kind: "hello", path: "/ws/handover", socket: 3 },
			{ at: 1_105, key: CHILD, kind: "open", path: "/ws/handover", socket: 4 },
		];
		let gaps = reconnectGaps(twoRoomsSilentChild);
		expect(gaps).toHaveLength(2);
		expect(reconnectProblems(gaps, LIMIT_MS)).toEqual([
			`${CHILD}: closed 1 time(s) and opened again 0`,
			`${CHILD}: 1 restart frame(s) and 0 hello(s) after them`,
		]);

		// If the child then recovers via cold /ws fallback within the budget, it passes and reports
		// the gap from S1 retirement (socket 4 open) to the fallback socket's open/hello.
		let withColdFallback: SocketEvent[] = [
			...twoRoomsSilentChild,
			{ at: 1_405, key: CHILD, kind: "open", path: "/ws", socket: 5 },
			{ at: 1_425, key: CHILD, kind: "hello", path: "/ws", socket: 5 },
		];
		let recovered = reconnectGaps(withColdFallback);
		expect(recovered.find(gap => gap.key === CHILD)).toMatchObject({
			closeToOpenMs: 300,
			restartToHelloMs: 320,
		});
		expect(reconnectProblems(recovered, LIMIT_MS)).toEqual([]);
	});

	it("measures a delayed non-1012 cold fallback from S1's close rather than the fallback's own open", () => {
		let delayedColdFallback: SocketEvent[] = [
			{ at: 100, key: ROOT, kind: "open", path: "/ws", socket: 1 },
			{ at: 110, key: ROOT, kind: "hello", path: "/ws", socket: 1 },
			{ at: 1_000, key: ROOT, kind: "restarting", path: "/ws", socket: 1, early: true },
			// S1 drops with 1006 (non-1012) and no speculative socket opens; cold /ws arrives 2 s later.
			{ at: 1_100, key: ROOT, kind: "close", path: "/ws", socket: 1 },
			{ at: 3_100, key: ROOT, kind: "open", path: "/ws", socket: 2 },
			{ at: 3_120, key: ROOT, kind: "hello", path: "/ws", socket: 2 },
		];
		let gaps = reconnectGaps(delayedColdFallback);
		expect(gaps).toHaveLength(1);
		expect(gaps[0]).toMatchObject({ closeToOpenMs: 2_000, restartToHelloMs: 2_020 });
		expect(reconnectProblems(gaps, LIMIT_MS)).toEqual([
			`${ROOT}: opened again 2000 ms after it closed, over the ${LIMIT_MS} ms allowed`,
			`${ROOT}: hello came 2020 ms after the restart frame, over the ${LIMIT_MS} ms allowed`,
		]);

		// Fast non-1012 cold fallback within budget passes.
		let fastColdFallback: SocketEvent[] = [
			{ at: 100, key: ROOT, kind: "open", path: "/ws", socket: 1 },
			{ at: 110, key: ROOT, kind: "hello", path: "/ws", socket: 1 },
			{ at: 1_000, key: ROOT, kind: "restarting", path: "/ws", socket: 1, early: true },
			{ at: 1_100, key: ROOT, kind: "close", path: "/ws", socket: 1 },
			{ at: 1_300, key: ROOT, kind: "open", path: "/ws", socket: 2 },
			{ at: 1_320, key: ROOT, kind: "hello", path: "/ws", socket: 2 },
		];
		let fastGaps = reconnectGaps(fastColdFallback);
		expect(fastGaps[0]).toMatchObject({ closeToOpenMs: 200, restartToHelloMs: 220 });
		expect(reconnectProblems(fastGaps, LIMIT_MS)).toEqual([]);
	});
});
