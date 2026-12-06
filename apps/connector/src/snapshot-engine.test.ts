import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostSnapshotPaths, type PathFacts, runHostSnapshots } from "./snapshot-engine";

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
		"/opt": { kind: "folder", uid: 0, mode: 0o755 },
		"/opt/pool": { kind: "folder", uid: 0, mode: 0o755 },
		"/opt/pool/atomic": { kind: "file", uid: 0, mode: 0o755 },
		"/srv": { kind: "folder", uid: 0, mode: 0o755 },
		"/srv/snapshots": { kind: "folder", uid: 0, mode: 0o755 },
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
	};
}

const POOL_ENV = { CHOPIN_HOST_ATOMIC: "/opt/pool/atomic", CHOPIN_SNAPSHOT_ROOT: "/srv/snapshots" };
const HELPER = "/run/pool/images.sock";

test.skipIf(process.platform !== "linux")(
	"the connector uses the pool's snapshot tools only where nobody but root could have placed them",
	() => {
		// XFS, Btrfs and tmpfs count as ext4 does.
		expect(
			hostSnapshotPaths(
				POOL_ENV,
				HELPER,
				machine({}, {}, { "/srv/snapshots": 0x58465342, "/run": 0x01021994, "/opt": 0x9123683e }),
			),
		).toBeDefined();
		expect(hostSnapshotPaths(POOL_ENV, HELPER, machine())).toMatchObject({
			engine: "/opt/pool/atomic",
			helper: HELPER,
			staging: "/srv/snapshots/staging",
		});
		let refused: Array<[string, PathFacts]> = [
			["an engine others can change", machine({ "/opt/pool/atomic": { mode: 0o775 } })],
			["an engine the pool user owns", machine({ "/opt/pool/atomic": { uid: 1000 } })],
			["an engine nobody may run", machine({ "/opt/pool/atomic": { mode: 0o644 } })],
			["an engine reached through a link", machine({}, { "/opt/pool/atomic": "/tmp/atomic" })],
			["an engine in a folder the pool user owns", machine({ "/opt/pool": { uid: 1000 } })],
			["an engine under a folder others can change", machine({ "/opt": { mode: 0o777 } })],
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
			["an engine on NFS", machine({}, {}, { "/opt/pool/atomic": 0x6969 })],
			["an engine under a FUSE folder", machine({}, {}, { "/opt": 0x65735546 })],
			["a helper socket in an overlay folder", machine({}, {}, { "/run/pool": 0x794c7630 })],
			["staging on SMB", machine({}, {}, { "/srv/snapshots/staging": 0xfe534d42 })],
			["a snapshot disk on CIFS", machine({}, {}, { "/srv/snapshots": 0xff534d42 })],
		];
		for (let [layout, facts] of refused) {
			expect(() => hostSnapshotPaths(POOL_ENV, HELPER, facts), layout).toThrow(
				"The pool snapshot tools aren't set up",
			);
		}
	},
);
