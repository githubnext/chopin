import { expect } from "@playwright/test";

/** A call to Chopin's MCP endpoint as `handle`'s coding agent. */
export async function mcp(
	baseURL: string,
	handle: string,
	name: string,
	args: Record<string, unknown>,
) {
	let response = await fetch(`${baseURL}/mcp`, {
		method: "POST",
		headers: { authorization: `Bearer ghu_e2e_${handle}_1`, "content-type": "application/json" },
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name, arguments: args },
		}),
	});
	expect(response.status).toBe(200);
	return (await response.json()).result;
}

/**
 * A build starts from what GitHub has of its plan: the commit its files were pushed in, else the
 * default branch's head, which a test's checkout doesn't have. This records `commit` as the plan's,
 * for the document as it stands now, so the build starts from a commit the machine has; an edit
 * after it leaves the plan at the default branch's head again. Answers the revision recorded.
 */
export async function planAt(baseURL: string, handle: string, room: string, commit: string) {
	let { revision } = (await mcp(baseURL, handle, "read_document", { id: room })).structuredContent;
	expect(
		(await mcp(baseURL, handle, "record_plan_source", {
			id: room,
			revision,
			branch: "main",
			commit,
		})).structuredContent,
	).toEqual({ recorded: true, revision, branch: "main", commit });
	return revision as number;
}
