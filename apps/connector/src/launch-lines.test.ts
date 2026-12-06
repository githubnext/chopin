import { expect, test } from "bun:test";
import { isLaunchLines, LAUNCH_LINE_CHARS, LAUNCH_LINES_MAX } from "@chopin/protocol/launch-lines";
import {
	HOSTILE_LAUNCH_LINES,
	LAUNCH_LINE_PLACED_SECRETS,
	LAUNCH_LINE_SECRETS,
	PLAIN_LAUNCH_LINES,
} from "@chopin/protocol/launch-lines.test-fixtures";
import { launchLines, launchLineSource } from "./launch-lines";
import { redacted } from "./terminal-text";

test("lxc-exec's and bubblewrap's own words are the launcher's, and anything else the launch's program's", () => {
	for (
		let line of [
			"bwrap: Can't chdir to /work/score: No such file or directory",
			'{"error":{"code":"backend_error","message":"Bubblewrap: slirp4netns startup exited"}}',
			"Configuration parse error: Unsupported contract version.",
			"nsenter: cannot open /proc/333556/ns/net: No such file or directory",
		]
	) expect({ line, source: launchLineSource(line) }).toEqual({ line, source: "launcher" });
	for (
		let line of [
			"Error: Cannot find module '/opt/tools/planner.js'",
			"fatal: could not read Username for 'https://github.com'",
			"the backend said bwrap: in passing",
		]
	) expect({ line, source: launchLineSource(line) }).toEqual({ line, source: "backend" });
});

test("a launch's lines are its launcher's first, wherever they came, then the last of the rest, as many as Chopin takes", () => {
	let heard = launchLines();
	heard.hear("bwrap: Can't chdir to /work/score: No such file or directory\nfirst\n");
	for (let n = 1; n <= 20; n++) heard.hear(`line ${n}\n`);
	// A last line with no newline is heard too.
	heard.hear("the end");
	let lines = heard.lines();
	expect(lines).toEqual([
		{ source: "launcher", text: "bwrap: Can't chdir to /work/score: No such file or directory" },
		{ source: "backend", text: "line 18" },
		{ source: "backend", text: "line 19" },
		{ source: "backend", text: "line 20" },
		{ source: "backend", text: "the end" },
	]);
	expect(lines).toHaveLength(LAUNCH_LINES_MAX);
	expect(isLaunchLines(lines)).toBe(true);
	expect(launchLines().lines()).toEqual([]);
});

test("a line forgotten is no longer told, only its last time, and the rest stay as they were", () => {
	let heard = launchLines();
	heard.hear("same\nfirst\nsame\nthe last\n");
	heard.forget("same");
	expect(heard.lines().map(line => line.text)).toEqual(["same", "first", "the last"]);
	heard.forget("never heard");
	expect(heard.lines().map(line => line.text)).toEqual(["same", "first", "the last"]);
});

test("each line is scrubbed of the launch's secrets and of what a terminal reads as a control, and cut to its bound", () => {
	let secret = "launch-only-secret-value";
	let heard = launchLines();
	heard.hear(`\u001b[31mtoken ghp_${"A".repeat(36)} and ${secret}\u001b[0m\r\n`);
	heard.hear(`${"é".repeat(LAUNCH_LINE_CHARS)}${"🎹".repeat(LAUNCH_LINE_CHARS)}\n`);
	heard.hear("  \n\u0007\n");
	let lines = heard.lines(text => redacted(text, [secret]));
	expect(lines[0]).toEqual({ source: "backend", text: "token [redacted] and [redacted]" });
	expect(lines[1]!.text).toBe(`${"é".repeat(LAUNCH_LINE_CHARS - 1)}…`);
	expect(lines).toHaveLength(2);
	// Cut at a whole character: never half of an emoji's pair.
	let wide = launchLines();
	wide.hear(`${"🎹".repeat(LAUNCH_LINE_CHARS)}\n`);
	let [cut] = wide.lines();
	expect(cut!.text.length).toBeLessThanOrEqual(LAUNCH_LINE_CHARS);
	expect(cut!.text).toBe(`${"🎹".repeat((LAUNCH_LINE_CHARS - 1) / 2 | 0)}…`);
	expect(isLaunchLines([...lines, cut])).toBe(true);
});

/** A seeded random source (mulberry32), so a failing case runs again from its seed. */
function randomFrom(seed: number) {
	return () => {
		seed = seed + 0x6d2b79f5 | 0;
		let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
		t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
		return ((t ^ t >>> 14) >>> 0) / 4_294_967_296;
	};
}

