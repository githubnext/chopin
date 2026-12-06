import { describe, expect, it } from "bun:test";

import { TOOLS } from "../mcp";
import { isLifecycleTool, LIFECYCLE_TOOLS } from "../mcp/lifecycle";
import { granted, READ, toolScopes } from "./scopes";

describe("the scopes of Chopin's OAuth grants", () => {
	it("grants what is asked, with reading; the baseline only when nothing is asked", () => {
		expect(granted("documents:read")).toEqual(["documents:read"]);
		expect(granted("documents:write")).toEqual(["documents:read", "documents:write"]);
		expect(granted("work:start documents:read")).toEqual(["documents:read", "work:start"]);
		expect(granted(undefined)).toEqual(["documents:read", "documents:write"]);
		for (let asked of ["", "offline_access", "admin"]) {
			expect([asked, granted(asked)]).toEqual([asked, ["documents:read"]]);
		}
	});

	it("lets documents:read reach only the tools that read", () => {
		let reading = [...TOOLS, ...LIFECYCLE_TOOLS]
			.filter(tool => {
				let needed = toolScopes(tool.name, isLifecycleTool);
				return needed.length === 1 && needed[0] === READ;
			})
			.map(tool => tool.name);
		expect(reading.toSorted()).toEqual([
			"list_documents",
			"read_branch_rules",
			"read_document",
			"read_implementation",
			"read_pull_request",
		]);
	});

	it("needs documents:write and work:start to answer a decision or orchestrate", () => {
		for (let tool of ["answer_decision", "orchestrate"]) {
			expect([tool, toolScopes(tool, isLifecycleTool)]).toEqual([
				tool,
				["documents:write", "work:start"],
			]);
		}
	});
});
