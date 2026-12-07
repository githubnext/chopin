import { expect, test } from "bun:test";
import {
	chmod,
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { CodingAgent } from "@chopin/protocol/agents";
import {
	ATOMIC_LOCK,
	checkAtomicLock,
	checkFatPaths,
	checkInstalledAtomic,
	guestToolsAsset,
	guestToolsManifest,
	launcherBundle,
	pinnedAtomic,
	plainModes,
	plainZip,
	WINDOWS_LAUNCHER_ENTRIES,
} from "./build-guest-tools";

test("the guest tools asset is named for its OS and architecture, and carries the Atomic chopin's agents pin", () => {
	expect(guestToolsAsset("linux", "x64")).toBe("chopin-guest-tools-linux-x64.tar.gz");
	expect(guestToolsAsset("windows", "x64")).toBe("chopin-guest-tools-windows-x64.zip");
	// The version the atomic agent's own image installs, never a range or another package's.
	expect(pinnedAtomic()).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/);
	let agents = [{
		id: "atomic",
		image: ["@bastani/atomic-acp@0.0.30", "atomic@1.2.3"],
	}] as unknown as CodingAgent[];
	expect(pinnedAtomic(agents)).toBe("1.2.3");
	expect(
		pinnedAtomic([{
			id: "atomic",
			image: ["@bastani/atomic-acp@0.0.30", "atomic@1.2.3-alpha.1"],
		}] as unknown as CodingAgent[]),
	).toBe("1.2.3-alpha.1");
	for (
		let image of [
			["atomic@latest"],
			["atomic@^1.2.3"],
			["atomic@^1.2.3-alpha.1"],
			["atomic@1.2.3-"],
			["@bastani/atomic-acp@0.0.30"],
			[],
		]
	) {
		expect(
			() => pinnedAtomic([{ id: "atomic", image }] as unknown as CodingAgent[]),
			JSON.stringify(image),
		)
			.toThrow("The atomic agent pins no atomic@VERSION.");
	}
});

