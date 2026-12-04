import { describe, expect, test } from "bun:test";
import { runnerKey } from "./runner-key";

// A LemmaScript proof of runner-key.ts as it is shows:
// runnerKey(a, x) === runnerKey(b, y) exactly when a === b.
describe("runnerKey", () => {
	const documents = [
		"",
		"a",
		"b",
		"ab",
		"a:b",
		"document:a",
		"document:",
		":a",
		"A",
		"a ",
		"é",
		"e\u0301",
		"a\nb",
	];
	const people = ["", "u1", "u2", "document:u1"];

	test("gives each document its own key, whoever asks", () => {
		for (let a of documents) {
			for (let b of documents) {
				for (let x of people) {
					for (let y of people) {
						expect(runnerKey(a, x) === runnerKey(b, y)).toBe(a === b);
					}
				}
			}
		}
	});
});
