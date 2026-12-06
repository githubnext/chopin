import { describe, expect, it, spyOn } from "bun:test";

import { StorageError } from "./errors";
import { answeringWithin } from "./deadline";

describe("a store that answers within a deadline", () => {
	it("fails a call PostgreSQL doesn't answer in time as unavailable, and tells each hang once", async () => {
		let held = Promise.withResolvers<string>();
		let calls: string[] = [];
		let store = {
			oauth: {
				grant: (id: string) => {
					calls.push(id);
					if (id === "hangs") return held.promise;
					if (id === "hangs-again") return new Promise<string>(() => {});
					return Promise.resolve(`grant ${id}`);
				},
				counted: 3,
			},
			now: () => Promise.resolve(new Date(0)),
		};
		let told = spyOn(console, "error").mockImplementation(() => {});
		let within = answeringWithin(20, "PostgreSQL didn't answer an OAuth request", 3)(store);
		expect(await within.oauth.grant("a")).toBe("grant a");
		expect(within.oauth.counted).toBe(3);
		expect(await within.now()).toEqual(new Date(0));
		let late = await within.oauth.grant("hangs").catch(err => err);
		expect(late).toBeInstanceOf(StorageError);
		expect((late as StorageError).failure).toBe("unavailable");
		// A second call past its deadline in the same hang isn't told again.
		await within.oauth.grant("hangs").catch(() => {});
		expect(told.mock.calls.map(call => String(call[0]))).toEqual([
			"chopin: PostgreSQL didn't answer an OAuth request within 0.02 s; answering 503 with Retry-After until it does",
		]);
		// A late answer doesn't end the hang: only one in time does.
		held.resolve("late");
		await Bun.sleep(1);
		await within.oauth.grant("hangs-again").catch(() => {});
		expect(told.mock.calls).toHaveLength(1);
		// Answered in time again, the next hang is told again.
		await within.oauth.grant("b");
		let still = Promise.withResolvers<string>();
		store.oauth.grant = () => still.promise;
		await within.oauth.grant("c").catch(() => {});
		expect(told.mock.calls).toHaveLength(2);
		// A late failure is dropped without an unhandled rejection.
		still.reject(new Error("connection reset"));
		await Bun.sleep(1);
		told.mockRestore();
		expect(calls).toEqual(["a", "hangs", "hangs", "hangs-again", "b"]);
	});
});

describe("a store's calls during a hang", () => {
	it("are bounded: as many under way as the bound, one more fails at once without being made", async () => {
		let held = Promise.withResolvers<void>();
		let made: number[] = [];
		let store = {
			write: async (row: number) => {
				made.push(row);
				await held.promise;
				return row;
			},
		};
		let within = answeringWithin(1_000, "PostgreSQL didn't answer", 2)(store);
		let first = within.write(1);
		let second = within.write(2);
		expect(await within.write(3).catch(err => err)).toBeInstanceOf(StorageError);
		expect(made).toEqual([1, 2]);
		held.resolve();
		expect(await Promise.all([first, second])).toEqual([1, 2]);
	});

	it("are made one at a time, any other failing at once without being made, until one answers in time", async () => {
		let held = Promise.withResolvers<void>();
		let made: number[] = [];
		let store = {
			write: async (row: number) => {
				made.push(row);
				if (row < 10) await held.promise;
				return row;
			},
		};
		let told = spyOn(console, "error").mockImplementation(() => {});
		let within = answeringWithin(10, "PostgreSQL didn't answer", 5)(store);
		// Two calls pass their deadline: a hang begins. One call is made, and another made meanwhile
		// fails at once; that one hangs too.
		await Promise.all([within.write(1), within.write(2)].map(call => call.catch(() => {})));
		let probing = within.write(4).catch(err => err);
		expect(await within.write(5).catch(err => err)).toBeInstanceOf(StorageError);
		expect(await probing).toBeInstanceOf(StorageError);
		expect(made).toEqual([1, 2, 4]);
		// Late answers don't end the hang; the next call made answers in time, and ends it.
		held.resolve();
		await Bun.sleep(1);
		expect(await within.write(11)).toBe(11);
		expect(await Promise.all([within.write(12), within.write(13)])).toEqual([12, 13]);
		expect(made).toEqual([1, 2, 4, 11, 12, 13]);
		told.mockRestore();
	});
});

describe("a hang's end", () => {
	it("comes as one call answers in time, though calls stuck since never answer, while fewer are stuck than the bound", async () => {
		let stuck = true;
		let made: number[] = [];
		let store = {
			read: (row: number) => {
				made.push(row);
				return stuck ? new Promise<number>(() => {}) : Promise.resolve(row);
			},
			// A method that answers at once answers a promise here, an optional one too.
			size: () => 3,
			empty: (() => false) as (() => boolean) | undefined,
		};
		let told = spyOn(console, "error").mockImplementation(() => {});
		let within = answeringWithin(10, "PostgreSQL didn't answer", 3)(store);
		// Two calls stuck for good on connections PostgreSQL never answers again.
		await Promise.all([within.read(1), within.read(2)].map(call => call.catch(() => {})));
		// PostgreSQL answers new calls again: the next one made answers in time, and ends the hang.
		stuck = false;
		expect(await within.read(3)).toBe(3);
		expect(await within.size()).toBe(3);
		let empty: Promise<boolean> | undefined = within.empty?.();
		expect(await empty).toBe(false);
		expect(made).toEqual([1, 2, 3]);
		told.mockRestore();
	});

	it("waits, while as many as the bound are stuck, for some to answer: none is made meanwhile", async () => {
		let held = Promise.withResolvers<void>();
		let made: number[] = [];
		let store = {
			read: async (row: number) => {
				made.push(row);
				if (row < 3) await held.promise;
				return row;
			},
		};
		let told = spyOn(console, "error").mockImplementation(() => {});
		let within = answeringWithin(10, "PostgreSQL didn't answer", 2)(store);
		await Promise.all([within.read(1), within.read(2)].map(call => call.catch(() => {})));
		// Both still stuck: nothing more is made, so nothing more can land later.
		await Bun.sleep(25);
		expect(await within.read(3).catch(err => err)).toBeInstanceOf(StorageError);
		expect(made).toEqual([1, 2]);
		// They answer: calls are made again.
		held.resolve();
		await Bun.sleep(1);
		expect(await within.read(4)).toBe(4);
		expect(made).toEqual([1, 2, 4]);
		told.mockRestore();
	});
});

