import { expect, test } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_CREDENTIAL_BYTES, mirrorCredentials, readCredentials } from "./guest-credentials";
import { SandboxRefused } from "./sandbox";

/** A private token folder holding `files`. */
function tokenFolder(files: Record<string, string> = {}) {
	let root = mkdtempSync(join(tmpdir(), "chopin-guest-credentials-"));
	let folder = join(root, "launch.tokens");
	mkdirSync(folder, { mode: 0o700 });
	for (let [name, text] of Object.entries(files)) {
		writeFileSync(join(folder, name), text, { mode: 0o600 });
	}
	return { root, folder };
}

test("a launch's credentials are read from its own token folder, each a regular file, by name", () => {
	let { root, folder } = tokenFolder({ planner: "p-token", mcp: "m-token" });
	// One the connector is still writing isn't read yet.
	writeFileSync(join(folder, "planner.4242.tmp"), "half");
	try {
		expect(
			Object.fromEntries(
				[...readCredentials(folder)].map(([name, data]) => [name, data.toString()]),
			),
		)
			.toEqual({ planner: "p-token", mcp: "m-token" });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test.skipIf(process.platform === "win32")(
	"a link, a folder, a file too large, a bad name, or a token folder others can reach refuses the launch",
	() => {
		let cases: Array<[string, (folder: string, root: string) => void, string]> = [
			["a link", (folder, root) => {
				writeFileSync(join(root, "elsewhere"), "secret");
				symlinkSync(join(root, "elsewhere"), join(folder, "planner"));
			}, "isn't a file of its own"],
			["a folder", folder => mkdirSync(join(folder, "nested")), "isn't a regular file"],
			[
				"too large",
				folder => writeFileSync(join(folder, "big"), Buffer.alloc(MAX_CREDENTIAL_BYTES + 1)),
				"is larger than",
			],
			[
				"a bad name",
				folder => writeFileSync(join(folder, ".hidden"), "x"),
				"isn't named as a credential file is",
			],
			[
				"others can read the folder",
				folder => chmodSync(folder, 0o755),
				"isn't a private folder of the connector's own",
			],
		];
		for (let [what, make, words] of cases) {
			let { root, folder } = tokenFolder({ mcp: "m" });
			try {
				make(folder, root);
				let error = (() => {
					try {
						readCredentials(folder);
					} catch (error) {
						return error;
					}
				})();
				expect(error, what).toBeInstanceOf(SandboxRefused);
				expect((error as Error).message, what).toContain(words);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		}
	},
);

/** A launcher that records what it was asked, in order, and fails as `fails` says. */
function launcher(fails?: (op: string, name: string) => boolean) {
	let asked: string[] = [];
	return {
		asked,
		put: async (launch: string, name: string, data: Uint8Array) => {
			asked.push(`put ${launch} ${name} ${Buffer.from(data).toString()}`);
			if (fails?.("put", name)) throw new Error("The launcher refused put.");
		},
		remove: async (launch: string, name: string) => {
			asked.push(`remove ${launch} ${name}`);
			if (fails?.("remove", name)) throw new Error("The launcher refused remove.");
			return true;
		},
	};
}

/** Changes the mirror hears of only when told: `change()` is the folder's, `tick()` the repeat's. */
function heard() {
	let changed: (() => void) | undefined;
	let repeat: (() => void) | undefined;
	let closed = false;
	return {
		watchFolder: (_folder: string, run: () => void) => {
			changed = run;
			return { close: () => closed = true };
		},
		repeat: (run: () => void) => {
			repeat = run;
			return () => {
				repeat = undefined;
			};
		},
		change: () => changed?.(),
		tick: () => repeat?.(),
		closed: () => closed,
	};
}

/** Waits until `done` holds, a few seconds at most. */
async function until(done: () => boolean) {
	for (let tries = 0; !done(); tries++) {
		if (tries > 2000) throw new Error("It didn't happen.");
		await Bun.sleep(2);
	}
}

test("a launch starts with its credentials in its guest, and each renewal and revoke reaches the guest, in order", async () => {
	let { root, folder } = tokenFolder({ planner: "p1", mcp: "m1" });
	let guest = launcher();
	let ears = heard();
	let failed: Error[] = [];
	try {
		let mirror = await mirrorCredentials({
			folder,
			launch: "launch-1",
			launcher: guest,
			failed: error => failed.push(error),
			...ears,
		});
		expect(guest.asked.sort()).toEqual(["put launch-1 mcp m1", "put launch-1 planner p1"]);
		guest.asked.length = 0;
		// A renewal, as github-token writes one, and a revoke.
		writeFileSync(join(folder, "planner"), "p2");
		unlinkSync(join(folder, "mcp"));
		ears.change();
		await until(() => guest.asked.length === 2);
		expect(guest.asked).toEqual(["put launch-1 planner p2", "remove launch-1 mcp"]);
		// Nothing changed: nothing is sent again, even on the repeat.
		ears.tick();
		await Bun.sleep(5);
		expect(guest.asked).toHaveLength(2);
		await mirror.stop();
		expect(ears.closed()).toBe(true);
		expect(failed).toEqual([]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a copy that fails, or a token folder that turns into something it can't read, ends the launch once", async () => {
	let { root, folder } = tokenFolder({ planner: "p1" });
	let guest = launcher((op, name) => op === "put" && name === "planner" && guest.asked.length > 1);
	let ears = heard();
	let failed: Error[] = [];
	try {
		await mirrorCredentials({
			folder,
			launch: "launch-1",
			launcher: guest,
			failed: error => failed.push(error),
			...ears,
		});
		writeFileSync(join(folder, "planner"), "p2");
		ears.change();
		await until(() => failed.length === 1);
		expect(failed[0]!.message).toBe("The launcher refused put.");
		// Ended: it hears nothing more.
		expect(ears.closed()).toBe(true);
		ears.tick();
		await Bun.sleep(5);
		expect(failed).toHaveLength(1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
	// A token folder that can't be read at the start: the launch doesn't start.
	let unreadable = tokenFolder({ planner: "p1" });
	chmodSync(unreadable.folder, 0o755);
	try {
		await expect(mirrorCredentials({
			folder: unreadable.folder,
			launch: "launch-2",
			launcher: launcher(),
			failed: () => {},
			...heard(),
		})).rejects.toBeInstanceOf(SandboxRefused);
	} finally {
		rmSync(unreadable.root, { recursive: true, force: true });
	}
});
