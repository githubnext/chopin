import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CodingAgent } from "@chopin/protocol/agents";
import {
	ATOMIC_LOCK,
	guestToolsAsset,
	guestToolsManifest,
	launcherBundle,
	pinnedAtomic,
	plainModes,
} from "./build-guest-tools";

test("the guest tools asset is named for its OS and architecture, and carries the Atomic chopin's agents pin", () => {
	expect(guestToolsAsset("linux", "x64")).toBe("chopin-guest-tools-linux-x64.tar.gz");
	// The version the atomic agent's own image installs, never a range or another package's.
	expect(pinnedAtomic()).toMatch(/^\d+\.\d+\.\d+$/);
	let agents = [{
		id: "atomic",
		image: ["@bastani/atomic-acp@0.0.30", "atomic@1.2.3"],
	}] as unknown as CodingAgent[];
	expect(pinnedAtomic(agents)).toBe("1.2.3");
	for (
		let image of [["atomic@latest"], ["atomic@^1.2.3"], ["@bastani/atomic-acp@0.0.30"], []]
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
});

test("the manifest lists every file with its size, mode and SHA-256, and links only within the tools", async () => {
	let root = await mkdtemp(join(tmpdir(), "guest-tools-"));
	try {
		await mkdir(join(root, "node", "bin"), { recursive: true });
		await mkdir(join(root, "guest"));
		await writeFile(join(root, "node", "bin", "node"), "binary", { mode: 0o775 });
		await writeFile(join(root, "guest", "launcher.mjs"), "launcher", { mode: 0o664 });
		await symlink("node", join(root, "node", "bin", "nodejs"));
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
			{
				path: "node/bin/node",
				bytes: 6,
				mode: "755",
				// sha256("binary")
				sha256: "9a3a45d01531a20e89ac6ae10b0b0beb0492acd7216a368aa062d1a5fecaf9cd",
			},
			{ path: "node/bin/nodejs", link: "node" },
		]);
		// A link out of the tools, relative or absolute, isn't one the disk may hold.
		for (let [name, target] of [["up", "../../.."], ["absolute", "/etc/passwd"]]) {
			let path = join(root, "guest", name);
			await symlink(target, path);
			await expect(guestToolsManifest(root), name).rejects.toThrow("outside the guest's tools");
			await rm(path);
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
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
	60_000,
);
