import { describe, expect, test } from "bun:test";
import {
	isLaunchLines,
	LAUNCH_LINE_CHARS,
	LAUNCH_LINE_TEXT,
	scrubbedLaunchLine,
} from "./launch-lines";
import {
	HOSTILE_LAUNCH_LINES,
	LAUNCH_LINE_PLACED_SECRETS,
	LAUNCH_LINE_SECRETS,
	PLAIN_LAUNCH_LINES,
} from "./launch-lines.test-fixtures";
import { maskedTokens } from "./secret-text";

const line = (text: string) => [{ source: "backend", text }];
// oxlint-disable-next-line no-control-regex
const ACTS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

describe("a failed launch's lines", () => {
	test("every token shape either side knows is masked, whatever its case", () => {
		for (let secret of LAUNCH_LINE_SECRETS) {
			expect(maskedTokens(`a ${secret} b`)).toBe("a [redacted] b");
			expect(maskedTokens(`a ${secret.toUpperCase()} b`)).toBe("a [redacted] b");
		}
		expect(maskedTokens(`Authorization: Bearer ${LAUNCH_LINE_PLACED_SECRETS[0]}`))
			.toBe("Authorization: Bearer [redacted]");
		expect(maskedTokens(`https://${LAUNCH_LINE_PLACED_SECRETS[1]}@github.com/o/r.git`))
			.toBe("https://[redacted]@github.com/o/r.git");
		// Short ones are words, not tokens.
		expect(maskedTokens("ghp_short sk-learn")).toBe("ghp_short sk-learn");
	});

	test("the check refuses every line a terminal would act on, or that breaks the line or its bound", () => {
		let refused = HOSTILE_LAUNCH_LINES.filter(text =>
			ACTS.test(text) || !text.length || text.length > LAUNCH_LINE_CHARS
		);
		expect(refused.length).toBeGreaterThan(LAUNCH_LINE_SECRETS.length * 2);
		for (let text of refused) {
			expect({ text, taken: isLaunchLines(line(text)) }).toEqual({ text, taken: false });
		}
		for (let text of PLAIN_LAUNCH_LINES) expect(isLaunchLines(line(text))).toBe(true);
	});

	test("the scrubber leaves of each hostile line a plain line the check takes, with no secret in it", () => {
		let secrets = [...LAUNCH_LINE_SECRETS, ...LAUNCH_LINE_PLACED_SECRETS];
		for (let raw of HOSTILE_LAUNCH_LINES) {
			let text = scrubbedLaunchLine(raw);
			if (!text) continue;
			expect({ raw, plain: LAUNCH_LINE_TEXT.test(text) }).toEqual({ raw, plain: true });
			expect({ raw, taken: isLaunchLines(line(text)) }).toEqual({ raw, taken: true });
			// No secret, nor a third of one, which a cut could leave.
			for (let secret of secrets) {
				for (let at = 0; at + 12 <= secret.length; at += 4) {
					let piece = secret.slice(at, at + 12);
					if (/^A+$/.test(piece)) continue;
					expect({ raw, leaked: text.includes(piece) }).toEqual({ raw, leaked: false });
				}
			}
			expect({ raw, leaked: /A{12}/.test(text) }).toEqual({ raw, leaked: false });
			// Scrubbed once is scrubbed: Chopin scrubbing what the connector sent changes nothing.
			expect(scrubbedLaunchLine(text)).toBe(text);
		}
		expect(scrubbedLaunchLine("\u001b[0m\u0000 \t ")).toBe("");
	});

	test("cuts last, at a whole character, within the bound", () => {
		let cut = scrubbedLaunchLine("😀".repeat(200));
		expect(cut.length).toBeLessThanOrEqual(LAUNCH_LINE_CHARS);
		expect(cut).toBe(`${"😀".repeat(149)}…`);
		expect(scrubbedLaunchLine("x".repeat(1_000))).toBe(`${"x".repeat(299)}…`);
		// A secret across the cut is masked before it, never cut into a piece the mask misses.
		expect(scrubbedLaunchLine(`${"x".repeat(290)} ${LAUNCH_LINE_SECRETS[0]}`))
			.toBe(`${"x".repeat(290)} [redacte…`);
		// A launch's own secrets are masked first, however they are spelled across a control.
		expect(
			scrubbedLaunchLine(
				"token=hunter2\u0000hunter2",
				text => text.replaceAll("hunter2hunter2", "[redacted]"),
			),
		)
			.toBe("token=[redacted]");
		for (let text of PLAIN_LAUNCH_LINES) expect(scrubbedLaunchLine(text)).toBe(text);
	});
});
