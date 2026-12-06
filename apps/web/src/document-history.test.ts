import { avatarOf, PLANNER_NAME } from "@chopin/editor/people";
import { afterEach, describe, expect, test } from "bun:test";

import {
	documentHistory,
	editsBy,
	historyAge,
	historyEntries,
	historyExact,
	historyGap,
	versionAuthors,
	who,
	whoAll,
} from "./document-history";

let originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
});

const NOW = new Date(2026, 9, 14, 11, 30);

function at(day: number, hour: number, minute = 0, month = 9, year = 2026): string {
	return new Date(year, month, day, hour, minute).toISOString();
}

describe("document history", () => {
	test("ages read tersely, then fall back to the date", () => {
		expect(historyAge(at(14, 11, 30), NOW, "en-US")).toBe("now");
		expect(historyAge(at(14, 11, 28), NOW, "en-US")).toBe("2m");
		expect(historyAge(at(14, 8, 10), NOW, "en-US")).toBe("3h");
		expect(historyAge(at(10, 9), NOW, "en-US")).toBe("4d");
		expect(historyAge(at(30, 9, 0, 8), NOW, "en-US")).toBe("2w");
		expect(historyAge(at(1, 9, 0, 6), NOW, "en-US")).toBe("Jul 1");
		expect(historyAge(at(30, 9, 0, 11, 2025), NOW, "en-US")).toBe("Dec 30, 2025");
	});

	test("exact times name the day and minute", () => {
		expect(historyExact(at(11, 11, 17), NOW, "en-US")).toBe("Oct 11 at 11:17 AM");
	});

	test("gaps grow with elapsed time and stop at a cap", () => {
		expect(historyGap(at(14, 11), at(14, 11))).toBe(0);
		expect(historyGap(at(14, 11), at(14, 10))).toBeLessThan(historyGap(at(14, 11), at(13, 11)));
		expect(historyGap(at(14, 11), at(1, 11, 0, 0))).toBe(5);
	});

	test("lists sessions newest first, the newest current, creation last", () => {
		let entries = historyEntries({
			created: { at: at(10, 8), author: { login: "mona" } },
			versions: [
				{ id: "c", revision: 3, startedAt: at(14, 10), updatedAt: at(14, 11) },
				{
					id: "b",
					revision: 2,
					startedAt: at(14, 8),
					updatedAt: at(14, 9),
					author: { login: "hubot" },
				},
			],
		});
		expect(entries.map(entry => entry.kind)).toEqual(["edits", "edits", "created"]);
		expect(entries[0]).toMatchObject({ kind: "edits", current: true, at: at(14, 11) });
		expect(entries[1]).toMatchObject({ kind: "edits", current: false });
		expect(entries[2]).toEqual({ kind: "created", at: at(10, 8), author: { login: "mona" } });
	});

	test("the authors it lists teach the page their pictures for its faces", async () => {
		globalThis.fetch = Object.assign(
			async () =>
				Response.json({
					created: {
						at: at(10, 8),
						author: { login: "history_mona", avatarUrl: "https://avatars.test/u/21" },
					},
					versions: [
						{ id: "c", revision: 3, startedAt: at(14, 10), updatedAt: at(14, 11) },
						{
							id: "b",
							revision: 2,
							startedAt: at(14, 8),
							updatedAt: at(14, 9),
							author: { login: "history_hubot", avatarUrl: "https://avatars.test/u/22" },
							authors: [
								{ login: "history_hubot", avatarUrl: "https://avatars.test/u/22" },
								{ login: "history_lin", avatarUrl: "https://avatars.test/u/23" },
							],
						},
						{
							id: "a",
							revision: 1,
							startedAt: at(11, 8),
							updatedAt: at(11, 9),
							author: { login: "history_unpictured" },
						},
					],
				}),
			{ preconnect: originalFetch.preconnect },
		) as typeof fetch;

		await documentHistory("channel");

		expect(avatarOf("history_mona")).toBe("https://avatars.test/u/21");
		expect(avatarOf("history_hubot")).toBe("https://avatars.test/u/22");
		expect(avatarOf("history_lin")).toBe("https://avatars.test/u/23");
		expect(avatarOf("history_unpictured")).toBeUndefined();
	});

	test("a session names everyone who edited in it, first editor first", () => {
		let session = { id: "a", revision: 1, startedAt: at(14, 8), updatedAt: at(14, 9) };
		let mona = { login: "mona" };
		let lin = { login: "lin" };
		let hubot = { login: "hubot" };
		expect(versionAuthors(session)).toEqual([]);
		// A server from before sessions listed everyone names only the first.
		expect(versionAuthors({ ...session, author: mona })).toEqual([mona]);
		expect(versionAuthors({ ...session, author: mona, authors: [mona, lin] })).toEqual([mona, lin]);

		expect(whoAll([mona], "octocat")).toBe("mona");
		expect(whoAll([{ login: "octocat" }, mona], "octocat")).toBe("You and mona");
		expect(whoAll([mona, { login: "octocat" }], "octocat")).toBe("mona and you");
		expect(whoAll([mona, lin, hubot], "octocat")).toBe("mona, lin and 1 other");
		expect(whoAll([mona, lin, hubot, { login: "octocat" }], "octocat")).toBe(
			"mona, lin and 2 others",
		);
	});

	test("an earlier session's bar says whose edits it shows", () => {
		let session = { id: "a", revision: 1, startedAt: at(14, 8), updatedAt: at(14, 9) };
		let mona = { login: "mona" };
		let self = { login: "octocat" };
		expect(who(undefined, "octocat")).toBe(PLANNER_NAME);
		expect(who(self, "octocat")).toBe("You");
		expect(who(mona, "octocat")).toBe("mona");
		expect(editsBy(session, "octocat")).toBe(`${PLANNER_NAME}’s edits`);
		expect(editsBy({ ...session, author: self }, "octocat")).toBe("Your edits");
		expect(editsBy({ ...session, author: mona }, "octocat")).toBe("mona’s edits");
		expect(editsBy({ ...session, author: self, authors: [self, mona] }, "octocat"))
			.toBe("Edits by you and mona");
		expect(editsBy({ ...session, author: mona, authors: [mona, self] }, "octocat"))
			.toBe("Edits by mona and you");
		// Only the leading "You" is the reader; a name that ends in it stays as it is.
		let named = { login: "SeeYou" };
		expect(editsBy({ ...session, author: named, authors: [named, mona] }, "octocat"))
			.toBe("Edits by SeeYou and mona");
	});
});
