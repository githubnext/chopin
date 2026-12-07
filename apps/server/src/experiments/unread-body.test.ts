import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { ExperimentError } from "@chopin/experiment";
import { fit, unreadBody } from "./unread-body";

/** What a request with `body` is told when `schema` refuses it. */
function told(schema: z.ZodType, body: unknown) {
	let parsed = schema.safeParse(body);
	if (parsed.success) throw new Error("the schema took the body");
	return unreadBody(parsed.error, schema);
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
		["a string too short, by one", name, { name: "" }, "`name` needs at least 1 character"],
		[
			"a string too short",
			z.object({ code: z.string().min(2) }),
			{ code: "x" },
			"`code` needs at least 2 characters",
		],
		["a string too long", name, { name: "x".repeat(101) }, "`name` needs at most 100 characters"],
		["a list too short, by one", documents, { documents: [] }, "`documents` needs at least 1 item"],
		["a list too long, by one", one, { documents: ["a", "b"] }, "`documents` needs at most 1 item"],
		[
			"a list too long",
			documents,
			{ documents: Array(501).fill("d") },
			"`documents` needs at most 500 items",
		],
		["a number too small", ttl, { ttlMinutes: 0 }, "`ttlMinutes` needs to be at least 1"],
		["a number too big", ttl, { ttlMinutes: 61 }, "`ttlMinutes` needs to be at most 60"],
		["a number not a whole one", ttl, { ttlMinutes: 1.5 }, "`ttlMinutes` needs a whole number"],
		[
			"a number off its step",
			z.object({ cores: z.number().multipleOf(2) }),
			{ cores: 3 },
			"`cores` needs a multiple of 2",
		],
		[
			"a number not one it takes",
			z.object({ linux: z.literal([2, 4, 8]) }),
			{ linux: 3 },
			"`linux` takes one of 2, 4, 8",
		],
		["a word not one it takes, quoted", os, { os: "mac" }, '`os` takes one of "linux", "windows"'],
		["a string missing", name, {}, "`name` needs a string"],
		["a list that isn't one", documents, { documents: "d" }, "`documents` needs an array"],
		// zod also measures a string given for a list against the list's bounds, a size the field
		// never had: only that it needs a list is said.
		[
			"a list given a string longer than the list may be",
			one,
			{ documents: "relay-git" },
			"`documents` needs an array",
		],
		[
			"a list given a string shorter than the list must be",
			z.object({ documents: z.array(z.string()).min(3) }).strict(),
			{ documents: "ab" },
			"`documents` needs an array",
		],
		[
			"an object that isn't one",
			z.object({ about: z.object({}) }),
			{ about: 1 },
			"`about` needs an object",
		],
		[
			"a flag that isn't one",
			z.object({ pool: z.boolean() }),
			{ pool: "yes" },
			"`pool` needs true or false",
		],
		[
			"a named format",
			z.object({ vmId: z.guid() }),
			{ vmId: "vm-1" },
			"`vmId` needs the guid format",
		],
		[
			"a pattern, whose expression says nothing",
			z.object({ label: z.string().regex(/^[a-z]+$/) }),
			{ label: "A" },
			"`label` isn't in the form it takes",
		],
		[
			"a check of its own",
			z.object({ at: z.string().refine(() => false) }),
			{ at: "now" },
			"`at` isn't accepted",
		],
		[
			"a check of its own that says what it needs",
			z.object({
				at: z.string().refine(() => false, { params: { needs: "can't be in the past" } }),
			}),
			{ at: "then" },
			"`at` can't be in the past",
		],
		[
			"a field the route doesn't take",
			name,
			{ name: "a", extra: 1 },
			"it has a field this route doesn't take (it takes only `name`)",
		],
		["a body that isn't an object", name, [], "the body needs an object"],
		[
			"a body no form of which fits",
			needs,
			{},
			"the body needs one of these forms: `{ needs }` or `{ os }`",
		],
		[
			"a body naming fields of both forms",
			needs,
			{ needs: [], os: "linux" },
			"the body needs one of these forms: `{ needs }` or `{ os }`",
		],
		[
			"a body naming one form's fields",
			needs,
			{ os: "mac" },
			'`os` takes one of "linux", "windows"',
		],
		["a body naming the other form's fields", needs, { needs: [1] }, "`needs.0` needs a string"],
		[
			"a field naming one form's fields",
			z.object({ asked: needs }),
			{ asked: { os: "mac" } },
			'`asked.os` takes one of "linux", "windows"',
		],
		[
			"a field no form of which fits",
			z.object({ asked: needs }),
			{ asked: {} },
			"`asked` needs one of these forms: `{ needs }` or `{ os }`",
		],
		[
			"a body that fails a check of its own",
			z.object({}).refine(() => false),
			{},
			"the body isn't accepted",
		],
		[
			"a body of forms with optional fields, three of them",
			z.union([
				z.object({ planner: z.string() }).strict(),
				z.object({ run: z.string(), attempt: z.number().optional() }).strict(),
				z.object({ check: z.string().default("all") }).strict(),
			]),
			{ other: 1 },
			"the body needs one of these forms: `{ planner }`, `{ run, attempt? }`, or `{ check? }`",
		],
		[
			"a body of forms too many to say",
			z.union(
				Array.from(
					{ length: 12 },
					(_, form) => z.object({ [`aFieldWithALongName${form}`]: z.string() }).strict(),
				),
			),
			{},
			"the body doesn't fit any form it takes",
		],
		[
			"a body naming one form's fields, with a field that form's field doesn't take",
			z.union([
				z.object({ a: z.object({ b: z.string() }).strict() }).strict(),
				z.object({ c: z.string() }).strict(),
			]),
			{ a: { b: "x", other: 1 } },
			"`a` has a field it doesn't take (it takes only `b`)",
		],
		[
			"a body naming one form's fields, which fails that form's own check",
			z.union([
				z.object({ a: z.string() }).strict().refine(value => value.a !== "x"),
				z.object({ c: z.string() }).strict(),
			]),
			{ a: "x" },
			"the body isn't accepted",
		],
		[
			"a body of a union that also takes a string",
			z.union([z.object({ name: z.string() }).strict(), z.string()]),
			{ name: "a", extra: 1 },
			"the body doesn't fit any form it takes",
		],
		[
			"a body of a union whose object takes other fields",
			z.union([z.object({ name: z.string() }), z.object({ os: z.string() }).strict()]),
			{ name: 1 },
			"the body doesn't fit any form it takes",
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
	const forms = z.union([
		z.object({ labels: z.record(z.string(), z.number()) }).strict(),
		z.object({ os: z.enum(["linux", "windows"]) }).strict(),
	]);
	const sized = z.union([
		z.object({
			needs: z.array(z.string().max(100)).max(64),
			labels: z.record(z.string(), z.string().max(3)).optional(),
		}).strict(),
		z.object({ os: z.enum(["linux", "windows"]) }).strict(),
	]);
	const nested = z.union([
		z.object({
			asked: z.union([
				z.object({ needs: z.array(z.string()) }).strict(),
				z.object({ os: z.string() }).strict(),
			]),
		}).strict(),
		z.object({ other: z.string() }).strict(),
	]);
	const cases: Array<[string, z.ZodType, unknown, string]> = [
		[
			"a path of three, an index among them",
			z.object({ documents: z.array(z.object({ id: z.string() })) }),
			{ documents: [{ id: 1 }] },
			"`documents.0.id` needs a string",
		],
		["a path of three", deep, { a: { b: { c: "x", d: { e: 1 } } } }, "`a.b.c` needs a number"],
		["a path of four", deep, { a: { b: { c: 1, d: { e: "x" } } } }, "a field needs a number"],
		[
			"a field the schema names, though not a plain word",
			z.object({ redirect_uris: z.array(z.string()) }),
			{ redirect_uris: [1] },
			"`redirect_uris.0` needs a string",
		],
		[
			"a key the request chose, however plain",
			keyed,
			{ privateLabel: "x" },
			"a field needs a number",
		],
		[
			"a key the request chose that its own check refuses",
			z.record(z.string().min(2), z.number()),
			{ a: 1 },
			"a field isn't accepted",
		],
		[
			"a field only the second form declares",
			z.union([
				z.object({ os: z.enum(["linux", "windows"]) }).strict(),
				z.object({ needs: z.array(z.string().max(3)) }).strict(),
			]),
			{ needs: ["four"] },
			"`needs.0` needs at most 3 characters",
		],
		["a key the request chose, under a field the schema names", z.object({ labels: keyed }), {
			labels: { privateLabel: "x" },
		}, "a field needs a number"],
		["a key the request chose, in the one form the body names", forms, {
			labels: { privateLabel: "x" },
		}, "a field needs a number"],
		[
			"a field of the one form the body names",
			forms,
			{ os: "mac" },
			'`os` takes one of "linux", "windows"',
		],
		["two unnamed fields, said once", keyed, { first: "x", second: "y" }, "a field needs a number"],
		[
			"a size in the one form the body fits",
			sized,
			{ needs: ["x".repeat(101)] },
			"`needs.0` needs at most 100 characters",
		],
		[
			"a count in the one form the body fits",
			sized,
			{ needs: Array(65).fill("a") },
			"`needs` needs at most 64 items",
		],
		["a key the request chose, sized in the one form the body fits", sized, {
			needs: [],
			labels: { privateLabel: "long" },
		}, "a field needs at most 3 characters"],
		[
			"the forms of a field in the one form the body names",
			nested,
			{ asked: {} },
			"`asked` needs one of these forms: `{ needs }` or `{ os }`",
		],
	];
	for (let [what, schema, body, said] of cases) {
		test(what, () => expect(told(schema, body)).toBe(refused(said)));
	}

	test("nothing sent is quoted back, a key the route reads included", () => {
		let said = told(keyed, { chopinSecretLabel: "chopin_sc_secret-value" })!;
		expect(said).toBe(refused("a field needs a number"));
		expect(said).not.toContain("ecret");
	});

	test("without the schema that refused it, no field is named", () => {
		let schema = z.object({ name: z.string() }).strict();
		let parsed = schema.safeParse({ name: 1, extra: 2 });
		expect(unreadBody(parsed.error)).toBe(
			refused("a field needs a string; it has a field this route doesn't take"),
		);
	});
});

