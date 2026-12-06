import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { unreadBody } from "./unread-body";

/** What a request with `body` is told when `schema` refuses it. */
function told(schema: z.ZodType, body: unknown) {
	let parsed = schema.safeParse(body);
	if (parsed.success) throw new Error("the schema took the body");
	return unreadBody(parsed.error);
}

const refused = (said: string) => `The request doesn't fit this route: ${said}.`;

describe("what a field that doesn't fit needs", () => {
	const name = z.object({ name: z.string().trim().min(1).max(100) }).strict();
	const documents = z.object({ documents: z.array(z.string().min(1)).min(1).max(500) }).strict();
	const one = z.object({ documents: z.array(z.string()).max(1) }).strict();
	const ttl = z.object({ ttlMinutes: z.number().int().min(1).max(60) }).strict();
	const os = z.object({ os: z.enum(["linux", "windows"]) }).strict();
	const needs = z.union([
		z.object({ needs: z.array(z.string()).max(64) }).strict(),
		z.object({ os: z.enum(["linux", "windows"]) }).strict(),
	]);
	const cases: Array<[string, z.ZodType, unknown, string]> = [
		["a string too short, by one", name, { name: "" }, "name needs at least 1 character"],
		[
			"a string too short",
			z.object({ code: z.string().min(2) }),
			{ code: "x" },
			"code needs at least 2 characters",
		],
		["a string too long", name, { name: "x".repeat(101) }, "name needs at most 100 characters"],
		["a list too short, by one", documents, { documents: [] }, "documents needs at least 1 item"],
		["a list too long, by one", one, { documents: ["a", "b"] }, "documents needs at most 1 item"],
		[
			"a list too long",
			documents,
			{ documents: Array(501).fill("d") },
			"documents needs at most 500 items",
		],
		["a number too small", ttl, { ttlMinutes: 0 }, "ttlMinutes needs to be at least 1"],
		["a number too big", ttl, { ttlMinutes: 61 }, "ttlMinutes needs to be at most 60"],
		["a number not a whole one", ttl, { ttlMinutes: 1.5 }, "ttlMinutes needs a whole number"],
		[
			"a number off its step",
			z.object({ cores: z.number().multipleOf(2) }),
			{ cores: 3 },
			"cores needs a multiple of 2",
		],
		[
			"a number not one it takes",
			z.object({ linux: z.literal([2, 4, 8]) }),
			{ linux: 3 },
			"linux takes one of 2, 4, 8",
		],
		["a word not one it takes, quoted", os, { os: "mac" }, 'os takes one of "linux", "windows"'],
		["a string missing", name, {}, "name needs a string"],
		["a list that isn't one", documents, { documents: "d" }, "documents needs an array"],
		[
			"an object that isn't one",
			z.object({ about: z.object({}) }),
			{ about: 1 },
			"about needs an object",
		],
		[
			"a flag that isn't one",
			z.object({ pool: z.boolean() }),
			{ pool: "yes" },
			"pool needs true or false",
		],
		[
			"a named format",
			z.object({ vmId: z.guid() }),
			{ vmId: "vm-1" },
			"vmId needs the guid format",
		],
		[
			"a pattern, whose expression says nothing",
			z.object({ label: z.string().regex(/^[a-z]+$/) }),
			{ label: "A" },
			"label isn't in the form it takes",
		],
		[
			"a check of its own",
			z.object({ at: z.string().refine(() => false) }),
			{ at: "now" },
			"at isn't accepted",
		],
		[
			"a field the route doesn't take",
			name,
			{ name: "a", extra: 1 },
			"it has a field this route doesn't take",
		],
		["a body that isn't an object", name, [], "the body needs an object"],
		["a body no form of which fits", needs, {}, "the body doesn't fit any form it takes"],
		[
			"a body naming fields of both forms",
			needs,
			{ needs: [], os: "linux" },
			"the body doesn't fit any form it takes",
		],
		["a body naming one form's fields", needs, { os: "mac" }, 'os takes one of "linux", "windows"'],
		["a body naming the other form's fields", needs, { needs: [1] }, "needs.0 needs a string"],
		[
			"a field naming one form's fields",
			z.object({ asked: needs }),
			{ asked: { os: "mac" } },
			'asked.os takes one of "linux", "windows"',
		],
		[
			"a field no form of which fits",
			z.object({ asked: needs }),
			{ asked: {} },
			"asked doesn't fit any form it takes",
		],
		[
			"a body that fails a check of its own",
			z.object({}).refine(() => false),
			{},
			"the body isn't accepted",
		],
	];
	for (let [what, schema, body, said] of cases) {
		test(what, () => expect(told(schema, body)).toBe(refused(said)));
	}
});

describe("which fields are named", () => {
	const deep = z.object({
		a: z.object({ b: z.object({ c: z.number(), d: z.object({ e: z.number() }) }) }),
	});
	const keyed = z.record(z.string(), z.number());
	const cases: Array<[string, z.ZodType, unknown, string]> = [
		[
			"a path of three, an index among them",
			z.object({ documents: z.array(z.object({ id: z.string() })) }),
			{ documents: [{ id: 1 }] },
			"documents.0.id needs a string",
		],
		["a path of three", deep, { a: { b: { c: "x", d: { e: 1 } } } }, "a.b.c needs a number"],
		["a path of four", deep, { a: { b: { c: 1, d: { e: "x" } } } }, "a field needs a number"],
		["a key of 40 letters", keyed, { ["k".repeat(40)]: "x" }, `${"k".repeat(40)} needs a number`],
		["a key of 41 letters", keyed, { ["k".repeat(41)]: "x" }, "a field needs a number"],
		["a key that doesn't start with a letter", keyed, { "-abc": "x" }, "a field needs a number"],
		[
			"a key that doesn't end with a letter or digit",
			keyed,
			{ "abc-": "x" },
			"a field needs a number",
		],
		["a key starting with a digit", keyed, { "9lives": "x" }, "a field needs a number"],
		["two unnamed fields, said once", keyed, { "a-b": "x", "c-d": "y" }, "a field needs a number"],
	];
	for (let [what, schema, body, said] of cases) {
		test(what, () => expect(told(schema, body)).toBe(refused(said)));
	}

	test("nothing sent is quoted back, a key the route reads included", () => {
		let said = told(keyed, { "chopin_pk_secret-key": "chopin_sc_secret-value" })!;
		expect(said).toBe(refused("a field needs a number"));
		expect(said).not.toContain("secret");
	});
});

test("at most three things are said, in the order the schema found them", () => {
	let fields = z.object({
		a: z.string(),
		b: z.string(),
		c: z.string(),
		d: z.string(),
		e: z.string(),
	});
	expect(told(fields, {})).toBe(
		refused("a needs a string; b needs a string; c needs a string"),
	);
});

test("a body that isn't JSON says so, and an error that isn't about the body says nothing", () => {
	let notJson: unknown;
	try {
		JSON.parse("{name");
	} catch (error) {
		notJson = error;
	}
	expect(unreadBody(notJson)).toBe("The request body isn't JSON.");
	expect(unreadBody(new Error("connect ECONNREFUSED 127.0.0.1:5432"))).toBeUndefined();
});
