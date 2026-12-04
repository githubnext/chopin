import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NODE_RELEASE } from "./images";
import { mxcTools, type MxcToolsRunner } from "./mxc-tools";

let scratch = mkdtempSync(join(tmpdir(), "chopin-mxc-tools-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** A base dir whose pinned Node.js is unpacked already, as an earlier start left it. */
function base() {
	let directory = mkdtempSync(join(scratch, "base-"));
	let node = join(directory, "mxc", `node-${NODE_RELEASE.version}`, "bin");
	mkdirSync(node, { recursive: true });
	writeFileSync(join(node, "node"), "");
	return directory;
}

/** A runner that installs `programs` into the tools' bin, and remembers each script it ran. */
function installing(programs: string[], ran: string[], code = 0): MxcToolsRunner {
	return async build => {
		ran.push(build.script);
		for (let program of programs) writeFileSync(join(build.tools, "bin", program), "");
		return { code, output: code ? "npm ERR! 404\n" : "" };
	};
}

const RECIPE = {
	name: "Atomic",
	install: ["npm install -g @bastani/atomic-acp@0.0.27"],
	programs: ["atomic-acp"],
};
const download = async () => {
	throw new Error("nothing is downloaded here");
};

test("a recipe's tools are built once, then reused, and a launch's PATH has their bin before Node's", async () => {
	let directory = base();
	let ran: string[] = [];
	let first = await mxcTools([RECIPE], {
		base: directory,
		download,
		run: installing(["atomic-acp"], ran),
	});
	expect(ran).toEqual(["set -e\nnpm install -g @bastani/atomic-acp@0.0.27"]);
	expect(first.keys).toHaveLength(1);
	expect(first.path).toEqual([
		join(directory, "mxc", "tools", first.keys[0]!, "bin"),
		join(directory, "mxc", `node-${NODE_RELEASE.version}`, "bin"),
	]);
	let again = await mxcTools([RECIPE], {
		base: directory,
		download,
		run: installing(["atomic-acp"], ran),
	});
	expect(ran).toHaveLength(1);
	expect(again).toEqual(first);
	// A changed recipe is built afresh, beside the one before.
	let changed = { ...RECIPE, install: ["npm install -g @bastani/atomic-acp@0.0.28"] };
	let other = await mxcTools([changed], {
		base: directory,
		download,
		run: installing(["atomic-acp"], ran),
	});
	expect(ran).toHaveLength(2);
	expect(other.keys[0]).not.toBe(first.keys[0]);
});

test("install commands that fail, or leave the program out, build nothing, and say why", async () => {
	let directory = base();
	await expect(
		mxcTools([RECIPE], { base: directory, download, run: installing([], [], 1) }),
	).rejects.toThrow("Couldn't install Atomic for this machine's sandboxes (exit 1): npm ERR! 404");
	await expect(mxcTools([RECIPE], { base: directory, download, run: installing([], []) })).rejects
		.toThrow("Atomic's install commands ran, but left no atomic-acp in its bin folder.");
	// Nothing half-built is taken for built.
	let ran: string[] = [];
	await mxcTools([RECIPE], { base: directory, download, run: installing(["atomic-acp"], ran) });
	expect(ran).toHaveLength(1);
});

test("a machine prepared for its image builds nothing as it starts, and refuses tools that weren't prepared", async () => {
	let directory = base();
	let ran: string[] = [];
	await expect(
		mxcTools([RECIPE], {
			base: directory,
			download,
			prepared: true,
			run: installing(["atomic-acp"], ran),
		}),
	).rejects.toThrow(
		"This pool machine was prepared for its image, which installs nothing as it starts, and has no Atomic's tools.",
	);
	expect(ran).toEqual([]);
	let built = await mxcTools([RECIPE], {
		base: directory,
		download,
		run: installing(["atomic-acp"], ran),
	});
	expect(await mxcTools([RECIPE], { base: directory, download, prepared: true })).toEqual(built);
});
