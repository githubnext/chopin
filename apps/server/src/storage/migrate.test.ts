import { expect, test } from "bun:test";
import { join } from "node:path";

test("migrations read only the storage settings, so they run before an AI model is configured", async () => {
	// Nothing listens on port 1: the run gets as far as the database, which is all it needs.
	let run = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "migrate.ts")], {
		env: { PATH: process.env.PATH ?? "", DATABASE_URL: "postgresql://chopin@127.0.0.1:1/chopin" },
		stdout: "pipe",
		stderr: "pipe",
	});
	let [code, stderr] = await Promise.all([run.exited, new Response(run.stderr).text()]);
	expect(code).toBe(1);
	expect(stderr).toStartWith("chopin: storage migration failed - ");
	expect(stderr).not.toContain("decisions model");
});

test("migrations without a database say which setting to set, in one line", async () => {
	let run = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "migrate.ts")], {
		env: { PATH: process.env.PATH ?? "" },
		stdout: "pipe",
		stderr: "pipe",
	});
	let [code, stderr] = await Promise.all([run.exited, new Response(run.stderr).text()]);
	expect([code, stderr]).toEqual([
		1,
		"chopin: storage migration failed - DATABASE_URL is required when STORAGE_DRIVER=postgres\n",
	]);
});