describe("a field under what only wraps it is still the schema's own", () => {
	const inner = z.object({ b: z.number() });
	const cases: Array<[string, z.ZodType]> = [
		["optional", inner.optional()],
		["nullable", inner.nullable()],
		["a default", inner.default({ b: 1 })],
		["a prefault", inner.prefault({ b: 1 })],
		["non-optional", inner.optional().nonoptional()],
		["read-only", inner.readonly()],
		// A catch() takes any failure of its schema; a check added after it can still name a field.
		[
			"caught, with a check after it",
			inner.catch({ b: 0 }).superRefine((value, context) => {
				if (typeof value.b !== "number" || value.b < 1) {
					context.addIssue({
						code: "invalid_type",
						expected: "number",
						path: ["b"],
						input: value.b,
					});
				}
			}),
		],
		["transformed", inner.transform(value => value.b)],
		["lazy", z.lazy(() => inner)],
	];
	for (let [what, wrapped] of cases) {
		test(
			what,
			() =>
				expect(told(z.object({ a: wrapped }), { a: { b: "x" } })).toBe(
					refused("`a.b` needs a number"),
				),
		);
	}
});

describe("unions the schema reads", () => {
	const forms = z.union([
		z.object({ a: z.string() }).strict(),
		z.object({ b: z.string() }).strict(),
	]);
	test("a union of one form, for a body that isn't an object", () => {
		expect(told(z.union([z.object({ a: z.string() }).strict()]), 5)).toBe(
			refused("the body needs an object"),
		);
	});
	test("a union under a key the request chose: no field, no forms", () => {
		expect(told(z.object({ m: z.record(z.string(), forms) }), { m: { mine: {} } })).toBe(
			refused("a field doesn't fit any form it takes"),
		);
	});
	test("a discriminator that names no form says the values that do", () => {
		let kinds = z.discriminatedUnion("kind", [
			z.object({ kind: z.literal("a"), x: z.string() }).strict(),
			z.object({ kind: z.literal("b"), y: z.string() }).strict(),
		]);
		expect(told(kinds, { kind: "c" })).toBe(refused('`kind` takes one of "a", "b"'));
		expect(told(kinds, { kind: "a" })).toBe(refused("`x` needs a string"));
	});
	test("values a message can't show, a bigint's digits aside, say only that they don't fit", () => {
		expect(told(z.object({ n: z.literal([1n, 2n]) }), { n: 3n })).toBe(
			refused("`n` takes one of 1, 2"),
		);
		let kinds = z.discriminatedUnion("kind", [
			z.object({ kind: z.literal(1n) }).strict(),
			z.object({ kind: z.literal(2n) }).strict(),
		]);
		expect(told(kinds, { kind: 3n })).toBe(refused("`kind` takes one of 1, 2"));
		expect(told(z.object({ u: z.literal(undefined) }), { u: 1 })).toBe(
			refused("`u` isn't accepted"),
		);
		// One value with no written form among others hides them all, rather than say an empty one.
		expect(told(z.object({ u: z.literal([1, undefined]) }), { u: 2 })).toBe(
			refused("`u` isn't accepted"),
		);
	});
	test("a discriminator under a key the request chose says its values, never the key", () => {
		let kinds = z.discriminatedUnion("kind", [
			z.object({ kind: z.literal("a") }).strict(),
			z.object({ kind: z.literal("b") }).strict(),
		]);
		let said = told(z.object({ m: z.record(z.string(), kinds) }), {
			m: { privateLabel: { kind: "c" } },
		});
		expect(said).toBe(refused('a field takes one of "a", "b"'));
		expect(said).not.toContain("privateLabel");
	});
	test("forms said in up to 200 characters, and not in 201", () => {
		// Two forms, each one field: "`{ NAME }` or `{ b }`" is 17 characters around NAME.
		let named = (length: number) =>
			z.union([
				z.object({ ["k".repeat(length)]: z.string() }).strict(),
				z.object({ b: z.string() }).strict(),
			]);
		expect(told(named(183), {})).toBe(
			refused(`the body needs one of these forms: \`{ ${"k".repeat(183)} }\` or \`{ b }\``),
		);
		expect(told(named(184), {})).toBe(refused("the body doesn't fit any form it takes"));
	});
});

