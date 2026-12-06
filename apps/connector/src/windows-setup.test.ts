import { expect, test } from "bun:test";
import { UsageError } from "./args";
import {
	elevatedOutcome,
	parseWindowsCommand,
	saidWords,
	setupCommand,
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
		smbNtlm: { state: "blocked", exceptions: ["nas.example.com", "10.0.0.5"] },
	})).toEqual([
		"Session helper: running (0.1.0)",
		"Checkout projection: installed",
		"Projected File System: on",
		"NTLM sign-ins to file shares: refused, except to nas.example.com, 10.0.0.5",
		`Teammates' launches: ${WINDOWS_POOL_GUESTS}`,
	]);
	let missing = windowsSetupWords({
		helper: { running: false, detail: "Chopin's session helper isn't running." },
		projection: false,
		projectedFileSystem: false,
		smbNtlm: { state: "unsupported" },
	});
	expect(missing[0]).toBe(
		"Session helper: Chopin's session helper isn't running. Run `chopin windows setup --for <user>` as an administrator.",
	);
	expect(missing[1]).toContain("not installed, so a launch can't read its repository's source");
	expect(missing[2]).toContain("off, so a launch can't read its repository's source");
	// Where Windows can't refuse them, status says the gap stays.
	expect(missing[3]).toContain("needs Windows 11 24H2 or later");
	expect(missing[3]).toContain("a launch could write files to a share somewhere");
	// What the helper said already names the command once; a setting it couldn't read is said so.
	let unread = windowsSetupWords({
		helper: {
			running: false,
			detail:
				"Chopin's session helper isn't running. Run `chopin windows setup --for <the local user chopin runs as>` as an administrator.",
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
			smbNtlm: { state: "allowed", exceptions: [] },
		})[3],
	).toBe(
		"NTLM sign-ins to file shares: allowed: a launch could write files to a share somewhere. Run `chopin windows setup --for <user>` as an administrator.",
	);
});

test("status says whether chopin's sign-in is an auto-logon one of a local user, and that each launch is taken in a session of its own", () => {
	let report = {
		helper: { running: true as const, version: "0.1.0" },
		projection: true,
		projectedFileSystem: true,
		smbNtlm: { state: "blocked" as const, exceptions: [] },
		signIn: { account: "VM1\\pool", computer: "VM1", session: 1, autoLogon: "VM1\\pool" },
	};
	expect(windowsSetupWords(report).at(-1)).toBe(
		"Sign-in: VM1\\pool, a local account Windows signs in by itself when it starts",
	);
	let { autoLogon: _, ...manual } = report.signIn;
	expect(windowsSetupWords({ ...report, signIn: manual }).at(-1)).toBe(
		"Sign-in: Windows signs no one in by itself when it starts, so after a restart this pool machine runs nothing until someone signs in as VM1\\pool. Turn on auto-logon for VM1\\pool (see docs/sessions/windows.md).",
	);
	// It takes the launches of the document it runs.
	expect(windowsSetupWords(report).find(line => line.startsWith("Teammates' launches"))).toBe(
		`Teammates' launches: ${WINDOWS_POOL_GUESTS}`,
	);
	expect(WINDOWS_POOL_GUESTS).toStartWith("taken here");
});

