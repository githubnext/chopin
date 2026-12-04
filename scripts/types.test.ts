import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { Glob } from "bun";

import { ROOT_PROJECTS, TSGO } from "./types";

const ROOT = join(import.meta.dir, "..");

/** The workspaces whose own `types` script checks their tsconfig.json, by folder. */
function workspaceProjects(): string[] {
	let manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
	let found: string[] = [];
	for (let pattern of manifest.workspaces.packages as string[]) {
		for (let path of new Glob(`${pattern}/package.json`).scanSync({ cwd: ROOT })) {
			let folder = path.slice(0, -"/package.json".length);
			let scripts = JSON.parse(readFileSync(join(ROOT, path), "utf8")).scripts ?? {};
			if (scripts.types && existsSync(join(ROOT, folder, "tsconfig.json"))) found.push(folder);
		}
	}
	return found.toSorted();
}

/** The files the checker reads for `project`, from the repository's root. */
function filesOf(project: string): string[] {
	let listed = Bun.spawnSync([TSGO, "--listFilesOnly", "-p", project], { cwd: ROOT });
	expect(listed.exitCode, `${project}: ${listed.stderr.toString()}`).toBe(0);
	return listed.stdout.toString().split("\n").filter(Boolean).map(path => relative(ROOT, path));
}

test("every TypeScript file the repository tracks is in a project `bun run types` checks", () => {
	let projects = [...workspaceProjects(), ...ROOT_PROJECTS];
	// The workspaces are found, so a change to how they're listed can't leave this blind.
	expect(projects).toContain("apps/server");
	let checked = new Set(projects.flatMap(filesOf));
	let tracked = Bun.spawnSync(["git", "ls-files", "*.ts", "*.tsx"], { cwd: ROOT }).stdout.toString()
		.split("\n").filter(Boolean);
	expect(tracked.length).toBeGreaterThan(1_000);
	expect(tracked.filter(path => !checked.has(path))).toEqual([]);
}, 120_000);
