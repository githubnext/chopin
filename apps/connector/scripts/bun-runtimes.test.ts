import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { BUN_RUNTIMES, bunRuntime } from "./bun-runtimes";

const WORKFLOW = join(import.meta.dir, "..", "..", "..", ".github", "workflows", "release-cli.yml");

test("each pinned runtime is the Bun the release workflow compiles with", async () => {
	let pinned = (await readFile(WORKFLOW, "utf8")).match(/^  BUN_VERSION: (\S+)$/m)?.[1];
	expect(pinned).toBeDefined();
	for (let [target, pin] of Object.entries(BUN_RUNTIMES)) {
		expect(pin.version as string, target).toBe(pinned!);
		expect(pin.url).toContain(`/bun-v${pinned}/`);
		expect(pin.sha256).toMatch(/^[0-9a-f]{64}$/);
	}
});

test("a target with no pinned runtime is compiled as Bun's own platform builds it", async () => {
	expect(await bunRuntime("bun-linux-x64", "/nonexistent")).toBeUndefined();
});
