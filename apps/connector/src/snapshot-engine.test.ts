import { expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	engineReadsKeyFiles,
	hostSnapshotPaths,
	keysInMemory,
	type PathFacts,
	redactSnapshotStderr,
	runHostSnapshots,
	snapshotKeyFolder,
	STDERR_TAIL_BYTES,
	trustedHelper,
} from "./snapshot-engine";

test.skipIf(process.platform !== "linux")(
	"the host snapshot process uses only explicit snapshot settings",
	async () => {
		let directory = await mkdtemp(join(tmpdir(), "snapshot-engine-"));
		let engine = join(directory, "snapshot-engine");
		let previous = process.env.NODE_OPTIONS;
		try {
			process.env.NODE_OPTIONS = "unexpected-host-setting";
			await writeFile(
				engine,
				`#!/bin/sh
printf '{"command":"%s","sources":"%s","on":"%s","home":"%s","credential":"%s","nodeOptions":"%s"}' "$1" "$ATOMIC_SNAPSHOTS_SETTINGS_SOURCES" "$ATOMIC_SNAPSHOTS" "$HOME" "$ATOMIC_SNAPSHOTS_CREDENTIAL_FILE" "$NODE_OPTIONS"
`,
				{ mode: 0o700 },
			);
			let credentialFile = join(directory, "store.json");
			expect(
				await runHostSnapshots({
					engine,
					cwd: directory,
					args: ["status", "--json"],
					signal: new AbortController().signal,
					env: { credentialFile },
				}),
			).toEqual({
				code: 0,
				value: {
					command: "snapshots",
					sources: "env,flags",
					on: "1",
					home: directory,
					credential: credentialFile,
					nodeOptions: "",
				},
			});
		} finally {
			if (previous === undefined) delete process.env.NODE_OPTIONS;
			else process.env.NODE_OPTIONS = previous;
			await rm(directory, { recursive: true, force: true });
		}
	},
);

/** A pool VM's files as the connector reads them: each path's kind, owner and mode, and where links lead. */
function machine(
	changed: Record<string, { kind?: "file" | "folder" | "socket"; uid?: number; mode?: number }> =
		{},
	links: Record<string, string> = {},
	filesystems: Record<string, number> = {},
): PathFacts {
	let files: Record<string, { kind: "file" | "folder" | "socket"; uid: number; mode: number }> = {
		"/": { kind: "folder", uid: 0, mode: 0o755 },
		"/srv": { kind: "folder", uid: 0, mode: 0o755 },
		"/srv/snapshots": { kind: "folder", uid: 0, mode: 0o755 },
		"/srv/snapshots/engine": { kind: "folder", uid: 0, mode: 0o755 },
		"/srv/snapshots/engine/bin": { kind: "folder", uid: 0, mode: 0o755 },
		"/srv/snapshots/engine/bin/atomic": { kind: "file", uid: 0, mode: 0o755 },
		"/srv/snapshots/staging": { kind: "folder", uid: 1000, mode: 0o700 },
		"/run": { kind: "folder", uid: 0, mode: 0o755 },
		"/run/pool": { kind: "folder", uid: 0, mode: 0o750 },
		"/run/pool/images.sock": { kind: "socket", uid: 0, mode: 0o660 },
	};
	for (let [path, change] of Object.entries(changed)) files[path] = { ...files[path]!, ...change };
	return {
		uid: 1000,
		lstat(path) {
			let file = files[path];
			if (!file) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
			return {
				uid: file.uid,
				mode: file.mode,
				isFile: () => file.kind === "file",
				isDirectory: () => file.kind === "folder",
				isSocket: () => file.kind === "socket",
			};
		},
		realpath: path => links[path] ?? path,
		// ext4 unless said.
		statfs: path => ({ type: filesystems[path] ?? 0xef53 }),
		swaps: () => "Filename\tType\tSize\tUsed\tPriority\n",
		corePattern: () => "core\n",
		limits: () =>
			"Limit                     Soft Limit           Hard Limit           Units\nMax core file size        0                    0                    bytes\n",
	};
}

