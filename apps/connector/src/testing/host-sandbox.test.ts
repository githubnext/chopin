import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let helper = join(import.meta.dir, "host-sandbox.ts");

/** The stand-in work folders in `folder`. */
let workFolders = (folder: string) =>
	readdirSync(folder).filter(name => name.startsWith("chopin-work-"));

test("a run leaves none of the stand-ins' work folders behind, when a test fails too", () => {
	let temporary = mkdtempSync(join(tmpdir(), "chopin-host-sandbox-test-"));
	try {
		for (let [ending, exitCode] of [["", 0], ['throw new Error("a failed test");', 1]] as const) {
			// The shared stand-in, made on import, and two more: three folders while the run lasts.
			let script = [
				`import { hostSandbox } from ${JSON.stringify(helper)};`,
				`import { readdirSync } from "node:fs";`,
				"hostSandbox();",
				"hostSandbox();",
				`console.log(readdirSync(${
					JSON.stringify(temporary)
				}).filter(name => name.startsWith("chopin-work-")).length);`,
				ending,
			].join("\n");
			let run = Bun.spawnSync([process.execPath, "-e", script], {
				env: { ...process.env, TMPDIR: temporary },
			});
			expect(run.stdout.toString().trim(), run.stderr.toString()).toBe("3");
			expect(run.exitCode).toBe(exitCode);
			expect(workFolders(temporary)).toEqual([]);
		}
	} finally {
		rmSync(temporary, { recursive: true, force: true });
	}
});
