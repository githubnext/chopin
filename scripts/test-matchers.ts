import { expect } from "bun:test";
import { types } from "node:util";

/**
 * Preloaded into every `bun test` process (bunfig.toml). Bun's `toMatchObject` never compares two
 * kinds of value in the expected object: a `Date` passes for any `Date`, from any realm
 * (`expect({ at: new Date(0) }).toMatchObject({ at: new Date(5) })` passes), and a `Map` or a `Set`
 * passes whatever its entries. A call whose expected value holds one fails here, naming the fix,
 * instead of checking nothing.
 *
 * It looks where Bun's matcher looks, and changes nothing there: own enumerable properties that
 * hold data, through arrays and plain objects (not typed arrays' bytes). It never calls a getter or
 * a proxy's trap, so a value behind either isn't seen. Asymmetric matchers such as
 * `expect.objectContaining` hold no own properties, and compare dates themselves.
 */
function uncompared(
	value: unknown,
	seen = new Set<object>(),
): "a Date" | "a Map" | "a Set" | undefined {
	if (types.isDate(value)) return "a Date";
	if (types.isMap(value)) return "a Map";
	if (types.isSet(value)) return "a Set";
	if (!value || typeof value !== "object" || types.isProxy(value) || ArrayBuffer.isView(value)) {
		return undefined;
	}
	if (seen.has(value)) return undefined;
	seen.add(value);
	for (let key of Reflect.ownKeys(value)) {
		let property = Object.getOwnPropertyDescriptor(value, key);
		if (!property?.enumerable || !("value" in property)) continue;
		let found = uncompared(property.value, seen);
		if (found) return found;
	}
	return undefined;
}

const matchers = Object.getPrototypeOf(expect(undefined)) as {
	toMatchObject: (this: unknown, expected: unknown) => unknown;
};
const toMatchObject = matchers.toMatchObject;

function refusal(found: "a Date" | "a Map" | "a Set"): Error {
	if (found === "a Date") {
		return new Error(
			"toMatchObject passes any Date for a Date, so this time is never compared. Compare it with "
				+ "toEqual: the whole object, the field itself, or expect.objectContaining({ ... }).",
		);
	}
	return new Error(
		`toMatchObject passes ${found} whatever its entries, so they are never compared. Compare it `
			+ "with toEqual: the whole object, the field itself, or expect.objectContaining({ ... }).",
	);
}

matchers.toMatchObject = function(this: unknown, expected: unknown) {
	let found = uncompared(expected);
	if (!found) return toMatchObject.call(this, expected);
	// Bun's own matcher still runs first: under `.resolves` or `.rejects` it waits for the promise it
	// was given, so none is left rejected unobserved. Its verdict, either way, gives way to the refusal.
	try {
		toMatchObject.call(this, expected);
	} catch {
		throw refusal(found);
	}
	throw refusal(found);
};
