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
					return id === "hangs" ? held.promise : Promise.resolve(`grant ${id}`);
				},
				counted: 3,
			},
			now: () => Promise.resolve(new Date(0)),
		};
		let told = spyOn(console, "error").mockImplementation(() => {});
		let within = answeringWithin(20, "PostgreSQL didn't answer an OAuth request")(store);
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
		// Answered in time again, the next hang is told again.
		await within.oauth.grant("b");
		await within.oauth.grant("hangs").catch(() => {});
		expect(told.mock.calls).toHaveLength(2);
		told.mockRestore();
		// The late call goes on, and its answer is dropped without an unhandled rejection.
		held.resolve("late");
		expect(calls).toEqual(["a", "hangs", "hangs", "b", "hangs"]);
	});
});
