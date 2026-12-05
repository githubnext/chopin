import { expect, test } from "bun:test";

import { failureWords } from "./acp";
import { mxcError, mxcWords } from "./mxc-error";

test("MXC's error is told in full: what failed, the call and Windows' code with its Win32 error, then what to do", () => {
	// As wxc-exec printed it when Windows couldn't start an agent in its isolation session; the
	// remediation stands in for Windows' own, which runs past the 200 characters a line is cut to.
	let remediation =
		"Failed to create the process for the agent user. Check that the isolation session is still running, that the program and its working directory exist, and that the agent user may read and run them, then try again.";
	let line = JSON.stringify({
		error: {
			code: "backend_error",
			message: "Failed to launch the process in the isolated session.",
			operation: "IsoSessionOps.RunProcessWithOptionsAsync",
			nativeCode: "0x8007065f",
			remediation,
		},
	});
	expect(mxcWords(mxcError(line)!)).toBe(
		`Failed to launch the process in the isolated session. (IsoSessionOps.RunProcessWithOptionsAsync: 0x8007065f, Win32 error 1631 ERROR_CREATE_FAILED) ${remediation}`,
	);
	// A Win32 error chopin has no name for says its number; any other code is told as it came.
	let told = (error: object) => mxcWords(mxcError(JSON.stringify({ error }))!);
	expect(told({ code: "stale_id", message: "Element not found.", nativeCode: "0x80070490" }))
		.toBe("Element not found. (0x80070490, Win32 error 1168)");
	expect(told({ code: "backend_error", message: "Unspecified error.", nativeCode: "0x80004005" }))
		.toBe("Unspecified error. (0x80004005)");
	expect(
		told({ code: "backend_error", message: "lxc-exec couldn't start it.", nativeCode: "EPERM" }),
	)
		.toBe("lxc-exec couldn't start it. (EPERM)");
	// One raised before any platform call has neither, and may still say what to do.
	expect(told({ code: "malformed_request", message: "Bad request.", remediation: "Fix it." }))
		.toBe("Bad request. Fix it.");
});

test("a line that isn't MXC's error is not taken for one", () => {
	for (
		let line of [
			"Error: not logged in",
			"{not json",
			'{"result":{"sandboxId":"x"}}',
			'{"error":"plain"}',
			'{"error":{"code":"backend_error"}}',
			'{"error":{"code":"backend_error","message":""}}',
			// Every MXC error has a code: an agent's own JSON error with none isn't one.
			'{"error":{"message":"Model not found.","remediation":"Pick another."}}',
		]
	) {
		expect([line, mxcError(line)]).toEqual([line, undefined]);
	}
});

test("a failed agent's stderr line shows MXC's error whole, up to 2,000 characters, and anything else cut to 200", () => {
	let shown = (line: string) => failureWords(line, text => text);
	let envelope = (remediation: string) =>
		JSON.stringify({ error: { code: "backend_error", message: "Failed.", remediation } });
	let long = "Then try again. ".repeat(20).trim();
	expect(shown(envelope(long))).toBe(`Failed. ${long}`);
	// Only its first line is read.
	expect(shown(`${envelope(long)}\nmore`)).toBe(`Failed. ${long}`);
	// Past 2,000 characters even MXC's is cut.
	let endless = "x".repeat(3000);
	expect([...shown(envelope(endless))]).toHaveLength(2000);
	expect(shown(envelope(endless)).endsWith("…")).toBe(true);
	// An agent's own JSON error, with no code, is a line like any other.
	let own = JSON.stringify({ error: { message: long } });
	expect([...shown(own)]).toHaveLength(200);
	expect(shown(own)).toBe(`${own.slice(0, 199)}…`);
});
