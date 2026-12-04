import { spawnSync } from "node:child_process";
import { mkdir, realpath, rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { Checkouts } from "../checkouts";

/**
 * Where tests' launches clone their repositories from: each launch's clone of `owner/name` is made
 * from the local repository `repositories` names for it, or a function of its name gives, rather
 * than GitHub, which tests don't reach, after its token is asked for as a real clone's is. Its
 * origin is GitHub's, as a real clone's is. A repository it names none for fails to clone, as one
 * GitHub refuses does.
 */
export function localCheckouts(
	repositories: Record<string, string> | ((repository: string) => string),
): Checkouts {
	return {
		async guest(repository, token, path, files = false) {
			await token();
			let source = typeof repositories === "function"
				? repositories(repository)
				: repositories[repository];
			if (!source) throw new Error(`Couldn't clone ${repository} (no such repository).`);
			await rm(path, { recursive: true, force: true });
			await mkdir(dirname(path), { recursive: true, mode: 0o700 });
			let cloned = spawnSync(
				"git",
				["clone", "--quiet", ...files ? [] : ["--no-checkout"], "--", source, path],
				{ encoding: "utf8" },
			);
			if (cloned.status !== 0) throw new Error(`Couldn't clone ${repository} (${cloned.stderr}).`);
			spawnSync("git", [
				"-C",
				path,
				"remote",
				"set-url",
				"origin",
				`https://github.com/${repository}.git`,
			]);
			return { root: await realpath(path), env: {} };
		},
	};
}
