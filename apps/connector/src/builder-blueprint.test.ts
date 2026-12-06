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
