import { describe, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";

/** Bun's message is its own; the preload's names the fix. */
const OURS = /toMatchObject passes/;

function thrown(run: () => unknown): string | undefined {
	try {
		run();
	} catch (err) {
		return String(err);
	}
	return undefined;
}

describe("toMatchObject, preloaded from scripts/test-matchers.ts", () => {
	test("refuses a Date anywhere it would compare one: top level, nested, in an array, from another realm", () => {
		let at = new Date(0);
		for (
			let expected of [
				at,
				{ at },
				{ deep: { at } },
				{ list: [{ at }] },
				{ at: runInNewContext("new Date(0)") as Date },
			]
		) {
			expect(thrown(() => expect(structuredClone(expected)).toMatchObject(expected))).toMatch(
				"so this time is never compared",
			);
		}
	});

	test("refuses a Map or a Set, whose entries it never compares", () => {
		expect(thrown(() => expect({ by: new Map([[1, 2]]) }).toMatchObject({ by: new Map([[1, 3]]) })))
			.toMatch("passes a Map whatever its entries");
		expect(thrown(() => expect({ ids: new Set([1]) }).toMatchObject({ ids: new Set([2]) })))
			.toMatch("passes a Set whatever its entries");
	});

	test("refuses them under .not and .rejects too", async () => {
		expect(thrown(() => expect({ a: 1 }).not.toMatchObject({ at: new Date(0) }))).toMatch(OURS);
		let failure = Promise.reject({ at: new Date(0) });
		failure.catch(() => {});
		let rejected = async () => await expect(failure).rejects.toMatchObject({ at: new Date(0) });
		await expect(rejected()).rejects.toThrow(OURS);
	});

	test("leaves an assertion without one as Bun has it, passing or failing", () => {
		expect({ id: "a", n: 1, list: [1, 2], bytes: new Uint8Array([1, 2]) }).toMatchObject({
			id: "a",
			list: [1, 2],
			bytes: new Uint8Array([1, 2]),
		});
		let failed = thrown(() => expect({ id: "a" }).toMatchObject({ id: "b" }));
		expect(failed).toBeDefined();
		expect(failed).not.toMatch(OURS);
		// Asymmetric matchers compare dates themselves, so a date inside one is fine.
		expect({ at: new Date(0) }).toMatchObject({ at: expect.objectContaining({}) });
		expect(thrown(() =>
			expect({ x: { at: new Date(0) } }).toMatchObject({
				x: expect.objectContaining({ at: new Date(5) }),
			})
		)).not.toMatch(OURS);
	});

	test("calls no getter of the expected value that Bun doesn't call, and each one Bun calls once", () => {
		let reads = 0;
		let expected = {
			get id() {
				reads++;
				return "a";
			},
		};
		Object.defineProperty(expected, "hidden", {
			enumerable: false,
			get() {
				throw new Error("a hidden getter was read");
			},
		});
		expect({ id: "a" }).toMatchObject(expected);
		expect(reads).toBe(1);
	});
});
