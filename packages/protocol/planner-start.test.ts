import { expect, test } from "bun:test";

import {
	checkedHow,
	isStartFailureKind,
	START_FAILURE_KINDS,
	START_FAILURE_SIDE,
	startFailureKind,
	startFailureSaid,
} from "./planner-start";

test("says how a backend ended only as an exit code or a signal it knows", () => {
	for (
		let how of ["exit 0", "exit 1", "exit 127", "exit 255", "signal SIGKILL", "signal SIGTERM"]
	) {
		expect(checkedHow(how)).toBe(how);
	}
	for (
		let how of [
			"exit -1",
			"exit 01",
			"exit 000",
			"exit 1: sk-proj-abcdefghijklmnop0123",
			"signal SIGNOPE",
			"signal sigkill",
			"spawn atomic-acp ENOENT",
			"Couldn't get a GitHub token for org/repo from Chopin (fetch failed)",
			"",
		]
	) {
		expect({ how, checked: checkedHow(how) }).toEqual({ how, checked: undefined });
	}
});

test("keeps a Windows process's whole exit code, with its hex beside it, so a crash's NTSTATUS reads at once", () => {
	expect(checkedHow("exit 3221225477")).toBe("exit 3221225477 (0xC0000005)");
	expect(checkedHow("exit 3221226505")).toBe("exit 3221226505 (0xC0000409)");
	expect(checkedHow("exit 256")).toBe("exit 256 (0x00000100)");
	expect(checkedHow("exit 4294967295")).toBe("exit 4294967295 (0xFFFFFFFF)");
	// Told again, as the server checks what a connector already checked, it stays as it is.
	expect(checkedHow("exit 3221225477 (0xC0000005)")).toBe("exit 3221225477 (0xC0000005)");
	for (
		let how of [
			"exit 4294967296",
			"exit 18446744073709551615",
			"exit 3221225477 (0xC0000006)",
			"exit 3221225477 (0xc0000005)",
			"exit 255 (0x000000FF)",
			"exit 3221225477 (0xC0000005) sk-proj-abcdefghijklmnop0123",
		]
	) {
		expect({ how, checked: checkedHow(how) }).toEqual({ how, checked: undefined });
	}
	expect(startFailureSaid("other", checkedHow("exit 3221225477"))).toBe(
		"It stopped before it connected (exit 3221225477 (0xC0000005)). The machine's log has the details",
	);
});

test("tells a failed start's kind from how it ended and the line it printed", () => {
	let kinds: Array<[string, string | undefined, string]> = [
		["exit 127", "/usr/bin/env: 'node': No such file or directory", "not-found"],
		["exit 1", "bash: claude: command not found", "not-found"],
		["spawn atomic-acp ENOENT", undefined, "not-found"],
		["exit 1", "EACCES: permission denied, open '~/.config/claude'", "not-allowed"],
		["exit 1", "Error: ENOENT: no such file or directory, open '~/plans/x.md'", "missing-path"],
		["exit 1", "401: Incorrect API key provided: sk-proj-abcdefghijklmnop0123", "auth"],
		["exit 1", "Provider rate limit reached (HTTP 429).", "rate-limited"],
		["exit 1", "You exceeded your current quota", "quota"],
		[
			"exit 1",
			"unsafe-checkout: ~/src/score's git configuration sets a credential helper",
			"other",
		],
		["signal SIGKILL", undefined, "other"],
	];
	for (let [how, line, kind] of kinds) {
		expect({ how, line, kind: startFailureKind(how, line) }).toEqual({ how, line, kind } as never);
	}
	expect(isStartFailureKind("not-found")).toBe(true);
	expect(isStartFailureKind("401: Incorrect API key")).toBe(false);
});

test("says a failed start in Chopin's words, naming how it ended and where its owner reads why", () => {
	expect(startFailureSaid("not-found", "exit 127")).toBe(
		"Its program wasn't found (exit 127). The machine's log has the details",
	);
	expect(startFailureSaid("other")).toBe(
		"It stopped before it connected. The machine's log has the details",
	);
});

test("says whose every kind of failed start is to fix: the machine's, or the person's own AI account", () => {
	expect(START_FAILURE_KINDS.filter(kind => !START_FAILURE_SIDE[kind])).toEqual([]);
	expect(START_FAILURE_KINDS.filter(kind => START_FAILURE_SIDE[kind] === "person")).toEqual([
		"auth",
		"rate-limited",
		"quota",
	]);
});