describe("a long hang", () => {
	/**
	 * A store whose connections all stay stuck until they are reopened: what was under way on them
	 * then fails, and calls made since answer.
	 */
	function stuckConnections() {
		let pool = 1;
		let failStuck: (() => void)[] = [];
		let made: string[] = [];
		let reopened: number[] = [];
		let store = {
			read: (row: number) => {
				made.push(`${row}@${pool}`);
				if (pool > 1) return Promise.resolve(row);
				return new Promise<number>((_, reject) => {
					failStuck.push(() => reject(new Error("connection closed")));
				});
			},
		};
		let recycle = async () => {
			reopened.push(performance.now());
			pool++;
			for (let fail of failStuck.splice(0)) fail();
		};
		return { store, recycle, made, reopened };
	}

	it("reopens the connections its calls are made on once it has lasted the bound, and serves again", async () => {
		let { store, recycle, made, reopened } = stuckConnections();
		let told = spyOn(console, "error").mockImplementation(() => {});
		let within = answeringWithin(10, "PostgreSQL didn't answer", 64, {
			recycle,
			recycleAfterMs: 100,
		})(store);
		let started = performance.now();
		// Calls keep coming while the hang lasts: each is made or refused, and fails as unavailable.
		let row = 0;
		while (!reopened.length && performance.now() - started < 1_000) {
			expect(await within.read(++row).catch(err => err)).toBeInstanceOf(StorageError);
			await Bun.sleep(5);
		}
		expect(reopened).toHaveLength(1);
		expect(reopened[0]! - started).toBeGreaterThanOrEqual(100);
		let lines = told.mock.calls.map(call => String(call[0]));
		expect(lines[0]).toBe(
			"chopin: PostgreSQL didn't answer within 0.01 s; answering 503 with Retry-After until it does",
		);
		expect(lines.slice(1)).toHaveLength(1);
		expect(lines[1]).toMatch(
			/^chopin: PostgreSQL didn't answer for \d+(\.\d)? s; reopening the connections its calls are made on$/,
		);
		// The connections reopened, calls are answered again, and the hang is over.
		await Bun.sleep(1);
		expect(await within.read(1_000)).toBe(1_000);
		expect(made.at(-1)).toBe("1000@2");
		expect(reopened).toHaveLength(1);
		told.mockRestore();
	});

	it("reopens them though as many calls as the bound are stuck, when every call is refused unmade", async () => {
		let { store, recycle, made, reopened } = stuckConnections();
		let told = spyOn(console, "error").mockImplementation(() => {});
		let within = answeringWithin(10, "PostgreSQL didn't answer", 2, {
			recycle,
			recycleAfterMs: 50,
		})(store);
		await Promise.all([within.read(1), within.read(2)].map(call => call.catch(() => {})));
		// Both stuck: every call is refused without being made, until the bound has passed.
		expect(await within.read(3).catch(err => err)).toBeInstanceOf(StorageError);
		expect(reopened).toHaveLength(0);
		await Bun.sleep(60);
		expect(await within.read(4).catch(err => err)).toBeInstanceOf(StorageError);
		expect(reopened).toHaveLength(1);
		// Reopened, the stuck calls fail, and the next is made on a new connection and answered.
		await Bun.sleep(1);
		expect(await within.read(5)).toBe(5);
		expect(made).toEqual(["1@1", "2@1", "5@2"]);
		told.mockRestore();
	});

	it("reopens them again each bound while the hang lasts, and not before", async () => {
		let reopened: number[] = [];
		let store = { read: () => new Promise<number>(() => {}) };
		let told = spyOn(console, "error").mockImplementation(() => {});
		let within = answeringWithin(10, "PostgreSQL didn't answer", 64, {
			recycle: async () => {
				reopened.push(performance.now());
			},
			recycleAfterMs: 60,
		})(store);
		// The hang begins as the first call passes its deadline.
		await within.read().catch(() => {});
		let began = performance.now();
		while (reopened.length < 3 && performance.now() - began < 2_000) {
			await within.read().catch(() => {});
		}
		expect(reopened).toHaveLength(3);
		// Each a bound after the hang began, or after the one before.
		let gaps = reopened.map((at, index) => at - (index ? reopened[index - 1]! : began));
		for (let gap of gaps) expect(gap).toBeGreaterThanOrEqual(55);
		told.mockRestore();
	});
});
