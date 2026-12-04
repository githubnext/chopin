import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unsupportedWords } from "./launch-spec";
import { machineReport, MachineUnsupported, requireSupport } from "./sandbox";
import { ensureMxc, installedWxcExec, installMxc, mxcDirectory } from "./windows-mxc";

let folders: string[] = [];
afterEach(() => {
	for (let folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** Every process this test asks of started at once, as this chopin. */
async function probe() {
	return { id: "this chopin", at: 0 };
}

function windows(arch: string) {
	return { platform: "win32" as const, arch, exists: () => false, readWrite: () => false };
}

test("a Windows machine runs each agent in a Windows session of its own, and never says microVM", () => {
	for (let arch of ["x64", "arm64"]) {
		expect(machineReport(windows(arch))).toEqual({ engine: "windows" });
		expect(requireSupport(windows(arch))).toEqual({ engine: "windows" });
	}
	let report = machineReport(windows("ia32"));
	expect(report).toEqual({ engine: "none", reason: "This machine is ia32." });
	let refused = (() => {
		try {
			requireSupport(windows("ia32"));
		} catch (error) {
			return error;
		}
	})();
	expect(refused).toBeInstanceOf(MachineUnsupported);
	let words = unsupportedWords((refused as MachineUnsupported).support).join("\n");
	expect(words).toContain("a Windows session of its own");
	expect(words).not.toMatch(/microVM|Linux|NVX/);
});

test("an MXC package that isn't the pinned one installs nothing", async () => {
	let base = mkdtempSync(join(tmpdir(), "chopin-mxc-"));
	folders.push(base);
	let unpacked = false;
	await expect(
		installMxc(
			base,
			"x64",
			async (_url, path) => writeFileSync(path, "not the package"),
			async () => {
				unpacked = true;
			},
		),
	).rejects.toThrow("isn't the one this chopin pins");
	expect(unpacked).toBe(false);
	expect(existsSync(mxcDirectory(base))).toBe(false);
	expect(installedWxcExec(base, "x64")).toBeUndefined();
});

test("chopins starting at once install MXC one at a time, each looking again once it's its turn", async () => {
	let base = mkdtempSync(join(tmpdir(), "chopin-mxc-"));
	folders.push(base);
	let fetching = 0;
	let most = 0;
	let fetches = 0;
	let slowFetch = async (_url: string, path: string) => {
		fetches++;
		most = Math.max(most, ++fetching);
		await new Promise(resolve => setTimeout(resolve, 50));
		writeFileSync(path, "not the package");
		fetching--;
	};
	let both = await Promise.allSettled([
		ensureMxc(base, "x64", slowFetch, async () => {}, { probe }),
		ensureMxc(base, "x64", slowFetch, async () => {}, { probe }),
	]);
	expect(both.map(result => result.status)).toEqual(["rejected", "rejected"]);
	expect(fetches).toBe(2);
	expect(most).toBe(1);
});
