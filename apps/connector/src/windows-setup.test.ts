import { expect, test } from "bun:test";
import {
	elevatedOutcome,
	parseWindowsCommand,
	saidWords,
	setupCommand,
	WINDOWS_GUESTS,
	WINDOWS_POOL_GUESTS,
	WINDOWS_USAGE,
	windowsCommand,
	windowsSetupWords,
} from "./windows-setup";

test("status says what the Windows setup did, and what to run where it didn't", () => {
	expect(windowsSetupWords({
		helper: { running: true, version: "0.1.0" },
		projection: true,
		projectedFileSystem: true,
		smbNtlm: {
			state: "blocked",
			exceptions: ["nas.example.com", "10.0.0.5"],
			changedByChopin: true,
		},
	})).toEqual([
		"Session helper: running (0.1.0)",
		"Checkout projection: installed",
		"Projected File System: on",
		"NTLM sign-ins to file shares: refused, except to nas.example.com, 10.0.0.5; chopin windows setup --block-ntlm did this, and `chopin windows allow-ntlm` puts back what was there before",
		`Teammates' launches: ${WINDOWS_GUESTS}`,
	]);
	// Why, plainly: a teammate's launch could reach the owner's folders.
	expect(WINDOWS_GUESTS).toStartWith("not taken here.");
	expect(WINDOWS_GUESTS).toContain("a teammate's launch could reach yours");
	let missing = windowsSetupWords({
		helper: { running: false, detail: "Chopin's session helper isn't running." },
		projection: false,
		projectedFileSystem: false,
		smbNtlm: { state: "unsupported" },
	});
	expect(missing[0]).toBe(
		"Session helper: Chopin's session helper isn't running. Run `chopin windows setup`.",
	);
	expect(missing[1]).toContain("not installed, so a Planner can't read your checkout");
	expect(missing[2]).toContain("off, so a Planner can't read your checkout");
	// Where Windows can't refuse them, status says the gap stays.
	expect(missing[3]).toContain("needs Windows 11 24H2 or later");
	expect(missing[3]).toContain("a launch could write files to a share somewhere");
	// What the helper said already names the command once; a setting it couldn't read is said so.
	let unread = windowsSetupWords({
		helper: {
			running: false,
			detail:
				"Chopin's session helper isn't running. Run `chopin windows setup`; Windows asks an administrator to approve it.",
		},
		projection: true,
		projectedFileSystem: true,
		smbNtlm: { state: "unreadable", error: "The service is starting." },
	});
	expect(unread[0].match(/chopin windows setup/g)).toHaveLength(1);
	expect(unread[3]).toBe(
		"NTLM sign-ins to file shares: couldn't be read (The service is starting.)",
	);
	expect(
		windowsSetupWords({
			helper: { running: true, version: "0.1.0" },
			projection: true,
			projectedFileSystem: true,
			smbNtlm: { state: "allowed", exceptions: [], changedByChopin: false },
		})[3],
	).toContain("chopin windows setup --block-ntlm");
});

test("a pool machine's status says whether chopin's sign-in is an auto-logon one of a local user", () => {
	let report = {
		helper: { running: true as const, version: "0.1.0" },
		projection: true,
		projectedFileSystem: true,
		smbNtlm: { state: "blocked" as const, exceptions: [], changedByChopin: false },
		signIn: { account: "VM1\\pool", computer: "VM1", session: 1, autoLogon: "VM1\\pool" },
	};
	expect(windowsSetupWords(report, { pool: true }).at(-1)).toBe(
		"Sign-in: VM1\\pool, a local account Windows signs in by itself when it starts",
	);
	let { autoLogon: _, ...manual } = report.signIn;
	expect(windowsSetupWords({ ...report, signIn: manual }, { pool: true }).at(-1)).toBe(
		"Sign-in: Windows signs no one in by itself when it starts, so after a restart this pool machine runs nothing until someone signs in as VM1\\pool. Turn on auto-logon for VM1\\pool (see docs/windows-sessions.md).",
	);
	// A pool machine takes the launches of the document it runs; a person's own Windows machine none.
	expect(
		windowsSetupWords(report, { pool: true }).find(line => line.startsWith("Teammates' launches")),
	).toBe(`Teammates' launches: ${WINDOWS_POOL_GUESTS}`);
	expect(WINDOWS_POOL_GUESTS).toStartWith("taken here");
	expect(windowsSetupWords(report).find(line => line.startsWith("Teammates' launches"))).toBe(
		`Teammates' launches: ${WINDOWS_GUESTS}`,
	);
	// A machine of a person's own says nothing of it: they sign in themselves.
	expect(
		windowsSetupWords({ ...report, signIn: manual }).filter(line => line.startsWith("Sign-in")),
	)
		.toEqual([]);
});