describe("a field the route doesn't take", () => {
	test("is never named, and the fields the route does take are", () => {
		let said = told(z.object({ title: z.string(), os: z.string() }).strict(), {
			title: "t",
			os: "linux",
			chopin_sc_secret: "x",
		})!;
		expect(said).toBe(
			refused("it has a field this route doesn't take (it takes only `title` and `os`)"),
		);
		expect(said).not.toContain("secret");
	});
	test("in a route that takes none says so", () => {
		expect(told(z.object({}).strict(), { reason: "x" })).toBe(
			refused("it has a field this route doesn't take (it takes no fields)"),
		);
	});
	test("in a field of the body names that field and what it takes", () => {
		let schema = z.object({
			patch: z.object({ a: z.string(), b: z.string(), c: z.string() }).strict(),
		});
		expect(told(schema, { patch: { a: "", b: "", c: "", d: "" } })).toBe(
			refused("`patch` has a field it doesn't take (it takes only `a`, `b`, and `c`)"),
		);
	});
	test("three fields deep names that field and what it takes; deeper, neither, as the route's own wouldn't be", () => {
		let deep = z.object({
			a: z.object({
				b: z.object({
					c: z.object({ x: z.string(), d: z.object({ y: z.string() }).strict() }).strict(),
				}),
			}),
		});
		expect(told(deep, { a: { b: { c: { x: "", d: { y: "" }, extra: 1 } } } })).toBe(
			refused("`a.b.c` has a field it doesn't take (it takes only `x` and `d`)"),
		);
		expect(told(deep, { a: { b: { c: { x: "", d: { y: "", extra: 1 } } } } })).toBe(
			refused("it has a field this route doesn't take"),
		);
	});
	test("lists the fields a route takes in up to 200 characters, and not in 201", () => {
		// "only `NAME`" is 7 characters around the name.
		let taking = (length: number) =>
			z.object({ ["k".repeat(length)]: z.string().optional() }).strict();
		expect(told(taking(193), { other: 1 })).toBe(
			refused(`it has a field this route doesn't take (it takes only \`${"k".repeat(193)}\`)`),
		);
		expect(told(taking(194), { other: 1 })).toBe(refused("it has a field this route doesn't take"));
	});
	test("under a key the request chose names neither, and with too many fields to say, lists none", () => {
		expect(
			told(z.record(z.string(), z.object({ a: z.string() }).strict()), { mine: { a: "", b: "" } }),
		)
			.toBe(refused("it has a field this route doesn't take"));
		let wide = z.object(
			Object.fromEntries(
				Array.from({ length: 20 }, (_, n) => [`aFieldWithALongName${n}`, z.string().optional()]),
			),
		).strict();
		expect(told(wide, { other: 1 })).toContain("it has a field this route doesn't take");
		expect(told(wide, { other: 1 })).not.toContain("it takes");
	});
});

test("a key the request chose beside an object's own fields is never named, one an object inherits included", () => {
	let open = z.object({ a: z.number() }).catchall(z.number());
	expect(told(open, { a: 1, constructor: "x" })).toBe(refused("a field needs a number"));
	expect(told(open, { a: 1, toString: "x" })).toBe(refused("a field needs a number"));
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
		refused("`a` needs a string; `b` needs a string; `c` needs a string"),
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

test("a request's fields are read as the schema reads them, or refused saying what didn't fit", () => {
	let schema = z.object({ name: z.string().trim().min(1) }).strict();
	expect(fit(schema, { name: "  scaler " })).toEqual({ name: "scaler" });
	let refusal: unknown;
	try {
		fit(schema, { name: "" });
	} catch (error) {
		refusal = error;
	}
	expect(refusal).toBeInstanceOf(ExperimentError);
	expect(refusal).toMatchObject({
		code: "invalid-request",
		message: refused("`name` needs at least 1 character"),
	});
});
