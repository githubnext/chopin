import { dirname, isAbsolute, join, resolve } from "node:path";
import { lstatSync, realpathSync } from "node:fs";
import type { BaseSetup } from "./base-build";

export type BuilderBlueprint = { modules: string; entry: string };

/**
 * The blueprint runner of the snapshot engine's own release, under the snapshot root `chopin init`
 * was given (`engine/node_modules/@bastani/atomic`), used only where nobody but root could have
 * placed it.
 */
export function builderBlueprint(root: string): BuilderBlueprint {
	let modules = join(root, "engine", "node_modules");
	let refused = () =>
		new Error(
			`The pool image has no trusted blueprint runner: ${modules}/@bastani/atomic must be root's, in folders only root can change.`,
		);
	if (!isAbsolute(root)) throw refused();
	let entry = join(modules, "@bastani", "atomic", "dist", "index.js");
	try {
		if (realpathSync(entry) !== resolve(entry) || !lstatSync(entry).isFile()) throw refused();
		for (let path = entry; path !== "/"; path = dirname(path)) {
			let stat = lstatSync(path);
			if (stat.uid !== 0 || (stat.mode & 0o022) !== 0) throw refused();
		}
	} catch {
		throw refused();
	}
	return { modules, entry };
}

export const BUILDER_SETUP = `
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
let [entry, identity] = process.argv.slice(1);
let scratch = await mkdtemp('/tmp/chopin-setup-');
let status = { failed: true };
try {
  let { runBlueprintBuild } = await import(pathToFileURL(entry).href);
  let root = process.cwd();
  let outcome = await runBlueprintBuild([{ root, identity, initialize: true }], {
    agentDir: join(scratch, 'agent'),
    storeDir: join(scratch, 'build'),
    homeDir: process.env.HOME,
    environment: process.env,
    trusted: worktree => worktree === root,
  });
  if (outcome.status === 'none' || outcome.status === 'success') status = { ok: true };
  else {
    let error = outcome.failures[0]?.error;
    if (error?.code === 'blueprint-step-failed' && error.exitStatus !== null) {
      status = { ok: false, step: error.index + 1, exitCode: error.exitStatus };
    }
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}
process.stdout.write(JSON.stringify(status) + '\\n');
`;

export function setupOutcome(stdout: string): BaseSetup {
	let refusal = () => new Error("The repository setup didn't return a usable result.");
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		throw refusal();
	}
	if (parsed && typeof parsed === "object") {
		let answer = parsed as Record<string, unknown>;
		if (answer.ok === true) return { ok: true };
		if (
			answer.ok === false && smallInt(answer.step, 100) && smallInt(answer.exitCode, 255)
		) return { ok: false, step: answer.step, exitCode: answer.exitCode };
	}
	throw refusal();
}

function smallInt(value: unknown, max: number): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= max;
}