test("chopin windows takes each command whole, and refuses an argument it doesn't take or one left hanging", () => {
	expect(parseWindowsCommand(["setup"])).toEqual({ action: "setup", blockNtlm: false });
	expect(parseWindowsCommand(["setup", "--block-ntlm"])).toEqual({
		action: "setup",
		blockNtlm: true,
	});
	expect(parseWindowsCommand(["setup", "--dev-programs", "C:\\build"])).toEqual({
		action: "setup",
		blockNtlm: false,
		devPrograms: "C:\\build",
	});
	expect(parseWindowsCommand(["allow-ntlm"])).toEqual({ action: "allow-ntlm", force: false });
	expect(parseWindowsCommand(["allow-ntlm", "--force"])).toEqual({
		action: "allow-ntlm",
		force: true,
	});
	expect(parseWindowsCommand(["uninstall"])).toEqual({ action: "uninstall" });
	// An administrator sets it up for a local user of its own, as a pool machine is set up.
	expect(parseWindowsCommand(["setup", "--for", "chopin", "--block-ntlm"])).toEqual({
		action: "setup",
		blockNtlm: true,
		forUser: "chopin",
	});
	for (let user of [".\\chopin", "VM1\\chopin", "chopin pool"]) {
		expect(parseWindowsCommand(["setup", "--for", user])).toEqual({
			action: "setup",
			blockNtlm: false,
			forUser: user,
		});
	}
	expect(parseWindowsCommand(["smb-exception", "add", "nas.example.com"])).toEqual({
		action: "smb-exception",
		change: "add",
		server: "nas.example.com",
	});
	expect(parseWindowsCommand(["smb-exception", "list"])).toEqual({ action: "smb-exception-list" });
	for (
		let args of [
			[],
			["setup", "--block-ntlm", "--block-ntlm"],
			["setup", "--owner", "S-1-5-21-1-2-3-4"],
			["setup", "--said", "C:\\x"],
			["allow-ntlm", "now"],
			["smb-exception", "add"],
			["smb-exception", "add", "a.example.com", "b.example.com"],
			["smb-exception", "list", "extra"],
			["smb-exception", "remove"],
			["uninstall", "--block-ntlm"],
			["setup", "--for"],
			["setup", "--for", "a", "--for", "b"],
			["uninstall", "--for", "chopin"],
			["allow-ntlm", "--for", "chopin"],
		]
	) {
		expect(() => parseWindowsCommand(args)).toThrow(WINDOWS_USAGE);
	}
	for (let user of ["--block-ntlm", "a/b", "a\\b\\c", "x".repeat(21), "", "a@b", 'a"b']) {
		expect(() => parseWindowsCommand(["setup", "--for", user])).toThrow(
			"isn't a local account's name",
		);
	}
	expect(() => parseWindowsCommand(["setup", "--dev-programs"])).toThrow("--dev-programs takes");
	expect(() => parseWindowsCommand(["setup", "--dev-programs", "relative"])).toThrow(
		"--dev-programs takes",
	);
	for (let server of ["*.example.com", "a b", "'; calc", "", "-x", "x".repeat(254)]) {
		expect(() => parseWindowsCommand(["smb-exception", "add", server])).toThrow(
			"isn't a server's name or address",
		);
	}
});

