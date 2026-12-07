/**
 * `invoke_planner`'s answers as a client checks them against the tool's output schema: every
 * refusal the docs list for it is a code that schema names, so a client that validates results
 * accepts each one it may be given.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";

import { handler, TOOLS } from "../mcp";

import type { DocumentReader, InvokePlannerError } from "../mcp";

function call(arguments_: Record<string, unknown>): Request {
	return new Request("https://chopin.test/mcp", {
		method: "POST",
		headers: { authorization: "Bearer allowed", "content-type": "application/json" },
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "invoke_planner", arguments: arguments_ },
		}),
	});
}

function reader(): DocumentReader<string> {
	return {
		async list() {
			return [];
		},
		async read() {
			return undefined;
		},
	};
}

/** The codes in the first column of `docs/mcp-tools.md`'s `invoke_planner` refusal table. */
async function documentedRefusals(): Promise<string[]> {
	let docs = await Bun.file(join(import.meta.dir, "../../../../docs/mcp-tools.md")).text();
	let section = docs.slice(docs.indexOf("### Refusal codes"));
	section = section.slice(0, section.indexOf("\n## "));
	return section.split("\n")
		.filter(line => line.startsWith("| `"))
		.flatMap(line => [...line.split("|")[1]!.matchAll(/`([a-z-]+)`/g)].map(match => match[1]!));
}

test("every refusal the docs list for invoke_planner is answered as a code its output schema names", async () => {
	let codes = await documentedRefusals();
	expect(codes).toContain("planner-not-attached");
	expect(codes).toContain("queue-full");
	let schema = TOOLS.find(tool => tool.name === "invoke_planner")!.outputSchema as {
		oneOf: Array<{ properties: Record<string, { enum?: string[] }> }>;
	};
	let named = schema.oneOf.flatMap(shape => shape.properties.code?.enum ?? []);
	for (let code of codes) {
		let mcp = handler({
			caller: () => "octocat",
			documents: reader(),
			invoke: {
				async invoke() {
					return {
						kind: "refused",
						code: code as InvokePlannerError,
						message: "Why, and what to do.",
					};
				},
			},
		});
		let answer = await (await mcp(call({ id: "doc", instruction: "Plan it." }))).json() as {
			result: { structuredContent: { code: string }; isError: boolean };
		};
		expect(answer.result.structuredContent.code).toBe(code);
		expect(answer.result.isError).toBe(true);
		expect(named, code).toContain(code);
	}
});
