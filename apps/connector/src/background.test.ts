import { afterEach, expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { background, every, later } from "./background";
import { unwatched } from "./testing/unwatched";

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

/** chopin's own TypeScript under `folder`, however deep: not its tests, nor what they stand in with. */
function sources(folder: string): string[] {
	return readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
		let path = join(folder, entry.name);
		if (entry.isDirectory()) return entry.name === "testing" ? [] : sources(path);
		return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
	});
}

test("every promise chopin doesn't wait on, and every timer's callback, goes through background, so none rejects or throws unhandled", () => {
	let found = sources(import.meta.dir).flatMap(path =>
		unwatched(
			readFileSync(path, "utf8"),
			relative(import.meta.dir, path),
			basename(path) === "background.ts",
		)
	);
	expect(found).toEqual([]);
});

test("the scan of chopin's source finds work started beside it however it is written", () => {
	let source = [
		'import { setTimeout as sleep } from "node:timers/promises";',
		'import { nextTick } from "node:process";',
		"let wait = setTimeout;",
		"globalThis.setTimeout(() => {}, 1);",
		'globalThis["setInterval"](() => {}, 1);',
		"setImmediate(() => {});",
		"queueMicrotask(() => {});",
		"process.nextTick(() => {});",
		"let { setInterval: tick } = globalThis;",
		"void work();",
		"work().finally(() => {});",
		"work().then(() => {});",
		"work().catch(error => console.error(error));",
		'emitter.on("data", async () => {});',
		"let relay = async () => {};",
		'socket.once("close", relay);',
		'signal.addEventListener("abort", async function () {});',
		// None of these starts anything unwatched.
		"let timer: ReturnType<typeof setTimeout> | undefined;",
		"clearTimeout(timer);",
		'background("relay", work().then(() => {}, () => {}));',
		"let later = work().then(() => 1);",
		'emitter.on("data", chunk => background("relay", relay(chunk)));',
		"let options = { setTimeout: 1 };",
		"await work().catch(() => {});",
		"read.catch(() => {});",
	].join("\n");
	expect(unwatched(source, "probe.ts")).toEqual([
		"timer probe.ts:1",
		"timer probe.ts:2",
		"timer probe.ts:3",
		"timer probe.ts:4",
		"timer probe.ts:5",
		"timer probe.ts:6",
		"timer probe.ts:7",
		"timer probe.ts:8",
		"timer probe.ts:9",
		"void probe.ts:10",
		"floating probe.ts:11",
		"finally probe.ts:11",
		"floating probe.ts:12",
		"floating probe.ts:13",
		"async listener probe.ts:14",
		"async listener probe.ts:16",
		"async listener probe.ts:17",
	]);
	// background.ts, where timers are made, may name them.
	expect(unwatched("let t = setTimeout(() => {}, 1);", "background.ts", true)).toEqual([]);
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
