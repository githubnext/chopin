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
	it("are made one at a time, any other failing at once without being made, and all of them bounded", async () => {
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
		let within = answeringWithin(10, "PostgreSQL didn't answer", 2)(store);
		// Two calls at once, both late: a hang begins.
		await Promise.all([within.write(1), within.write(2)].map(call => call.catch(() => {})));
		// Two are still under way: the bound holds, and the third isn't made.
		expect(await within.write(3).catch(err => err)).toBeInstanceOf(StorageError);
		expect(made).toEqual([1, 2]);
		// They answer late; the hang goes on. One call at a time is made, and it hangs too.
		held.resolve();
		await Bun.sleep(1);
		let again = Promise.withResolvers<void>();
		held = again;
		let probing = within.write(4).catch(err => err);
		expect(await within.write(5).catch(err => err)).toBeInstanceOf(StorageError);
		expect(await probing).toBeInstanceOf(StorageError);
		expect(made).toEqual([1, 2, 4]);
		// That one answers late; the next one made answers in time, and ends the hang.
		again.resolve();
		await Bun.sleep(1);
		expect(await within.write(11)).toBe(11);
		expect(await Promise.all([within.write(12), within.write(13)])).toEqual([12, 13]);
		expect(made).toEqual([1, 2, 4, 11, 12, 13]);
		told.mockRestore();
	});
});