test("the guest's Atomic is locked at the version chopin's agents pin, every package with its integrity, from npm's registry", async () => {
	let manifest = JSON.parse(await Bun.file(join(ATOMIC_LOCK, "package.json")).text());
	let lock = JSON.parse(await Bun.file(join(ATOMIC_LOCK, "package-lock.json")).text());
	expect(manifest.dependencies).toEqual({ "@bastani/atomic": pinnedAtomic() });
	expect(lock.packages[""].dependencies).toEqual(manifest.dependencies);
	expect(lock.packages["node_modules/@bastani/atomic"].version).toBe(pinnedAtomic());
	let installed = Object.entries(lock.packages as Record<string, Record<string, unknown>>)
		.filter(([path]) => path);
	expect(installed.length).toBeGreaterThan(0);
	for (let [path, entry] of installed) {
		expect(entry.resolved, path).toStartWith("https://registry.npmjs.org/");
		expect(entry.integrity, path).toMatch(/^sha512-/);
	}
	// The build's own check, which runs before it installs, takes this lock and refuses a lock that
	// isn't it: another version, another registry, no integrity, or another dependency.
	await checkAtomicLock();
	let scratch = await mkdtemp(join(tmpdir(), "guest-lock-"));
	try {
		let changes: Array<[string, (lock: any, manifest: any) => void, string]> = [
			[
				"another version",
				lock => lock.packages["node_modules/@bastani/atomic"].version = "0.0.1",
				"doesn't lock",
			],
			[
				"another registry",
				lock =>
					lock.packages["node_modules/@bastani/atomic"].resolved = "https://registry.example/x.tgz",
				"isn't locked to npm's registry",
			],
			[
				"no integrity",
				lock => delete lock.packages["node_modules/@bastani/atomic"].integrity,
				"isn't locked to npm's registry",
			],
			["another dependency", (lock, manifest) => {
				manifest.dependencies = { "@bastani/atomic": pinnedAtomic(), extra: "1.0.0" };
				lock.packages[""].dependencies = manifest.dependencies;
			}, "must ask for exactly"],
			[
				"a lock for something else",
				lock => lock.packages[""].dependencies = { other: "1.0.0" },
				"locked for other dependencies",
			],
		];
		for (let [what, change, said] of changes) {
			let lock = JSON.parse(await Bun.file(join(ATOMIC_LOCK, "package-lock.json")).text());
			let manifest = JSON.parse(await Bun.file(join(ATOMIC_LOCK, "package.json")).text());
			change(lock, manifest);
			await writeFile(join(scratch, "package-lock.json"), JSON.stringify(lock));
			await writeFile(join(scratch, "package.json"), JSON.stringify(manifest));
			await expect(checkAtomicLock(scratch), what).rejects.toThrow(said);
		}
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
});

test("an Atomic install is labeled only where npm installed exactly the pinned package", async () => {
	let folder = await mkdtemp(join(tmpdir(), "guest-atomic-"));
	try {
		let installed = join(folder, "node_modules", "@bastani", "atomic");
		await mkdir(installed, { recursive: true });
		let put = (value: unknown) => writeFile(join(installed, "package.json"), JSON.stringify(value));
		await put({ name: "@bastani/atomic", version: pinnedAtomic() });
		await checkInstalledAtomic(folder);
		for (
			let value of [
				{ name: "@bastani/atomic", version: "0.0.1" },
				{ name: "@bastani/not-atomic", version: pinnedAtomic() },
				{ version: pinnedAtomic() },
			]
		) {
			await put(value);
			await expect(checkInstalledAtomic(folder), JSON.stringify(value)).rejects.toThrow(
				`not @bastani/atomic ${pinnedAtomic()}`,
			);
		}
	} finally {
		await rm(folder, { recursive: true, force: true });
	}
});

test("the manifest lists every file with its size, mode and SHA-256, and links only within the tools", async () => {
	let root = await mkdtemp(join(tmpdir(), "guest-tools-"));
	try {
		await mkdir(join(root, "node", "bin"), { recursive: true });
		await mkdir(join(root, "guest"));
		await writeFile(join(root, "node", "bin", "node"), "binary", { mode: 0o775 });
		await writeFile(join(root, "guest", "launcher.mjs"), "launcher", { mode: 0o664 });
		await symlink("node", join(root, "node", "bin", "nodejs"));
		// As Node's own bin/npm does: up, then down real folders to a file.
		await symlink("../node/bin/node", join(root, "guest", "node"));
		// The same files, whoever's umask made them.
		await plainModes(root);
		expect((await stat(join(root, "node", "bin", "node"))).mode & 0o777).toBe(0o755);
		expect((await stat(join(root, "guest", "launcher.mjs"))).mode & 0o777).toBe(0o644);
		expect((await stat(join(root, "guest"))).mode & 0o777).toBe(0o755);
		expect(await guestToolsManifest(root)).toEqual([
			{
				path: "guest/launcher.mjs",
				bytes: 8,
				mode: "644",
				// sha256("launcher")
				sha256: "ec9a6e9fe278eb1a471fbab6f40367d8548078b651d9c71581c57c2a6ca379e0",
			},
			{ path: "guest/node", link: "../node/bin/node" },
			{
				path: "node/bin/node",
				bytes: 6,
				mode: "755",
				// sha256("binary")
				sha256: "9a3a45d01531a20e89ac6ae10b0b0beb0492acd7216a368aa062d1a5fecaf9cd",
			},
			{ path: "node/bin/nodejs", link: "node" },
		]);
		// A link out of the tools isn't one the disk may hold: relative or absolute; one that only
		// leaves through another link before its `..` (`here` is the tools' own folder, so `here/..`
		// is the folder above them, though it reads as inside); one that names nothing; a loop.
		let cases: Array<[string, Array<[string, string]>]> = [
			["up", [["guest/up", "../../.."]]],
			// Out above the tools and back in by their folder's name: right only where they are now.
			["out and back", [["back", `../${basename(root)}/guest/launcher.mjs`]]],
			// To another link, rather than to what it names.
			["to a link", [["guest/via", "../node/bin/nodejs"]]],
			// Through a file as if it were a folder.
			["through a file", [["guest/odd", "launcher.mjs/../launcher.mjs"]]],
			// To a file named as a folder: a final `/` or `.` names a folder.
			["a file as a folder", [["guest/slash", "launcher.mjs/"]]],
			["a file as a folder, by its dot", [["guest/dot", "launcher.mjs/."]]],
			["absolute", [["guest/absolute", "/etc/passwd"]]],
			["through a link", [["here", "."], ["away", "here/.."]]],
			["dangling", [["guest/gone", "missing"]]],
			["a loop", [["guest/a", "b"], ["guest/b", "a"]]],
		];
		for (let [what, links] of cases) {
			for (let [path, target] of links) await symlink(target, join(root, path));
			await expect(guestToolsManifest(root), what).rejects.toThrow(
				"which isn't a file or folder inside the guest's tools",
			);
			for (let [path] of links) await rm(join(root, path));
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test.skipIf(!Bun.which("node"))(
	"the bundled launcher runs on Node and passes its self-check without serving",
	async () => {
		let root = await mkdtemp(join(tmpdir(), "guest-tools-"));
		try {
			await launcherBundle(root);
			let checked = Bun.spawnSync(
				[Bun.which("node")!, join(root, "guest", "launcher.mjs"), "--self-check"],
				{ stdout: "pipe", stderr: "pipe", timeout: 30_000 },
			);
			expect(checked.stderr.toString()).toBe("");
			expect(checked.exitCode).toBe(0);
			expect(JSON.parse(checked.stdout.toString())).toEqual({
				ok: true,
				node: expect.stringMatching(/^v\d+\./),
			});
			// Anything but `--self-check` alone or one absolute socket path is called wrongly: it says
			// so and serves nothing, so a mistyped check fails rather than serving where it was run.
			let cwd = await mkdtemp(join(tmpdir(), "guest-launcher-cwd-"));
			try {
				for (
					let argv of [
						["--selfcheck"],
						["--help"],
						["launcher.sock"],
						["./launcher.sock"],
						["--self-check", "extra"],
						[join(cwd, "a.sock"), join(cwd, "b.sock")],
					]
				) {
					let refused = Bun.spawnSync(
						[Bun.which("node")!, join(root, "guest", "launcher.mjs"), ...argv],
						{ cwd, stdout: "pipe", stderr: "pipe", timeout: 30_000 },
					);
					expect(refused.exitCode, argv.join(" ")).toBe(2);
					expect(refused.stderr.toString(), argv.join(" ")).toContain(
						"launcher.mjs takes one absolute socket path, or --self-check",
					);
					expect(refused.stdout.toString(), argv.join(" ")).toBe("");
				}
				expect(await readdir(cwd)).toEqual([]);
				// An absolute path that holds something other than a socket isn't removed to serve there:
				// a file, a folder or a link stays as it was.
				await writeFile(join(cwd, "file"), "kept");
				await mkdir(join(cwd, "folder"));
				await symlink("file", join(cwd, "link"));
				for (let name of ["file", "folder", "link"]) {
					let refused = Bun.spawnSync(
						[Bun.which("node")!, join(root, "guest", "launcher.mjs"), join(cwd, name)],
						{ cwd, stdout: "pipe", stderr: "pipe", timeout: 30_000 },
					);
					expect(refused.exitCode, name).toBe(1);
					expect(refused.stderr.toString(), name).toContain("where something already is");
				}
				expect(await Bun.file(join(cwd, "file")).text()).toBe("kept");
				// Nor in a folder another account could change, or through a link to one: a socket there
				// may be anyone's.
				let shared = join(cwd, "shared");
				await mkdir(shared);
				await chmod(shared, 0o777);
				await symlink(cwd, join(cwd, "via"));
				for (let path of [join(shared, "launcher.sock"), join(cwd, "via", "launcher.sock")]) {
					let refused = Bun.spawnSync(
						[Bun.which("node")!, join(root, "guest", "launcher.mjs"), path],
						{ cwd, stdout: "pipe", stderr: "pipe", timeout: 30_000 },
					);
					expect(refused.exitCode, path).toBe(1);
					expect(refused.stderr.toString(), path).toContain("isn't a folder of its own");
				}
				expect(await readdir(shared)).toEqual([]);
				// A socket of its own that another launcher still serves on isn't taken from it.
				let live = join(cwd, "live.sock");
				let serving = createServer(() => {}).listen(live);
				await new Promise(resolve => serving.once("listening", resolve));
				try {
					let refused = Bun.spawnSync(
						[Bun.which("node")!, join(root, "guest", "launcher.mjs"), live],
						{ cwd, stdout: "pipe", stderr: "pipe", timeout: 30_000 },
					);
					expect(refused.exitCode).toBe(1);
					expect(refused.stderr.toString()).toContain("where something already is");
				} finally {
					await new Promise(resolve => serving.close(resolve));
				}
				// Nor one a launcher left as it ended: it removes nothing, and the service's runtime folder
				// starts empty each time the service starts.
				let stale = join(cwd, "stale.sock");
				let made = Bun.spawnSync([
					"python3",
					"-c",
					"import socket, sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])",
					stale,
				]);
				expect(made.exitCode).toBe(0);
				let left = Bun.spawnSync([Bun.which("node")!, join(root, "guest", "launcher.mjs"), stale], {
					cwd,
					stdout: "pipe",
					stderr: "pipe",
					timeout: 30_000,
				});
				expect(left.exitCode).toBe(1);
				expect(left.stderr.toString()).toContain("where something already is");
				expect((await lstat(stale)).isSocket()).toBe(true);
				// An empty path in its own folder is served on, whatever its name.
				let boot = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
				for (let name of ["fresh.sock", "accepted"]) {
					let fresh = join(cwd, name);
					let started = Bun.spawn(
						[Bun.which("node")!, join(root, "guest", "launcher.mjs"), fresh],
						{
							cwd,
							stdout: "pipe",
							stderr: "pipe",
						},
					);
					try {
						let answered = false;
						for (let deadline = Date.now() + 10_000; !answered && Date.now() < deadline;) {
							answered = await new Promise<boolean>(resolve => {
								let probe = connect(fresh);
								probe.once("connect", () => {
									probe.destroy();
									resolve(true);
								});
								probe.once("error", () => resolve(false));
							});
							if (!answered) await Bun.sleep(100);
						}
						expect(answered, name).toBe(true);
						expect(started.exitCode).toBeNull();
						// It writes down the launch ids it accepts beside its socket, under its name, one
						// folder per boot.
						expect((await lstat(join(cwd, `${name}.accepted`, boot))).isDirectory()).toBe(true);
					} finally {
						started.kill();
						await started.exited;
					}
				}
				expect((await lstat(join(cwd, "folder"))).isDirectory()).toBe(true);
				expect((await lstat(join(cwd, "link"))).isSymbolicLink()).toBe(true);
			} finally {
				await rm(cwd, { recursive: true, force: true });
			}
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
	60_000,
);

test.skipIf(!Bun.which("zip") || !Bun.which("unzip"))(
	"a Windows asset is a zip of the same bytes for the same files, in name order, with no folder entries and no link",
	async () => {
		let root = await mkdtemp(join(tmpdir(), "guest-tools-"));
		let out = await mkdtemp(join(tmpdir(), "guest-zip-"));
		try {
			await mkdir(join(root, "node", "node_modules"), { recursive: true });
			await writeFile(join(root, "node", "node.exe"), "node");
			await writeFile(join(root, "chopin.exe"), "chopin");
			await writeFile(join(root, "node", "node_modules", "a.js"), "a");
			await plainZip(root, join(out, "one.zip"));
			// Written again later, with other times on the files: the same bytes.
			await Bun.sleep(2_100);
			await writeFile(join(root, "chopin.exe"), "chopin");
			await plainZip(root, join(out, "two.zip"));
			expect(Buffer.compare(
				Buffer.from(await Bun.file(join(out, "one.zip")).arrayBuffer()),
				Buffer.from(await Bun.file(join(out, "two.zip")).arrayBuffer()),
			)).toBe(0);
			let listed = Bun.spawnSync(["unzip", "-Z1", join(out, "one.zip")], { stdout: "pipe" });
			expect(listed.stdout.toString().trim().split("\n")).toEqual([
				"chopin.exe",
				"node/node.exe",
				"node/node_modules/a.js",
			]);
			// Nor a name it can't hold, which zip would be given as two lines.
			await writeFile(join(root, "node", "two\nlines.js"), "x");
			await expect(plainZip(root, join(out, "bad.zip"))).rejects.toThrow(
				"isn't a path a Windows guest's FAT32 disk can hold",
			);
			await rm(join(root, "node", "two\nlines.js"));
			// A FAT32 disk holds no link, so a Windows asset refuses one, even inside its tools.
			await symlink("node.exe", join(root, "node", "alias"));
			await expect(plainZip(root, join(out, "three.zip"))).rejects.toThrow(
				"which the guest's tools disk can't hold",
			);
		} finally {
			await rm(root, { recursive: true, force: true });
			await rm(out, { recursive: true, force: true });
		}
	},
);

test("a Windows asset holds only paths a FAT32 disk can hold as named, and zip takes whole", () => {
	checkFatPaths([
		"chopin.exe",
		"chopin-standby-purge.exe",
		"node/node.exe",
		"node/node_modules/npm/bin/npm-cli.js",
		"node/node_modules/.bin/x",
		"manifest.json",
	]);
	for (
		let path of [
			"node/a\nb.js",
			"node/a\rb.js",
			"node/a:b.js",
			"node/a*.js",
			"node/a?.js",
			'node/a"b.js',
			"node/a<b.js",
			"node/a|b.js",
			"node/a\\b.js",
			"node/a\u0001b.js",
			"node/caf\u00e9.js",
			"con",
			"node/CON.txt",
			"node/aux.js",
			"node/nul",
			"node/com1.log",
			"node/LPT9",
			"node/trailing.",
			"node/trailing ",
			"node//double",
			`node/${"x".repeat(256)}`,
		]
	) {
		expect(() => checkFatPaths([path]), JSON.stringify(path)).toThrow(
			"isn't a path a Windows guest's FAT32 disk can hold",
		);
	}
	// Windows reads names without case: two that differ only in it are one file there.
	expect(() => checkFatPaths(["node/License", "node/LICENSE"])).toThrow("differ only in case");
	// Folders too, which the zip names only within its files' paths: two spellings of one folder, or
	// a file where another path has a folder.
	expect(() => checkFatPaths(["node/Lib/a.js", "node/lib/b.js"])).toThrow("differ only in case");
	expect(() => checkFatPaths(["node/lib", "node/lib/b.js"])).toThrow("both a file and a folder");
	expect(() => checkFatPaths(["node/lib/b.js", "node/lib"])).toThrow("both a file and a folder");
	expect(() => checkFatPaths(["node/lib/b.js", "node/LIB"])).toThrow(
		/differ only in case|both a file/,
	);
	// One folder, spelled the same each time, holds many files.
	checkFatPaths(["node/lib/a.js", "node/lib/b.js", "node/lib/sub/c.js"]);
});

test("every worker a Windows guest's launcher starts is compiled into it", async () => {
	let root = join(import.meta.dir, "..");
	// What the launcher's entry reaches, as the build follows its imports.
	let built = await Bun.build({
		entrypoints: [join(root, WINDOWS_LAUNCHER_ENTRIES[0]!)],
		target: "bun",
		metafile: true,
	});
	let started = new Set<string>();
	for (let input of Object.keys(built.metafile!.inputs)) {
		let file = resolve(input);
		for (
			let [, worker] of (await readFile(file, "utf8")).matchAll(
				/new Worker\(\s*new URL\(\s*"([^"]+)"\s*,\s*import\.meta\.url/g,
			)
		) {
			started.add(relative(root, join(dirname(file), worker!)));
		}
	}
	// It starts the credential pipes' worker, and nothing it starts is left out.
	expect([...started]).toContain("src/windows-credential-pipe-worker.ts");
	for (let worker of started) expect(WINDOWS_LAUNCHER_ENTRIES).toContain(worker);
});