const HELPER = "/run/pool/images.sock";
/** What `chopin init --snapshot-root /srv/snapshots --image-helper /run/pool/images.sock` saves. */
const IMAGE = { snapshotRoot: "/srv/snapshots", imageHelper: HELPER };
const ENGINE = "/srv/snapshots/engine/bin/atomic";

test.skipIf(process.platform !== "linux")(
	"the connector uses the pool's snapshot tools only where nobody but root could have placed them",
	() => {
		// XFS, Btrfs and tmpfs count as ext4 does.
		expect(
			hostSnapshotPaths(
				IMAGE,
				machine({}, {}, {
					"/srv/snapshots": 0x58465342,
					"/run": 0x01021994,
					"/srv/snapshots/engine": 0x9123683e,
				}),
			),
		).toBeDefined();
		expect(hostSnapshotPaths(IMAGE, machine())).toMatchObject({
			engine: ENGINE,
			helper: HELPER,
			staging: "/srv/snapshots/staging",
		});
		let refused: Array<[string, PathFacts]> = [
			["no engine under the snapshot root", machine({ [ENGINE]: { kind: "folder" } })],
			["an engine others can change", machine({ [ENGINE]: { mode: 0o775 } })],
			["an engine the pool user owns", machine({ [ENGINE]: { uid: 1000 } })],
			["an engine nobody may run", machine({ [ENGINE]: { mode: 0o644 } })],
			["an engine reached through a link", machine({}, { [ENGINE]: "/tmp/atomic" })],
			[
				"an engine in a folder the pool user owns",
				machine({ "/srv/snapshots/engine/bin": { uid: 1000 } }),
			],
			[
				"an engine under a folder others can change",
				machine({ "/srv/snapshots/engine": { mode: 0o777 } }),
			],
			["a snapshot disk the pool user owns", machine({ "/srv/snapshots": { uid: 1000 } })],
			["a snapshot disk under a folder others can change", machine({ "/srv": { mode: 0o1777 } })],
			["a helper that is no socket", machine({ [HELPER]: { kind: "file" } })],
			["a helper socket the pool user owns", machine({ [HELPER]: { uid: 1000 } })],
			["a helper socket anyone can reach", machine({ [HELPER]: { mode: 0o666 } })],
			["a helper socket reached through a link", machine({}, { [HELPER]: "/tmp/images.sock" })],
			["a helper socket in a folder others can change", machine({ "/run/pool": { mode: 0o777 } })],
			["a helper socket in a folder the pool user owns", machine({ "/run/pool": { uid: 1000 } })],
			["staging another user owns", machine({ "/srv/snapshots/staging": { uid: 1001 } })],
			["staging others can read", machine({ "/srv/snapshots/staging": { mode: 0o750 } })],
			["staging that is no folder", machine({ "/srv/snapshots/staging": { kind: "file" } })],
			["staging reached through a link", machine({}, { "/srv/snapshots/staging": "/tmp/staging" })],
			// Owners and modes mean what they say only on a local filesystem with POSIX permissions.
			["an engine on NFS", machine({}, {}, { [ENGINE]: 0x6969 })],
			["an engine under a FUSE folder", machine({}, {}, { "/srv/snapshots/engine": 0x65735546 })],
			["a helper socket in an overlay folder", machine({}, {}, { "/run/pool": 0x794c7630 })],
			["staging on SMB", machine({}, {}, { "/srv/snapshots/staging": 0xfe534d42 })],
			["a snapshot disk on CIFS", machine({}, {}, { "/srv/snapshots": 0xff534d42 })],
		];
		for (let [layout, facts] of refused) {
			expect(() => hostSnapshotPaths(IMAGE, facts), layout).toThrow(
				"The pool snapshot tools aren't usable",
			);
		}
		// Settings a hand edited: a root with no helper, or paths that aren't absolute.
		for (
			let image of [
				{ snapshotRoot: "/srv/snapshots" },
				{ snapshotRoot: "srv/snapshots", imageHelper: HELPER },
				{ snapshotRoot: "/srv/snapshots", imageHelper: "pool/images.sock" },
			]
		) {
			expect(() => hostSnapshotPaths(image, machine()), JSON.stringify(image)).toThrow(
				"Make the image again with chopin init --snapshot-root DIRECTORY --image-helper SOCKET.",
			);
		}
		// The helper alone, as pairing, key registration and guest machines' stops ask it: the same
		// rules for its socket, and a socket that isn't there or is named by a relative path isn't one.
		expect(trustedHelper(HELPER, machine())).toBe(true);
		for (
			let [layout, facts, socket] of [
				["no socket", machine({ [HELPER]: { kind: "file" } }), HELPER],
				["a socket the pool user owns", machine({ [HELPER]: { uid: 1000 } }), HELPER],
				["a socket anyone can reach", machine({ [HELPER]: { mode: 0o666 } }), HELPER],
				["a socket reached through a link", machine({}, { [HELPER]: "/tmp/images.sock" }), HELPER],
				["a folder others can change", machine({ "/run/pool": { mode: 0o777 } }), HELPER],
				["a folder the pool user owns", machine({ "/run/pool": { uid: 1000 } }), HELPER],
				["an overlay folder", machine({}, {}, { "/run/pool": 0x794c7630 }), HELPER],
				["a socket on NFS", machine({}, {}, { [HELPER]: 0x6969 }), HELPER],
				["no file there", machine(), "/run/pool/other.sock"],
				["a relative path", machine(), "run/pool/images.sock"],
			] as const
		) {
			expect(trustedHelper(socket, facts), layout).toBe(false);
		}
		// An image with no snapshot root has no snapshot tools, whatever else it was given.
		expect(hostSnapshotPaths(undefined, machine())).toBeUndefined();
		expect(hostSnapshotPaths({ imageHelper: HELPER }, machine())).toBeUndefined();
	},
);

