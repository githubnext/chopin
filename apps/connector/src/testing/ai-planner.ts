import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A Planner backend that writes to `ai-report.json` in its worktree what its environment holds and
 * what came of reading each of AI_AGENT_PEEK, as it starts. It then waits to be stopped.
 */
function read(path: string): { text: string } | { error: string } {
	try {
		return { text: readFileSync(path, "utf8") };
	} catch (error) {
		return { error: (error as NodeJS.ErrnoException).code ?? String(error) };
	}
}

function report() {
	let path = join(process.env.CHOPIN_WORKTREE!, "ai-report.json");
	writeFileSync(
		`${path}.tmp`,
		JSON.stringify({
			env: process.env,
			peeked: Object.fromEntries(
				(process.env.AI_AGENT_PEEK ?? "").split(",").filter(Boolean).map(
					path => [path, read(path)],
				),
			),
		}),
	);
	renameSync(`${path}.tmp`, path);
}

report();
await new Promise(() => {});
