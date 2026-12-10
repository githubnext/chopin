import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { HostTools } from "../base-engine";
import { HOST_FACTS, type PathFacts, runHostSnapshots } from "../snapshot-engine";

/**
 * A stand-in for the pool image helper, on a Unix socket: each checkpoint and `open` hands over a
 * read-only descriptor of the image `<images>/<imageId>.img` through `SCM_RIGHTS`, as the helper
 * does, with a handle, an attestation and the position it is asked to answer. Any other request is
 * answered `ok`.
 */
const STAND_IN_HELPER = String.raw`
import array, json, os, socket, sys
sock_path, images, position = sys.argv[1], sys.argv[2], int(sys.argv[3])
srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind(sock_path)
srv.listen(16)
sys.stdout.write("READY\n")
sys.stdout.flush()
kept = {}
while True:
    conn, _ = srv.accept()
    raw = b""
    while b"\n" not in raw:
        chunk = conn.recv(65536)
        if not chunk:
            break
        raw += chunk
    if raw:
        req = json.loads(raw.split(b"\n")[0])
        op = req.get("op")
        body = {"ok": True, "op": op}
        fd = None
        if op == "checkpoint":
            fd = os.open(os.path.join(images, req["imageId"] + ".img"), os.O_RDONLY)
            kept["h-1"] = fd
            body.update({"handle": "h-1", "attestation": {"stand-in": True}, "position": position})
        elif op == "open":
            fd = kept.get(req.get("handle"))
        data = (json.dumps(body) + "\n").encode()
        if fd is None:
            conn.sendall(data)
        else:
            conn.sendmsg([data], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [fd]))])
    conn.close()
`;

/** This machine as it is, but kept as a pool machine that takes Chopin's keys is: no swap, no core dumps. */
const KEEPS_KEYS: PathFacts = {
	...HOST_FACTS,
	swaps: () => "Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n",
	corePattern: () => "core\n",
	limits: () => "Max core file size        0                    0                    bytes\n",
};

/** A store credential as Chopin hands one out, which a folder store takes and doesn't need. */
const CREDENTIAL = {
	type: "azure-sas",
	sas: "sv=2025-01-05&sig=x",
	expiresAt: "2099-01-01T00:00:00Z",
};

/**
 * Atomic's own snapshot engine, at the version Chopin installs, run as a pool machine runs it: its
 * CLI under Node, with a stand-in image helper that hands over `image` as the build's checkpoint at
 * `position`. Its bases go to a folder (`store`, a `file://` URL) instead of Azure, through the same
 * commands and flags. `keys` is a private folder in memory. Linux only, with Node and Python.
 */
export async function atomicSnapshots(image: Uint8Array, imageId: string, position: 1 | 2 = 2) {
	let root = await mkdtemp(join(tmpdir(), "chopin-atomic-"));
	let keys = await mkdtemp("/dev/shm/chopin-atomic-keys-");
	let folder = async (name: string) => {
		let path = join(root, name);
		await mkdir(path, { mode: 0o700 });
		return path;
	};
	let [images, staging, store, scratch, planner] = await Promise.all(
		["images", "staging", "store", "scratch", "planner"].map(folder),
	);
	await writeFile(join(images!, `${imageId}.img`), image);
	let atomic = join(
		dirname(Bun.resolveSync("@bastani/atomic", join(import.meta.dir, "../../../server"))),
		"cli.js",
	);
	let engine = join(root, "atomic");
	// The engine makes its own folders as its user's umask says, as a pool machine's service has it.
	await writeFile(
		engine,
		`#!/bin/sh\numask 077\nexec '${Bun.which("node")}' '${atomic}' "$@"\n`,
	);
	await chmod(engine, 0o700);
	let socket = join(root, "helper.sock");
	let helper = spawn("python3", ["-c", STAND_IN_HELPER, socket, images!, String(position)], {
		stdio: ["ignore", "pipe", "inherit"],
	});
	await new Promise<void>((resolve, reject) => {
		helper.once("error", reject);
		helper.stdout.once("data", () => resolve());
	});
	let host = {
		engine,
		helper: socket,
		images,
		staging,
		keys,
		baseCache: join(root, "cache"),
		slotsDirectory: join(root, "slots"),
		exportsDirectory: join(root, "exports"),
	} as HostTools;
	return {
		host,
		facts: KEEPS_KEYS,
		/** The build's private folder, as a builder makes one in `staging`. */
		scratch: scratch!,
		imagePath: join(images!, `${imageId}.img`),
		/** Where a builder publishes, with a credential Chopin could have handed out. */
		grant: () => ({
			url: `file://${store}`,
			credential: CREDENTIAL,
			deadline: performance.now() + 10 * 60_000,
		}),
		/** Every file the engine stored, by its name under the store. */
		async stored() {
			let files = new Map<string, Uint8Array>();
			for (let name of await readdir(store!, { recursive: true, withFileTypes: true })) {
				if (!name.isFile()) continue;
				let path = join(name.parentPath, name.name);
				files.set(relative(store!, path), new Uint8Array(await readFile(path)));
			}
			return files;
		},
		/**
		 * What a Planner's wake fetches of `base` from that store, as it fetches it: its stores in its
		 * environment, and the base's key, where it is handed one, in a private file of `keys` of its own
		 * (`--base-encryption-key-file`). The image it fetched, or the engine's error.
		 */
		async fetch(
			base: { contentId: string; rawSha256: string; compactSha256: string },
			baseKey?: Uint8Array,
		) {
			let credential = join(planner!, "store.json");
			await writeFile(credential, JSON.stringify(CREDENTIAL), { mode: 0o600 });
			let output = join(images!, `fetched-${crypto.randomUUID()}.img`);
			let keyFolder = await mkdtemp(join(keys, "key-"));
			try {
				let keyArgs: string[] = [];
				if (baseKey) {
					let file = join(keyFolder, "base.key");
					await writeFile(file, baseKey, { mode: 0o600, flag: "wx" });
					keyArgs = ["--base-encryption-key-file", file];
				}
				let answer = await runHostSnapshots({
					engine,
					cwd: planner!,
					args: [
						"host",
						"fetch",
						base.contentId,
						"--expect-raw-sha256",
						base.rawSha256,
						"--expect-compact-sha256",
						base.compactSha256,
						"--output",
						output,
						...keyArgs,
						"--json",
					],
					env: {
						storeUrl: `file://${await folder(`document-${crypto.randomUUID()}`)}`,
						credentialFile: credential,
						baseStoreUrl: `file://${store}`,
						baseCredentialFile: credential,
						baseCacheDir: join(planner!, `cache-${crypto.randomUUID()}`),
					},
					signal: AbortSignal.timeout(60_000),
				});
				if (answer.code !== 0) return { error: answer.value };
				return { image: new Uint8Array(await readFile(output)) };
			} finally {
				await rm(keyFolder, { recursive: true, force: true });
			}
		},
		async [Symbol.asyncDispose]() {
			helper.kill("SIGKILL");
			await rm(root, { recursive: true, force: true });
			await rm(keys, { recursive: true, force: true });
		},
	};
}
