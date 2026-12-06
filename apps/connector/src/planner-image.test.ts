import { expect, test } from "bun:test";
import {
	chmod,
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { existsSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { PlannerImage } from "./planner-image";
import { HOST_FACTS } from "./snapshot-engine";
import type { SnapshotGrant } from "./snapshot-grant";

const DOCUMENT = "planner-document";
const DIGEST = "a".repeat(64);
const CONTENT = `base-${"b".repeat(32)}`;
const EXPIRY = Date.now() + 300_000;
const grant: SnapshotGrant = {
	url: "https://poolaccount.blob.core.windows.net/snapshots/repo/planner-document",
	host: "poolaccount.blob.core.windows.net",
	credential: {
		type: "azure-sas",
		sas: "document-storage-secret",
		expiresAt: new Date(EXPIRY).toISOString(),
	},
	chain: "planner-0",
	generation: 0,
	record: { v: 1, keyId: "c".repeat(16), payload: "record", signature: "A".repeat(86) },
	recordExpiresAt: EXPIRY,
	base: {
		id: "pool-base",
		contentId: CONTENT,
		rawSha256: DIGEST,
		compactSha256: DIGEST,
		url: "https://poolaccount.blob.core.windows.net/snapshots/repo/_bases/pool-base",
		host: "poolaccount.blob.core.windows.net",
		credential: {
			type: "azure-sas",
			sas: "base-storage-secret",
			expiresAt: new Date(EXPIRY).toISOString(),
		},
		record: { v: 1, keyId: "c".repeat(16), payload: "base-record", signature: "A".repeat(86) },
	},
};
const alias = {
	begin: async () => {
		throw new Error("unexpected alias begin");
	},
	finish: async () => {
		throw new Error("unexpected alias finish");
	},
	restored: async () => {
		throw new Error("unexpected restore report");
	},
};

/** The value the engine was given after `flag`. */
function after(args: string[], flag: string) {
	return args[args.indexOf(flag) + 1];
}

async function fixture() {
	let root = await mkdtemp(join(tmpdir(), "planner-image-"));
	let sockets: Array<Promise<void>> = [];
	let helperRequests: string[] = [];
	let helper = createServer(socket => {
		let line = "";
		socket.on("data", async chunk => {
			line += chunk.toString();
			if (!line.endsWith("\n")) return;
			let request = JSON.parse(line) as { op: string; imageId: string };
			helperRequests.push(request.op);
			let mounted = join(root, "staging", request.imageId ?? "unmounted", "fake-attached");
			try {
				if (request.op === "status") {
					let raw = await readFile(mounted, "utf8").catch(() => "null");
					socket.end(
						JSON.stringify({ ok: true, op: "status", ...(JSON.parse(raw) ?? { attached: false }) })
							+ "\n",
					);
				} else {
					if (request.op === "detach") await rm(mounted, { force: true });
					socket.end(JSON.stringify({ ok: true, op: request.op }) + "\n");
				}
			} catch {
				socket.destroy();
			}
		});
		sockets.push(new Promise(resolve => socket.once("close", resolve)));
	});
	let paths = {
		engine: join(root, "engine"),
		helper: join(root, "helper.sock"),
		images: join(root, "images"),
		baseCache: join(root, "base"),
		staging: join(root, "staging"),
		slotsDirectory: join(root, "slots"),
		exportsDirectory: join(root, "exports"),
		// Chopin's keys are handed over in memory: a private folder on tmpfs.
		keys: await mkdtemp("/dev/shm/planner-image-keys-"),
	};
	await chmod(paths.keys, 0o700);
	await Promise.all(
		[paths.images, paths.staging, paths.baseCache, paths.slotsDirectory, paths.exportsDirectory]
			.map(path => mkdir(path)),
	);
	await new Promise<void>((resolve, reject) => {
		helper.once("error", reject);
		helper.listen(paths.helper, resolve);
	});
	await writeFile(
		paths.engine,
		`#!/bin/sh
set -eu
# Its help, which says whether it reads a key from a file: nothing else runs.
if [ "$*" = "snapshots host save --help" ]; then
  if [ -e "$(dirname "$0")/no-key-files" ]; then
    printf 'atomic snapshots host save [--worktree <dir>] [--json]\n'
  elif [ -e "$(dirname "$0")/no-base-key-files" ]; then
    printf 'atomic snapshots host save [--worktree <dir>] [--encryption-key-file <path>] [--json]\n'
  else
    printf 'atomic snapshots host save [--worktree <dir>] [--encryption-key-file <path>]\n'
    printf '  [--base-encryption-key-file <path>] [--json]\n'
  fi
  exit 0
fi
printf '%s\n' "$*" >> arguments
# What each key file it was handed held, how it was kept, and what the command's environment held.
prev=
for arg; do
  case "$prev" in
  --encryption-key-file|--base-encryption-key-file)
    printf '%s %s ' "$3" "$prev" >> key-seen
    od -An -tx1 "$arg" | tr -d ' \n' >> key-seen
    printf ' %s %s\n' "$(stat -c %a "$arg")" "$(stat -c %a "$(dirname "$arg")")" >> key-seen ;;
  esac
  prev=$arg
done
env >> environment
# The host commands, as the host snapshot CLI has them: anything else is a usage error.
if [ "$1" != snapshots ] || [ "$2" != host ]; then
  printf '{"type":"result","error":{"code":"usage"}}\n'
  exit 2
fi
shift
printf '%s\n' "$2" >> commands
prev=
for arg; do
  if [ "$prev" = "--scan-secrets-file" ]; then cp "$arg" scanned.json; fi
  prev=$arg
done
case "$2" in
fetch) printf '{"base":{}}\n' ;;
init)
  if [ -e ../refuse-init ]; then
    printf '{"saved":false,"error":{"code":"not-mounted","message":"/srv/private/path"}}\n'
    exit 1
  fi
  s=$(basename "$PWD")
  printf '{"attached":true,"document":"${DOCUMENT}","slot":"%s","generation":0,"chain":"planner-0","root":true,"work":true,"home":true}' "$s" > fake-attached
  printf '{"chain":"planner-0"}\n' ;;
restore)
  g=$(printf '%s\n' "$@" | sed -n '/^--generation$/{n;p;}')
  s=$(basename "$PWD")
  printf '{"attached":true,"document":"${DOCUMENT}","slot":"%s","generation":%s,"chain":"planner-0","root":true,"work":true,"home":true}' "$s" "$g" > fake-attached
  printf '{"chain":"planner-0","generation":%s}\n' "$g" ;;
rollback)
  g=$(printf '%s\n' "$@" | sed -n '/^--generation$/{n;p;}')
  h=$(printf '%s\n' "$@" | sed -n '/^--head-must-be$/{n;p;}')
  # One save Chopin never accepted is the store's head: the first ask names the head before it.
  if [ -e ../unacknowledged ] && [ "$h" = "$(cat ../unacknowledged)" ]; then
    printf '{"type":"result","error":{"code":"chain-conflict","conflict":"head-advanced","headGeneration":%s}}\n' "$((h + 1))"
    exit 1
  fi
  s=$(basename "$PWD")
  printf '{"attached":true,"document":"${DOCUMENT}","slot":"%s","generation":%s,"chain":"planner-0","root":true,"work":true,"home":true}' "$s" "$g" > fake-attached
  printf '{"chain":"planner-0","generation":%s}\n' "$((h + 1))" ;;
save)
  if [ -e refuse ]; then
    printf '{"type":"result","saved":false,"error":{"code":"unreachable"}}\n'
    exit 1
  fi
  if [ -e unchanged ]; then
    printf '{"type":"result","saved":true,"unchanged":true,"generation":0}\n'
    exit 0
  fi
  if [ -e skipped ]; then
    printf '{"type":"result","saved":true,"generation":5,"snapshotId":"snap-5","attestation":{"v":1}}\n'
    exit 0
  fi
  printf '{"type":"event","event":"checkpoint-captured"}\n'
  printf '{"type":"result","saved":true,"generation":1,"snapshotId":"snap-1","attestation":{"v":1}}\n' ;;
esac
`,
		{ mode: 0o700 },
	);
	return {
		paths,
		helperRequests,
		async close() {
			await new Promise<void>(resolve => helper.close(() => resolve()));
			await Promise.all(sockets);
			await rm(root, { recursive: true, force: true });
			await rm(paths.keys, { recursive: true, force: true });
		},
	};
}

const KEY = new Uint8Array(32).map((_, i) => i + 1);
const BASE_KEY = new Uint8Array(32).map((_, i) => 100 + i);
const sealed: SnapshotGrant = {
	...grant,
	encryption: { disk: { version: 1, key: KEY }, base: { version: 1, key: BASE_KEY } },
};
const input = { session: "session", turn: "first-turn", kind: "turn" } as const;
const SWAP_HEADING = "Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n";
/** This machine as it is, but with no swap on, as a pool machine that takes sealed files has. */
const NO_SWAP = { ...HOST_FACTS, swaps: () => SWAP_HEADING };

/** Every text form a file could hold `key` in. */
function keyForms(key: Uint8Array) {
	let base64 = Buffer.from(key).toString("base64");
	return [
		Buffer.from(key).toString("hex"),
		Buffer.from(key).toString("base64url"),
		base64,
		base64.replace(/=+$/, ""),
	];
}

test.skipIf(process.platform !== "linux")(
	"with Chopin's encryption on, each command reads the keys of what it reads or writes from files of their own in memory, gone after, never from its environment",
	async () => {
		let f = await fixture();
		try {
			let signal = new AbortController().signal;
			let image = new PlannerImage(f.paths, DOCUMENT, NO_SWAP);
			await image.wake(sealed, signal, alias);
			expect(await image.save(sealed, input, () => {}, [], signal)).toMatchObject({ saved: true });
			let [disk, base] = [Buffer.from(KEY).toString("hex"), Buffer.from(BASE_KEY).toString("hex")];
			// A fetch reads the base alone; the others read or write the document's files over it.
			expect((await readFile(join(image.cwd, "key-seen"), "utf8")).trim().split("\n")).toEqual([
				`fetch --base-encryption-key-file ${base} 600 700`,
				`init --encryption-key-file ${disk} 600 700`,
				`init --base-encryption-key-file ${base} 600 700`,
				`save --encryption-key-file ${disk} 600 700`,
				`save --base-encryption-key-file ${base} 600 700`,
			]);
			let lines = (await readFile(join(image.cwd, "arguments"), "utf8")).trim().split("\n");
			for (let line of lines) {
				for (let flag of ["--encryption-key-file", "--base-encryption-key-file"]) {
					if (!line.includes(flag)) continue;
					let file = after(line.split(" "), flag);
					// In the machine's private folder in memory, and gone with its own folder once it ran.
					expect(file.startsWith(join(f.paths.keys, "key-"))).toBe(true);
					expect(await stat(file).catch(() => undefined)).toBeUndefined();
					expect(await stat(join(file, "..")).catch(() => undefined)).toBeUndefined();
				}
			}
			let environment = await readFile(join(image.cwd, "environment"), "utf8");
			for (let form of [...keyForms(KEY), ...keyForms(BASE_KEY)]) {
				expect(environment).not.toContain(form);
			}
			// The save's scan looks for both keys too, in every form a file could hold them in.
			let scanned = JSON.parse(await readFile(join(image.cwd, "scanned.json"), "utf8")).values;
			expect(scanned).toEqual(expect.arrayContaining([...keyForms(KEY), ...keyForms(BASE_KEY)]));
		} finally {
			await f.close();
		}
	},
);

test.skipIf(process.platform !== "linux")(
	"an engine that can't read both key files is refused, and never runs without the keys",
	async () => {
		for (let marker of ["no-key-files", "no-base-key-files"]) {
			let f = await fixture();
			try {
				await writeFile(join(f.paths.engine, "..", marker), "");
				let image = new PlannerImage(f.paths, DOCUMENT, NO_SWAP);
				await expect(image.wake(sealed, new AbortController().signal, alias)).rejects.toThrow(
					"This pool machine's snapshot engine can't read Chopin's encryption keys, so it can't restore or save this Planner's files. Update the pool image.",
				);
				expect(await readFile(join(image.cwd, "commands"), "utf8").catch(() => "")).toBe("");
			} finally {
				await f.close();
			}
		}
	},
);

test.skipIf(process.platform !== "linux")(
	"with no private folder in memory for the keys, sealed files are refused and nothing runs, and a save says the keys couldn't be read",
	async () => {
		let said =
			"This pool machine has no private folder in memory to hand Chopin's encryption keys to its snapshot engine in, so it can't restore or save this Planner's files. Run its connector as its user's systemd service, whose runtime folder ($XDG_RUNTIME_DIR) is in memory.";
		// A folder on a disk, as the image's own folder is: never one for a key. Nor a private folder in
		// memory under one anybody may write to, where it could be replaced.
		let disk = await mkdtemp(join(import.meta.dir, ".keys-on-disk-"));
		let open = await mkdtemp("/dev/shm/keys-open-parent-");
		try {
			await chmod(disk, 0o700);
			await chmod(open, 0o777);
			let replaceable = join(open, "keys");
			await mkdir(replaceable, { mode: 0o700 });
			expect([0x01021994, 0x858458f6]).not.toContain(statfsSync(disk).type >>> 0);
			for (let keys of [disk, replaceable, undefined]) {
				let f = await fixture();
				try {
					let image = new PlannerImage({ ...f.paths, keys }, DOCUMENT, NO_SWAP);
					await expect(image.wake(sealed, new AbortController().signal, alias)).rejects.toThrow(
						said,
					);
					expect(await readFile(join(image.cwd, "commands"), "utf8").catch(() => "")).toBe("");
				} finally {
					await f.close();
				}
			}
			// Woken with its keys, then its folder gone before a save: the save says why it didn't run.
			let f = await fixture();
			try {
				let signal = new AbortController().signal;
				let image = new PlannerImage(f.paths, DOCUMENT, NO_SWAP);
				await image.wake(sealed, signal, alias);
				await rm(f.paths.keys, { recursive: true, force: true });
				expect(await image.save(sealed, input, () => {}, [], signal)).toEqual({
					saved: false,
					reason: "keys-unreadable",
				});
				let commands = (await readFile(join(image.cwd, "commands"), "utf8")).trim().split("\n");
				expect(commands).toEqual(["fetch", "init"]);
			} finally {
				await f.close();
			}
		} finally {
			await rm(disk, { recursive: true, force: true });
			await rm(open, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform !== "linux")(
	"with swap on, sealed files are refused and nothing runs, as a key in memory could reach the disk",
	async () => {
		let f = await fixture();
		try {
			let swapping = {
				...HOST_FACTS,
				swaps: () => `${SWAP_HEADING}/swapfile\tfile\t4194300\t0\t-2\n`,
			};
			let image = new PlannerImage(f.paths, DOCUMENT, swapping);
			await expect(image.wake(sealed, new AbortController().signal, alias)).rejects.toThrow(
				"This pool machine has swap on, so Chopin's encryption keys could reach its disk, and it can't restore or save this Planner's files. Turn swap off in the pool image.",
			);
			expect(await readFile(join(image.cwd, "commands"), "utf8").catch(() => "")).toBe("");
			// Where the swap areas can't be read, swap may be on.
			let unread = {
				...HOST_FACTS,
				swaps: () => {
					throw new Error("EACCES: /proc/swaps");
				},
			};
			await expect(
				new PlannerImage(f.paths, DOCUMENT, unread).wake(
					sealed,
					new AbortController().signal,
					alias,
				),
			).rejects.toThrow("This pool machine has swap on");
		} finally {
			await f.close();
		}
	},
);

test.skipIf(process.platform !== "linux")(
	"the host engine starts and saves the Planner's image only over the base and head Chopin granted",
	async () => {
		let f = await fixture();
		try {
			let signal = new AbortController().signal;
			let image = new PlannerImage(f.paths, DOCUMENT);
			await image.wake(grant, signal, alias);
			let input = { session: "session", turn: "first-turn", kind: "turn" } as const;
			expect(await image.save(grant, input, () => {}, [], signal)).toMatchObject({
				saved: true,
				generation: 1,
			});
			let lines = (await readFile(join(image.cwd, "arguments"), "utf8")).trim().split("\n");
			// Every call is one of the host snapshot CLI's host commands.
			expect(lines.every(line => line.startsWith("snapshots host "))).toBe(true);
			let [, init, save] = lines
				.map(line => line.split(" "));
			expect(init![2]).toBe("init");
			expect(after(init!, "--expect-base")).toBe(CONTENT);
			expect(after(init!, "--expect-raw-sha256")).toBe(DIGEST);
			expect(after(init!, "--expect-compact-sha256")).toBe(DIGEST);
			expect(after(init!, "--head-must-be")).toBe("0");
			// The helper's base ID names a checkpoint's base, which only a save makes.
			expect(init).not.toContain("--helper-base-id");
			expect(save![2]).toBe("save");
			expect(after(save!, "--head-must-be")).toBe("0");
			expect(after(save!, "--helper-base-id")).toBe("pool-base");
			// Word for word, as the host snapshot CLI's host commands take them.
			let slot = "planner-e1fa26257c8853cda735ab942ab46ad0be00c4aa786d4524";
			expect(image.slot).toBe(slot);
			let { images, slotsDirectory, staging } = f.paths;
			let base = ["--expect-raw-sha256", DIGEST, "--expect-compact-sha256", DIGEST];
			expect(lines).toEqual([
				["snapshots host fetch", CONTENT, ...base, "--output", `${images}/pool-base.img`, "--json"],
				[
					"snapshots host init --base",
					CONTENT,
					"--worktree",
					`${slotsDirectory}/${slot}.root`,
					"--image",
					`${images}/${slot}.img`,
					"--expect",
					`${staging}/${slot}/record.json`,
					"--expect-generation 0 --expect-base",
					CONTENT,
					...base,
					"--head-must-be 0 --json",
				],
				[
					"snapshots host save --worktree",
					`${slotsDirectory}/${slot}.root`,
					"--image",
					`${images}/${slot}.img`,
					"--base",
					CONTENT,
					"--helper-base-id pool-base --head-must-be 0 --turn first-turn --scan-secrets-file",
					`${staging}/${slot}/scan.json`,
					"--json --json-events",
				],
			].map(words => words.join(" ")));
		} finally {
			await f.close();
		}
	},
);

test.skipIf(process.platform !== "linux")(
	"the host engine restores a saved generation only over the head and base Chopin granted, word for word",
	async () => {
		let f = await fixture();
		try {
			let signal = new AbortController().signal;
			let image = new PlannerImage(f.paths, DOCUMENT);
			expect(await image.wake({ ...grant, generation: 2, turn: "turn-2" }, signal, alias)).toEqual({
				restored: "generation",
				generation: 2,
				turn: "turn-2",
			});
			let slot = "planner-e1fa26257c8853cda735ab942ab46ad0be00c4aa786d4524";
			let { images, slotsDirectory, staging } = f.paths;
			let base = ["--expect-raw-sha256", DIGEST, "--expect-compact-sha256", DIGEST];
			let lines = (await readFile(join(image.cwd, "arguments"), "utf8")).trim().split("\n");
			expect(lines).toEqual([
				["snapshots host fetch", CONTENT, ...base, "--output", `${images}/pool-base.img`, "--json"],
				[
					"snapshots host restore --into",
					`${slotsDirectory}/${slot}.root`,
					"--generation 2 --image",
					`${images}/${slot}.img`,
					"--expect",
					`${staging}/${slot}/record.json`,
					"--expect-generation 2 --expect-base",
					CONTENT,
					...base,
					"--head-must-be 2 --json",
				],
			].map(words => words.join(" ")));
		} finally {
			await f.close();
		}
	},
);

for (
	let [report, file, reason] of [
		["changed nothing", "unchanged", "save-unchanged"],
		["names another generation", "skipped", "save-failed"],
	] as const
) {
	test.skipIf(process.platform !== "linux")(
		`a save whose report ${report} records no new generation`,
		async () => {
			let f = await fixture();
			try {
				let signal = new AbortController().signal;
				let image = new PlannerImage(f.paths, DOCUMENT);
				await image.wake(grant, signal, alias);
				await writeFile(join(image.cwd, file), "");
				let input = { session: "session", turn: "first-turn", kind: "turn" } as const;
				expect(await image.save(grant, input, () => {}, [], signal)).toEqual({
					saved: false,
					reason,
				});
				// The next save still expects the head this image was woken at.
				await rm(join(image.cwd, file));
				expect(await image.save(grant, input, () => {}, [], signal)).toMatchObject({
					saved: true,
					generation: 1,
				});
				let saves = (await readFile(join(image.cwd, "arguments"), "utf8")).trim().split("\n")
					.map(line => line.split(" ")).filter(args => args[2] === "save");
				expect(saves.map(args => after(args, "--head-must-be"))).toEqual(["0", "0"]);
			} finally {
				await f.close();
			}
		},
	);
}

test.skipIf(process.platform !== "linux")(
	"a connector restart keeps a live lease's image after a failed save",
	async () => {
		let f = await fixture();
		try {
			let signal = new AbortController().signal;
			let first = new PlannerImage(f.paths, DOCUMENT);
			expect(await first.wake(grant, signal, alias)).toEqual({ restored: "base" });
			await writeFile(join(first.cwd, "refuse"), "");
			let input = { session: "session", turn: "first-turn", kind: "turn" } as const;
			let captured = 0;
			let save = () => first.save(grant, input, () => captured++, ["launch-secret"], signal);
			expect(await save()).toEqual({ saved: false, reason: "store-unavailable" });
			expect(captured).toBe(0);
			await expect(readFile(join(first.cwd, "store.json"))).rejects.toThrow();
			let restarted = new PlannerImage(f.paths, DOCUMENT);
			expect(await restarted.wake(grant, signal, alias)).toEqual({ restored: "base" });
			expect(await readFile(join(restarted.cwd, "commands"), "utf8")).toBe("fetch\ninit\nsave\n");
			expect(f.helperRequests).not.toContain("detach");
			await restarted.detach();
			expect(f.helperRequests).toContain("detach");
		} finally {
			await f.close();
		}
	},
);

test.skipIf(process.platform !== "linux")(
	"names one folder for a held image's fast-forward, kept from its guest across restarts, and forgets it when detached",
	async () => {
		let f = await fixture();
		try {
			let signal = new AbortController().signal;
			let first = new PlannerImage(f.paths, DOCUMENT);
			await first.wake(grant, signal, alias);
			// None until a launch is to move.
			expect(first.fastForwardFolder(false)).toBeUndefined();
			let folder = first.fastForwardFolder(true)!;
			expect(folder).toMatch(/^\.chopin-fast-forward\.[A-Za-z0-9_-]{16}$/);
			let restarted = new PlannerImage(f.paths, DOCUMENT);
			await restarted.wake(grant, signal, alias);
			// The same one for every later launch, moving or not, so each removes what an earlier one left.
			expect(restarted.fastForwardFolder(false)).toBe(folder);
			expect(restarted.fastForwardFolder(true)).toBe(folder);
			// Only in the image's own private folder, never in what its guest shares.
			expect((await stat(join(restarted.cwd, "fast-forward"))).mode & 0o077).toBe(0);
			await restarted.detach();
			let next = new PlannerImage(f.paths, DOCUMENT);
			await next.wake(grant, signal, alias);
			expect(next.fastForwardFolder(false)).toBeUndefined();
			expect(next.fastForwardFolder(true)).not.toBe(folder);
		} finally {
			await f.close();
		}
	},
);

test.skipIf(process.platform !== "linux")(
	"sets a slot up again over what it set up before only after detaching it itself, finishing a detach stopped part way",
	async () => {
		let f = await fixture();
		try {
			let signal = new AbortController().signal;
			let setUp = async (image: PlannerImage) =>
				(await readFile(join(image.cwd, "arguments"), "utf8")).split("\n").filter(line =>
					/ host (init|restore) /.test(line)
				);
			// A slot never set up here: no force.
			let first = new PlannerImage(f.paths, DOCUMENT);
			await first.wake(grant, signal, alias);
			expect(await setUp(first)).toHaveLength(1);
			expect((await setUp(first))[0]).not.toContain("--force");
			// Detached and its image removed by this connector: set up again with force, then no longer.
			await first.detach();
			let again = new PlannerImage(f.paths, DOCUMENT);
			await again.wake(grant, signal, alias);
			expect((await setUp(again))[0]).toContain("--force");
			expect(existsSync(join(f.paths.staging, `${again.slot}.detached`))).toBe(false);
			// A detach stopped after its note, its image still there: the next set-up removes that very
			// image and sets the slot up with force.
			await writeFile(again.image, "given up");
			await chmod(f.paths.images, 0o500);
			try {
				await expect(again.detach()).rejects.toThrow();
			} finally {
				await chmod(f.paths.images, 0o700);
			}
			expect(await readFile(again.image, "utf8")).toBe("given up");
			let cut = new PlannerImage(f.paths, DOCUMENT);
			await cut.wake(grant, signal, alias);
			expect((await setUp(cut)).at(-1)).toContain("--force");
			expect(existsSync(cut.image)).toBe(false);
			// Another image put at its path after the detach is kept, and the slot isn't forced.
			await cut.detach();
			await writeFile(cut.image, "put there later");
			let later = new PlannerImage(f.paths, DOCUMENT);
			await later.wake(grant, signal, alias);
			expect((await setUp(later)).at(-1)).not.toContain("--force");
			expect(await readFile(later.image, "utf8")).toBe("put there later");
			// A detach that couldn't note what it gave up removes nothing, and no set-up forces.
			await rm(later.image);
			await later.detach();
			let unnoted = new PlannerImage(f.paths, DOCUMENT);
			await unnoted.wake(grant, signal, alias);
			await writeFile(unnoted.image, "kept");
			await chmod(f.paths.staging, 0o500);
			try {
				await expect(unnoted.detach()).rejects.toThrow();
			} finally {
				await chmod(f.paths.staging, 0o700);
			}
			expect(await readFile(unnoted.image, "utf8")).toBe("kept");
			let next = new PlannerImage(f.paths, DOCUMENT);
			await next.wake(grant, signal, alias);
			expect((await setUp(next)).at(-1)).not.toContain("--force");
			expect(await readFile(next.image, "utf8")).toBe("kept");
			// A note that names no image file, for a path holding a link or a folder: kept, not forced.
			for (let note of [{ document: DOCUMENT }, { document: DOCUMENT, image: null }]) {
				await rm(next.image);
				await next.detach();
				await writeFile(join(f.paths.staging, `${next.slot}.detached`), JSON.stringify(note));
				await symlink(join(f.paths.staging, "elsewhere"), next.image);
				let linked = new PlannerImage(f.paths, DOCUMENT);
				await linked.wake(grant, signal, alias);
				expect((await setUp(linked)).at(-1), JSON.stringify(note)).not.toContain("--force");
				expect((await lstat(linked.image)).isSymbolicLink(), JSON.stringify(note)).toBe(true);
				await rm(linked.image);
				await mkdir(linked.image);
				await linked.detach().catch(() => {});
				await writeFile(join(f.paths.staging, `${linked.slot}.detached`), JSON.stringify(note));
				let folder = new PlannerImage(f.paths, DOCUMENT);
				await folder.wake(grant, signal, alias);
				expect((await setUp(folder)).at(-1), JSON.stringify(note)).not.toContain("--force");
				expect((await lstat(folder.image)).isDirectory(), JSON.stringify(note)).toBe(true);
				await rm(folder.image, { recursive: true });
				await writeFile(folder.image, "kept");
			}
			// Another document's note never stands for this one's, nor removes its image.
			await rm(next.image);
			await next.detach();
			await writeFile(
				join(f.paths.staging, `${next.slot}.detached`),
				JSON.stringify({ document: "other", image: null }),
			);
			await writeFile(next.image, "its own");
			let other = new PlannerImage(f.paths, DOCUMENT);
			await other.wake(grant, signal, alias);
			expect((await setUp(other)).at(-1)).not.toContain("--force");
			expect(await readFile(other.image, "utf8")).toBe("its own");
		} finally {
			await f.close();
		}
	},
);

for (let unacknowledged of [false, true]) {
	test.skipIf(process.platform !== "linux")(
		`restores a saved point a person asked for after Chopin's newest head${
			unacknowledged ? ", past one save Chopin never accepted," : ""
		} and tells Chopin what it published`,
		async () => {
			let f = await fixture();
			try {
				if (unacknowledged) await writeFile(join(f.paths.staging, "unacknowledged"), "3");
				let signal = new AbortController().signal;
				let told: number[] = [];
				let image = new PlannerImage(f.paths, DOCUMENT);
				let published = unacknowledged ? 5 : 4;
				expect(
					await image.wake(
						{ ...grant, generation: 1, turn: "turn-1", rollback: { head: 3 } },
						signal,
						{
							...alias,
							restored: async (generation, from) => void told.push(generation, from),
						},
					),
				).toEqual({ restored: "generation", generation: published, turn: "turn-1" });
				expect(told).toEqual([published, 1]);
				let slot = "planner-e1fa26257c8853cda735ab942ab46ad0be00c4aa786d4524";
				let { images, slotsDirectory, staging } = f.paths;
				let base = ["--expect-raw-sha256", DIGEST, "--expect-compact-sha256", DIGEST];
				let rollback = (head: number) =>
					[
						"snapshots host rollback --into",
						`${slotsDirectory}/${slot}.root`,
						"--generation 1 --image",
						`${images}/${slot}.img`,
						"--expect",
						`${staging}/${slot}/record.json`,
						"--expect-generation 1 --expect-base",
						CONTENT,
						...base,
						`--head-must-be ${head} --json`,
					].join(" ");
				let lines = (await readFile(join(image.cwd, "arguments"), "utf8")).trim().split("\n");
				expect(lines).toEqual([
					[
						"snapshots host fetch",
						CONTENT,
						...base,
						"--output",
						`${images}/pool-base.img`,
						"--json",
					]
						.join(" "),
					rollback(3),
					...unacknowledged ? [rollback(4)] : [],
				]);
				// The image it holds is the saved point it restored, and Chopin's newest is what it published.
				let held = JSON.parse(await readFile(join(image.cwd, "mounted.json"), "utf8"));
				expect(held).toMatchObject({ attached: 1, generation: published, turn: "turn-1" });
			} finally {
				await f.close();
			}
		},
	);
}

test.skipIf(process.platform !== "linux")(
	"a restore Chopin didn't confirm leaves the Planner unstarted, and the next wake tells Chopin again from the held image",
	async () => {
		let f = await fixture();
		try {
			let signal = new AbortController().signal;
			let restoring = { ...grant, generation: 1, turn: "turn-1", rollback: { head: 3 } };
			let image = new PlannerImage(f.paths, DOCUMENT);
			await expect(
				image.wake(restoring, signal, {
					...alias,
					restored: async () => {
						throw new Error("Chopin didn't confirm the restored saved point.");
					},
				}),
			).rejects.toThrow("didn't confirm the restored saved point");
			// The image holds what it published, so a stop at that point loses nothing.
			expect(JSON.parse(await readFile(join(image.cwd, "mounted.json"), "utf8"))).toMatchObject({
				attached: 1,
				generation: 4,
			});
			let told: number[] = [];
			let again = new PlannerImage(f.paths, DOCUMENT);
			expect(
				await again.wake(restoring, signal, {
					...alias,
					restored: async (generation, from) => void told.push(generation, from),
				}),
			).toEqual({ restored: "generation", generation: 4, turn: "turn-1" });
			expect(told).toEqual([4, 1]);
			// The engine ran once: the second wake found the image it published.
			let lines = (await readFile(join(again.cwd, "arguments"), "utf8")).trim().split("\n");
			expect(lines.filter(line => line.startsWith("snapshots host rollback"))).toHaveLength(1);
		} finally {
			await f.close();
		}
	},
);

test.skipIf(process.platform !== "linux")(
	"an unknown held image is left attached rather than replacing its files",
	async () => {
		let f = await fixture();
		try {
			let signal = new AbortController().signal;
			let first = new PlannerImage(f.paths, DOCUMENT);
			await first.wake(grant, signal, alias);
			let restarted = new PlannerImage(f.paths, DOCUMENT);
			await expect(restarted.wake({ ...grant, generation: 2 }, signal, alias)).rejects.toThrow(
				"image stays attached",
			);
			expect(await readFile(join(restarted.cwd, "commands"), "utf8")).toBe("fetch\ninit\n");
			expect(f.helperRequests).not.toContain("detach");
		} finally {
			await f.close();
		}
	},
);

test.skipIf(process.platform !== "linux")(
	"a save scans for every credential it holds, and an empty one is none",
	async () => {
		let f = await fixture();
		try {
			let signal = new AbortController().signal;
			let image = new PlannerImage(f.paths, DOCUMENT);
			await image.wake(grant, signal, alias);
			let input = { session: "session", turn: "first-turn", kind: "turn" } as const;
			await image.save(grant, input, () => {}, ["", "launch-token-1"], signal);
			let { values } = JSON.parse(await readFile(join(image.cwd, "scanned.json"), "utf8")) as {
				values: string[];
			};
			expect(values.toSorted()).toEqual(
				["base-storage-secret", "document-storage-secret", "launch-token-1"].toSorted(),
			);
		} finally {
			await f.close();
		}
	},
);

test.skipIf(process.platform !== "linux")(
	"a save refuses, before the engine runs, a credential too short for the engine to scan for",
	async () => {
		let f = await fixture();
		try {
			let signal = new AbortController().signal;
			let image = new PlannerImage(f.paths, DOCUMENT);
			await image.wake(grant, signal, alias);
			let input = { session: "session", turn: "first-turn", kind: "turn" } as const;
			expect(await image.save(grant, input, () => {}, ["1234567", "launch-token-1"], signal))
				.toEqual({ saved: false, reason: "save-failed" });
			expect(await readFile(join(image.cwd, "commands"), "utf8")).toBe("fetch\ninit\n");
		} finally {
			await f.close();
		}
	},
);

test.skipIf(process.platform !== "linux")(
	"a refused wake names the engine's code, never its words",
	async () => {
		let f = await fixture();
		try {
			await writeFile(join(f.paths.staging, "refuse-init"), "");
			let image = new PlannerImage(f.paths, DOCUMENT);
			let refused = await image.wake(grant, new AbortController().signal, alias).catch((
				error: Error,
			) => error.message);
			expect(refused).toContain("(not-mounted)");
			expect(refused).not.toContain("/srv/private");
		} finally {
			await f.close();
		}
	},
);
