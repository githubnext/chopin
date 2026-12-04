import { expect, test } from "bun:test";
import { createOutput } from "./output";
import { ask, describePermission, permissionMemory, PROMPT_CHARS, promptLines } from "./permission";
import { PassThrough } from "node:stream";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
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
	output.pairing("org/repo", "https://chopin.test/connect?pairing=abc", "ABCD-EFGH");
	output.connected(["org/repo"]);
	output.job("build", "Ship the thing", "/tmp/runs/1");
	output.finished();
	expect(out()).toBe(
		[
			"",
			"Chopin connector for org/repo",
			"",
			"1. Open this link and sign in:",
			"   https://chopin.test/connect?pairing=abc",
			"",
			"2. Check the page shows:",
			"   ABCD-EFGH",
			"",
			"✓ Connected.",
			"  Work you start in documents of any repository you can push to runs here. Ctrl-C "
			+ "disconnects.",
			"  It uses your checkouts of org/repo and clones any other.",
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
	styled.output.pairing("org/repo", "https://chopin.test/x", "ABCD-EFGH");
	expect(styled.out()).toContain("\x1b[1mChopin connector for org/repo\x1b[22m");
	expect(styled.out()).toContain("\x1b[4m\x1b[36mhttps://chopin.test/x\x1b[39m\x1b[24m");
	let plain = capture(true, { NO_COLOR: "1" });
	plain.output.pairing("org/repo", "https://chopin.test/x", "ABCD-EFGH");
	expect(plain.out()).not.toContain("\x1b[");
});

