import { expect, test } from "bun:test";

import { parseWireframe } from "../../packages/diagrams/src/wireframe";
import { parse } from "../../packages/dialect/src/parse";
import { validate } from "../../packages/dialect/src/validate";

import { handler } from "../../apps/server/src/mcp";

import type { CreateDocument } from "../../apps/server/src/mcp";

function request(body: unknown): Request {
	return new Request("https://chopin.test/mcp", {
		method: "POST",
		headers: {
			authorization: "Bearer allowed",
			"content-type": "application/json",
		},
		body: JSON.stringify(body),
	});
}

function creation(): CreateDocument<string> {
	return {
		async create() {
			return { kind: "forbidden" };
		},
	};
}

test.each([false, true])(
	"authoring instructions with updates=%s",
	async updating => {
		let mcp = handler({
			caller: () => "operator",
			documents: {
				async list() {
					return [];
				},
				async read() {
					return undefined;
				},
			},
			create: creation(),
			update: updating
				? {
					async update() {
						return { kind: "forbidden" };
					},
				}
				: undefined,
		});
		let initialized = await mcp(request({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {},
		}));
		let initialization = await initialized.json() as {
			result: { instructions?: string };
		};
		expect(initialization.result.instructions).toBe(
			[
				"Chopin's MCP contract and current tool descriptions are authoritative.",
				"create_document: Create a Chopin document from a structured brief and canonical plan. "
				+ "Caption an image or fence by putting it in a <Figure> that ends with "
				+ "<Caption>…</Caption> on its own line.",
				...(updating
					? [
						"update_document: Replace a Chopin document's canonical plan against the revision "
						+ "last read. Caption an image or fence by putting it in a <Figure> that ends with "
						+ "<Caption>…</Caption> on its own line.",
					]
					: []),
			].join("\n"),
		);
	},
);

test("the skill's wireframe example parses", async () => {
	let skill = await Bun.file(new URL("SKILL.md", import.meta.url)).text();
	let examples = [...skill.matchAll(/```wireframe\n([^`]+)\n```/g)];
	expect(examples).toHaveLength(1);
	let parsed = parseWireframe(examples[0]![1]!);
	expect(parsed.ok, JSON.stringify(parsed)).toBe(true);
});

test("the skill's figure example is a valid captioned figure", async () => {
	let skill = await Bun.file(new URL("SKILL.md", import.meta.url)).text();
	let examples = [...skill.matchAll(/````mdx\n([\s\S]+?)\n````/g)];
	expect(examples).toHaveLength(1);
	let source = examples[0]![1]!;
	expect(source).toContain("<Caption>");
	expect(validate(parse(source))).toEqual({ ok: true });
});
