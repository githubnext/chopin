import { describe, expect, it } from "bun:test";

import { cardText, found, matches, placeText, searchable, searchWords } from "./decision-search";

import type { SearchedDocument } from "./decision-search";

const READABLE = ["R_one", "R_two"];

describe("what a search of settled decisions finds", () => {
	it("splits a query into its lowercased words, each once, within the limits", () => {
		expect(searchWords("  Weekly  RELEASE\tweekly\nnotes ")).toEqual([
			"weekly",
			"release",
			"notes",
		]);
		expect(searchWords("")).toBeUndefined();
		expect(searchWords(" \t\n")).toBeUndefined();
		expect(searchWords("a".repeat(200))).toEqual(["a".repeat(200)]);
		expect(searchWords("a".repeat(201))).toBeUndefined();
		let ten = Array.from({ length: 10 }, (_, index) => `w${index}`);
		expect(searchWords(ten.join(" "))).toEqual(ten);
		expect(searchWords([...ten, "w10"].join(" "))).toBeUndefined();
		// Repeats count once toward the limit.
		expect(searchWords([...ten, ...ten].join(" "))).toEqual(ten);
		// No stored text holds a NUL, and PostgreSQL's text refuses one.
		expect(searchWords("yes\0no")).toBeUndefined();
		expect(searchWords("\0")).toBeUndefined();
	});

	it("searches a document only where the open list would list it", () => {
		let top: SearchedDocument = { repositoryId: "R_one", archived: false };
		let parent = { repositoryId: "R_one", archived: false, child: false };
		let cases: Array<[string, SearchedDocument, boolean]> = [
			["a readable top-level document", top, true],
			["one in a repository the person cannot read", { ...top, repositoryId: "R_three" }, false],
			["an archived document", { ...top, archived: true }, false],
			["a child of a readable parent", { ...top, parent }, true],
			["a child whose parent is gone", { ...top, parent: null }, false],
			["a child of an archived parent", { ...top, parent: { ...parent, archived: true } }, false],
			["a child of a child", { ...top, parent: { ...parent, child: true } }, false],
			[
				"a child under another repository's document",
				{ ...top, parent: { ...parent, repositoryId: "R_two" } },
				false,
			],
			["an archived child", { ...top, archived: true, parent }, false],
		];
		for (let [name, document, expected] of cases) {
			expect({ name, searchable: searchable(document, READABLE) }).toEqual({
				name,
				searchable: expected,
			});
		}
		expect(searchable(top, [])).toBe(false);
	});

	it("finds a card whose text or place holds every word", () => {
		let text = `${
			cardText({ title: "Release cadence", prompt: "How often?", answer: "Weekly" })
		}\n${placeText({ repositoryOwner: "Octo-Org", repositoryName: "Score", title: "Plan" })}`;
		expect(text).toBe("release cadence\nhow often?\nweekly\nocto-org\nscore\nplan\n");
		expect(matches(text, ["weekly", "score"])).toBe(true);
		expect(matches(text, ["week"])).toBe(true);
		expect(matches(text, ["weekly", "monthly"])).toBe(false);
		expect(matches(text, [])).toBe(true);
		let document: SearchedDocument = { repositoryId: "R_two", archived: false };
		expect(found(document, text, READABLE, ["weekly"])).toBe(true);
		expect(found(document, text, ["R_one"], ["weekly"])).toBe(false);
		expect(found(document, text, READABLE, ["monthly"])).toBe(false);
	});
});
