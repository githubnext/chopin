import { afterAll, beforeEach } from "bun:test";

/**
 * Preloaded into every `bun test` process (bunfig.toml): fails the test file that leaves a standard
 * global of the process changed, and names it. CI runs every file of a shard in a few shared processes
 * (`--parallel --no-isolate`), so a file that freezes Math, as running a just-bash sandbox in the
 * process does for good, or leaves `Math.random` or `Date.now` stood in for, breaks whichever file
 * runs after it there, far from the cause.
 *
 * Each file is checked once it is over: with `--parallel`, Bun runs this module's `afterAll` after
 * every file; without it, after the last, and each earlier file is checked as the next one starts.
 */
const NAMES = ["Math", "JSON", "Object", "Array", "Date", "Promise", "Reflect"] as const;

type Property = { held: unknown[]; flags: unknown[] };
type Shape = {
	frozen: boolean;
	sealed: boolean;
	extensible: boolean;
	keys: Map<PropertyKey, Property>;
};

function watched(): [string, object][] {
	let found: [string, object][] = [];
	for (let name of NAMES) {
		let value = (globalThis as unknown as Record<string, object>)[name]!;
		found.push([name, value]);
		let prototype = (value as { prototype?: unknown }).prototype;
		if (typeof value === "function" && prototype && typeof prototype === "object") {
			found.push([`${name}.prototype`, prototype]);
		}
	}
	return found;
}

function shapeOf(target: object): Shape {
	let keys = new Map<PropertyKey, Property>();
	for (let key of Reflect.ownKeys(target)) {
		let property = Object.getOwnPropertyDescriptor(target, key)!;
		keys.set(
			key,
			"value" in property
				? { held: [property.value], flags: [property.writable, property.configurable] }
				: { held: [property.get, property.set], flags: [property.configurable] },
		);
	}
	return {
		frozen: Object.isFrozen(target),
		sealed: Object.isSealed(target),
		extensible: Object.isExtensible(target),
		keys,
	};
}

function snapshot(): Map<string, Shape> {
	return new Map(watched().map(([name, target]) => [name, shapeOf(target)]));
}

let same = (a: unknown[], b: unknown[]) =>
	a.length === b.length && a.every((value, index) => value === b[index]);

function changes(before: Map<string, Shape>): string[] {
	let found: string[] = [];
	for (let [name, target] of watched()) {
		let was = before.get(name)!;
		let now = shapeOf(target);
		// Freezing or sealing makes every property read-only or fixed, which says it all.
		let locked = was.frozen !== now.frozen || was.sealed !== now.sealed;
		if (was.frozen !== now.frozen) found.push(`${name} ${now.frozen ? "frozen" : "thawed"}`);
		else if (was.sealed !== now.sealed) found.push(`${name} ${now.sealed ? "sealed" : "unsealed"}`);
		else if (was.extensible !== now.extensible) found.push(`${name} closed to new properties`);
		for (let key of new Set([...was.keys.keys(), ...now.keys.keys()])) {
			let a = was.keys.get(key);
			let b = now.keys.get(key);
			let property = `${name}.${String(key)}`;
			if (!a) found.push(`${property} added`);
			else if (!b) found.push(`${property} removed`);
			else if (!same(a.held, b.held)) found.push(`${property} replaced`);
			else if (!locked && !same(a.flags, b.flags)) found.push(`${property} redefined`);
		}
	}
	return found;
}

let baseline = snapshot();
let file = Bun.main;

function check(left: string): void {
	let found = changes(baseline);
	if (found.length === 0) return;
	// Each change is told once, by the file that made it.
	baseline = snapshot();
	throw new Error(
		`${left} left this test process's standard globals changed, for every file after it here: ${
			found.join(", ")
		}`,
	);
}

beforeEach(() => {
	if (Bun.main === file) return;
	let left = file;
	file = Bun.main;
	check(left);
});
afterAll(() => check(Bun.main));
