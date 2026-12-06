import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { nullFile } from "./null-file";

const repository = join(import.meta.dir, "..", "..", "..");

/** The TypeScript a connector runs, on Windows too: its own and the packages it takes. */
function sources(folder: string): string[] {
	return readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
		let path = join(folder, entry.name);
		if (entry.isDirectory()) {
			return ["node_modules", "testing", "dist"].includes(entry.name) ? [] : sources(path);
		}
		return entry.name.endsWith(".ts") && !/\.test(-fixtures)?\.ts$/.test(entry.name) ? [path] : [];
	});
}

/**
 * Where `text` hands git, or a program's option, a null file other than through `nullFile`:
 * Node's `os.devNull`, which on Windows is `\\.\nul`, a path Git for Windows refuses ("unable to
 * access '\\.\nul': Invalid argument"); that path written out; `/dev/null` as a git setting (`-c
 * key=/dev/null`, a `[key, "/dev/null"]` pair), a `GIT_*` variable's value or a `--option=` of a
 * command; or NUL written out, which is `nullFile`'s alone. A shell command's own `/dev/null` is
 * the shell's, and stays.
 */
function rawNullFiles(text: string): string[] {
	let found: string[] = [];
	if (
		/import\s*\{[^}]*\bdevNull\b[^}]*\}\s*from\s*["'](node:)?os["']/.test(text)
		|| /\bos\.devNull\b/.test(text)
	) found.push("os.devNull");
	if (/\\\\\\\\\.\\\\\\\\nul|\\\\\.\\\\nul/i.test(text)) found.push("\\\\.\\nul");
	if (/["'][a-z]+\.[A-Za-z.]+=\/dev\/null["']/.test(text)) found.push("-c key=/dev/null");
	if (/\[\s*["'][a-z]+\.[A-Za-z.]+["']\s*,\s*["']\/dev\/null["']\s*\]/.test(text)) {
		found.push("[key, /dev/null]");
	}
	if (/\bGIT_[A-Z_]+["']?\s*:\s*["']\/dev\/null["']/.test(text)) found.push("GIT_*: /dev/null");
	if (/(?:^|[\s"'`])--[a-z-]+=\/dev\/null\b/m.test(text)) found.push("--option=/dev/null");
	if (/["']NUL["']/.test(text)) found.push("NUL written out");
	return found;
}

test("the null file is NUL on Windows, which Git for Windows and other programs open, and /dev/null elsewhere", () => {
	expect(nullFile("win32")).toBe("NUL");
	expect(nullFile("linux")).toBe("/dev/null");
	expect(nullFile("darwin")).toBe("/dev/null");
});

test("the scan finds a raw null file however it reaches git or a program, and leaves a shell's own /dev/null", () => {
	let cases: Array<[string, string[]]> = [
		['import { devNull, homedir } from "node:os";', ["os.devNull"]],
		["let file = os.devNull;", ["os.devNull"]],
		['let file = "\\\\\\\\.\\\\\\\\nul";', ["\\\\.\\nul"]],
		['git(["-c", "core.hooksPath=/dev/null", ...args]);', ["-c key=/dev/null"]],
		['let settings = [["core.attributesFile", "/dev/null"]];', ["[key, /dev/null]"]],
		['let env = { GIT_CONFIG_GLOBAL: "/dev/null" };', ["GIT_*: /dev/null"]],
		['let self = "bun --no-env-file --config=/dev/null connector.js";', ["--option=/dev/null"]],
		['spawn("bun", ["--config=/dev/null", "connector.js"]);', ["--option=/dev/null"]],
		['let env = { "GIT_CONFIG_GLOBAL": "/dev/null" };', ["GIT_*: /dev/null"]],
		["let env = { 'GIT_CONFIG_SYSTEM': '/dev/null' };", ["GIT_*: /dev/null"]],
		['let file = process.platform === "win32" ? "NUL" : "/dev/null";', ["NUL written out"]],
		["let line = 'env -i GIT_CONFIG_GLOBAL=/dev/null git status';", []],
		["let line = `bwrap ... 2>/dev/null </dev/null`;", []],
		['let settings = [["core.hooksPath", nullFile()]];', []],
	];
	for (let [line, expected] of cases) {
		expect({ line, found: rawNullFiles(line) }).toEqual({ line, found: expected });
	}
});

test("a connector hands git and other programs the null file only through nullFile, never Node's os.devNull or a raw /dev/null setting", () => {
	let found = [
		...sources(join(repository, "apps", "connector", "src")),
		...sources(join(repository, "packages")),
	]
		.filter(path => !path.endsWith(join("connector", "src", "null-file.ts")))
		.flatMap(path =>
			rawNullFiles(readFileSync(path, "utf8")).map(what => `${relative(repository, path)}: ${what}`)
		);
	expect(found).toEqual([]);
});
