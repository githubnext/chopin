import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * What Chopin tells a person, in the web app and from the server, never asks them to connect or
 * reconnect a machine: every machine is the server's, which its operators add as runners. It never
 * calls a machine fresh, and never names a Machines page: the page is Runners, at /runners.
 * Comments and tests are not what a person reads, so only code lines are read.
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

/** Whether a line is only a comment: `//`, or a line of a block comment. */
function comment(line: string): boolean {
	let trimmed = line.trim();
	return trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*");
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
			text.split("\n").forEach((line, index) => {
				if (comment(line)) return;
				for (let [pattern, why] of forbidden) {
					if (pattern.test(line)) problems.push(`${file}:${index + 1}: ${why}: ${line.trim()}`);
				}
			});
		}
		expect(problems).toEqual([]);
	},
	60_000,
);
