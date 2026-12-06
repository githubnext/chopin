import { expect } from "bun:test";

/**
 * Preloaded into every `bun test` process (bunfig.toml). Bun's `toMatchObject` accepts any `Date`
 * where the expected object has a `Date` (`expect({ at: new Date(0) }).toMatchObject({ at: new
 * Date(5) })` passes), so a time checked that way is never checked. This makes such a call fail,
 * naming the fix, instead of passing whatever the time is.
 */
function hasDate(value: unknown, seen = new Set<unknown>()): boolean {
	if (value instanceof Date) return true;
	if (!value || typeof value !== "object" || seen.has(value)) return false;
	seen.add(value);
	return Reflect.ownKeys(value).some(key =>
		hasDate((value as Record<PropertyKey, unknown>)[key], seen)
	);
}

const matchers = Object.getPrototypeOf(expect(undefined)) as {
	toMatchObject: (this: unknown, expected: unknown) => unknown;
};
const toMatchObject = matchers.toMatchObject;

matchers.toMatchObject = function(this: unknown, expected: unknown) {
	if (hasDate(expected)) {
		throw new Error(
			"toMatchObject passes any Date for a Date, so this time is never compared. Compare it with "
				+ "toEqual: the whole object, the field itself, or expect.objectContaining({ ... }).",
		);
	}
	return toMatchObject.call(this, expected);
};
