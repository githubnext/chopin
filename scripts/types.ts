/**
 * Type-checks the TypeScript projects outside the workspaces, each a folder with its own
 * tsconfig.json; `bun run types` runs every workspace's own `types` script first. `types.test.ts`
 * holds every TypeScript file the repository tracks to one of these projects or a workspace's.
 */
import { join } from "node:path";

/** The projects outside the workspaces, by folder from the repository's root. */
export const ROOT_PROJECTS = ["e2e", "scripts", "evals", "evals/planner-coach", "skills"];

const ROOT = join(import.meta.dir, "..");

/** The TypeScript checker the workspaces' `types` scripts run. */
export const TSGO = join(ROOT, "node_modules/.bin/tsgo");

if (import.meta.main) {
	let failed = 0;
	for (let project of ROOT_PROJECTS) {
		let checked = Bun.spawnSync([TSGO, "--noEmit", "--skipLibCheck", "-p", project], {
			cwd: ROOT,
			stdout: "inherit",
			stderr: "inherit",
		});
		if (checked.exitCode !== 0) failed++;
	}
	if (failed) process.exit(1);
}
