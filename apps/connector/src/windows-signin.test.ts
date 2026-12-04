import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { windowsSignIn } from "./windows-setup";
import { autoLogonOf, poolSignInWords, signInOf, signInRefusal } from "./windows-signin";

test("Windows' auto-logon names whom it signs in at boot, a local account by the computer's name", () => {
	expect(autoLogonOf({ autoAdminLogon: "1", defaultUser: "pool", defaultDomain: "" }, "VM1"))
		.toBe("VM1\\pool");
	expect(autoLogonOf({ autoAdminLogon: "1", defaultUser: "pool", defaultDomain: "." }, "VM1"))
		.toBe("VM1\\pool");
	expect(autoLogonOf({ autoAdminLogon: "1", defaultUser: "ada", defaultDomain: "CORP" }, "VM1"))
		.toBe("CORP\\ada");
	// Off, or on with no one named, signs no one in.
	expect(autoLogonOf({ autoAdminLogon: "0", defaultUser: "pool", defaultDomain: "" }, "VM1"))
		.toBeUndefined();
	expect(autoLogonOf({ autoAdminLogon: "1", defaultUser: "", defaultDomain: "" }, "VM1"))
		.toBeUndefined();
	// Whether it keeps a password in plain text, never the password itself.
	expect(
		signInOf({
			account: "VM1\\pool",
			computer: "VM1",
			session: 1,
			winlogon: {
				autoAdminLogon: "1",
				defaultUser: "pool",
				defaultDomain: "",
				plainPassword: true,
			},
		}),
	).toEqual({
		account: "VM1\\pool",
		computer: "VM1",
		session: 1,
		autoLogon: "VM1\\pool",
		plainPassword: true,
	});
});

test("chopin in the services' session is refused, saying why and how to run it in a sign-in", () => {
	let refusal = signInRefusal({ account: "VM1\\pool", computer: "VM1", session: 0 });
	expect(refusal?.lead).toBe(
		"chopin can't run Chopin's work from here: Windows makes the session each agent runs in only for a program in a sign-in.",
	);
	expect(refusal?.reason).toBe("This chopin runs in Windows' session 0, where services run.");
	expect(refusal?.fix).toContain("chopin connect --install-service");
	expect(refusal?.fix).toContain("auto-logon");
	expect(signInRefusal({ account: "VM1\\pool", computer: "VM1", session: 1 })).toBeUndefined();
});

test("a pool machine's chopin says plainly when it isn't in an auto-logon sign-in of a local user", () => {
	// As it should be: nothing to say, whatever case Windows gives the names in.
	expect(
		poolSignInWords({ account: "VM1\\pool", computer: "vm1", session: 1, autoLogon: "VM1\\Pool" }),
	).toEqual([]);
	expect(poolSignInWords({ account: "VM1\\pool", computer: "VM1", session: 1 })).toEqual([
		"Windows signs no one in by itself when it starts, so after a restart this pool machine runs nothing until someone signs in as VM1\\pool. Turn on auto-logon for VM1\\pool (see docs/windows-sessions.md).",
	]);
	expect(
		poolSignInWords({ account: "VM1\\pool", computer: "VM1", session: 1, autoLogon: "VM1\\ada" }),
	).toEqual([
		"Windows signs VM1\\ada in by itself when it starts, not VM1\\pool, which chopin runs as, so after a restart this pool machine runs nothing until someone signs in as VM1\\pool. Turn on auto-logon for VM1\\pool (see docs/windows-sessions.md).",
	]);
	// Its password where every account here can read it, each launch's included.
	expect(
		poolSignInWords({
			account: "VM1\\pool",
			computer: "VM1",
			session: 1,
			autoLogon: "VM1\\pool",
			plainPassword: true,
		}),
	).toEqual([
		"Windows' Winlogon registry key holds an auto-logon password (DefaultPassword) that every account on this machine can read, each launch's included. Keep it as the LSA secret auto-logon reads instead, as Sysinternals Autologon does, and delete that value (see docs/windows-sessions.md).",
	]);
	expect(
		poolSignInWords({ account: "CORP\\ada", computer: "VM1", session: 1, autoLogon: "CORP\\ada" }),
	).toEqual([
		"chopin runs as CORP\\ada, which isn't a local account of this computer. A pool machine runs chopin as a local user of its own, so no person's account is signed in on it.",
	]);
});

/** What Windows' own programs say, read apart from the PowerShell chopin asks. */
function said(program: string, args: string[]) {
	return execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", program), args, {
		encoding: "utf8",
		windowsHide: true,
	});
}

const WINLOGON = "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon";

/** A Winlogon value as `reg query` shows it, or none. */
function winlogon(name: string) {
	let shown = spawnSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe"), [
		"query",
		WINLOGON,
		"/v",
		name,
	], { encoding: "utf8", windowsHide: true });
	return shown.status === 0
		? /\sREG_\w+\s+(.*)$/m.exec(shown.stdout)?.[1]?.trim() ?? ""
		: undefined;
}

test.skipIf(process.platform !== "win32")(
	"Windows says whom chopin runs as, in which session, and whom it signs in at boot",
	async () => {
		let signIn = await windowsSignIn();
		// whoami's `domain\\user` (lowercase), and tasklist's session of this very process.
		expect(signIn.account.toLowerCase()).toBe(said("whoami.exe", []).trim().toLowerCase());
		let row = said("tasklist.exe", ["/fi", `PID eq ${process.pid}`, "/fo", "csv", "/nh"]);
		expect(signIn.session).toBe(Number(row.split('","')[3]));
		expect(signIn.autoLogon !== undefined).toBe(
			winlogon("AutoAdminLogon") === "1" && !!winlogon("DefaultUserName"),
		);
		// Whether a password is there, which GitHub's runners keep there; never what it is.
		expect(signIn.plainPassword === true).toBe(!!winlogon("DefaultPassword"));
	},
);

// GitHub's Windows runners run as an administrator, which may change Winlogon's values: CI turns
// this on, and it puts back what was there.
test.skipIf(process.platform !== "win32" || !process.env.CHOPIN_TEST_WINDOWS_ADMIN)(
	"auto-logon Windows makes for chopin's own user reads as an auto-logon sign-in of a local user",
	async () => {
		let names = ["AutoAdminLogon", "DefaultUserName", "DefaultDomainName"];
		let before = Object.fromEntries(names.map(name => [name, winlogon(name)]));
		let set = (name: string, value: string | undefined) =>
			said(
				"reg.exe",
				value === undefined
					? ["delete", WINLOGON, "/v", name, "/f"]
					: ["add", WINLOGON, "/v", name, "/t", "REG_SZ", "/d", value, "/f"],
			);
		try {
			let [domain, user] = (await windowsSignIn()).account.split("\\");
			set("AutoAdminLogon", "1");
			set("DefaultUserName", user!);
			set("DefaultDomainName", domain!);
			let signIn = await windowsSignIn();
			expect(signIn.autoLogon?.toLowerCase()).toBe(signIn.account.toLowerCase());
			// Nothing to say of it but, where Windows keeps one, its password in plain text.
			expect(poolSignInWords({ ...signIn, plainPassword: false })).toEqual([]);
			set("AutoAdminLogon", "0");
			expect((await windowsSignIn()).autoLogon).toBeUndefined();
		} finally {
			for (let name of names) {
				if (before[name] !== undefined || winlogon(name) !== undefined) set(name, before[name]);
			}
		}
	},
);
