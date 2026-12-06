import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { EXTERNAL_CALLS, SUPERSEDED, whileStill } from "./external-calls";

/** Every server source file, tests and fixtures left out. */
function sources(dir = import.meta.dir): string[] {
	return readdirSync(dir).flatMap(name => {
		let path = join(dir, name);
		if (statSync(path).isDirectory()) return sources(path);
		return name.endsWith(".ts") && !/\.test(-fixtures)?\.ts$/.test(name) ? [path] : [];
	});
}

const yes = () => true;
const no = () => false;

/** How each external call is made, raw: each must sit inside `whileStill`'s call. */
const RAW = [/\brefresh\(current\.refreshToken\)/, /\brefreshSignIn\(/, /\.ensureLogin\(/];

describe("calls that can't be undone", () => {
	it("go out only through whileStill, each by its registered name", () => {
		let unguarded: string[] = [];
		let named = new Set<string>();
		for (let path of sources()) {
			let text = readFileSync(path, "utf8");
			for (let match of text.matchAll(/whileStill\(\s*"([a-z-]+)"/g)) named.add(match[1]!);
			let lines = text.split("\n");
			for (let [index, line] of lines.entries()) {
				if (!RAW.some(pattern => pattern.test(line))) continue;
				if (/^\s*(export )?(async )?function |^\s*\*|^\s*\/\/|^import /.test(line)) continue;
				let before = lines.slice(Math.max(0, index - 16), index + 1).join("\n");
				if (!/whileStill\(\s*"[a-z-]+",/.test(before)) unguarded.push(`${path}:${index + 1}`);
			}
		}
		expect(unguarded).toEqual([]);
		expect([...named].sort()).toEqual([...EXTERNAL_CALLS].sort());
	});

	it("are not made, and say superseded, when the writer, the sign-in or the stored record changed", async () => {
		let made = 0;
		let call = async () => ++made;
		expect(await whileStill("github-refresh", { writer: no, current: yes }, call)).toBe(SUPERSEDED);
		expect(await whileStill("github-refresh", { writer: yes, current: no }, call)).toBe(SUPERSEDED);
		expect(
			await whileStill(
				"github-refresh",
				{ stored: async () => false, writer: yes, current: yes },
				call,
			),
		).toBe(SUPERSEDED);
		// The writer stops while storage is read again: checked after the read, nothing goes out.
		let writer = true;
		expect(
			await whileStill("github-refresh", {
				stored: async () => {
					writer = false;
					return true;
				},
				writer: () => writer,
				current: yes,
			}, call),
		).toBe(SUPERSEDED);
		expect(made).toBe(0);
		expect(await whileStill("github-refresh", { writer: yes, current: yes }, call)).toBe(1);
	});
});
