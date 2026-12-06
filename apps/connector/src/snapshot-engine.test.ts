import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runHostSnapshots } from "./snapshot-engine";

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
