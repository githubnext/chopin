import { describe, expect, it } from "bun:test";

import { FOCUS_EVERY_MS, keepFocusAlive } from "./focus-keepalive";

/** A page a test drives: whether it is in view, its listeners, and its one timer. */
function page(inView = true) {
	let state = {
		inView,
		changed: undefined as (() => void) | undefined,
		tick: undefined as (() => void) | undefined,
		every: 0,
	};
	return {
		state,
		page: {
			inView: () => state.inView,
			listen: (changed: () => void) => {
				state.changed = changed;
				return () => {
					state.changed = undefined;
				};
			},
			every: (ms: number, tick: () => void) => {
				state.every = ms;
				state.tick = tick;
				return () => {
					state.tick = undefined;
				};
			},
		},
		/** The page gains or loses view or focus, and says so. */
		set(next: boolean) {
			state.inView = next;
			state.changed?.();
		},
	};
}

describe("a page's focus keepalive", () => {
	it("says the document is in view at once and every minute while it keeps focus, and nothing while hidden", () => {
		let sent = 0;
		let test = page();
		let keeper = keepFocusAlive(() => {
			sent++;
			return true;
		}, test.page);
		expect(sent).toBe(1);
		expect(test.state.every).toBe(FOCUS_EVERY_MS);
		expect(FOCUS_EVERY_MS).toBe(60_000);
		test.state.tick?.();
		expect(sent).toBe(2);
		// Hidden or unfocused: its minutes pass without a word.
		test.set(false);
		test.state.tick?.();
		test.state.tick?.();
		expect(sent).toBe(2);
		// Back in view: said at once, and only once for that change.
		test.set(true);
		test.set(true);
		expect(sent).toBe(3);
		keeper.stop();
		expect(test.state.tick).toBeUndefined();
		expect(test.state.changed).toBeUndefined();
	});

	it("says nothing for a page opened in the background until it comes into view", () => {
		let sent = 0;
		let test = page(false);
		keepFocusAlive(() => {
			sent++;
			return true;
		}, test.page);
		test.state.tick?.();
		expect(sent).toBe(0);
		test.set(true);
		expect(sent).toBe(1);
	});

	it("reports as soon as its connection is ready, when the page was already in view before it was", () => {
		let ready = false;
		let sent = 0;
		let test = page();
		let keeper = keepFocusAlive(() => {
			if (!ready) return false;
			sent++;
			return true;
		}, test.page);
		expect(sent).toBe(0);
		// Ready, with the browser still focused: said at once, not a minute later.
		ready = true;
		keeper.connected();
		expect(sent).toBe(1);
		// The connection drops and comes back: said again as it returns.
		ready = false;
		test.state.tick?.();
		ready = true;
		keeper.connected();
		expect(sent).toBe(2);
	});
});