test("setup that turned on Containers-HNS asks for a restart, says to run it again, and ends with Windows' restart-required code", () => {
	let outcome = elevatedOutcome(
		{
			done: ["check", "lock", "folder", "stage", "programs", "helper", "hns", "network", "projfs"],
			said: [{ c: "helper-installed" }, { c: "hns", restart: true }, { c: "network-restart" }, {
				c: "projfs",
				restart: false,
			}],
			failed: null,
			error: null,
			left: [],
		},
		"setup",
		"chopin",
	);
	expect(outcome).toEqual({
		code: 3010,
		lines: [
			{ text: "Installed and started the session helper, for chopin." },
			{
				text:
					"Turned on the Windows feature Containers-HNS, which gives each launch a network of its own; it works after Windows restarts.",
			},
			{
				text:
					"Whether Windows makes each launch a network of its own is checked once Windows restarts.",
			},
			{ text: "Turned on the Projected File System." },
			{ text: "Restart Windows to finish setting up, then run `chopin windows setup` again." },
		],
	});
	// Run again, it is the command as it was given, so it runs where it ran, for whom it ran.
	let given = parseWindowsCommand(["setup", "--for", "chopin", "--block-ntlm"]);
	if (given.action !== "setup") throw new Error("not setup");
	expect(setupCommand(given)).toBe("chopin windows setup --for chopin --block-ntlm");
	expect(
		elevatedOutcome(
			{ done: [], said: [{ c: "hns", restart: true }], failed: null, error: null, left: [] },
			"setup",
			"chopin",
			setupCommand(given),
		).lines.at(-1),
	).toEqual({
		text:
			"Restart Windows to finish setting up, then run `chopin windows setup --for chopin --block-ntlm` again.",
	});
	// The Projected File System's restart is asked for the same way.
	expect(
		elevatedOutcome({
			done: ["check", "helper", "hns", "network", "projfs"],
			said: [{ c: "helper-running" }, { c: "network" }, { c: "projfs", restart: true }],
			failed: null,
			error: null,
			left: [],
		}, "setup").code,
	).toBe(3010);
	// Where Windows has the Host Networking Service already, nothing is turned on and nothing restarts.
	expect(elevatedOutcome({
		done: ["check", "helper", "hns", "network", "projfs"],
		said: [{ c: "helper-running" }, { c: "network" }, { c: "projfs", restart: false }],
		failed: null,
		error: null,
		left: [],
	}, "setup")).toEqual({
		code: 0,
		lines: [
			{ text: "The session helper was already installed and running, for you." },
			{ text: "Windows makes each launch a network of its own here." },
			{ text: "Turned on the Projected File System." },
		],
	});
	// A run that stopped asks for no restart: it says what is left, and fails.
	expect(elevatedOutcome({
		done: ["check", "lock", "folder", "stage", "programs", "helper"],
		said: [{ c: "helper-installed" }],
		failed: "hns",
		error: "Feature name Containers-HNS is unknown.",
		left: ["hns", "network", "projfs"],
	}, "setup")).toEqual({
		code: 1,
		lines: [
			{ text: "Installed and started the session helper, for you." },
			{
				text:
					"It stopped at turning on the Host Networking Service (the Windows feature Containers-HNS): Feature name Containers-HNS is unknown.",
				error: true,
			},
			{
				text:
					"Done: making sure no other Chopin setup runs at the same time; making C:\\Program Files\\Chopin chopin's own; checking the programs this chopin carries; putting the programs in place; the session helper.",
				error: true,
			},
			{
				text:
					"Not done: turning on the Host Networking Service (the Windows feature Containers-HNS); checking that Windows makes each launch a network of its own; turning on the Projected File System. Running the same command again finishes it.",
				error: true,
			},
		],
	});
});

test("what the elevated step did is said in words, and a refusal is one", () => {
	expect(saidWords({ c: "projfs", restart: true }, "setup").line).toBe(
		"Turned on the Projected File System; it works after Windows restarts.",
	);
	let changed = saidWords({
		c: "ntlm-changed",
		now: { blockNtlm: false, exceptions: [] },
		was: { blockNtlm: false, exceptions: ["nas.example.com"] },
	}, "allow-ntlm");
	expect(changed.refused).toBe(true);
	expect(changed.line).toContain("they are allowed now");
	expect(changed.line).toContain(
		"`chopin windows allow-ntlm --force` makes them allowed, except to nas.example.com again",
	);
	expect(saidWords({ c: "ntlm-unrecorded" }, "allow-ntlm").refused).toBe(true);
	expect(saidWords({ c: "helper-installed" }, "setup").line).toBe(
		"Installed and started the session helper, for you.",
	);
	expect(saidWords({ c: "helper-running" }, "setup", "chopin").line).toBe(
		"The session helper was already installed and running, for chopin.",
	);
	expect(saidWords({ c: "network" }, "setup").line).toBe(
		"Windows makes each launch a network of its own here.",
	);
	expect(saidWords({ c: "exception-remove", server: "nas", on: false }, "smb-exception").line)
		.toContain(
			"aren't refused on this Windows",
		);
	expect(saidWords({ c: "ntlm-unsupported" }, "smb-exception").line).toBe(
		"This Windows has no NTLM setting for file shares to change, so nothing changed.",
	);
});

test.skipIf(process.platform === "win32")(
	"chopin windows refuses to run anywhere but Windows",
	async () => {
		for (let args of [["setup"], ["allow-ntlm"], ["smb-exception", "list"]]) {
			await expect(windowsCommand(args)).rejects.toThrow("chopin windows runs on Windows only.");
		}
	},
);
