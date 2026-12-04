import { createHash, randomBytes } from "node:crypto";
import {
	chmod,
	lstat,
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { join, sep } from "node:path";
import { AGENTS } from "@chopin/protocol/agents";
import { downloadChecked, type Downloader } from "./download";

/** The Node.js every launch's tools run its agent on: the 24 line, pinned by version and SHA-256. */
export const NODE_RELEASE = {
	version: "24.22.3",
	file: "node-v24.22.3-linux-x64.tar.gz",
	sha256: "061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2",
} as const;

/**
 * How an agent's tools are made (see `mxcTools`, and `windowsToolsStore` on Windows): the commands
 * that install it.
 */
export type ImageRecipe = {
	/** What people call it, for the words that say its tools are being built. */
	name: string;
	/** Shell commands run in order, with npm installing into its tools. */
	install: string[];
	/** The programs its tools must have once built. */
	programs: string[];
	/**
	 * A host folder the install reads (`--install-from`), read-only, at `INSTALL_FROM`. Its files are
	 * part of the tools' key.
	 */
	from?: string;
	/**
	 * What runs from it, for the words that say it is built: the agent, the Planner command, or both.
	 * The agent's unless said.
	 */
	runs?: Array<"agent" | "planner">;
};

/** Where an install reads the folder `--install-from` names. */
export const INSTALL_FROM = "/install-from";

/** A word as a POSIX shell reads it back, quoted only when it has to be. */
export function shellWord(value: string) {
	return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * The recipe of a built-in agent, by the program its ACP command starts: its npm packages at the
 * versions this release pins (`CodingAgent.image`). An image is rebuilt only when its recipe
 * changes, so a version moves only with a `chopin` release. For tools that run on Windows (`guest`
 * `win32`), its commands are Windows PowerShell's, which a Windows tools directory is built with.
 */
export function builtInRecipe(
	program: string,
	guest: NodeJS.Platform = "linux",
): ImageRecipe | undefined {
	let agent = AGENTS.find(item => item.acp[0] === program);
	if (!agent) return undefined;
	let windows = guest === "win32";
	let custom = windows ? agent.imageInstallWindows : agent.imageInstall;
	return {
		name: agent.name,
		install: custom
			? [...custom]
			: [
				["npm", "install", "-g", ...agent.image].map(windows ? powershellWord : shellWord).join(
					" ",
				),
			],
		programs: [...new Set([program, ...agent.imagePrograms ?? []])],
	};
}

/** A word as Windows PowerShell reads it back, quoted only when it has to be. */
export function powershellWord(value: string) {
	if (
		value !== "--"
		&& value !== "--%"
		&& /^[A-Za-z0-9_%+=:./\\-][A-Za-z0-9_@%+=:./\\-]*$/.test(value)
	) {
		return value;
	}
	return `'${value.replace(/['\u2018\u2019\u201a\u201b]/g, quote => quote + quote)}'`;
}

let reparseCheck: Promise<((path: string) => boolean) | undefined> | undefined;

function windowsReparseCheck() {
	if (process.platform !== "win32" || typeof Bun === "undefined") return Promise.resolve(undefined);
	return reparseCheck ??= import("./windows-host").then(mod => mod.isReparsePoint, () => undefined);
}

/**
 * The digest of what the folder `from` holds: each file's path in it, content and whether it is
 * executable, and each folder's path, but not where the folder is or who owns what. With `into`,
 * also copies it there, readable by anyone whatever the folder's own modes, so the
 * build reads exactly what was digested. Anything but a file or a folder is refused: a link would
 * lead the build to whatever it names on the host.
 */
export async function installInputs(from: string, into?: string): Promise<string> {
	let digest = createHash("sha256");
	let writable = process.platform !== "win32";
	let isReparse = await windowsReparseCheck();
	let walk = async (relative: string) => {
		let entries = (await readdir(join(from, relative), { withFileTypes: true }))
			.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
		for (let entry of entries) {
			let path = join(relative, entry.name);
			let full = join(from, path);
			if (entry.isSymbolicLink() || isReparse?.(full)) {
				throw new Error(
					`${full} isn't a file or a folder, and an install is given only those.`,
				);
			}
			let info = await lstat(full);
			if (info.isSymbolicLink()) {
				throw new Error(
					`${full} isn't a file or a folder, and an install is given only those.`,
				);
			}
			let shown = JSON.stringify(path.split(sep).join("/"));
			if (info.isDirectory()) {
				digest.update(`folder ${shown}\n`);
				if (into) {
					await mkdir(join(into, path));
					if (writable) await chmod(join(into, path), 0o755);
				}
				await walk(path);
			} else if (info.isFile()) {
				let content = await readFile(full);
				let executable = (info.mode & 0o111) !== 0;
				let hash = createHash("sha256").update(content).digest("hex");
				digest.update(`file ${shown} ${executable ? "executable" : "plain"} ${hash}\n`);
				if (into) {
					await writeFile(join(into, path), content);
					if (writable) await chmod(join(into, path), executable ? 0o755 : 0o644);
				}
			} else {
				throw new Error(
					`${full} isn't a file or a folder, and an install is given only those.`,
				);
			}
		}
	};
	await walk("");
	return digest.digest("hex");
}

/**
 * Why `command` isn't a whole install command, which the build runs as one of its lines: it ends
 * with a continuation or an operator that the next one would finish, or starts a here-document it
 * doesn't end. Undefined for a whole one.
 */
export function incompleteCommand(command: string): string | undefined {
	let end = command.trimEnd();
	if (end.endsWith("\\")) return "ends with \\, which continues it on the next line";
	let operator = /(&&|\|\||\|)$/.exec(end)?.[1];
	if (operator) return `ends with ${operator}, which the next command would finish`;
	let lines = command.split("\n");
	for (let [at, line] of lines.entries()) {
		for (let match of line.matchAll(/(?<!<)<<(-?)\s*(['"]?)([A-Za-z_][\w.-]*)\2/g)) {
			let [, dash, , word] = match;
			let rest = lines.slice(at + 1).map(each => dash ? each.replace(/^\t+/, "") : each);
			if (!rest.includes(word!)) return `starts a here-document (<<${word}) it doesn't end`;
		}
	}
	return undefined;
}

/**
 * How a launch's tools are built: on disk, not in memory, so a large install isn't limited by it.
 * `chopin status --json` says it (`sandbox.imageBuild`).
 */
export const IMAGE_BUILD = "disk";

export type { Downloader };

async function sha256(path: string) {
	return createHash("sha256").update(await readFile(path)).digest("hex");
}

/**
 * `<base>/images/cache/<sha256>`, fetched once from the first of `urls` that has it whole, and
 * checked (`downloadChecked`, with `download` fetching each).
 */
export async function cached(
	base: string,
	urls: string | string[],
	digest: string,
	download: Downloader,
) {
	let folder = join(base, "images", "cache");
	await mkdir(folder, { recursive: true, mode: 0o700 });
	let path = join(folder, digest);
	if (await stat(path).then(() => true, () => false) && await sha256(path) === digest) return path;
	let partial = `${path}.${randomBytes(4).toString("hex")}.part`;
	try {
		await downloadChecked(urls, partial, digest, { fetchOne: download });
		await rename(partial, path);
		return path;
	} finally {
		await rm(partial, { force: true });
	}
}

/** "atomic-acp's image", or "the image atomic-acp and my-planner share". */
export function imageName(recipes: ImageRecipe[]) {
	let names = [...new Set(recipes.map(item => item.name))];
	return names.length === 1
		? `${names[0]}'s image`
		: `the image ${names.slice(0, -1).join(", ")} and ${names.at(-1)} share`;
}
