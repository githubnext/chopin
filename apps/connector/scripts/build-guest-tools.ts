import { createHash } from "node:crypto";
import {
	chmod,
	copyFile,
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	readlink,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { AGENTS } from "@chopin/protocol/agents";
import { downloadChecked } from "../src/download";
import { NODE_RELEASE } from "../src/images";

/**
 * Build what a Linux guest machine's read-only tools disk holds, as one release asset the pool image
 * build unpacks onto the disk (mounted at `/opt/chopin`, see `GUEST_TOOLS` and guest-protocol.md):
 *
 *   node/bin/node        the Node.js every launch's tools run on (`NODE_RELEASE`)
 *   guest/launcher.mjs   the guest's launcher (`guest-launcher.ts`), bundled for Node
 *   atomic/index.js      the Atomic the guest's base builds run (`runBlueprintBuild`), at the
 *                        version chopin's agents pin, with its packages beside it, exactly as
 *                        guest/tools/package-lock.json locks them
 *   manifest.json        every other file's path, size, mode and SHA-256
 *
 *   bun run --cwd apps/connector build:guest-tools          # into dist/
 */

const PACKAGE = join(import.meta.dir, "..");
/** The package and lock the guest's Atomic is installed from: every package's version and integrity. */
export const ATOMIC_LOCK = join(PACKAGE, "guest", "tools");

/** The asset's name for a guest OS and architecture. */
export function guestToolsAsset(os: "linux", arch: "x64") {
	return `chopin-guest-tools-${os}-${arch}.tar.gz`;
}

/** The Atomic version chopin's agents pin (`atomic@VERSION` in the `atomic` agent's image). */
export function pinnedAtomic(agents = AGENTS) {
	let pinned = agents.find(agent => agent.id === "atomic")?.image
		.map(item => /^atomic@(\d+\.\d+\.\d+)$/.exec(item)?.[1])
		.find(Boolean);
	if (!pinned) throw new Error("The atomic agent pins no atomic@VERSION.");
	return pinned;
}

/**
 * Refuses a lock the guest's Atomic shouldn't install from: its package must ask for exactly the
 * Atomic chopin's agents pin, the lock must lock that version, and every package it installs must
 * come from npm's registry with a sha512 integrity hash. The build checks it before it installs.
 */
export async function checkAtomicLock(folder = ATOMIC_LOCK, pin = pinnedAtomic()) {
	let manifest = JSON.parse(await readFile(join(folder, "package.json"), "utf8"));
	let lock = JSON.parse(await readFile(join(folder, "package-lock.json"), "utf8"));
	let wrong = (why: string) => new Error(`${folder}: ${why}`);
	let asked = manifest?.dependencies;
	if (JSON.stringify(asked) !== JSON.stringify({ "@bastani/atomic": pin })) {
		throw wrong(`package.json must ask for exactly @bastani/atomic ${pin}.`);
	}
	if (JSON.stringify(lock?.packages?.[""]?.dependencies) !== JSON.stringify(asked)) {
		throw wrong("package-lock.json was locked for other dependencies than package.json asks for.");
	}
	if (lock.packages["node_modules/@bastani/atomic"]?.version !== pin) {
		throw wrong(`package-lock.json doesn't lock @bastani/atomic ${pin}.`);
	}
	let installed = Object.entries(lock.packages as Record<string, Record<string, unknown>>)
		.filter(([path]) => path);
	for (let [path, entry] of installed) {
		if (
			typeof entry.resolved !== "string"
			|| !entry.resolved.startsWith("https://registry.npmjs.org/")
			|| typeof entry.integrity !== "string" || !entry.integrity.startsWith("sha512-")
		) {
			throw wrong(`${path} isn't locked to npm's registry with a sha512 integrity hash.`);
		}
	}
}

/** One file of the asset, as its manifest lists it: a regular file, or a link within the asset. */
export type GuestToolsFile =
	| { path: string; bytes: number; mode: string; sha256: string }
	| { path: string; link: string };

/**
 * Every regular file under `root`, by its root-relative path with `/`, sorted: its size, its
 * permission bits and its SHA-256; and every link, by what it names (Node's `bin/npm`, a package's
 * `.bin`), where `linkInside` takes it. Anything else that isn't a regular file or folder refuses:
 * the disk holds nothing that points elsewhere, wherever the archive is unpacked.
 */
export async function guestToolsManifest(root: string): Promise<GuestToolsFile[]> {
	let files: GuestToolsFile[] = [];
	let walk = async (folder: string) => {
		for (let name of (await readdir(folder)).sort()) {
			let path = join(folder, name);
			let stat = await lstat(path);
			if (stat.isDirectory()) await walk(path);
			else if (stat.isSymbolicLink()) {
				let link = await readlink(path);
				if (!(await linkInside(root, path, link))) {
					throw new Error(
						`${path} links to ${link}, which isn't a file or folder inside the guest's tools.`,
					);
				}
				files.push({ path: relative(root, path).split(sep).join("/"), link });
			} else if (stat.isFile()) {
				files.push({
					path: relative(root, path).split(sep).join("/"),
					bytes: stat.size,
					mode: (stat.mode & 0o777).toString(8).padStart(3, "0"),
					sha256: createHash("sha256").update(await readFile(path)).digest("hex"),
				});
			} else throw new Error(`${path} isn't a regular file or folder.`);
		}
	};
	await walk(root);
	return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * Every file and folder under `root` made 0755 or 0644 by whether anyone may run it, whatever the
 * umask of the machine that built them: the same files make the same asset on any machine.
 */
export async function plainModes(root: string) {
	let walk = async (folder: string) => {
		await chmod(folder, 0o755);
		for (let name of await readdir(folder)) {
			let path = join(folder, name);
			let stat = await lstat(path);
			if (stat.isDirectory()) await walk(path);
			else if (stat.isFile()) await chmod(path, stat.mode & 0o111 ? 0o755 : 0o644);
		}
	};
	await walk(root);
}

/**
 * Whether link `path` under `root`, naming `link`, leads only inside `root` wherever `root` is put:
 * a relative path, walked one name at a time from the link's folder, that never steps above `root`,
 * passes through real folders only (never another link), and ends at a regular file or a real
 * folder that is there; at a real folder where it ends in `/`, `.` or `..`, which name a folder.
 */
export async function linkInside(root: string, path: string, link: string) {
	if (isAbsolute(link)) return false;
	let folder = /(^|\/)\.{0,2}$/.test(link);
	let at = relative(root, dirname(path)).split(sep).filter(Boolean);
	let names = link.split("/").filter(name => name && name !== ".");
	for (let [index, name] of names.entries()) {
		if (name === "..") {
			if (!at.length) return false;
			at.pop();
			continue;
		}
		at.push(name);
		let stat = await lstat(join(root, ...at)).catch(() => undefined);
		if (!stat || stat.isSymbolicLink()) return false;
		// Every name but the last is a folder it passes through; the last is what it names.
		let last = index === names.length - 1;
		if (last ? !stat.isFile() && !stat.isDirectory() : !stat.isDirectory()) return false;
	}
	if (!folder) return true;
	// Named as a folder: the folder it ends at, which is one of the tools' own (`at` is inside them).
	let end = await lstat(join(root, ...at)).catch(() => undefined);
	return !!end && end.isDirectory();
}

/**
 * Refuses an Atomic install that isn't the pinned one: `folder`'s node_modules must hold the package
 * @bastani/atomic at exactly `pin`, as npm installed it, before the archive is labeled with it.
 */
export async function checkInstalledAtomic(folder: string, pin = pinnedAtomic()) {
	let installed = JSON.parse(
		await readFile(join(folder, "node_modules", "@bastani", "atomic", "package.json"), "utf8"),
	);
	if (installed?.name !== "@bastani/atomic" || installed.version !== pin) {
		throw new Error(
			`${folder} installed ${String(installed?.name)} ${
				String(installed?.version)
			}, not @bastani/atomic ${pin}.`,
		);
	}
}

/** The guest's launcher, bundled for Node, at `guest/launcher.mjs` under `root`. */
export async function launcherBundle(root: string) {
	let built = await Bun.build({
		entrypoints: [join(PACKAGE, "src/guest-launcher.ts")],
		target: "node",
		format: "esm",
		minify: true,
	});
	if (!built.success || !built.outputs[0]) {
		throw new Error(`Couldn't bundle the guest launcher:\n${built.logs.join("\n")}`);
	}
	await mkdir(join(root, "guest"), { recursive: true });
	await Bun.write(join(root, "guest", "launcher.mjs"), built.outputs[0]);
}

function run(command: string[], cwd?: string) {
	let result = Bun.spawnSync(command, { cwd, stdout: "inherit", stderr: "inherit" });
	if (result.exitCode !== 0) throw new Error(`${command.join(" ")} failed (${result.exitCode}).`);
}

/** Builds the Linux x64 asset into `out`, and answers its path. */
export async function buildGuestTools(out: string) {
	let scratch = await mkdtemp(join(tmpdir(), "chopin-guest-tools-"));
	try {
		let root = join(scratch, "root");
		await mkdir(root);
		await launcherBundle(root);
		// Node, as every launch's tools have it: the pinned release, checked by its SHA-256.
		let archive = join(scratch, NODE_RELEASE.file);
		await downloadChecked(
			`https://nodejs.org/dist/v${NODE_RELEASE.version}/${NODE_RELEASE.file}`,
			archive,
			NODE_RELEASE.sha256,
		);
		await mkdir(join(root, "node"));
		run([
			"tar",
			"-xzf",
			archive,
			"-C",
			join(root, "node"),
			"--strip-components=1",
			"--no-same-owner",
		]);
		// Atomic for Linux x64, each package as the committed lock has it, and no install script run.
		let atomic = join(root, "atomic");
		await mkdir(atomic);
		await checkAtomicLock();
		for (let file of ["package.json", "package-lock.json"]) {
			await copyFile(join(ATOMIC_LOCK, file), join(atomic, file));
		}
		run([
			"npm",
			"ci",
			"--prefix",
			atomic,
			"--ignore-scripts",
			"--no-audit",
			"--no-fund",
			"--os=linux",
			"--cpu=x64",
			"--libc=glibc",
		]);
		await checkInstalledAtomic(atomic);
		await writeFile(
			join(atomic, "index.js"),
			'export * from "./node_modules/@bastani/atomic/dist/index.js";\n',
		);
		await plainModes(root);
		let manifest = await guestToolsManifest(root);
		await writeFile(
			join(root, "manifest.json"),
			`${
				JSON.stringify(
					{ node: NODE_RELEASE.version, atomic: pinnedAtomic(), files: manifest },
					null,
					"\t",
				)
			}\n`,
		);
		await chmod(join(root, "manifest.json"), 0o644);
		// The same files make the same asset: sorted, with no time, owner or name of this machine.
		await mkdir(out, { recursive: true });
		let tarball = join(scratch, "tools.tar");
		run([
			"tar",
			"--sort=name",
			"--mtime=@0",
			"--owner=0",
			"--group=0",
			"--numeric-owner",
			"--format=gnu",
			"-cf",
			tarball,
			"-C",
			root,
			".",
		]);
		run(["gzip", "-n", "-9", tarball]);
		let asset = join(out, guestToolsAsset("linux", "x64"));
		await copyFile(`${tarball}.gz`, asset);
		return asset;
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	console.log(await buildGuestTools(join(PACKAGE, "dist")));
}
