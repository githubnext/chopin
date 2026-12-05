import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { PLAN_STATES } from "./states";

/** The key of every node state the dialect's source declares. */
function declared(): string[] {
	let source = join(import.meta.dir, "..");
	let keys: string[] = [];
	for (let file of readdirSync(source, { recursive: true }) as string[]) {
		if (!/\.tsx?$/.test(file) || /\.test(-fixtures)?\.ts$/.test(file)) continue;
		for (
			let match of readFileSync(join(source, file), "utf8").matchAll(/createState\(\s*"([^"]+)"/g)
		) {
			keys.push(match[1]!);
		}
	}
	return keys.sort();
}

describe("the node states a moving block keeps", () => {
	it("are every state the dialect declares", () => {
		expect([...PLAN_STATES.keys()].sort()).toEqual(declared());
	});
});
