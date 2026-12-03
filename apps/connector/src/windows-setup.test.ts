import { expect, test } from "bun:test";
import { windowsSetupWords } from "./windows-setup";

test("status says what the Windows setup did, and what to run where it didn't", () => {
	expect(windowsSetupWords({
		helper: { running: true, version: "0.1.0" },
		projectedFileSystem: true,
		smbNtlm: { state: "blocked", exceptions: ["nas.example.com", "10.0.0.5"] },
	})).toEqual([
		"Session helper: running (0.1.0)",
		"Projected File System: on",
		"NTLM sign-ins to file shares: refused, except to nas.example.com, 10.0.0.5",
	]);
	let missing = windowsSetupWords({
		helper: { running: false, detail: "Chopin's session helper isn't running." },
		projectedFileSystem: false,
		smbNtlm: { state: "unsupported" },
	});
	expect(missing[0]).toBe(
		"Session helper: Chopin's session helper isn't running. Run `chopin windows setup`.",
	);
	expect(missing[1]).toContain("off, so a Planner can't read your checkout");
	// What the helper said already names the command once.
	expect(
		windowsSetupWords({
			helper: {
				running: false,
				detail:
					"Chopin's session helper isn't running. Run `chopin windows setup` as an administrator.",
			},
			projectedFileSystem: true,
			smbNtlm: { state: "unsupported" },
		})[0],
	).toBe(
		"Session helper: Chopin's session helper isn't running. Run `chopin windows setup` as an administrator.",
	);
	// Where Windows can't refuse them, status says the gap stays.
	expect(missing[2]).toContain("needs Windows 11 24H2 or later");
	expect(missing[2]).toContain("a launch could write files to a share somewhere");
	expect(
		windowsSetupWords({
			helper: { running: true, version: "0.1.0" },
			projectedFileSystem: true,
			smbNtlm: { state: "allowed", exceptions: [] },
		})[2],
	).toContain("chopin windows setup --block-ntlm");
});
