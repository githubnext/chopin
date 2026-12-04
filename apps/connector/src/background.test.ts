import { afterEach, expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { background, every, later } from "./background";

let restore: Array<() => void> = [];
afterEach(() => {
	for (let step of restore.splice(0)) step();
});

/** What chopin says on stderr. */
function said() {
	let lines: string[] = [];
	let spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
		lines.push(args.join(" "));
	});
	restore.push(() => spy.mockRestore());
	return lines;
}

test("every promise chopin doesn't wait on, and every timer's callback, goes through background, so none rejects or throws unhandled", () => {
	let found: string[] = [];
	for (let name of readdirSync(import.meta.dir)) {
		if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue;
		let lines = readFileSync(join(import.meta.dir, name), "utf8").split("\n");
		lines.forEach((line, index) => {
			// Comments, and the C# windows-tools.ts compiles, aren't chopin's TypeScript.
			if (/^\s*(\*|\/\/|\/\*)/.test(line) || /\b(static|public|private) void\b/.test(line)) return;
			let at = `${name}:${index + 1}: ${line.trim()}`;
			if (/\bvoid\s+(?=[\w$([!])/.test(line)) found.push(`void ${at}`);
			if (name !== "background.ts" && /\bset(Timeout|Interval)\(/.test(line)) {
				found.push(`timer ${at}`);
			}
			if (/\.finally\(/.test(line)) found.push(`finally ${at}`);
		});
	}
	expect(found).toEqual([]);
});

test("a background promise that rejects, or a callback that throws, is said, and nothing goes unhandled", async () => {
	let lines = said();
	background("end the launch", Promise.reject(new Error("EBUSY: resource busy")));
	background("check the folder", () => {
		throw new Error("Windows error 5");
	});
	background("ask Chopin", async () => {
		throw new Error("offline");
	});
	let ran = Promise.withResolvers<void>();
	let timer = later("renew the token", 1, () => {
		ran.resolve();
		throw new Error("refused");
	});
	restore.push(() => clearTimeout(timer));
	await ran.promise;
	let ticks = 0;
	let twice = Promise.withResolvers<void>();
	let interval = every("check the drain", 1, async () => {
		if (++ticks === 2) twice.resolve();
		throw new Error("unreadable");
	});
	restore.push(() => clearInterval(interval));
	await twice.promise;
	await Bun.sleep(5);
	expect(lines).toContain("chopin couldn't end the launch (EBUSY: resource busy), and goes on.");
	expect(lines).toContain("chopin couldn't check the folder (Windows error 5), and goes on.");
	expect(lines).toContain("chopin couldn't ask Chopin (offline), and goes on.");
	expect(lines).toContain("chopin couldn't renew the token (refused), and goes on.");
	expect(lines.filter(line => line.includes("check the drain")).length).toBeGreaterThanOrEqual(2);
});
