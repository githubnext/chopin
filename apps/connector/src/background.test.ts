import { afterEach, expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { atMost, background, every, later } from "./background";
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

test(
	"every promise chopin doesn't wait on, and every timer's callback, goes through background, so none rejects or throws unhandled",
	() => {
		let found = sources(import.meta.dir).flatMap(path =>
			unwatched(
				readFileSync(path, "utf8"),
				relative(import.meta.dir, path),
				basename(path) === "background.ts",
			)
		);
		expect(found).toEqual([]);
	},
	60_000,
);

test("the scan of chopin's source finds work started beside it however it is written", () => {
	// Each line of a module, with what the scan finds on it.
	let lines: Array<[string, string[]]> = [
		['import { setTimeout as sleep } from "node:timers/promises";', ["timer"]],
		['import { nextTick } from "node:process";', ["timer"]],
		["let wait = setTimeout;", ["timer"]],
		["globalThis.setTimeout(() => {}, 1);", ["timer"]],
		['globalThis["setInterval"](() => {}, 1);', ["timer"]],
		["setImmediate(() => {});", ["timer"]],
		["queueMicrotask(() => {});", ["timer"]],
		["process.nextTick(() => {});", ["timer"]],
		["let { setInterval: tick } = globalThis;", ["timer"]],
		['let { ["setTimeout"]: once } = globalThis;', ["timer"]],
		["let { [`setImmediate`]: soon } = globalThis;", ["timer"]],
		['let key = "setTimeout"; globalThis[key](() => {}, 1);', ["timer"]],
		['export * from "node:timers";', ["timer"]],
		['export * as clocks from "timers";', ["timer"]],
		['export { setInterval as every } from "node:timers";', ["timer"]],
		['await import("node:timers");', ["timer"]],
		['let where = "node:timers"; await import(where);', ["timer"]],
		['require("timers");', ["timer"]],
		["void work();", ["void"]],
		["work().finally(() => {});", ["floating", "finally"]],
		["work().then(() => {});", ["floating"]],
		["work().catch(error => console.error(error));", ["floating"]],
		["ready && work().then(() => {});", ["floating"]],
		["ok ? work().then(() => {}) : undefined;", ["floating"]],
		["(work().catch(error => console.error(error)), done());", ["floating"]],
		["!work().then(() => {});", ["floating"]],
		["for (;; work().then(() => {})) break;", ["floating"]],
		["if (work().then(() => {})) done();", ["floating"]],
		["while (work().catch(error => console.error(error))) break;", ["floating"]],
		["do done(); while (work().then(() => {}));", ["floating"]],
		["for (; work().then(() => {}); ) break;", ["floating"]],
		['emitter.on("data", async () => {});', ["async listener"]],
		["let relay = async () => {};", []],
		['socket.once("close", relay);', ["async listener"]],
		['signal.addEventListener("abort", async function () {});', ["async listener"]],
		['let first = async () => {}; let second = first; emitter.on("x", second);', [
			"async listener",
		]],
		['let changed = () => {}; changed = async () => {}; emitter.on("y", changed);', [
			"async listener",
		]],
		['class Relay { async handle() {} start(e) { e.on("x", this.handle.bind(this)); } }', [
			"async listener",
		]],
		['class Kept { handle = async () => {}; start(e) { e.once("x", this.handle); } }', [
			"async listener",
		]],
		// None of these starts anything unwatched.
		['{ let handler = async () => {}; } let handler = () => {}; emitter.on("z", handler);', []],
		['import type { TimerOptions } from "node:timers";', []],
		['import { type TimerOptions as Options } from "node:timers";', []],
		['export { type TimerOptions } from "node:timers";', []],
		['export type { TimerOptions as Kept } from "node:timers";', []],
		["let timer: ReturnType<typeof setTimeout> | undefined;", []],
		["clearTimeout(timer);", []],
		['background("relay", work().then(() => {}, () => {}));', []],
		["let later = work().then(() => 1);", []],
		["let kept = ready && work().then(() => 1);", []],
		["await (ready && work().then(() => 1));", []],
		['emitter.on("data", chunk => background("relay", relay(chunk)));', []],
		["let options = { setTimeout: 1 };", []],
		["await work().catch(() => {});", []],
		["read.catch(() => {});", []],
	];
	let found = unwatched(lines.map(([line]) => line).join("\n"), "probe.ts");
	expect(found.toSorted()).toEqual(
		lines.flatMap(([, kinds], index) => kinds.map(kind => `${kind} probe.ts:${index + 1}`))
			.toSorted(),
	);
	// background.ts, where timers are made, may name them.
	expect(unwatched("let t = setTimeout(() => {}, 1);", "background.ts", true)).toEqual([]);
}, 60_000);

test(
	"a background promise that rejects, or a callback that throws, is said, and nothing goes unhandled",
	async () => {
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
	},
	60_000,
);

test(
	"a wait of at most so long ends with what it waited on, or with nothing once the time is up",
	async () => {
		expect(await atMost(Promise.resolve("exited"), 60_000)).toBe("exited");
		expect(await atMost(new Promise(() => {}), 1)).toBeUndefined();
		await expect(atMost(Promise.reject(new Error("refused")), 60_000)).rejects.toThrow("refused");
	},
	60_000,
);

test(
	"a wait of at most so long that is over leaves no timer to keep chopin's process alive",
	async () => {
		// Ended by what it waited on, and by failing, each well before a minute: the process ends then, not
		// once the minute is up.
		let child = Bun.spawn([
			process.execPath,
			"-e",
			`import { atMost } from ${JSON.stringify(join(import.meta.dir, "background.ts"))};
		await atMost(Promise.resolve(), 60_000);
		await atMost(Promise.reject(new Error("refused")), 60_000).catch(() => {});`,
		], { stdout: "ignore", stderr: "pipe" });
		let ended = await Promise.race([child.exited, Bun.sleep(30_000).then(() => "still running")]);
		child.kill("SIGKILL");
		expect(ended, await new Response(child.stderr).text()).toBe(0);
	},
	60_000,
);
