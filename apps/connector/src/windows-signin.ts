/**
 * The Windows sign-in chopin runs in. Windows makes the isolation sessions agents run in only for a
 * program in a person's sign-in, never one in session 0, where services run. A pool machine, which no
 * person signs in to, runs chopin as a local user of its own that Windows signs in by itself at boot
 * (auto-logon), so after a restart it runs agents again without anyone signing in.
 */
export type WindowsSignIn = {
	/** The account chopin runs as, `DOMAIN\user`. */
	account: string;
	/** The computer's name, which its own local accounts have as their domain. */
	computer: string;
	/** The Windows session chopin runs in: 0 is the services'. */
	session: number;
	/** Whom Windows signs in by itself at boot, `DOMAIN\user`; none when no one. */
	autoLogon?: string;
	/**
	 * Whether Winlogon's registry key holds an auto-logon password (`DefaultPassword`), which every
	 * account on the machine can read, rather than the LSA secret auto-logon reads.
	 */
	plainPassword?: boolean;
};

/** Winlogon's auto-logon values, as the registry has them, and whether it holds a password. */
export type AutoLogonValues = {
	autoAdminLogon: string;
	defaultUser: string;
	defaultDomain: string;
	plainPassword?: boolean;
};

/**
 * Whom Windows signs in at boot by Winlogon's values: `DefaultUserName`, of `DefaultDomainName`
 * (empty or `.` for the computer's own accounts), while `AutoAdminLogon` is 1.
 */
export function autoLogonOf(values: AutoLogonValues, computer: string): string | undefined {
	if (values.autoAdminLogon.trim() !== "1" || !values.defaultUser.trim()) return undefined;
	let domain = values.defaultDomain.trim();
	return `${!domain || domain === "." ? computer : domain}\\${values.defaultUser.trim()}`;
}

/**
 * Why chopin can't make Windows sessions where it runs, as `MachineUnsupported` says it (its lead,
 * the reason and the fix); none in a sign-in.
 */
export function signInRefusal(
	signIn: WindowsSignIn,
): { lead: string; reason: string; fix: string } | undefined {
	if (signIn.session !== 0) return undefined;
	return {
		lead:
			"chopin can't run Chopin's work from here: Windows makes the session each agent runs in only for a program in a sign-in.",
		reason: "This chopin runs in Windows' session 0, where services run.",
		fix:
			"Run chopin in a Windows sign-in: `chopin service install` starts it each time you sign in. On a machine no one signs in to, have Windows sign a local user of chopin's own in at boot (auto-logon), and install the service as that user.",
	};
}

/** Whether two account names are the same, as Windows compares them: whatever their case. */
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * What a pool machine's chopin says of its sign-in where it isn't an auto-logon sign-in of a local
 * account, or where its password can be read by any account: nothing when all is as it should be.
 */
export function poolSignInWords(signIn: WindowsSignIn): string[] {
	let domain = signIn.account.split("\\")[0] ?? "";
	let restart =
		`so after a restart this pool machine runs nothing until someone signs in as ${signIn.account}. Turn on auto-logon for ${signIn.account} (see docs/windows-sessions.md).`;
	return [
		...signIn.plainPassword
			? [
				"Windows' Winlogon registry key holds an auto-logon password (DefaultPassword) that every account on this machine can read, each launch's included. Keep it as the LSA secret auto-logon reads instead, as Sysinternals Autologon does, and delete that value (see docs/windows-sessions.md).",
			]
			: [],
		...!same(domain, signIn.computer)
			? [
				`chopin runs as ${signIn.account}, which isn't a local account of this computer. A pool machine runs chopin as a local user of its own, so no person's account is signed in on it.`,
			]
			: signIn.autoLogon && same(signIn.autoLogon, signIn.account)
			? []
			: signIn.autoLogon
			? [
				`Windows signs ${signIn.autoLogon} in by itself when it starts, not ${signIn.account}, which chopin runs as, ${restart}`,
			]
			: [`Windows signs no one in by itself when it starts, ${restart}`],
	];
}

/**
 * A PowerShell expression for what `signInOf` reads, with `$id` the current Windows identity: run
 * by a PowerShell chopin starts, which is in its session, as its account.
 */
export const SIGN_IN_FACTS = "@{ account = $id.Name; computer = [Environment]::MachineName; "
	+ "session = [Diagnostics.Process]::GetCurrentProcess().SessionId; "
	+ "winlogon = (Get-ItemProperty -LiteralPath 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon' "
	+ '| ForEach-Object { @{ autoAdminLogon = "$($_.AutoAdminLogon)"; defaultUser = "$($_.DefaultUserName)"; '
	+ 'defaultDomain = "$($_.DefaultDomainName)"; plainPassword = [bool]$_.DefaultPassword } }) }';

/** What `SIGN_IN_FACTS` said. */
export type SignInFacts = {
	account: string;
	computer: string;
	session: number;
	winlogon: AutoLogonValues;
};

/** The sign-in `SIGN_IN_FACTS` said. */
export function signInOf(said: SignInFacts): WindowsSignIn {
	let autoLogon = autoLogonOf(said.winlogon, said.computer);
	return {
		account: said.account,
		computer: said.computer,
		session: said.session,
		...autoLogon ? { autoLogon } : {},
		...said.winlogon.plainPassword ? { plainPassword: true } : {},
	};
}
