import { expect, test } from "bun:test";

import { parseWireframe } from "../../packages/diagrams/src/wireframe";
import { canonical } from "../../apps/server/src/mcp/create";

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
				+ "Each Planner runs on one OS, chosen when its document is created (`os`: linux, the "
				+ "default, or windows), and it never changes after. "
				+ "Caption an image or fence by putting it in a <Figure> that ends with "
				+ "<Caption>…</Caption> on its own line. Fold blocks under a one-line summary with "
				+ '<Details summary="…">…</Details>. A <Callout fold="0"> closes to its title alone, and '
				+ 'fold="1" to "3" keeps that many leading blocks in view.',
				...(updating
					? [
						"update_document: Replace a Chopin document's canonical plan against the revision "
						+ "last read. Caption an image or fence by putting it in a <Figure> that ends with "
						+ "<Caption>…</Caption> on its own line. Fold blocks under a one-line summary with "
						+ '<Details summary="…">…</Details>. A <Callout fold="0"> closes to its title alone, '
						+ 'and fold="1" to "3" keeps that many leading blocks in view.',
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

test("the skill's figure and disclosure examples are valid", async () => {
	let skill = await Bun.file(new URL("SKILL.md", import.meta.url)).text();
	let examples = [...skill.matchAll(/````mdx\n([\s\S]+?)\n````/g)].map(match => match[1]!);
	expect(examples).toHaveLength(2);
	expect(examples[0]).toContain("<Caption>");
	expect(examples[1]).toContain("<Details summary=");
	expect(examples[1]).toContain('fold="0"');
	// As create_document reads them: Chopin assigns the IDs the skill tells agents to leave out.
	for (let source of examples) expect(canonical(source)).not.toHaveProperty("issues");
});