test.skipIf(process.platform !== "linux")(
	"the keys folder is a private one in memory in the runtime folder, emptied of what a stopped connector left, and none on a disk",
	async () => {
		let runtime = await mkdtemp("/dev/shm/runtime-");
		let disk = await mkdtemp(join(import.meta.dir, ".runtime-on-disk-"));
		try {
			let env = { XDG_RUNTIME_DIR: runtime };
			let folder = snapshotKeyFolder(env, "/home/pool/.chopin")!;
			expect(folder).toMatch(new RegExp(`^${runtime}/chopin-snapshot-keys-[0-9a-f]{12}$`));
			expect((await stat(folder)).mode & 0o777).toBe(0o700);
			// Another connector of the same user, with its own state folder, has a folder of its own.
			let other = snapshotKeyFolder(env, "/home/pool/.chopin-second")!;
			expect(other).not.toBe(folder);
			await mkdir(join(other, "key-in-flight"), { mode: 0o700 });
			// What a connector stopped part way through a command left: gone at its next start, and only
			// its own.
			await mkdir(join(folder, "key-stale"), { mode: 0o700 });
			await writeFile(join(folder, "key-stale", "disk.key"), "key", { mode: 0o600 });
			expect(snapshotKeyFolder(env, "/home/pool/.chopin")).toBe(folder);
			expect(await readdir(folder)).toEqual([]);
			expect(await readdir(other)).toEqual(["key-in-flight"]);
			// Another user's mode on it: no folder, never a key there.
			await chmod(folder, 0o755);
			expect(snapshotKeyFolder(env, "/home/pool/.chopin")).toBeUndefined();
			expect(snapshotKeyFolder({ XDG_RUNTIME_DIR: disk }, "/home/pool/.chopin")).toBeUndefined();
			expect(snapshotKeyFolder({}, "/home/pool/.chopin")).toBeUndefined();
			expect(snapshotKeyFolder({ XDG_RUNTIME_DIR: "run/user/1000" }, "/home/pool/.chopin"))
				.toBeUndefined();
		} finally {
			await rm(runtime, { recursive: true, force: true });
			await rm(disk, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform !== "linux")(
	"an engine's answer on key files is kept only once its help ran to its end",
	async () => {
		let root = await mkdtemp(join(tmpdir(), "key-files-"));
		try {
			let engine = join(root, "engine");
			await writeFile(
				engine,
				"#!/bin/sh\nprintf '  [--encryption-key-file <path>] [--base-encryption-key-file <path>]\\n'\n",
				{ mode: 0o600 },
			);
			// It couldn't start: every caller asking meanwhile is told no alike, and it's asked again next
			// time, never kept as "can't".
			expect(await Promise.all([engineReadsKeyFiles(engine), engineReadsKeyFiles(engine)]))
				.toEqual([false, false]);
			await chmod(engine, 0o700);
			expect(await engineReadsKeyFiles(engine)).toBe(true);
			// Once its help ran to its end, the answer stands.
			await writeFile(engine, "#!/bin/sh\nprintf '  [--json]\\n'\n", { mode: 0o700 });
			expect(await engineReadsKeyFiles(engine)).toBe(true);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
);

/** A signal the kernel refuses to send, as to a process of another user's. */
function eperm() {
	return Object.assign(new Error("kill EPERM"), { code: "EPERM" });
}

/**
 * Whether `pid` still runs: not gone, and not stopped and waiting to be reaped (`Z`, `X`), as a
 * process a subreaper is slow to reap is.
 */
function running(pid: number) {
	try {
		let stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		let state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
		return state !== "Z" && state !== "X";
	} catch {
		return false;
	}
}

test.skipIf(process.platform !== "linux")(
	"an engine's help whose process group can't be signalled is still told no at the limit, its help stopped, and asked again next time",
	async () => {
		let root = await mkdtemp(join(tmpdir(), "key-files-refused-"));
		// Signalling a process group is refused, as it is where the connector may not signal it.
		let kill = process.kill.bind(process);
		let refused = spyOn(process, "kill").mockImplementation(
			(pid: number, signal?: string | number) => {
				if (pid < 0) throw eperm();
				return kill(pid, signal);
			},
		);
		try {
			let engine = join(root, "engine");
			let pid = join(root, "pid");
			// It holds its output open a second, past the limit.
			await writeFile(engine, `#!/bin/sh\necho $$ > ${pid}\nsleep 1\n`, { mode: 0o700 });
			let started = performance.now();
			expect(await engineReadsKeyFiles(engine, 100)).toBe(false);
			expect(performance.now() - started).toBeLessThan(600);
			let help = Number((await readFile(pid, "utf8")).trim());
			for (let tries = 0; tries < 20 && running(help); tries++) await Bun.sleep(25);
			expect(running(help)).toBe(false);
			refused.mockRestore();
			await writeFile(
				engine,
				"#!/bin/sh\nprintf '  [--encryption-key-file <path>] [--base-encryption-key-file <path>]\\n'\n",
				{ mode: 0o700 },
			);
			expect(await engineReadsKeyFiles(engine)).toBe(true);
		} finally {
			refused.mockRestore();
			await rm(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform !== "linux")(
	"an engine's help that closed its output but can't be stopped, its group nor itself, is still told no at the limit, and asked again next time",
	async () => {
		let root = await mkdtemp(join(tmpdir(), "key-files-unstoppable-"));
		// Neither the help's process group nor the help itself can be signalled.
		let kill = process.kill.bind(process);
		let groups = spyOn(process, "kill").mockImplementation(
			(pid: number, signal?: string | number) => {
				if (pid < 0) throw eperm();
				return kill(pid, signal);
			},
		);
		let spawn = Bun.spawn;
		let helps = spyOn(Bun, "spawn").mockImplementation(
			((...args: Parameters<typeof spawn>) => {
				let child = spawn(...args);
				Object.defineProperty(child, "kill", {
					value: () => {
						throw eperm();
					},
				});
				return child;
			}) as typeof spawn,
		);
		try {
			let engine = join(root, "engine");
			// Its output ends at once; it goes on a second, past the limit.
			await writeFile(engine, "#!/bin/sh\nexec >&-\nsleep 1\n", { mode: 0o700 });
			let started = performance.now();
			expect(await engineReadsKeyFiles(engine, 100)).toBe(false);
			expect(performance.now() - started).toBeLessThan(600);
			groups.mockRestore();
			helps.mockRestore();
			await writeFile(
				engine,
				"#!/bin/sh\nprintf '  [--encryption-key-file <path>] [--base-encryption-key-file <path>]\\n'\n",
				{ mode: 0o700 },
			);
			expect(await engineReadsKeyFiles(engine)).toBe(true);
		} finally {
			groups.mockRestore();
			helps.mockRestore();
			await rm(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform !== "linux")(
	"an engine's help that keeps its output open past the time limit is told no at the limit, and asked again next time",
	async () => {
		let root = await mkdtemp(join(tmpdir(), "key-files-open-"));
		try {
			let engine = join(root, "engine");
			let left = join(root, "left");
			// It answers, then leaves something of its own holding its output open long after.
			await writeFile(
				engine,
				`#!/bin/sh\nprintf '  [--encryption-key-file <path>] [--base-encryption-key-file <path>]\\n'\nsleep 10 &\necho $! > ${left}\n`,
				{ mode: 0o700 },
			);
			let keys = "/run/user/1000/chopin-snapshot-keys";
			let facts = {
				...machine(
					{
						"/run/user": { kind: "folder", uid: 0, mode: 0o755 },
						"/run/user/1000": { kind: "folder", uid: 1000, mode: 0o700 },
						[keys]: { kind: "folder", uid: 1000, mode: 0o700 },
					},
					{},
					{ [keys]: 0x01021994 },
				),
				swaps: () => "Filename\tType\tSize\tUsed\tPriority\n",
			};
			let paths = { engine, keys } as Parameters<typeof keysInMemory>[0];
			let started = performance.now();
			expect(await engineReadsKeyFiles(engine, 300)).toBe(false);
			expect(performance.now() - started).toBeLessThan(3_000);
			// What it left is ended with it, at once: nothing of the probe outlives its limit.
			let pid = Number((await readFile(left, "utf8")).trim());
			for (let tries = 0; tries < 20 && running(pid); tries++) await Bun.sleep(25);
			expect(running(pid)).toBe(false);
			// No answer is kept: nothing is said of keys meanwhile, and the next request asks the engine
			// again, here one that ends.
			await writeFile(
				engine,
				"#!/bin/sh\nprintf '  [--encryption-key-file <path>] [--base-encryption-key-file <path>]\\n'\n",
				{ mode: 0o700 },
			);
			expect(keysInMemory(paths, facts)).toBe(false);
			expect(await engineReadsKeyFiles(engine)).toBe(true);
			expect(keysInMemory(paths, facts)).toBe(true);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform !== "linux")(
	"each request says the machine keeps keys in memory alone only while swap is off, the key folder is private in memory, and the engine reads key files",
	async () => {
		let root = await mkdtemp(join(tmpdir(), "keys-in-memory-"));
		try {
			let engine = join(root, "engine");
			await writeFile(
				engine,
				"#!/bin/sh\nprintf '  [--encryption-key-file <path>] [--base-encryption-key-file <path>]\\n'\n",
				{ mode: 0o700 },
			);
			let keys = "/run/user/1000/chopin-snapshot-keys";
			let swaps = "Filename\tType\tSize\tUsed\tPriority\n";
			let folders = (runtime: { uid: number; mode: number } = { uid: 1000, mode: 0o700 }) =>
				machine(
					{
						"/run/user": { kind: "folder", uid: 0, mode: 0o755 },
						"/run/user/1000": { kind: "folder", ...runtime },
						[keys]: { kind: "folder", uid: 1000, mode: 0o700 },
					},
					{},
					{ [keys]: 0x01021994 },
				);
			let facts = { ...folders(), swaps: () => swaps };
			let paths = { engine, keys } as Parameters<typeof keysInMemory>[0];
			// Its engine not asked yet: not yet, and it is asked meanwhile.
			expect(keysInMemory(paths, facts)).toBe(false);
			await engineReadsKeyFiles(engine);
			expect(keysInMemory(paths, facts)).toBe(true);
			// Core dumps handed to a program, or a limit that lets one be written: nothing of keys either.
			expect(
				keysInMemory(paths, { ...facts, corePattern: () => "|/lib/systemd/systemd-coredump %P" }),
			)
				.toBe(false);
			expect(
				keysInMemory(paths, {
					...facts,
					limits: () =>
						"Max core file size        unlimited            unlimited            bytes\n",
				}),
			).toBe(false);
			// A soft limit of 0 under a hard one that isn't: the engine, or anything it starts, could raise it.
			expect(
				keysInMemory(paths, {
					...facts,
					limits: () =>
						"Max core file size        0                    unlimited            bytes\n",
				}),
			).toBe(false);
			// Swap turned on between two requests: the next says nothing of keys.
			swaps += "/swapfile\tfile\t4194300\t0\t-2\n";
			expect(keysInMemory(paths, facts)).toBe(false);
			swaps = "Filename\tType\tSize\tUsed\tPriority\n";
			expect(keysInMemory(paths, facts)).toBe(true);
			// A private folder under one another user could replace it in says nothing either; under a
			// sticky one, it can't be replaced, so it does.
			expect(keysInMemory(paths, { ...folders({ uid: 1000, mode: 0o777 }), swaps: () => swaps }))
				.toBe(false);
			expect(keysInMemory(paths, { ...folders({ uid: 1001, mode: 0o700 }), swaps: () => swaps }))
				.toBe(false);
			expect(keysInMemory(paths, { ...folders({ uid: 0, mode: 0o1777 }), swaps: () => swaps }))
				.toBe(true);
			// A key folder on a disk, or none, says nothing either.
			expect(keysInMemory(paths, { ...facts, statfs: () => ({ type: 0xef53 }) })).toBe(false);
			expect(keysInMemory({ ...paths!, keys: undefined }, facts)).toBe(false);
			expect(keysInMemory(undefined, facts)).toBe(false);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform !== "linux")(
	"a failed snapshot command keeps a bounded, credential-redacted tail of stderr without deadlocking on large output",
	async () => {
		let directory = await mkdtemp(join(tmpdir(), "snapshot-stderr-"));
		let engine = join(directory, "snapshot-engine");
		let diskKeyHex = "ab".repeat(32);
		let sasToken = "sv=2024-11-04&sr=d&sp=rcw&sig=SUPER_SECRET_SAS_SIGNATURE_123456%3D";
		let ghToken = "gho_SECRET_GITHUB_TOKEN_9876543210";
		let chopinToken = "chopin_m_SECRET_MACHINE_TOKEN_987654";
		let bearerToken = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.SIGNATURESECRET";
		try {
			await writeFile(
				engine,
				`#!/bin/sh
# Emit >80 KiB to stderr before writing JSON on stdout to verify concurrent draining never deadlocks.
i=0
while [ "$i" -lt 1200 ]; do
  printf 'filler line %04d padding padding padding padding padding padding padding padding\\n' "$i" >&2
  i=$((i + 1))
done
printf 'GET https://user:secretpass@storage.example/blob?%s failed\\n' '${sasToken}' >&2
printf 'auth Bearer %s gho=\\033[31mgho_ANSI_SPLIT\\033[0m_TOKEN_12345678 %s %s key=%s SharedAccessSignature sr=blob&sig=RAW_SIG_99999999\\n' '${bearerToken}' '${ghToken}' '${chopinToken}' '${diskKeyHex}' >&2
printf 'final cause: helper returned digest-mismatch\\n' >&2
printf '{"type":"result","error":{"code":"restore-refused"}}\\n'
exit 1
`,
				{ mode: 0o700 },
			);
			let result = await runHostSnapshots({
				engine,
				cwd: directory,
				args: ["host", "restore", "--json"],
				signal: new AbortController().signal,
				secrets: [sasToken, diskKeyHex],
			});
			expect(result.code).toBe(1);
			expect(result.value).toEqual({ type: "result", error: { code: "restore-refused" } });
			expect(result.stderr).toBeDefined();
			expect([...result.stderr!].length).toBeLessThanOrEqual(500);
			expect(result.stderr).toContain("final cause: helper returned digest-mismatch");
			expect(result.stderr).toContain("[redacted]");
			for (
				let leak of [
					"SUPER_SECRET_SAS_SIGNATURE",
					"secretpass",
					ghToken,
					chopinToken,
					bearerToken,
					"ANSI_SPLIT",
					diskKeyHex,
					"RAW_SIG_99999999",
					"\x1b",
				]
			) {
				expect(result.stderr).not.toContain(leak);
			}

			// A succeeding command omits stderr even when the engine writes diagnostic noise there.
			await writeFile(
				engine,
				`#!/bin/sh
printf 'debug stderr %s\\n' '${ghToken}' >&2
printf '{"chain":"planner-0"}\\n'
exit 0
`,
				{ mode: 0o700 },
			);
			let ok = await runHostSnapshots({
				engine,
				cwd: directory,
				args: ["host", "restore", "--json"],
				signal: new AbortController().signal,
				secrets: [ghToken],
			});
			expect(ok.code).toBe(0);
			expect(ok.stderr).toBeUndefined();

			// A background grandchild that keeps stderr open after the engine exits does not hang the call,
			// and any unterminated trailing fragment cut off by the grace cancellation is dropped.
			let pidFile = join(directory, "grandchild.pid");
			let halfKey = diskKeyHex.slice(0, 24);
			await writeFile(
				engine,
				`#!/bin/sh
printf 'orphan child left stderr open %s\\n' '${ghToken}' >&2
printf 'unterminated partial key=%s' '${halfKey}' >&2
sleep 3 >/dev/null &
printf '%s' "$!" > '${pidFile}'
printf '{"type":"result","error":{"code":"restore-refused"}}\\n'
exit 1
`,
				{ mode: 0o700 },
			);
			let started = performance.now();
			let orphaned = await runHostSnapshots({
				engine,
				cwd: directory,
				args: ["host", "restore", "--json"],
				signal: new AbortController().signal,
				secrets: [ghToken, diskKeyHex],
			});
			try {
				let gpid = Number((await readFile(pidFile, "utf8")).trim());
				if (Number.isInteger(gpid) && gpid > 1) process.kill(gpid, "SIGTERM");
			} catch {}
			expect(performance.now() - started).toBeLessThan(1500);
			expect(orphaned.code).toBe(1);
			expect(orphaned.stderr).toContain("orphan child left stderr open [redacted]");
			expect(orphaned.stderr).not.toContain(ghToken);
			expect(orphaned.stderr).not.toContain(halfKey);
			expect(orphaned.stderr).not.toContain("unterminated partial");

			// If an interrupted read has only unterminated text (no newline at all), omit stderr cleanly.
			let pidFileOnly = join(directory, "grandchild-only.pid");
			await writeFile(
				engine,
				`#!/bin/sh
printf 'cut-mid-secret=%s' '${halfKey}' >&2
sleep 3 >/dev/null &
printf '%s' "$!" > '${pidFileOnly}'
printf '{"type":"result","error":{"code":"restore-refused"}}\\n'
exit 1
`,
				{ mode: 0o700 },
			);
			let onlyPartial = await runHostSnapshots({
				engine,
				cwd: directory,
				args: ["host", "restore", "--json"],
				signal: new AbortController().signal,
				secrets: [diskKeyHex],
			});
			try {
				let gpid = Number((await readFile(pidFileOnly, "utf8")).trim());
				if (Number.isInteger(gpid) && gpid > 1) process.kill(gpid, "SIGTERM");
			} catch {}
			expect(onlyPartial.code).toBe(1);
			expect(onlyPartial.stderr).toBeUndefined();

			// A credential crossing the raw STDERR_TAIL_BYTES capture boundary is dropped with its
			// truncated line rather than leaking an unredacted suffix fragment.
			let boundaryToken = "gho_BOUNDARY_CREDENTIAL_SUFFIX_9988776655";
			let boundaryExactScript = join(directory, "boundary-exact.mjs");
			let tailAfterCut = "complete-after-cut\n";
			let cutSuffix = "SUFFIX_9988776655";
			let cutPrefix = "gho_BOUNDARY_CREDENTIAL_";
			let padBetween = `${
				"q".repeat(STDERR_TAIL_BYTES - cutSuffix.length - 1 - tailAfterCut.length - 1)
			}\n`;
			await writeFile(
				boundaryExactScript,
				`process.stderr.write("p".repeat(64) + ${JSON.stringify(cutPrefix + cutSuffix + "\n")});\n`
					+ `process.stderr.write(${JSON.stringify(padBetween)});\n`
					+ `process.stderr.write(${JSON.stringify(tailAfterCut)});\n`
					+ `process.stdout.write('{"type":"result","error":{"code":"restore-refused"}}\\n');\n`
					+ `process.exit(1);\n`,
			);
			await writeFile(
				engine,
				`#!/bin/sh\nexec "${process.execPath}" "${boundaryExactScript}"\n`,
				{ mode: 0o700 },
			);
			let cutLine = await runHostSnapshots({
				engine,
				cwd: directory,
				args: ["host", "restore", "--json"],
				signal: new AbortController().signal,
				secrets: [boundaryToken],
			});
			expect(cutLine.code).toBe(1);
			expect(cutLine.stderr).toContain("complete-after-cut");
			expect(cutLine.stderr).not.toContain(cutSuffix);

			// An oversized (>STDERR_TAIL_BYTES) line whose credential prefix ("sig=") falls before
			// the raw capture boundary — with or without a trailing newline — cannot be classified
			// safely and is omitted altogether so its suffix never reaches the log.
			for (let ending of ["", "\n"]) {
				let oversizedScript = join(directory, `oversized-${ending ? "nl" : "eof"}.mjs`);
				await writeFile(
					oversizedScript,
					`process.stderr.write("sig=" + "A".repeat(${
						STDERR_TAIL_BYTES - 20
					}) + "SECRET_TAIL_END_776655" + ${JSON.stringify(ending)});\n`
						+ `process.stdout.write('{"type":"result","error":{"code":"restore-refused"}}\\n');\n`
						+ `process.exit(1);\n`,
				);
				await writeFile(
					engine,
					`#!/bin/sh\nexec "${process.execPath}" "${oversizedScript}"\n`,
					{ mode: 0o700 },
				);
				let omitted = await runHostSnapshots({
					engine,
					cwd: directory,
					args: ["host", "restore", "--json"],
					signal: new AbortController().signal,
				});
				expect(omitted.code).toBe(1);
				expect(omitted.stderr).toBeUndefined();
			}
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	},
);

test("redactSnapshotStderr masks explicit secrets, signed URL params, and ANSI-split tokens while keeping the tail", () => {
	let encoded = "sv=2024-11-04&sig=abc%2Bdef%2F1234567890%3D";
	let text = `${
		"x".repeat(600)
	} https://a.blob.core.windows.net/c/o?${encoded} Bearer tok_abcdef1234567890 final-detail`;
	let shown = redactSnapshotStderr(text, [encoded], 120);
	expect([...shown].length).toBeLessThanOrEqual(120);
	expect(shown.startsWith("…")).toBe(true);
	expect(shown).toContain("final-detail");
	expect(shown).not.toContain("abc%2Bdef");
	expect(shown).not.toContain("abc+def");
	expect(shown).not.toContain("tok_abcdef1234567890");
});
