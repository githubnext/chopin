/** Read documents and their decisions. */
export const READ = "documents:read";
/** Create and change documents, answer decisions and set what a document needs. */
export const WRITE = "documents:write";
/** Start work that runs on someone's AI accounts: Planner turns, builds, orchestration. */
export const START = "work:start";

/**
 * Attach as a document's Planner over the agent link: the one scope of that resource, which no
 * `/mcp` grant holds and no agent link grant lacks.
 */
export const ATTACH = "planner:attach";

/** What the resource advertises: enough to read and edit, never to spend. */
export const BASELINE = [READ, WRITE] as const;
/** Every scope a grant at `/mcp` can hold. */
export const SCOPES = [READ, WRITE, START] as const;
/** Every scope a grant at the agent link holds, whatever was asked for. */
export const AGENT_SCOPES = [ATTACH] as const;

/**
 * The scopes each tool needs; a tool not listed needs `documents:read`. Answering a decision, and
 * orchestrating, change documents and can start the Planner on the caller's AI accounts: both.
 */
const NEEDS: Readonly<Record<string, readonly string[]>> = {
	create_document: [WRITE],
	update_document: [WRITE],
	rename_document: [WRITE],
	archive_document: [WRITE],
	restore_document: [WRITE],
	upload_image: [WRITE],
	set_plan_state: [WRITE],
	set_document_needs: [WRITE],
	record_plan_source: [WRITE],
	answer_decision: [WRITE, START],
	orchestrate: [WRITE, START],
	invoke_planner: [START],
	build_plan: [START],
	start_implementation: [START],
	// The pull request tools act for launches alone: a person's own grant can't use them, whatever
	// its scopes. The two that write are still counted as writes here.
	open_pull_request: [WRITE],
	update_pull_request: [WRITE],
};

/** Whether a tool reports or drives an implementation's lifecycle, which only a build does. */
type LifecycleTest = (name: string) => boolean;

/**
 * The scopes a grant holds for `requested`, a space-separated list: the known ones, with
 * `documents:read` added, since each implies it and it is the least a grant holds. Unknown scopes,
 * and `offline_access` (every grant can refresh), add nothing. Only a request naming no scope at
 * all gets the baseline, `documents:read documents:write`.
 */
export function granted(requested: string | undefined): string[] {
	if (requested === undefined) return [...BASELINE];
	let wanted = new Set<string>(
		requested.split(" ").filter(scope => SCOPES.includes(scope as never)),
	);
	wanted.add(READ);
	return SCOPES.filter(scope => wanted.has(scope));
}

/** The scopes a call of `tool` needs, every one of them. */
export function toolScopes(tool: string, lifecycle: LifecycleTest): readonly string[] {
	return NEEDS[tool] ?? (lifecycle(tool) ? [START] : [READ]);
}
