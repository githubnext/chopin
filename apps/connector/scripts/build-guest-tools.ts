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
	rename,
	rm,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { AGENTS } from "@chopin/protocol/agents";
import { bunRuntime } from "./bun-runtimes";
import { downloadChecked } from "../src/download";
import { NODE_RELEASE } from "../src/images";
import { NODE_WINDOWS_RELEASE } from "../src/windows-tools";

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
export function guestToolsAsset(os: "linux" | "windows", arch: "x64") {
	return `chopin-guest-tools-${os}-${arch}.${os === "windows" ? "zip" : "tar.gz"}`;
}

/** The Atomic version chopin's agents pin (`atomic@VERSION` in the `atomic` agent's image). */
export function pinnedAtomic(agents = AGENTS) {
	let pinned = agents.find(agent => agent.id === "atomic")?.image
		.map(item => /^atomic@(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)$/.exec(item)?.[1])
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
export async function guestToolsManifest(
	root: string,
	/** Whether the disk can hold links at all: a FAT32 one, as a Windows guest's is, can't. */
	links = true,
): Promise<GuestToolsFile[]> {
	let files: GuestToolsFile[] = [];
	let walk = async (folder: string) => {
		for (let name of (await readdir(folder)).sort()) {
			let path = join(folder, name);
			let stat = await lstat(path);
			if (stat.isDirectory()) await walk(path);
			else if (stat.isSymbolicLink()) {
				let link = await readlink(path);
				if (!links) throw new Error(`${path} is a link, which the guest's tools disk can't hold.`);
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

/** Every file's time in a Windows asset: the first a zip can say, so no build's own time is in it. */
const ZIP_TIME = new Date("1980-01-01T00:00:00Z");

/** Names a Windows device takes, with or without an extension, which no file of a FAT32 disk may. */
const DEVICE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/**
 * Refuses a path a Windows guest's FAT32 disk can't hold as it is named, or that `zip -@` couldn't
 * be given whole: each name 1 to 255 characters of printable ASCII but `<>:"\\|?*`, not ending in a
 * space or a dot, and not a device's name (`CON`, `aux.js`); and no file or folder on the way the same
 * as another but for case, nor both a file and a folder, as Windows reads them.
 */
export function checkFatPaths(paths: readonly string[]) {
	let seen = new Map<string, { spelled: string; kind: "file" | "folder" }>();
	for (let path of paths) {
		for (let name of path.split("/")) {
			if (
				!/^[\x20-\x7e]{1,255}$/.test(name) || /[<>:"\\|?*]/.test(name) || /[ .]$/.test(name)
				|| DEVICE.test(name)
			) {
				throw new Error(
					`${JSON.stringify(path)} isn't a path a Windows guest's FAT32 disk can hold.`,
				);
			}
		}
		// Each folder on the way and the file itself, as Windows reads them: one spelling and one kind
		// each, whichever path names them.
		let parts = path.split("/");
		for (let index = 0; index < parts.length; index++) {
			let spelled = parts.slice(0, index + 1).join("/");
			let kind: "file" | "folder" = index === parts.length - 1 ? "file" : "folder";
			let other = seen.get(spelled.toLowerCase());
			if (other && other.spelled !== spelled) {
				throw new Error(
					`${JSON.stringify(spelled)} and ${JSON.stringify(other.spelled)} differ only in case.`,
				);
			}
			if (other && (other.kind !== kind || kind === "file")) {
				throw new Error(`${JSON.stringify(spelled)} is both a file and a folder, or named twice.`);
			}
			seen.set(spelled.toLowerCase(), { spelled, kind });
		}
	}
}

/**
 * Writes the files under `root` into zip `asset`, the same bytes for the same files: names in
 * order, no folder entries, no owner or extra fields, and every file's time `ZIP_TIME` in UTC. Each
 * path is one a FAT32 disk holds and `zip -@` takes whole, a line each, with no wildcard read.
 */
export async function plainZip(root: string, asset: string) {
	let files = (await guestToolsManifest(root, false)).map(file => file.path);
	checkFatPaths(files);
	for (let file of files) await utimes(join(root, file), ZIP_TIME, ZIP_TIME);
	let zipped = Bun.spawnSync(["zip", "-X", "-D", "-nw", "-q", "-9", asset, "-@"], {
		cwd: root,
		env: { ...process.env, TZ: "UTC" },
		stdin: Buffer.from(`${files.join("\n")}\n`),
		stdout: "inherit",
		stderr: "inherit",
	});
	if (zipped.exitCode !== 0) throw new Error(`zip failed (${zipped.exitCode}).`);
}

/**
 * Builds the Windows x64 asset into `out`, and answers its path: what a Windows guest's FAT32 tools
 * disk holds at its root, each file at the path a Windows guest runs it by.
 *
 *   chopin.exe                  this release's chopin for Windows (`chopin`, its chopin-windows-x64.exe)
 *   chopin-standby-purge.exe    this release's standby purge (`purge`)
 *   guest\windows\chopin-guest-launcher.exe
 *                               the guest's launcher (`guest-launcher-windows.ts`), compiled for
 *                               Windows from this commit
 *   guest\windows\chopin-guest-bridge.exe
 *                               the guest's bridge to the host's vsock (`bridge`, apps/guest-bridge)
 *   guest\windows\guest-setup.ps1
 *                               what sets the guest up for its pool user at a cold boot, installing the
 *                               launcher and bridge (guest/windows/guest-setup.ps1)
 *   node\                       Node.js for Windows at the version chopin pins (`NODE_WINDOWS_RELEASE`)
 *   manifest.json               every other file's path, size, mode and SHA-256, and the commit it
 *                               was built from (`commit`), whose pins a tools disk made from it reads
 */
export async function buildWindowsGuestTools(
	out: string,
	given: { chopin: string; purge: string; bridge: string; commit: string },
) {
	let scratch = await mkdtemp(join(tmpdir(), "chopin-guest-tools-"));
	try {
		let root = join(scratch, "root");
		await mkdir(join(root, "guest", "windows"), { recursive: true });
		await copyFile(given.chopin, join(root, "chopin.exe"));
		await copyFile(given.purge, join(root, "chopin-standby-purge.exe"));
		await windowsLauncher(scratch, join(root, "guest", "windows", "chopin-guest-launcher.exe"));
		await copyFile(given.bridge, join(root, "guest", "windows", "chopin-guest-bridge.exe"));
		await copyFile(
			join(PACKAGE, "guest", "windows", "guest-setup.ps1"),
			join(root, "guest", "windows", "guest-setup.ps1"),
		);
		let archive = join(scratch, NODE_WINDOWS_RELEASE.file);
		await downloadChecked(
			`https://nodejs.org/dist/v${NODE_WINDOWS_RELEASE.version}/${NODE_WINDOWS_RELEASE.file}`,
			archive,
			NODE_WINDOWS_RELEASE.sha256,
		);
		let unpacked = join(scratch, "node");
		run(["unzip", "-q", archive, "-d", unpacked]);
		await rename(
			join(unpacked, NODE_WINDOWS_RELEASE.file.replace(/\.zip$/, "")),
			join(root, "node"),
		);
		await plainModes(root);
		let manifest = await guestToolsManifest(root, false);
		checkFatPaths(manifest.map(file => file.path));
		await writeFile(
			join(root, "manifest.json"),
			`${
				JSON.stringify(
					{ commit: given.commit, node: NODE_WINDOWS_RELEASE.version, files: manifest },
					null,
					"\t",
				)
			}\n`,
		);
		await chmod(join(root, "manifest.json"), 0o644);
		await mkdir(out, { recursive: true });
		let asset = join(out, guestToolsAsset("windows", "x64"));
		await rm(asset, { force: true });
		await plainZip(root, asset);
		return asset;
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}

/** The commit the checkout this runs in is at, which a release builds from. */
function checkoutCommit() {
	let result = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: PACKAGE, stdout: "pipe" });
	let commit = result.stdout.toString().trim();
	if (!result.success || !/^[0-9a-f]{40}$/.test(commit)) {
		throw new Error(
			"The Windows guest tools are built in a git checkout, which names their commit.",
		);
	}
	return commit;
}

/**
 * What a Windows guest's launcher is compiled from, under the package: its entry, then each worker
 * it starts, which a compiled program can start only when it was compiled in beside its entry.
 */
export const WINDOWS_LAUNCHER_ENTRIES = [
	"src/guest-launcher-windows.ts",
	"src/windows-credential-pipe-worker.ts",
];

/**
 * A Windows guest's launcher (`guest-launcher-windows.ts`), compiled for Windows x64 to `outfile`:
 * as chopin's own binaries are, it reads no `.env`, bunfig, tsconfig or package.json where it runs.
 */
async function windowsLauncher(scratch: string, outfile: string) {
	let runtime = await bunRuntime("bun-windows-x64", scratch);
	// `bun build --compile` stages the executable in its working directory: the scratch folder's.
	let result = Bun.spawnSync([
		process.execPath,
		"build",
		...WINDOWS_LAUNCHER_ENTRIES.map(entry => join(PACKAGE, entry)),
		"--compile",
		"--no-compile-autoload-dotenv",
		"--no-compile-autoload-bunfig",
		"--no-compile-autoload-tsconfig",
		"--no-compile-autoload-package-json",
		"--minify",
		"--target=bun-windows-x64",
		// Bun's pinned runtime for it, never one it fetches by itself.
		...runtime ? ["--compile-executable-path", runtime] : [],
		"--outfile",
		outfile,
	], { cwd: scratch, stdout: "pipe", stderr: "pipe" });
	if (!result.success) {
		throw new Error(`bun build --compile failed for the Windows guest launcher:\n${result.stderr}`);
	}
}

if (import.meta.main) {
	let [os, chopin, purge, bridge] = process.argv.slice(2);
	if (os === "windows") {
		if (!chopin || !purge || !bridge) {
			throw new Error(
				"Usage: build-guest-tools.ts windows CHOPIN_EXE STANDBY_PURGE_EXE GUEST_BRIDGE_EXE",
			);
		}
		console.log(
			await buildWindowsGuestTools(join(PACKAGE, "dist"), {
				chopin,
				purge,
				bridge,
				commit: checkoutCommit(),
			}),
		);
	} else console.log(await buildGuestTools(join(PACKAGE, "dist")));
}
