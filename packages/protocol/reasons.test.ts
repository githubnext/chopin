import { describe, expect, test } from "bun:test";
import { agentTimedOut, NO_ROOM_RUN } from "./agent-failure";
import { START_FAILURE_KINDS, START_FAILURE_SIDE } from "./planner-start";
import {
	LEGACY,
	NOTICES,
	reasonOf,
	refusal,
	REFUSALS,
	RUN_REASONS,
	START_REASONS,
} from "./reasons";

import type { RefusalCode, RunCode } from "./reasons";

/** Neutral values for the reasons that take some: a machine's reason is kept as it reported it. */
const VALUES: Record<string, unknown[]> = {
	"no-client": ["https://chopin.test/documents/octo-org/score/plan", "octo-org/score"],
	waiting: [2],
	"cant-start": ["Its program wasn't found (exit 127). The machine's log has the details"],
	"image-outdated": ["stopped-silently", "0.0.22", "chopin 0.0.67"],
	"start-stalled": ["Its program wasn't found (exit 127). The machine's log has the details"],
	"start-moved": ["Its program wasn't found (exit 127). The machine's log has the details"],
	"start-failed": ["Its program wasn't found (exit 127). The machine's log has the details"],
	"stopped-in-chopin": ["mona"],
	"signed-out": ["mona", "https://chopin.test"],
	"owner-cannot-push": ["octo-org/score"],
	"agent-timed-out": ["2 hours"],
};

/** Every row of every table, as people read it, with its table and code. */
function rows() {
	let tables = { REFUSALS, START_REASONS, NOTICES, RUN_REASONS } as const;
	return Object.entries(tables).flatMap(([table, words]) =>
		Object.entries(words).map(([code, row]) => {
			let said = (row as (...values: unknown[]) => unknown)(...VALUES[code] ?? []);
			let text = typeof said === "string" ? said : Object.values(said as object).join(" ");
			return { table, code, said, text };
		})
	);
}

describe("the reasons people are given", () => {
	test("every refusal says why, that the message wasn't sent, and the one thing to do, in plain words", () => {
		for (let [code, row] of Object.entries(REFUSALS)) {
			let values = VALUES[code] ?? [];
			let { why, todo } = (row as (...values: unknown[]) => { why: string; todo: string })(
				...values,
			);
			expect({ code, why: why.length > 10, todo: /^[A-Z].*\.$/.test(todo) }).toEqual({
				code,
				why: true,
				todo: true,
			});
			let { message } =
				(refusal as (code: RefusalCode, ...values: unknown[]) => { message: string })(
					code as RefusalCode,
					...values,
				);
			expect(message).toBe(`${why}, so this message wasn't sent. ${todo}`);
			// In plain words, naming none of Chopin's own terms: only a session, its machine, the work.
			expect({ code, internal: /planner|attach|\bheld\b|\bdecisions?\b|@chopin/i.test(message) })
				.toEqual({ code, internal: false });
		}
	});

	test("every notice says what happened, then what it means or what comes next, in a session's words", () => {
		for (let [code, row] of Object.entries(NOTICES)) {
			let text = (row as (...values: unknown[]) => string)(...VALUES[code] ?? []);
			let sentences = text.split(/(?<=[.!?])\s+/).filter(Boolean);
			expect({ code, sentences: sentences.length >= 2 || /, so /.test(text) }).toEqual({
				code,
				sentences: true,
			});
			expect({ code, internal: /planner|\bpool\b|\bspare\b|\brunner\b|\bturn\b/i.test(text) })
				.toEqual({ code, internal: false });
		}
	});

	test("no row asks a person to connect or reconnect a machine, calls one fresh, or promises a refused message is kept", () => {
		let banned = [
			/\b(?:re)?connect (?:a|the|your|this|its|another) (?:pool )?machine/i,
			/\bfresh\b/i,
			/\b(?:this message|it) (?:is|will be|was|gets) kept\b|\bkept for (?:when|you|later)\b/i,
		];
		for (let { table, code, text } of rows()) {
			for (let pattern of banned) {
				expect({ table, code, text, banned: pattern.test(text) }).toEqual({
					table,
					code,
					text,
					banned: false,
				});
			}
		}
	});

	test("reads back every run reason it stores, in today's words and as past releases wrote them", () => {
		for (
			let [code, words] of Object.entries(RUN_REASONS) as Array<
				[RunCode, (...values: never[]) => string]
			>
		) {
			let text = (words as (...values: unknown[]) => string)(...VALUES[code] ?? []);
			expect({ text, code: reasonOf(text) }).toEqual({ text, code });
		}
		// Each sentence a past release stored, which a change of words must still read.
		let stored: Array<[string, RunCode]> = [
			["Chopin restarted, so this build ended.", "restarted"],
			["Your local agent disconnected.", "machine-disconnected"],
			["Your local agent stopped responding.", "machine-unresponsive"],
			["The machine this build waited for was disconnected from Chopin.", "machine-gone"],
			[
				"The machine running this build stopped. Its branch may have commits; press Retry to continue.",
				"machine-lost",
			],
			[
				"The machine running this stopped. Propose a new attempt to retry.",
				"machine-lost-investigation",
			],
			[
				"No machine has what this document needs now. Change what it needs, or connect a machine that has it.",
				"no-capable",
			],
			[NO_ROOM_RUN, "no-room"],
			[
				"Not run: its machine had no room for its agent in time. Build again once it has room.",
				"no-room",
			],
			["The document was archived before this build started.", "archived"],
			[
				"The machine stopped taking this build: it is no longer shared, its owner can no longer push to this repository, or another machine was chosen.",
				"withdrawn",
			],
			["Stopped in Chopin.", "stopped-in-chopin"],
			["Stopped in Chopin by @mona.", "stopped-in-chopin"],
			["Stopped in Chopin by @alice_corp.", "stopped-in-chopin"],
			["The agent finished without reporting the rebuild.", "rebuild-unreported"],
			["This machine's owner can no longer push to this repository.", "owner-cannot-push"],
			["This machine's owner can no longer push to octo-org/score.", "owner-cannot-push"],
			[agentTimedOut(2 * 3_600_000), "agent-timed-out"],
			["Its agent ran for less than a minute, so chopin stopped it.", "agent-timed-out"],
			["The local agent disconnected before it could start.", "unstarted"],
			[
				"The document changed before your local agent started. Propose a retry.",
				"document-changed",
			],
		];
		for (let [text, code] of stored) expect({ text, code: reasonOf(text) }).toEqual({ text, code });
		expect(LEGACY.map(([, code]) => code).toSorted()).toEqual(
			[...new Set(stored.map(([, code]) => code))].toSorted(),
		);
		// A connector's own sentence, or anything else, has no code of these.
		expect(reasonOf("Stopped from the connector terminal.")).toBeUndefined();
		expect(reasonOf("Its AI provider's rate limit was reached.")).toBeUndefined();
	});

	test("says every kind of failed start a machine reports, each with whose it is to fix", () => {
		for (let kind of START_FAILURE_KINDS) {
			expect(START_REASONS[kind]("exit 1")).toEndWith(
				" (exit 1). The machine's log has the details",
			);
			expect(["machine", "person"]).toContain(START_FAILURE_SIDE[kind]);
		}
	});
});