test("chopin windows takes setup whole, for a local user, and refuses an argument it doesn't take or one left hanging, as a mistake in how it was called", () => {
	let refusal = (args: string[]) => {
		try {
			parseWindowsCommand(args);
		} catch (error) {
			expect(error, args.join(" ")).toBeInstanceOf(UsageError);
			return (error as Error).message;
		}
		throw new Error(`${args.join(" ")} was taken.`);
	};
	expect(parseWindowsCommand(["setup", "--for", "chopin", "--dev-programs", "C:\\build"])).toEqual({
		action: "setup",
		devPrograms: "C:\\build",
		forUser: "chopin",
	});
	for (let user of [".\\chopin", "VM1\\chopin", "chopin pool"]) {
		expect(parseWindowsCommand(["setup", "--for", user])).toEqual({
			action: "setup",
			forUser: user,
		});
	}
	for (
		let args of [
			[],
			["setup"],
			["setup", "--dev-programs", "C:\\build"],
			["setup", "--for", "chopin", "pool"],
			["setup", "--for"],
			["setup", "--for", "a", "--for", "b"],
			// What a person's own Windows machine had, and a pool machine has none of.
			["allow-ntlm"],
			["allow-ntlm", "--force"],
			["uninstall"],
			["uninstall", "--dev-programs", "C:\\build"],
			["smb-exception", "add", "nas.example.com"],
			["smb-exception", "list"],
		]
	) {
		expect(refusal(args)).toBe(WINDOWS_USAGE);
	}
	for (
		let [option, ...value] of [
			["--owner", "S-1-5-21-1-2-3-4"],
			["--said", "C:\\x"],
			["--base-dir", "C:\\x"],
			["--force"],
			// Setup always refuses NTLM sign-ins to file shares: there is nothing to ask for.
			["--block-ntlm"],
		]
	) {
		expect(refusal(["setup", "--for", "chopin", option!, ...value])).toBe(
			`Unknown option: ${option}`,
		);
	}
	for (let user of ["a/b", "a\\b\\c", "x".repeat(21), "", "a@b", 'a"b']) {
		expect(refusal(["setup", "--for", user])).toContain("isn't a local account's name");
	}
	expect(refusal(["setup", "--dev-programs"])).toStartWith("--dev-programs takes");
	expect(refusal(["setup", "--dev-programs", "relative"])).toStartWith("--dev-programs takes");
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
			{
				text:
					"Restart Windows to finish setting up, then run `chopin windows setup --for <user>` again.",
			},
		],
	});
	// Run again, it is the command as it was given, so it runs where it ran, for whom it ran.
	let given = parseWindowsCommand(["setup", "--for", "chopin"]);
	expect(setupCommand(given)).toBe("chopin windows setup --for chopin");
	expect(
		elevatedOutcome(
			{ done: [], said: [{ c: "hns", restart: true }], failed: null, error: null, left: [] },
			"chopin",
			setupCommand(given),
		).lines.at(-1),
	).toEqual({
		text:
			"Restart Windows to finish setting up, then run `chopin windows setup --for chopin` again.",
	});
	// The Projected File System's restart is asked for the same way.
	expect(
		elevatedOutcome({
			done: ["check", "helper", "hns", "network", "projfs"],
			said: [{ c: "helper-running" }, { c: "network" }, { c: "projfs", restart: true }],
			failed: null,
			error: null,
			left: [],
		}).code,
	).toBe(3010);
	// Where Windows has the Host Networking Service already, nothing is turned on and nothing restarts.
	expect(elevatedOutcome({
		done: ["check", "helper", "hns", "network", "projfs"],
		said: [{ c: "helper-running" }, { c: "network" }, { c: "projfs", restart: false }],
		failed: null,
		error: null,
		left: [],
	})).toEqual({
		code: 0,
		lines: [
			{ text: "The session helper was already installed and running, for you." },
			{ text: "Windows makes each launch a network of its own here." },
			{ text: "Turned on the Projected File System." },
		],
	});
	// Run again on a machine it set up, it says what was on already, and nothing restarts.
	expect(elevatedOutcome({
		done: ["check", "helper", "hns", "network", "projfs", "ntlm"],
		said: [{ c: "helper-running" }, { c: "network" }, { c: "projfs-on" }, {
			c: "ntlm-was-blocked",
		}],
		failed: null,
		error: null,
		left: [],
	})).toEqual({
		code: 0,
		lines: [
			{ text: "The session helper was already installed and running, for you." },
			{ text: "Windows makes each launch a network of its own here." },
			{ text: "The Projected File System was already on." },
			{ text: "NTLM sign-ins to file shares were already refused." },
		],
	});
	// A run that stopped asks for no restart: it says what is left, and fails.
	expect(elevatedOutcome({
		done: ["check", "lock", "folder", "stage", "programs", "helper"],
		said: [{ c: "helper-installed" }],
		failed: "hns",
		error: "Feature name Containers-HNS is unknown.",
		left: ["hns", "network", "projfs"],
	})).toEqual({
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

test("what the elevated step did is said in words", () => {
	expect(saidWords({ c: "projfs", restart: true }).line).toBe(
		"Turned on the Projected File System; it works after Windows restarts.",
	);
	expect(saidWords({ c: "helper-installed" }).line).toBe(
		"Installed and started the session helper, for you.",
	);
	expect(saidWords({ c: "helper-running" }, "chopin").line).toBe(
		"The session helper was already installed and running, for chopin.",
	);
	expect(saidWords({ c: "network" }).line).toBe(
		"Windows makes each launch a network of its own here.",
	);
	expect(saidWords({ c: "ntlm-blocked" }).line).toBe(
		"NTLM sign-ins to file shares are refused now.",
	);
	// What was so before setup ran is said to have been: it turned nothing on.
	expect(saidWords({ c: "projfs-on" }).line).toBe("The Projected File System was already on.");
	expect(saidWords({ c: "ntlm-was-blocked" }).line).toBe(
		"NTLM sign-ins to file shares were already refused.",
	);
	expect(saidWords({ c: "ntlm-unsupported" }).line).toContain(
		"it needs Windows 11 24H2 or later",
	);
});

test.skipIf(process.platform === "win32")(
	"chopin windows refuses to run anywhere but Windows",
	async () => {
		for (let args of [["setup", "--for", "chopin"], ["allow-ntlm"], ["smb-exception", "list"]]) {
			await expect(windowsCommand(args)).rejects.toThrow("chopin windows runs on Windows only.");
		}
	},
);
