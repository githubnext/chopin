import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { BUILDER_SETUP, setupOutcome } from "./builder-blueprint";

let node = promisify(execFile);
let entry = resolve(import.meta.dir, "../../server/node_modules/@bastani/atomic/dist/index.js");

test.skipIf(process.platform !== "linux")(
	"base setup runs repository commands as written and reports the failing step",
	async () => {
		let root = await mkdtemp(join(tmpdir(), "chopin-blueprint-"));
		try {
			let home = join(root, "home");
			await mkdir(home);
			await mkdir(join(root, ".atomic"));
			await writeFile(
				join(root, ".atomic", "blueprint.yaml"),
				[
					"initialize:",
					'  - run: test -z "${GITHUB_TOKEN:-}" && printf ready > prepared.txt',
					"  - run: exit 7",
					"maintenance: touch maintenance-ran",
				].join("\n"),
			);
			let result = await node("node", [
				"--input-type=module",
				"--eval",
				BUILDER_SETUP,
				entry,
				"test/example",
			], {
				cwd: root,
				env: { HOME: home, PATH: process.env.PATH },
				timeout: 10_000,
			});
			expect(setupOutcome(result.stdout)).toEqual({ ok: false, step: 2, exitCode: 7 });
			expect(await readFile(join(root, "prepared.txt"), "utf8")).toBe("ready");
			await expect(readFile(join(root, "maintenance-ran"))).rejects.toThrow();
		} finally {
			await rm(root, { force: true, recursive: true });
		}
	},
);

test.skipIf(process.platform !== "linux")(
	"a setup whose blueprint isn't valid, as one with a step that has no run, is unusable: the base falls back to the clean checkout",
	async () => {
		let root = await mkdtemp(join(tmpdir(), "chopin-blueprint-"));
		try {
			let home = join(root, "home");
			await mkdir(home);
			await mkdir(join(root, ".atomic"));
			// A maintenance step with a name and no run, as a real repository had.
			await writeFile(
				join(root, ".atomic", "blueprint.yaml"),
				[
					"initialize:",
					"  - run: printf ready > prepared.txt",
					"maintenance:",
					"  - name: Fetch verified library dependencies incrementally",
				].join("\n"),
			);
			let result = await node("node", [
				"--input-type=module",
				"--eval",
				BUILDER_SETUP,
				entry,
				"test/example",
			], {
				cwd: root,
				env: { HOME: home, PATH: process.env.PATH },
				timeout: 10_000,
			});
			expect(setupOutcome(result.stdout)).toEqual({ ok: false, unusable: "invalid" });
		} finally {
			await rm(root, { force: true, recursive: true });
		}
	},
);

test.skipIf(process.platform !== "linux")(
	"a setup that fails at a step past the hundredth still leaves the clean checkout, as one that failed another way",
	async () => {
		let root = await mkdtemp(join(tmpdir(), "chopin-blueprint-"));
		try {
			let home = join(root, "home");
			await mkdir(home);
			await mkdir(join(root, ".atomic"));
			await writeFile(
				join(root, ".atomic", "blueprint.yaml"),
				["initialize:", ...Array(100).fill('  - run: "true"'), "  - run: exit 7"].join("\n"),
			);
			let result = await node("node", [
				"--input-type=module",
				"--eval",
				BUILDER_SETUP,
				entry,
				"test/example",
			], {
				cwd: root,
				env: { HOME: home, PATH: process.env.PATH },
				timeout: 30_000,
			});
			expect(setupOutcome(result.stdout)).toEqual({ ok: false, unusable: "failed" });
		} finally {
			await rm(root, { force: true, recursive: true });
		}
	},
	40_000,
);

test("a setup's answer names why it couldn't be used only in Chopin's own words", () => {
	for (let unusable of ["invalid", "unsupported", "failed"] as const) {
		expect(setupOutcome(JSON.stringify({ ok: false, unusable }))).toEqual({ ok: false, unusable });
	}
	for (let unusable of ["rm -rf /", "", 1, true]) {
		expect(() => setupOutcome(JSON.stringify({ ok: false, unusable }))).toThrow(
			"The repository setup didn't return a usable result.",
		);
	}
});
