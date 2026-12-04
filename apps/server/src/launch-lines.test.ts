import { describe, expect, spyOn, test } from "bun:test";
import { isLaunchLines } from "@chopin/protocol/launch-lines";
import { launchLines, logLaunchLines } from "./launch-lines";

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
		];
		let taken = samples.map(sample => launchLines.safeParse(sample).success);
		expect(taken).toEqual(samples.map(sample => isLaunchLines(sample)));
		expect(taken).toEqual([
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
	});

	test("go to the server's log alone, each masked, naming the launch by its ids", () => {
		let warned = spyOn(console, "warn").mockImplementation(() => {});
		try {
			let token = `ghp_${"A".repeat(36)}`;
			logLaunchLines("build b1 of document d1 on machine m1", [
				{ source: "launcher", text: "bwrap: Can't mount proc on /newroot/proc" },
				{ source: "backend", text: `fatal: Authentication failed with ${token}` },
			]);
			expect(warned.mock.calls).toEqual([[
				"chopin: build b1 of document d1 on machine m1 failed to start; what it last printed:\n"
				+ "  launcher: bwrap: Can't mount proc on /newroot/proc\n"
				+ "  backend: fatal: Authentication failed with [redacted]",
			]]);
			// A failure without lines logs nothing more.
			logLaunchLines("build b2 of document d1 on machine m1", undefined);
			logLaunchLines("build b3 of document d1 on machine m1", []);
			expect(warned).toHaveBeenCalledTimes(1);
		} finally {
			warned.mockRestore();
		}
	});
});
