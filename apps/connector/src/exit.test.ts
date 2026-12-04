import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { endWhole, exitsWhole, setExitCode } from "./exit";
import { appendOutput } from "./main";

afterEach(() => setExitCode(0));

test("on Windows an exit code above a byte isn't one a process Bun runs ends with whole; elsewhere every code is", () => {
	expect([exitsWhole(3010, "win32"), exitsWhole(256, "win32"), exitsWhole(-1, "win32")])
		.toEqual([false, false, false]);
	expect([exitsWhole(0, "win32"), exitsWhole(1, "win32"), exitsWhole(255, "win32")])
		.toEqual([true, true, true]);
	expect([exitsWhole(3010, "linux"), exitsWhole(3010, "darwin")]).toEqual([true, true]);
});

test("chopin ends with 3010 whole on Windows, though Bun's process.exitCode keeps 194: through ExitProcess, after its exit listeners heard it", async () => {
	let heard: number[] = [];
	let listen = (code: number) => heard.push(code);
	process.on("exit", listen);
	try {
		let ended: number[] = [];
		setExitCode(3010);
		expect(process.exitCode).toBe(194);
		await endWhole({ platform: "win32", exit: code => ended.push(code) });
		expect({ heard, ended }).toEqual({ heard: [3010], ended: [3010] });
	} finally {
		process.off("exit", listen);
	}
});

test("a code Bun keeps whole is left to Bun's own end, so what still runs finishes first", async () => {
	let ended: number[] = [];
	for (let [code, platform] of [[1, "win32"], [0, "win32"], [3010, "linux"]] as const) {
		setExitCode(code);
		await endWhole({ platform, exit: code => ended.push(code) });
	}
	expect(ended).toEqual([]);
});

test(
	"every command sets its exit code through setExitCode, never through process.exitCode, which Bun keeps a byte of",
	() => {
		let sources = (dir: string): string[] =>
			readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
				entry.isDirectory()
					? entry.name === "testing" ? [] : sources(join(dir, entry.name))
					: entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")
					? [join(dir, entry.name)]
					: []
			);
		let setting = sources(import.meta.dir)
			.filter(file => file !== join(import.meta.dir, "exit.ts"))
			.filter(file =>
				/\bprocess\.exitCode\s*(?:\?\?|\|\||&&)?=(?!=)/.test(readFileSync(file, "utf8"))
			);
		expect(setting).toEqual([]);
	},
	60_000,
);

test("the Windows service's log, which stands in for standard output and error, says each write is done, so the flush before an end never waits forever", async () => {
	let folder = mkdtempSync(join(tmpdir(), "chopin-exit-"));
	let log = join(folder, "chopin.log");
	let kept = [process.stdout.write, process.stderr.write] as const;
	try {
		appendOutput(log);
		await new Promise<void>(resolve => process.stdout.write("one\n", () => resolve()));
		await new Promise<void>(resolve => process.stderr.write("two\n", "utf8", () => resolve()));
		await new Promise<void>(resolve => process.stdout.write("", () => resolve()));
		expect(readFileSync(log, "utf8")).toBe("one\ntwo\n");
	} finally {
		[process.stdout.write, process.stderr.write] = kept;
		rmSync(folder, { recursive: true, force: true });
	}
});