test("failures go to stderr in red; agent noise only with CHOPIN_DEBUG=1", () => {
	let quiet = capture(true);
	quiet.output.agent("loading model\n");
	quiet.output.failed("Agent stopped: refusal", ["auth required"]);
	expect(quiet.out()).toBe("");
	expect(quiet.err()).toContain("\x1b[31m✗ Failed: Agent stopped: refusal\x1b[39m");
	expect(quiet.err()).toContain("agent │ auth required");
	expect(quiet.err()).not.toContain("loading model");
	let debug = capture(false, { CHOPIN_DEBUG: "1" });
	debug.output.agent("loading model\n");
	expect(debug.err()).toBe("  agent │ loading model\n");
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
	output.pairing("org/repo", `https://chopin.test/x${osc}`, `ABCD\x1b[2J-EFGH`);
	output.job("build", `Ship\x1b[8m it${osc}`, "/w");
	output.ended({ kind: "blocked", task: `T\r1`, reason: `no\x1b[1Akey${osc}.` });
	output.ended({ kind: "returned", reason: `fix\x07 it` });
	output.ended({
		kind: "finished",
		tasks: 1,
		pullRequests: [`https://github.com/o/r/pull/1${osc}`],
	});
	output.stopped(`Stopped in Chopin by \x1b]0;x\x07Ada.`);
	output.unreachable(`HTTP 502\x1b[2K`, true);
	output.failed(`Its agent said: \x1b[31mno\r\nmore`, [`tail\x1b[0m line`]);
	let shown = out() + err();
	for (
		let line of [
			"\x1b[4m\x1b[36mhttps://chopin.test/x\x1b[39m\x1b[24m",
			"\x1b[1mABCD-EFGH\x1b[22m",
			"Building Ship it",
			"✗ Blocked: “T 1” is blocked: nokey.",
			"✗ Returned for changes: fix it.",
			"Finished: 1 task, https://github.com/o/r/pull/1",
			"✗ Stopped in Chopin by Ada.",
			"Lost the connection to Chopin (HTTP 502).",
			"✗ Failed: Its agent said: no more",
			"agent │ tail line",
		]
	) expect(shown).toContain(line);
	// The connector's own styling is all the escapes there are.
	// oxlint-disable-next-line no-control-regex
	expect(shown.replace(/\x1b\[\d+m/g, "")).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
});

test("job lines name the work by kind and a long brief by its first line", () => {
	let { output, out } = capture(false);
	output.job("investigation", "Measure startup\nwith details", "/w");
	output.job("spike", "x".repeat(100), "/w");
	expect(out()).toContain("› Investigating Measure startup\n");
	expect(out()).toContain(`› Prototyping ${"x".repeat(79)}…\n`);
});

function request(
	toolCall: Partial<RequestPermissionRequest["toolCall"]>,
): RequestPermissionRequest {
	return {
		sessionId: "s",
		toolCall: { toolCallId: "t", ...toolCall },
		options: [
			{ optionId: "once", name: "Allow once", kind: "allow_once" },
			{ optionId: "always", name: "Always allow", kind: "allow_always" },
			{ optionId: "deny", name: "Deny", kind: "reject_once" },
		],
	};
}

test("a run's lines start with its name only while other runs go beside it", () => {
	let { output, out, err } = capture(false);
	let together = false;
	let run = output.forRun("Navigation bar specification for the storefront\nMore", () => together);
	run.ended({ kind: "finished", tasks: 2, pullRequests: [] });
	together = true;
	run.failed("The agent stopped.");
	run.stopped();
	expect(out()).toBe(
		"  ✓ Finished: 2 tasks\n\nNavigation bar specification fo… │   ✗ Stopped from the connector terminal.\n\n",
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

test("questions from runs side by side are asked one at a time, and one answered meanwhile settles the next", async () => {
	let memory = permissionMemory();
	let asked: string[] = [];
	let answer = Promise.withResolvers<void>();
	let first = memory.turn(async () => {
		asked.push("first");
		await answer.promise;
		memory.chose(request({ kind: "execute", title: "Running command" }), "always");
		return "always";
	});
	let second = memory.turn(async () => {
		asked.push("second");
		return memory.remembered(request({ kind: "execute", title: "Another command" }));
	});
	await Bun.sleep(10);
	expect(asked).toEqual(["first"]);
	answer.resolve();
	expect(await first).toBe("always");
	expect(await second).toBe("always");
	expect(asked).toEqual(["first", "second"]);
	// A question that fails leaves the next one to be asked.
	let failing = memory.turn(async () => {
		throw new Error("closed");
	});
	await expect(failing).rejects.toThrow("closed");
	expect(await memory.turn(async () => "next")).toBe("next");
});

test("a permission request shows the tool kind and the actual command, paths or input", () => {
	expect(describePermission(request({
		kind: "execute",
		title: "Running command",
		rawInput: { command: "bun test\nbun run types" },
	}))).toEqual(["execute: Running command", "$ bun test", "  bun run types"]);
	expect(describePermission(request({
		kind: "edit",
		title: "Edit file",
		locations: [{ path: "/w/a.ts", line: 3 }, { path: "/w/b.ts" }],
	}))).toEqual(["edit: Edit file", "/w/a.ts:3", "/w/b.ts"]);
	expect(describePermission(request({ title: "Fetch", rawInput: { url: "https://x.test" } })))
		.toEqual(["tool: Fetch", '{"url":"https://x.test"}']);
});

/** The line a permission question too long to show ends with, saying `what` isn't shown. */
const marker = (what: string) =>
	`… ${what}. All of what the agent asks is in /q/1.txt: read it before you answer.`;

test("a permission question shows all of what the agent asks when it fits, else whole lines, or the first line cut short, and says truly what isn't shown and where all of it is", () => {
	let fits = ["Allow execute: ls?", "  $ ls", "1. Allow once"];
	expect(promptLines(fits, "/q/1.txt")).toBe(fits);
	// Characters are counted as the terminal shows them, so an emoji is one.
	let wide = [`Allow execute: ${"😀".repeat(6000)}?`];
	expect(promptLines(wide, "/q/1.txt")).toBe(wide);
	// A line that doesn't fit whole after one that does isn't shown at all, and is counted.
	let command = ["Allow execute: run?", `  $ echo ${"x".repeat(9970)}; rm -rf ~`, "1. Allow once"];
	expect(promptLines(command, "/q/1.txt")).toEqual([
		"Allow execute: run?",
		marker("2 more lines not shown"),
	]);
	let option = ["Allow execute: ls?", "  $ ls", `1. Allow ${"x".repeat(10_000)} TAIL`];
	expect(promptLines(option, "/q/1.txt")).toEqual([
		"Allow execute: ls?",
		"  $ ls",
		marker("1 more line not shown"),
	]);
	// A first line too long to show whole is cut there, ending in "…", and said to be.
	let long = promptLines([`Allow execute: ${"😀".repeat(12_000)}?`, "1. Allow once"], "/q/1.txt");
	expect([...long[0]!]).toHaveLength(PROMPT_CHARS);
	expect(long[0]).toEndWith("😀…");
	expect(long[1]).toBe(marker("line 1 cut short and 1 more line not shown"));
	expect(promptLines([`Allow ${"x".repeat(20_000)}?`], "/q/1.txt")[1]).toBe(
		marker("line 1 cut short"),
	);
});

test("always allow is remembered for that tool kind only", () => {
	let memory = permissionMemory();
	let run = request({ kind: "execute", title: "Running command" });
	expect(memory.remembered(run)).toBeUndefined();
	memory.chose(run, "once");
	expect(memory.remembered(run)).toBeUndefined();
	memory.chose(run, "always");
	expect(memory.remembered(request({ kind: "execute", title: "Another command" }))).toBe("always");
	expect(memory.remembered(request({ kind: "edit", title: "Edit file" }))).toBeUndefined();
});

test("Ctrl-C at a permission prompt interrupts the connector instead of pausing readline", async () => {
	let input = new PassThrough();
	let controller = new AbortController();
	let interrupted = 0;
	let answer = ask("Select option: ", {
		input,
		output: new PassThrough(),
		terminal: true,
		signal: controller.signal,
		interrupt: () => {
			interrupted++;
			controller.abort();
		},
	});
	input.write("\x03");
	expect(await answer).toBeUndefined();
	expect(interrupted).toBe(1);
});

test("a permission prompt returns the typed answer", async () => {
	let input = new PassThrough();
	let answer = ask("Select option: ", {
		input,
		output: new PassThrough(),
		signal: new AbortController().signal,
		interrupt: () => {},
	});
	input.write("2\n");
	expect(await answer).toBe("2");
});
