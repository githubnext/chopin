import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { EMBEDDED_BRIDGE } from "../src/bridge";
import { bridgeBundle, windowsProgramHashes, windowsPrograms } from "./build-binaries";

test("each binary carries the MCP bridge its launches run, bundled for Node with nothing of Bun", async () => {
	let scratch = await mkdtemp(join(tmpdir(), "chopin-bridge-bundle-"));
	try {
		let path = await bridgeBundle(scratch);
		// No extension, so the compiled binary embeds it as a file and doesn't run it.
		expect(basename(path)).toBe(EMBEDDED_BRIDGE);
		let bundle = await readFile(path, "utf8");
		expect(bundle).not.toContain("Bun.");
		expect(bundle).toContain("CHOPIN_BRIDGE_ORIGIN");
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
});

test("a Windows binary carries the session helper and the checkout projection, with their SHA-256; no other does", async () => {
	let folder = await mkdtemp(join(tmpdir(), "chopin-windows-programs-"));
	let was = process.env.CHOPIN_WINDOWS_PROGRAMS;
	try {
		await writeFile(join(folder, "chopin-session-helper.exe"), "abc");
		await writeFile(join(folder, "chopin-checkout-projection.exe"), "");
		process.env.CHOPIN_WINDOWS_PROGRAMS = folder;
		expect(windowsPrograms("bun-linux-x64")).toEqual([]);
		expect(windowsPrograms("bun-darwin-arm64")).toEqual([]);
		let programs = windowsPrograms("bun-windows-x64");
		expect(programs).toEqual([
			join(folder, "chopin-session-helper.exe"),
			join(folder, "chopin-checkout-projection.exe"),
		]);
		expect(windowsProgramHashes(programs)).toEqual({
			"chopin-session-helper.exe":
				"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
			"chopin-checkout-projection.exe":
				"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
		});
		delete process.env.CHOPIN_WINDOWS_PROGRAMS;
		expect(() => windowsPrograms("bun-windows-x64")).toThrow("CHOPIN_WINDOWS_PROGRAMS");
	} finally {
		if (was === undefined) delete process.env.CHOPIN_WINDOWS_PROGRAMS;
		else process.env.CHOPIN_WINDOWS_PROGRAMS = was;
		await rm(folder, { recursive: true, force: true });
	}
});
