import { expect, test } from "bun:test";

import { agentTimedOut } from "@chopin/protocol/agent-failure";
import { RUN_REASONS } from "@chopin/protocol/reasons";

import { runEnded } from "./run-ended";

test("a run Chopin forgot the connection of ends in a session's words, never asking anyone to connect", () => {
	for (
		let said of [
			"Chopin no longer recognizes this connection (it may have restarted). Run `chopin connect` again.",
			"Chopin no longer recognizes this connection (it may have restarted). Run the connect command again.",
		]
	) {
		expect(runEnded(said)).toBe("its machine lost its link to Chopin");
	}
});

test("a stored reason is read by its code, in today's words or a past release's", () => {
	expect(runEnded(RUN_REASONS.restarted())).toBe("Chopin restarted");
	expect(runEnded(RUN_REASONS["machine-disconnected"]())).toBe("its session disconnected");
	expect(runEnded(RUN_REASONS["machine-unresponsive"]())).toBe("its session stopped responding");
	expect(runEnded(RUN_REASONS.unstarted())).toBe("its machine went away before it could start");
	expect(runEnded(RUN_REASONS["document-changed"]())).toBe(
		"the document changed before it started",
	);
	expect(runEnded(agentTimedOut(2 * 60 * 60_000))).toBe("its session ran for 2 hours");
});

test("a reason that says what it should already, or one Chopin doesn't know, keeps its own words", () => {
	expect(runEnded(RUN_REASONS["machine-lost"]())).toBeUndefined();
	expect(runEnded("Local work failed. Inspect the connector terminal.")).toBeUndefined();
	expect(runEnded(undefined)).toBeUndefined();
});
