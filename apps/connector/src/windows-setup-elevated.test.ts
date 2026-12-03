import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	BOOTSTRAP,
	elevatedParameters,
	type ElevatedRequest,
	elevatedSteps,
	SETUP_SCRIPT,
	setupScriptHash,
} from "./windows-setup-elevated";

/** What Windows' PowerShell is handed, decoded: the bootstrap's text. */
function decoded(parameters: string) {
	let match = /^-NoProfile -NonInteractive -EncodedCommand ([A-Za-z0-9+/=]+)$/.exec(parameters);
	expect(match).not.toBeNull();
	return Buffer.from(match![1]!, "base64").toString("utf16le");
}

function request(more: Partial<ElevatedRequest> = {}): ElevatedRequest {
	return {
		nonce: "0123456789abcdef0123456789abcdef",
		action: "setup",
		steps: elevatedSteps({ action: "setup" }),
		system32: "C:\\Windows\\system32",
		owner: "S-1-5-21-1-2-3-1001",
		script: "C:\\Users\\ada\\AppData\\Local\\Temp\\chopin-setup-x\\setup.ps1",
		from: "C:\\Users\\ada\\AppData\\Local\\Temp\\chopin-setup-x",
		programs: [{ name: "chopin-session-helper.exe", sha256: "a".repeat(64) }],
		...more,
	};
}

/** Values any of which could reach the elevated step from the person, their files or their environment. */
const HOSTILE = [
	"O'Brien",
	"it's ''quoted'' and \"double\"",
	"C:\\Users\\Jane Doe\\AppData\\Local\\Temp",
	"$(Remove-Item C:\\ -Recurse)",
	"`$env:PATH`; & calc.exe",
	"'; Start-Process calc; '",
	"--block-ntlm",
	"-EncodedCommand ZQBjAGgAbwA=",
	"line\r\nbreak",
	"tab\there",
	"üñíçødé ∑ 漢字 🙂",
	"\u202Eright-to-left",
	"nul\u0000byte",
	"x".repeat(4000),
];

test("every value reaches Windows' PowerShell as data in one base64 literal, and comes back exactly", () => {
	for (let value of HOSTILE) {
		for (let field of ["owner", "server", "from", "script"] as const) {
			let asked = request({ [field]: value, action: "smb-exception", change: "add" });
			let text = decoded(elevatedParameters(asked));
			let literal = /FromBase64String\('([^']*)'\)/.exec(text)?.[1];
			// The literal can't hold a quote, so nothing in it ends it.
			expect(literal).toMatch(/^[A-Za-z0-9+/=]+$/);
			// What the bootstrap is, but for that literal and the setup script's SHA-256, is a constant.
			expect(text.replace(literal!, "@REQUEST@").replace(setupScriptHash(), "@HASH@")).toBe(
				BOOTSTRAP,
			);
			expect(JSON.parse(Buffer.from(literal!, "base64").toString("utf8"))).toEqual(asked);
		}
	}
});

test("the bootstrap runs the setup script only once its SHA-256 is the one chopin carries", () => {
	let text = decoded(elevatedParameters(request()));
	let hash = createHash("sha256").update(Buffer.from(SETUP_SCRIPT, "utf8")).digest("hex");
	expect(text).toContain(`-cne '${hash}') { exit 4 }`);
	expect(text.indexOf(hash)).toBeLessThan(text.indexOf("[ScriptBlock]::Create"));
	// It reads the script once and runs the bytes it hashed.
	expect(text.match(/ReadAllBytes/g)).toHaveLength(1);
	expect(text).toContain(". ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString($bytes)))");
});

test("the longest request still fits Windows' command line, and one that wouldn't is refused", () => {
	let longest = request({
		from: `C:\\${"d".repeat(255)}`,
		script: `C:\\${"d".repeat(255)}\\setup.ps1`,
		server: "s".repeat(253),
		owner: "S-1-5-21-4294967295-4294967295-4294967295-4294967295",
		blockNtlm: true,
		programs: [
			{ name: "chopin-session-helper.exe", sha256: "a".repeat(64) },
			{ name: "chopin-checkout-projection.exe", sha256: "b".repeat(64) },
		],
	});
	expect(elevatedParameters(longest).length).toBeLessThan(32_767 - 300);
	expect(() => elevatedParameters(request({ from: "x".repeat(30_000) }))).toThrow("too long");
});

test("each action names its steps in order, so a failure can say what is left", () => {
	expect(elevatedSteps({ action: "setup", blockNtlm: true })).toEqual([
		"check",
		"lock",
		"folder",
		"stage",
		"programs",
		"helper",
		"projfs",
		"ntlm",
	]);
	expect(elevatedSteps({ action: "allow-ntlm" })).toEqual(["check", "lock", "folder", "ntlm"]);
	expect(elevatedSteps({ action: "uninstall" })).toEqual([
		"check",
		"lock",
		"folder",
		"stage",
		"helper",
		"programs",
	]);
});

test("the setup script never runs what a value says: no Invoke-Expression, no command strings", () => {
	let code = SETUP_SCRIPT.split("\n").filter(line => !line.trim().startsWith("#")).join("\n");
	expect(code).not.toMatch(/Invoke-Expression|\biex\b|-Command|ScriptBlock|Add-Type|cmd\.exe|%/i);
	// Programs it runs are System32's, by their full paths, or ones it checked in Program Files\Chopin.
	let runs = [...SETUP_SCRIPT.matchAll(/Native (\S+)/g)].map(match => match[1]);
	expect(runs.length).toBeGreaterThan(0);
	for (let program of runs) {
		expect(program).toMatch(
			/^(\$(fsutil|icacls|takeown|helper|exe)|\(\[IO\.Path\]::Combine\(\$stage,)$/,
		);
	}
	for (let program of ["fsutil", "icacls", "takeown"]) {
		expect(SETUP_SCRIPT).toContain(`$${program} = [IO.Path]::Combine($sys, '${program}.exe')`);
	}
});
