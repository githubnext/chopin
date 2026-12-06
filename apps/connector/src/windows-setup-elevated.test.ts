import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	BOOTSTRAP,
	elevatedParameters,
	type ElevatedRequest,
	SETUP_SCRIPT,
	SETUP_STEPS,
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
		steps: [...SETUP_STEPS],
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
		for (let field of ["owner", "from", "script"] as const) {
			let asked = request({ [field]: value });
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
		owner: "S-1-5-21-4294967295-4294967295-4294967295-4294967295",
		programs: [
			{ name: "chopin-session-helper.exe", sha256: "a".repeat(64) },
			{ name: "chopin-checkout-projection.exe", sha256: "b".repeat(64) },
		],
	});
	expect(elevatedParameters(longest).length).toBeLessThan(32_767 - 300);
	expect(() => elevatedParameters(request({ from: "x".repeat(30_000) }))).toThrow("too long");
});

test("setup names its steps in order, so a failure can say what is left, and always refuses NTLM sign-ins to file shares", () => {
	expect(SETUP_STEPS).toEqual([
		"check",
		"lock",
		"folder",
		"locks",
		"stage",
		"programs",
		"helper",
		"hns",
		"network",
		"projfs",
		"ntlm",
	]);
	// It blocks NTLM sign-ins unasked, and has nothing that would put them back.
	expect(SETUP_SCRIPT).toContain("\tBlock\n}\nfunction Block {");
	expect(SETUP_SCRIPT).toContain("SmbShare\\Set-SmbClientConfiguration -BlockNTLM $true -Force");
	expect(SETUP_SCRIPT).not.toMatch(
		/-BlockNTLM \$false|Reset-SmbClientConfiguration|BlockNTLMServerExceptionList/,
	);
	expect(SETUP_SCRIPT).not.toMatch(/function (Restore|Exception|Uninstall)\b/);
});

test("setup makes agent-desktop's lock folder the administrators' before it installs the helper, and gives the person chopin runs as theirs", () => {
	// Every account may read it and none but SYSTEM and the Administrators may add to it, so no launch
	// account makes its own lock there: the session helper makes each one's as its launch starts.
	expect(SETUP_SCRIPT).toContain("Seal $locks '(A;;0x1200a9;;;BU)'");
	expect(SETUP_SCRIPT).toContain(
		'Secure $h "O:$($owner)G:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;$owner)"',
	);
	// A folder of the person's already there is kept only as agent-desktop keeps one, and is never repaired: changing
	// its access would reach into what the person keeps in it.
	expect(SETUP_SCRIPT).toContain(
		"isn't the folder of the person chopin runs as, as agent-desktop keeps one: it is a link, a file, someone else's, or its access lets others in.",
	);
	expect(SETUP_SCRIPT).toContain("$acl.AreAccessRulesProtected");
	// The parent is sealed only with no link in it, and the person's folder gets its access only when new and empty:
	// no access change of setup's reaches through a link, or into what a person keeps.
	expect(SETUP_SCRIPT).toMatch(
		/foreach \(\$c in @\(Microsoft\.PowerShell\.Management\\Get-ChildItem -LiteralPath \$locks -Force\)\) \{\n\t\t\tif \(Link \$c\.FullName\) \{ throw/,
	);
	expect(SETUP_SCRIPT.indexOf('Secure $h "O:$($owner)')).toBeGreaterThan(
		SETUP_SCRIPT.indexOf("[void][IO.Directory]::CreateDirectory($mine, (Private ''))"),
	);
	// Made before the helper that relies on it is installed.
	expect(SETUP_SCRIPT).toContain("function Install {\n\tLocks\n\tStage");
});

test("the setup script never runs what a value says: no Invoke-Expression, no command strings", () => {
	let code = SETUP_SCRIPT.split("\n").filter(line => !line.trim().startsWith("#")).join("\n");
	expect(code).not.toMatch(/Invoke-Expression|\biex\b|-Command|ScriptBlock|Add-Type|cmd\.exe|%/i);
	// Programs it runs are System32's, by their full paths, or ones it checked in Program Files\Chopin.
	let runs = [...SETUP_SCRIPT.matchAll(/Native (\S+)/g)].map(match => match[1]);
	expect(runs.length).toBeGreaterThan(0);
	for (let program of runs) {
		expect(program).toMatch(
			/^(\$(fsutil|helper)|\(\[IO\.Path\]::Combine\(\$stage,)$/,
		);
	}
	expect(SETUP_SCRIPT).toContain("$fsutil = [IO.Path]::Combine($sys, 'fsutil.exe')");
});
