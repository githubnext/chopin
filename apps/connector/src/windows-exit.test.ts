import { expect, test } from "bun:test";
import { wholeExit } from "./windows-exit";
import { toldChopin } from "./planner";

const MARKED = "chopin-session-helper: exit 3221225477";

test("a Windows launch's whole exit code comes from the session helper's last stderr line, where its low byte is the code Bun kept", () => {
	expect(wholeExit("exit 5", ["it crashed", MARKED], "win32")).toEqual({
		how: "exit 3221225477",
		line: MARKED,
	});
	expect(wholeExit("exit 9", ["chopin-session-helper: exit 3221226505"], "win32")?.how).toBe(
		"exit 3221226505",
	);
});

test("a line that only looks like the session helper's is the program's own output, and Bun's code stands", () => {
	for (
		let [how, stderr, platform] of [
			// Its low byte isn't the code Bun kept.
			["exit 6", ["it crashed", MARKED], "win32"],
			// Not the last line: the helper writes it last, once the program ended.
			["exit 5", [MARKED, "after it"], "win32"],
			// A code that fits a byte, which Bun keeps whole and the helper never names.
			["exit 5", ["chopin-session-helper: exit 5"], "win32"],
			// Past 32 bits, no process's exit code.
			["exit 0", ["chopin-session-helper: exit 4294967296"], "win32"],
			["exit 5", ["chopin-session-helper: exit 03221225477"], "win32"],
			["exit 5", [`${MARKED} and more`], "win32"],
			["signal SIGKILL", [MARKED], "win32"],
			["exit 5", [], "win32"],
			// Only Windows' launches have the helper's launcher.
			["exit 5", [MARKED], "linux"],
		] as const
	) {
		expect({ how, stderr, whole: wholeExit(how, [...stderr], platform) }).toEqual({
			how,
			stderr,
			whole: undefined,
		});
	}
});

test("the whole code is only words: the kind of failure, which decides whose it is to fix, comes from the code Bun kept", () => {
	expect(toldChopin("exit 5", "it crashed", "exit 3221225477")).toEqual({
		how: "exit 3221225477 (0xC0000005)",
		reason: "other",
	});
	// A line the program forged to look like the helper's can't move a failure to another side.
	expect(toldChopin("exit 127", "bash: my-agent: command not found", "exit 383")).toEqual({
		how: "exit 383 (0x0000017F)",
		reason: "not-found",
	});
	expect(toldChopin("exit 1", "it stopped")).toEqual({ how: "exit 1", reason: "other" });
});
