import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { holdLock } from "./file-lock";
import {
	cached,
	type Downloader,
	type ImageRecipe,
	INSTALL_FROM,
	installInputs,
	NODE_RELEASE,
} from "./images";
import { processStart } from "./workspace";

/**
 * What a Linux pool machine's launches run their programs from (see `createMxcSandbox`): the pinned
 * Node.js, and each image recipe's install commands run once, as the connector's user, into a folder
 * of the recipe's own, `<base>/mxc/tools/<key>`, with npm installing there. A launch only reads them.
 * The folder's key is what made it (the commands, what `--install-from` holds and Node's version), so
 * a changed recipe is built afresh and an unchanged one is reused, however often it is asked for.
 */
export type MxcTools = {
	/** The folders on a launch's PATH, first: each recipe's `bin`, then Node's. */
	path: string[];
	/** Every folder a launch reads its programs from. */
	reads: string[];
	/** What each folder was made from, for `--prepare` to record and a later start to check. */
	keys: string[];
};

/** Builds and runs a recipe's install commands; a stand-in in tests. */
export type MxcToolsRunner = (build: {
	script: string;
	tools: string;
	node: string;
	from?: string;
}) => Promise<{ code: number | null; output: string }>;

export async function mxcTools(
	recipes: Iterable<ImageRecipe>,
	options: {
		base: string;
		download: Downloader;
		building?: (recipe: ImageRecipe) => void;
		run?: MxcToolsRunner;
		/**
		 * Builds nothing: every tool must be there, as `--prepare` built them for a machine image, whose
		 * boot installs nothing.
		 */
		prepared?: boolean;
	},
): Promise<MxcTools> {
	let root = join(options.base, "mxc", "tools");
	await mkdir(root, { recursive: true, mode: 0o700 });
	let node = await mxcNode(options.base, options.download, options.prepared);
	let path: string[] = [];
	let keys: string[] = [];
	let seen = new Set<string>();
	for (let recipe of recipes) {
		let inputs = recipe.from === undefined ? undefined : await installInputs(recipe.from);
		let key = createHash("sha256")
			.update(JSON.stringify({ install: recipe.install, inputs, node: NODE_RELEASE.version }))
			.digest("hex")
			.slice(0, 16);
		if (seen.has(key)) continue;
		seen.add(key);
		keys.push(key);
		let tools = join(root, key);
		await holdLock(join(root, `${key}.lock`), { probe: processStart() }, async () => {
			if (existsSync(join(tools, ".built"))) return;
			if (options.prepared) throw new Error(notPrepared(`${recipe.name}'s tools`));
			options.building?.(recipe);
			let work = `${tools}.building-${randomBytes(4).toString("hex")}`;
			await mkdir(join(work, "bin"), { recursive: true, mode: 0o755 });
			try {
				let script = ["set -e", ...recipe.install].join("\n");
				let ran = await (options.run ?? runInstall)({
					script,
					tools: work,
					node,
					...recipe.from === undefined ? {} : { from: recipe.from },
				});
				if (ran.code !== 0) {
					throw new Error(
						`Couldn't install ${recipe.name} for this machine's sandboxes (exit ${ran.code}): ${
							ran.output.trim().split("\n").slice(-5).join("\n")
						}`,
					);
				}
				for (let program of recipe.programs) {
					if (!existsSync(join(work, "bin", program))) {
						throw new Error(
							`${recipe.name}'s install commands ran, but left no ${program} in its bin folder.`,
						);
					}
				}
				await writeFile(join(work, ".built"), `${key}\n`);
				await rm(tools, { recursive: true, force: true });
				await rename(work, tools);
			} finally {
				await rm(work, { recursive: true, force: true });
			}
		});
		path.push(join(tools, "bin"));
	}
	let nodeBin = join(node, "bin");
	return { path: [...path, nodeBin], reads: [...path.map(bin => join(bin, "..")), node], keys };
}

/**
 * The pinned Node.js (`NODE_RELEASE`), unpacked once into `<base>/mxc/node-<version>`, checked
 * against its SHA-256 before it is.
 */
async function mxcNode(base: string, download: Downloader, prepared?: boolean): Promise<string> {
	let folder = join(base, "mxc", `node-${NODE_RELEASE.version}`);
	if (existsSync(join(folder, "bin", "node"))) return folder;
	if (prepared) throw new Error(notPrepared(`Node.js ${NODE_RELEASE.version}`));
	let archive = await cached(
		base,
		`https://nodejs.org/dist/v${NODE_RELEASE.version}/${NODE_RELEASE.file}`,
		NODE_RELEASE.sha256,
		download,
	);
	let work = `${folder}.unpacking-${randomBytes(4).toString("hex")}`;
	await mkdir(work, { recursive: true, mode: 0o755 });
	try {
		await new Promise<void>((resolve, reject) => {
			let tar = spawn("tar", ["-xzf", archive, "-C", work, "--strip-components=1"], {
				stdio: "ignore",
			});
			tar.once("error", reject);
			tar.once("close", code => code === 0 ? resolve() : reject(new Error(`tar exited ${code}`)));
		});
		await rm(folder, { recursive: true, force: true });
		await rename(work, folder);
	} finally {
		await rm(work, { recursive: true, force: true });
	}
	return folder;
}

/**
 * Runs a recipe's install commands in bubblewrap, as the connector's user: the host's programs and
 * network, a fresh `/tmp`, only `tools` writable, Node first on PATH, npm installing into `tools`,
 * and `--install-from`'s folder read-only at `INSTALL_FROM`, where the commands read it, as an
 * image's build does.
 */
export const runInstall: MxcToolsRunner = build =>
	new Promise(resolve => {
		let args = [
			"--die-with-parent",
			"--new-session",
			"--unshare-pid",
			"--ro-bind",
			"/usr",
			"/usr",
			"--symlink",
			"usr/bin",
			"/bin",
			"--symlink",
			"usr/sbin",
			"/sbin",
			"--symlink",
			"usr/lib",
			"/lib",
			"--symlink",
			"usr/lib64",
			"/lib64",
			"--ro-bind",
			"/etc",
			"/etc",
			"--ro-bind-try",
			"/run/systemd/resolve",
			"/run/systemd/resolve",
			"--dev",
			"/dev",
			"--proc",
			"/proc",
			"--tmpfs",
			"/tmp",
			"--ro-bind",
			build.node,
			build.node,
			"--bind",
			build.tools,
			build.tools,
			...build.from === undefined ? [] : ["--ro-bind", build.from, INSTALL_FROM],
			"--clearenv",
			"--setenv",
			"HOME",
			join(build.tools, ".home"),
			"--setenv",
			"npm_config_prefix",
			build.tools,
			"--setenv",
			"PATH",
			`${join(build.tools, "bin")}:${join(build.node, "bin")}:/usr/bin:/bin`,
			"/bin/sh",
			"-c",
			build.script,
		];
		let output = "";
		let child = spawn("bwrap", args, { stdio: ["ignore", "pipe", "pipe"] });
		child.stdout.on("data", chunk => output += chunk);
		child.stderr.on("data", chunk => output += chunk);
		child.once("error", error => resolve({ code: null, output: error.message }));
		child.once("close", code => resolve({ code, output }));
	});

/** Says that a machine image's boot, which installs nothing, found `what` missing. */
export function notPrepared(what: string) {
	return `This pool machine was prepared for its image, which installs nothing as it starts, and has no ${what}. Make the image again with chopin connect --pool --prepare.`;
}
