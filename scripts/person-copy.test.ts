import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * What Chopin tells a person, in the web app and from the server, never asks them to connect or
 * reconnect a machine: every machine is the server's, which its operators add as runners. It never
 * calls a machine fresh, and never names a Machines page: the page is Runners, at /runners.
 * Comments and tests are not what a person reads, so only code lines are read. A code line that
 * isn't copy either says so, and why, with a trailing `// not copy: <why>` (`NOT_COPY`): a pattern
 * that reads back the words a past release stored, as `LEGACY` in `@chopin/protocol/reasons` does.
 */
let root = dirname(import.meta.dir);
let self = "scripts/person-copy.test.ts";
let forbidden: Array<[RegExp, string]> = [
	[
		/\b(?:re)?connect (?:a|an|the|your|this|that|another|one) machine\b/i,
		"asks a person to connect a machine",
	],
	[/\bfresh (?:pool )?machines?\b/i, "calls a machine fresh"],
	[/\bMachines page\b/i, "names the Machines page, which is Runners"],
];

function tracked(): string[] {
	let listed = Bun.spawnSync(
		["git", "ls-files", "-z", "--", "apps/web/src", "apps/server/src", "packages"],
		{ cwd: root },
	);
	if (listed.exitCode !== 0) throw new Error(listed.stderr.toString());
	return listed.stdout.toString().split("\0").filter(file =>
		/\.(?:ts|tsx)$/.test(file) && file !== self
		&& !/\.test(?:-fixtures)?\.tsx?$|\.test\.|(^|\/)(?:testing|node_modules|design-jig)\//.test(
			file,
		)
	);
}

/** The mark of a code line that isn't copy, with why. */
const NOT_COPY = /\/\/ not copy: \S/;

/** Whether a line is only a comment: `//`, or a line of a block comment. */
function comment(line: string): boolean {
	let trimmed = line.trim();
	return trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*");
}

/** What a file's code lines say that no copy may, and each mark on a line that says none of it. */
function problemsOf(file: string, text: string): string[] {
	let problems: string[] = [];
	text.split("\n").forEach((line, index) => {
		if (comment(line)) return;
		let said = forbidden.filter(([pattern]) => pattern.test(line));
		if (NOT_COPY.test(line)) {
			// A mark on a line that says none of them would hide what that line comes to say.
			if (said.length === 0) {
				problems.push(`${file}:${index + 1}: marked not copy, but says none of it`);
			}
			return;
		}
		for (let [, why] of said) problems.push(`${file}:${index + 1}: ${why}: ${line.trim()}`);
	});
	return problems;
}

test(
	"no copy a person reads asks them to connect a machine, calls one fresh, or names the Machines page",
	() => {
		let problems: string[] = [];
		for (let file of tracked()) {
			let text: string;
			try {
				text = readFileSync(join(root, file), "utf8");
			} catch {
				continue; // Deleted in the working tree but still in the index.
			}
			problems.push(...problemsOf(file, text));
		}
		expect(problems).toEqual([]);
	},
	60_000,
);

test("a line marked not copy passes only while it says what copy may not, and only with why", () => {
	let pattern = "\t/^Or connect a machine that has it\\.$/,";
	expect(problemsOf("a.ts", `${pattern} // not copy: a past release's stored words\n`)).toEqual([]);
	// Its why is missing, so it is read as copy.
	expect(problemsOf("a.ts", `${pattern} // not copy:\n`)).toEqual([
		"a.ts:1: asks a person to connect a machine: /^Or connect a machine that has it\\.$/, // not copy:",
	]);
	// A mark alone on the line above marks nothing.
	expect(problemsOf("a.ts", `// not copy: a past release's stored words\n${pattern}\n`)).toEqual([
		"a.ts:2: asks a person to connect a machine: /^Or connect a machine that has it\\.$/,",
	]);
	// Stale: its line no longer says anything copy may not.
	expect(problemsOf("a.ts", "\t/^Or ask whoever runs it\\.$/, // not copy: stored words\n"))
		.toEqual([
			"a.ts:1: marked not copy, but says none of it",
		]);
});
