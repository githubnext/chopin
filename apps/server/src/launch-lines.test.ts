import { describe, expect, spyOn, test } from "bun:test";
import { isLaunchLines, scrubbedLaunchLine } from "@chopin/protocol/launch-lines";
import {
	HOSTILE_LAUNCH_LINES,
	LAUNCH_LINE_PLACED_SECRETS,
	LAUNCH_LINE_SECRETS,
	PLAIN_LAUNCH_LINES,
} from "@chopin/protocol/launch-lines.test-fixtures";
import { launchLines, logLaunchLines } from "./launch-lines";

// oxlint-disable-next-line no-control-regex
const ACTS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

describe("a failed launch's lines", () => {
	test("the server takes exactly what the protocol's check takes, which the connector holds its lines to", () => {
		let line = (text: string, source = "backend") => ({ source, text });
		let samples: unknown[] = [
			[],
			[line("bwrap: Can't find source path /nope", "launcher"), line("exit 1")],
			Array.from({ length: 5 }, (_, index) => line(`line ${index}`)),
			Array.from({ length: 6 }, (_, index) => line(`line ${index}`)),
			[line("x".repeat(300))],
			[line("x".repeat(301))],
			// 150 characters outside the BMP are 300 UTF-16 code units; one more is 302.
			[line("😀".repeat(150))],
			[line("😀".repeat(151))],
			[line("")],
			[line("no such place", "stderr")],
			[{ source: "backend", text: "an extra field", at: 1 }],
			[{ source: "backend" }],
			["bwrap: a bare string"],
			[null],
			{ source: "backend", text: "not a list" },
			"not a list",
			// Every hostile line as a launch printed it, and as the one scrubber leaves it.
			...HOSTILE_LAUNCH_LINES.map(text => [line(text)]),
			...HOSTILE_LAUNCH_LINES.map(text => [line(scrubbedLaunchLine(text))]),
			...PLAIN_LAUNCH_LINES.map(text => [line(text, "launcher")]),
		];
		let taken = samples.map(sample => launchLines.safeParse(sample).success);
		expect(taken).toEqual(samples.map(sample => isLaunchLines(sample)));
		expect(taken.slice(0, 16)).toEqual([
			true,
			true,
			true,
			false,
			true,
			false,
			true,
			false,
			false,
			false,
			false,
			false,
			false,
			false,
			false,
			false,
		]);
		// No line a terminal acts on is taken, however it came.
		for (let text of HOSTILE_LAUNCH_LINES.filter(text => ACTS.test(text))) {
			expect({ text, taken: launchLines.safeParse([line(text)]).success }).toEqual({
				text,
				taken: false,
			});
		}
	});

	test("go to the server's log alone, each scrubbed again, naming the launch by its ids", () => {
		let warned = spyOn(console, "warn").mockImplementation(() => {});
		try {
			logLaunchLines("build b1 of document d1 on machine m1", [
				{ source: "launcher", text: "bwrap: Can't mount proc on /newroot/proc" },
				{ source: "backend", text: `fatal: Authentication failed with ${LAUNCH_LINE_SECRETS[0]}` },
			]);
			expect(warned.mock.calls).toEqual([[
				"chopin: build b1 of document d1 on machine m1 failed to start; what it last printed:\n"
				+ "  launcher: bwrap: Can't mount proc on /newroot/proc\n"
				+ "  backend: fatal: Authentication failed with [redacted]",
			]]);
			// Whatever a connector took of the hostile lines, the log holds no secret and no control:
			// only its own line breaks, each before a line it names.
			let sent = HOSTILE_LAUNCH_LINES.map(text => scrubbedLaunchLine(text)).filter(Boolean);
			for (let at = 0; at < sent.length; at += 5) {
				let lines = sent.slice(at, at + 5).map(text => ({ source: "backend" as const, text }));
				logLaunchLines("build b2 of document d1 on machine m1", lines);
			}
			// And what a connector sends unscrubbed, in shape but with its secrets in it.
			let raw = LAUNCH_LINE_SECRETS.map(secret => ({
				source: "backend" as const,
				text: `x ${secret}`,
			}));
			for (let at = 0; at < raw.length; at += 5) {
				logLaunchLines("build b3 of document d1 on machine m1", raw.slice(at, at + 5));
			}
			for (let [said] of warned.mock.calls.slice(1) as Array<[string]>) {
				for (let line of said.split("\n").slice(1)) {
					expect({ line, plain: line.startsWith("  backend: ") && !ACTS.test(line) }).toEqual({
						line,
						plain: true,
					});
				}
				for (let secret of [...LAUNCH_LINE_SECRETS, ...LAUNCH_LINE_PLACED_SECRETS]) {
					expect({ secret, leaked: said.includes(secret.slice(-16)) }).toEqual({
						secret,
						leaked: false,
					});
				}
			}
			// A failure without lines logs nothing more.
			let before = warned.mock.calls.length;
			logLaunchLines("build b4 of document d1 on machine m1", undefined);
			logLaunchLines("build b5 of document d1 on machine m1", []);
			expect(warned.mock.calls.length).toBe(before);
		} finally {
			warned.mockRestore();
		}
	});
});
