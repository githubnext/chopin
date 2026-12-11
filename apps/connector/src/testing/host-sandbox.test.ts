import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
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
				env: { ...process.env, TMPDIR: temporary, TEMP: temporary, TMP: temporary },
			});
			expect(run.stdout.toString().trim(), run.stderr.toString()).toBe("3");
			expect(run.exitCode).toBe(exitCode);
			expect(workFolders(temporary)).toEqual([]);
		}
	} finally {
		rmSync(temporary, { recursive: true, force: true });
	}
});

test("an exit a test emits itself leaves the stand-ins' work folders to the tests still using them", () => {
	let temporary = mkdtempSync(join(tmpdir(), "chopin-host-sandbox-test-"));
	try {
		// As exit.test.ts does through endWhole: the process emits `exit` and goes on running its tests.
		let script = [
			`import { hostSandbox } from ${JSON.stringify(helper)};`,
			`import { readdirSync } from "node:fs";`,
			"hostSandbox();",
			'process.emit("exit", 3010);',
			"hostSandbox();",
			`console.log(readdirSync(${
				JSON.stringify(temporary)
			}).filter(name => name.startsWith("chopin-work-")).length);`,
		].join("\n");
		let run = Bun.spawnSync([process.execPath, "-e", script], {
			env: { ...process.env, TMPDIR: temporary, TEMP: temporary, TMP: temporary },
		});
		expect(run.stdout.toString().trim(), run.stderr.toString()).toBe("3");
		expect(run.exitCode).toBe(0);
		expect(workFolders(temporary)).toEqual([]);
	} finally {
		rmSync(temporary, { recursive: true, force: true });
	}
});

// A folder a user can't empty fails to be removed whatever the cleanup does; root can empty it, so the case can't fail there.
test.skipIf(process.getuid?.() === 0)(
	"a work folder that can't be removed is reported, and the folders after it are still removed",
	() => {
		let temporary = mkdtempSync(join(tmpdir(), "chopin-host-sandbox-test-"));
		let locked = "";
		try {
			// The shared stand-in's folder, made on import, then one holding a folder its user can't empty, then one more.
			let script = [
				`import { hostSandbox } from ${JSON.stringify(helper)};`,
				`import { chmodSync, mkdirSync, writeFileSync } from "node:fs";`,
				"let stuck = hostSandbox().work;",
				"mkdirSync(`${stuck}/locked`);",
				'writeFileSync(`${stuck}/locked/file`, "");',
				"chmodSync(`${stuck}/locked`, 0o555);",
				"let free = hostSandbox().work;",
				"console.log(JSON.stringify({ stuck, free }));",
			].join("\n");
			let run = Bun.spawnSync([process.execPath, "-e", script], {
				env: { ...process.env, TMPDIR: temporary, TEMP: temporary, TMP: temporary },
			});
			let { stuck, free } = JSON.parse(run.stdout.toString()) as { stuck: string; free: string };
			locked = join(stuck, "locked");
			expect(run.exitCode).toBe(0);
			expect(run.stderr.toString()).toContain(`couldn't remove the stand-in work folder ${stuck}`);
			expect(workFolders(temporary)).toEqual([stuck.slice(temporary.length + 1)]);
			expect(free.startsWith(temporary)).toBe(true);
		} finally {
			if (locked) chmodSync(locked, 0o755);
			rmSync(temporary, { recursive: true, force: true });
		}
	},
);
