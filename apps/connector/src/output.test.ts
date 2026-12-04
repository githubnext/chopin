import { expect, test } from "bun:test";
import { createOutput } from "./output";
import { shownText } from "./terminal-text";

function capture(tty: boolean, env: Record<string, string | undefined> = {}) {
	let out = "";
	let err = "";
	let output = createOutput(
		{ isTTY: tty, write: text => out += text },
		{ isTTY: tty, write: text => err += text },
		env,
	);
	return { output, out: () => out, err: () => err };
}

test("connector messages are plain text on stdout when not a terminal", () => {
	let { output, out, err } = capture(false);
	output.connected();
	output.job("build", "Ship the thing", "/tmp/runs/1");
	output.finished();
	expect(out()).toBe(
		[
			"✓ Connected.",
			"  Chopin places the launches of the people it admits here, each cloning its own "
			+ "repository. Ctrl-C disconnects.",
			"",
			"› Building Ship the thing",
			"  /tmp/runs/1",
			"  ✓ Finished",
			"",
		].join("\n") + "\n",
	);
	expect(err()).toBe("");
});

test("a terminal gets ANSI styling unless NO_COLOR is set", () => {
	let styled = capture(true);
	styled.output.connected();
	expect(styled.out()).toContain("\x1b[32m✓ Connected.\x1b[39m");
	let plain = capture(true, { NO_COLOR: "1" });
	plain.output.connected();
	expect(plain.out()).not.toContain("\x1b[");
});

test("failures go to stderr in red", () => {
	let quiet = capture(true);
	quiet.output.failed("Agent stopped: refusal");
	expect(quiet.out()).toBe("");
	expect(quiet.err()).toContain("\x1b[31m✗ Failed: Agent stopped: refusal\x1b[39m");
});

/** Masks a run's own secret, as a run's `masked` does. */
const runSecret = (text: string) => text.replaceAll("hunter2-secret", "[secret]");

test("Chopin's or an agent's text reaches the terminal on one line, without escapes or controls, masked, and at most 500 characters", () => {
	// CSI: colors, a cursor move, erasing the screen, in both their 7-bit and C1 forms.
	expect(shownText("\x1b[31mred\x1b[0m \x1b[2J\x1b[1;1Hmoved \u009b2Kgone")).toBe("red moved gone");
	// OSC: a clipboard write ended by BEL, a title ended by ST, and one left open to the end.
	expect(shownText("copy\x1b]52;c;ZXZpbA==\x07 this\x1b]0;title\x1b\\ now\x1b]8;;https://x.test"))
		.toBe(
			"copy this now",
		);
	// A carriage return can't write over what came before it, nor a newline fake a line of its own.
	expect(shownText("Chopin refused\r\u2713 Connected.\nnext")).toBe(
		"Chopin refused \u2713 Connected. next",
	);
	// BEL, NUL and the C1 controls go.
	expect(shownText("ring\x07\x00\u0085\u009c the bell")).toBe("ring the bell");
	// A token split by an escape or a control is masked once they're gone, as one given whole is.
	let token = `ghs_${"S".repeat(36)}`;
	expect(shownText(`a ${token.slice(0, 6)}\x1b[0m${token.slice(6)} b`)).toBe("a [redacted] b");
	expect(shownText(`a ${token.slice(0, 6)}\x07${token.slice(6)} b`)).toBe("a [redacted] b");
	// And so is a run's own secret, which `masked` masks.
	expect(shownText("pw hunter2\x1b[0m-secret ok", { masked: runSecret })).toBe("pw [secret] ok");
	// Over 500 characters, it's cut to 500 with an ellipsis; a limit cuts it shorter.
	let long = shownText("x".repeat(600));
	expect([...long].length).toBe(500);
	expect(long.endsWith("x…")).toBe(true);
	expect(shownText("y".repeat(20), { limit: 10 })).toBe(`${"y".repeat(9)}…`);
	// Nothing but escapes and controls leaves nothing.
	expect(shownText("\x1b[2J\x07\r\n\x1b]52;c;eA==\x07")).toBe("");
});

test("what Chopin and an agent say reaches the terminal as shownText shows it, among the connector's own lines", () => {
	let { output, out, err } = capture(true);
	let osc = "\x1b]52;c;ZXZpbA==\x07";
	output.job("build", `Ship\x1b[8m it${osc}`, "/w");
	output.stopped(`Stopped in Chopin by \x1b]0;x\x07Ada.`);
	output.unreachable(`HTTP 502\x1b[2K`, true);
	output.failed(`Its agent said: \x1b[31mno\r\nmore`);
	let shown = out() + err();
	for (
		let line of [
			"Building Ship it",
			"✗ Stopped in Chopin by Ada.",
			"Lost the connection to Chopin (HTTP 502).",
			"✗ Failed: Its agent said: no more",
		]
	) expect(shown).toContain(line);
	// The connector's own styling is all the escapes there are.
	// oxlint-disable-next-line no-control-regex
	expect(shown.replace(/\x1b\[\d+m/g, "")).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
});

test("job lines name the work by kind and a long brief by its first line", () => {
	let { output, out } = capture(false);
	output.job("investigation", "Measure startup\nwith details", "/w");
	output.job("investigation", "x".repeat(100), "/w");
	expect(out()).toContain("› Investigating Measure startup\n");
	expect(out()).toContain(`› Investigating ${"x".repeat(79)}…\n`);
});

test("a run's lines start with its name only while other runs go beside it", () => {
	let { output, out, err } = capture(false);
	let together = false;
	let run = output.forRun("Navigation bar specification for the storefront\nMore", () => together);
	run.finished();
	together = true;
	run.failed("The agent stopped.");
	run.stopped();
	expect(out()).toBe(
		"  ✓ Finished\n\nNavigation bar specification fo… │   ✗ Stopped from the connector terminal.\n\n",
	);
	expect(err()).toBe("Navigation bar specification fo… │   ✗ Failed: The agent stopped.\n\n");
	// The connector's own lines are never a run's.
	output.reconnected();
	expect(out()).toEndWith("✓ Reconnected.\n\n");
});

test("a run's name before its lines is dimmed on a terminal", () => {
	let { output, out } = capture(true);
	output.forRun("Home page banner", () => true).stopped();
	expect(out()).toStartWith("\x1b[2mHome page banner │\x1b[22m ");
});