test(
	"no part of a secret a launch holds, 8 characters or more, survives in its lines, wherever in a line or a chunk it falls",
	() => {
		const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
		// Never a character of a secret, and never one that joins a word to it.
		const FILLER = ". ~,";
		for (let seed = 1; seed <= 300; seed++) {
			let next = randomFrom(seed);
			let pick = <T>(of: readonly T[]) => of[Math.floor(next() * of.length)]!;
			let word = (length: number, from = ALPHABET) =>
				Array.from({ length }, () => pick([...from])).join("");
			// What only this launch knows, which its masking is given: its run token, an --env value,
			// its database password.
			let known = [`chopin_r_${word(43)}`, word(24), word(32)];
			// Every shape of credential a launch can hold, as its secret part.
			let shapes: Array<() => { text: string; secret: string }> = [
				...["ghp_", "gho_", "ghs_", "ghu_", "ghr_"].map(prefix => () => {
					let secret = word(36);
					return { text: prefix + secret, secret };
				}),
				() => {
					let secret = word(82);
					return { text: `github_pat_${secret}`, secret };
				},
				...["ai", "p", "m", "r", "k", "pk", "ps", "sc", "mcp", "launch"].map(kind => () => {
					let secret = word(43);
					return { text: `chopin_${kind}_${secret}`, secret };
				}),
				() => {
					let secret = word(48);
					return { text: `sk-${secret}`, secret };
				},
				() => {
					let secret = word(40);
					return { text: `eyJ${word(12)}.${secret}.${word(20)}`, secret };
				},
				() => {
					let secret = word(30);
					return { text: `Bearer ${secret}`, secret };
				},
				() => {
					let secret = word(20);
					return { text: `https://deploy:${secret}@db.example.com/x`, secret };
				},
				...known.map(secret => () => ({ text: secret, secret })),
			];
			let secrets: string[] = [];
			let printed = "";
			let count = 1 + Math.floor(next() * 9);
			for (let n = 0; n < count; n++) {
				let { text, secret } = pick(shapes)();
				secrets.push(secret);
				// From its line's start, around each place a line could be cut, before or after it is
				// scrubbed: where Chopin's bound falls, where a window of what is heard could, where a line
				// is dropped; or anywhere.
				let around = (at: number) => at - Math.floor(next() * (text.length + 2));
				let before = pick([
					() => around(300),
					() => around(600),
					() => around(1200),
					() => around(4096),
					() => around(65_536),
					() => Math.floor(next() * 70_000),
					() => Math.floor(next() * 400),
				])();
				// And as far from its line's end, which a window kept of a line still coming counts from.
				let after = pick([
					() => Math.floor(next() * 80),
					() => around(1200) + text.length,
					() => around(4096) + text.length,
					() => Math.floor(next() * 70_000),
				])();
				let launcher = next() < 0.3 ? "bwrap: " : "";
				printed += `${launcher}${word(Math.max(0, before), FILLER)}${text}${
					word(Math.max(0, after), FILLER)
				}`;
				// Its last line may be cut short, with no newline.
				if (n < count - 1 || next() < 0.5) printed += "\n";
			}
			let heard = launchLines();
			// In chunks of any size, as a pipe hands them over.
			for (let at = 0; at < printed.length;) {
				let size = 1 + Math.floor(next() * 3000);
				heard.hear(printed.slice(at, at + size));
				at += size;
			}
			let lines = heard.lines(text => redacted(text, known));
			expect({ seed, valid: isLaunchLines(lines) }).toEqual({ seed, valid: true });
			for (let { text } of lines) {
				for (let secret of secrets) {
					for (let at = 0; at + 8 <= secret.length; at++) {
						let part = secret.slice(at, at + 8);
						if (text.includes(part)) {
							throw new Error(`seed ${seed}: "${part}" of a secret is in "${text}"`);
						}
					}
				}
			}
		}
	},
	60_000,
);

test("a line with nothing a terminal shows takes no place from one that says why, and a launcher's line in colour is still its", () => {
	let heard = launchLines();
	heard.hear(`real error 1\nreal error 2\n${"\u0007\n".repeat(5)}`);
	expect(heard.lines()).toEqual([
		{ source: "backend", text: "real error 1" },
		{ source: "backend", text: "real error 2" },
	]);
	let coloured = launchLines();
	coloured.hear("\u001b[31mbwrap: Can't chdir to /work/score\u001b[0m\n");
	expect(coloured.lines()).toEqual([
		{ source: "launcher", text: "bwrap: Can't chdir to /work/score" },
	]);
});

test("every hostile line Chopin's own corpus holds is told only as a plain line Chopin takes, with no secret in it, and a plain one as it is", () => {
	let secrets = [...LAUNCH_LINE_SECRETS, ...LAUNCH_LINE_PLACED_SECRETS];
	for (let printed of HOSTILE_LAUNCH_LINES) {
		let heard = launchLines();
		heard.hear(`${printed}\n`);
		let lines = heard.lines();
		expect({ printed, taken: isLaunchLines(lines) }).toEqual({ printed, taken: true });
		for (let { text } of lines) {
			for (let secret of secrets) {
				expect({ printed, leaked: text.toLowerCase().includes(secret.toLowerCase()) }).toEqual({
					printed,
					leaked: false,
				});
			}
		}
	}
	for (let printed of PLAIN_LAUNCH_LINES) {
		let heard = launchLines();
		heard.hear(`${printed}\n`);
		expect(heard.lines().map(line => line.text)).toEqual([printed]);
	}
});
