import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makePrivateFolder, protectStateFolder } from "./windows-acl";
import { windowsPowerShell } from "./windows-elevate";
import { type Reach, reachAs, windowsModules } from "./testing/windows-reach";
import { icaclsFolders } from "./windows-sandbox";

/**
 * Two launches on one pool machine, as two local accounts stand in for their sessions' agent
 * accounts: what each may read, list and write of chopin's state folder, of its own folders and of
 * the other's, as Windows itself answers when it is that account. Making accounts takes an
 * administrator, which GitHub's Windows runners are: CI turns it on, and the accounts and folders
 * go after.
 */
const run = process.platform === "win32" && !!process.env.CHOPIN_TEST_WINDOWS_ADMIN;

const tag = randomBytes(3).toString("hex");
/** A launch: its account, its password (never printed), and its SID once made. */
type Account = { name: string; password: string; sid: string };
const accounts: Account[] = ["a", "b"].map(side => ({
	name: `chopin-ten-${side}-${tag}`,
	// Long, and of every kind Windows' password rules ask for.
	password: `${randomBytes(18).toString("base64url")}aA1!`,
	sid: "",
}));
const root = join("C:\\", `chopin-tenancy-${tag}`);

function powershell(script: string, env: Record<string, string> = {}) {
	return execFileSync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", script], {
		encoding: "utf8",
		env: { ...process.env, ...windowsModules(), ...env },
	}).trim();
}

beforeAll(() => {
	if (!run) return;
	for (let account of accounts) {
		// Its password reaches PowerShell in its environment alone.
		account.sid = powershell(
			"$p = ConvertTo-SecureString $env:CHOPIN_TEST_PASSWORD -AsPlainText -Force; "
				+ "$u = New-LocalUser -Name $env:CHOPIN_TEST_USER -Password $p -PasswordNeverExpires; "
				+ "Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $u; $u.SID.Value",
			{ CHOPIN_TEST_USER: account.name, CHOPIN_TEST_PASSWORD: account.password },
		);
	}
});

afterAll(() => {
	if (!run) return;
	rmSync(root, { recursive: true, force: true });
	for (let account of accounts) {
		try {
			powershell(`Remove-LocalUser -Name '${account.name}'`);
		} catch { /* Never made. */ }
	}
});

test.skipIf(!run)(
	"a launch's account reaches its own lent folders, and neither chopin's state nor the other launch's",
	async () => {
		let [a, b] = accounts as [Account, Account];
		expect(a.sid).toMatch(/^S-1-5-21-/);
		// chopin's state folder, where C:\'s every signed-in account would get Modify, made its user's
		// alone (#1158), with this machine's token and each guest launch's folder in it.
		let state = join(root, "state");
		mkdirSync(state, { recursive: true });
		writeFileSync(join(state, "machine.json"), '{"token":"chopin_m_test"}');
		protectStateFolder(state);
		// The ProgramData root's folder of launches, the connector's alone.
		let launches = join(root, "launches");
		makePrivateFolder(launches);
		let folders = icaclsFolders();
		/** Each launch's folders, lent to its account the way `createWindowsSandbox` lends them. */
		let lay = async (account: Account, side: string) => {
			let guest = join(state, "guests", side);
			let tokens = join(guest, "launch.tokens");
			let agent = join(guest, "launch.agent");
			mkdirSync(tokens, { recursive: true });
			mkdirSync(agent, { recursive: true });
			writeFileSync(join(tokens, "github"), `ghs_${side}`);
			await folders.lend(tokens, account.sid, "read");
			await folders.lend(agent, account.sid, "change");
			let folder = join(launches, side);
			await folders.own(folder);
			await folders.lend(folder, account.sid, "see");
			mkdirSync(join(folder, "tmp"));
			await folders.lend(join(folder, "tmp"), account.sid, "change");
			writeFileSync(join(folder, "tmp", "scratch"), side);
			return { guest, tokens, agent, folder, tmp: join(folder, "tmp") };
		};
		let mine = await lay(a, "a");
		let theirs = await lay(b, "b");
		let reach = (checks: Reach[]) => reachAs(a.name, a.password, checks);
		let own = await reach([
			{ kind: "read", path: join(mine.tokens, "github") },
			{ kind: "list", path: mine.tokens },
			{ kind: "write", path: join(mine.agent, "session.json") },
			{ kind: "read", path: join(mine.tmp, "scratch") },
			{ kind: "write", path: join(mine.tmp, "made") },
		]);
		expect(own.filter(check => !check.ok)).toEqual([]);
		let others = await reach([
			// The other launch's token, agent state and scratch.
			{ kind: "read", path: join(theirs.tokens, "github") },
			{ kind: "write", path: join(theirs.tokens, "github") },
			{ kind: "list", path: theirs.tokens },
			{ kind: "write", path: join(theirs.agent, "session.json") },
			{ kind: "list", path: theirs.agent },
			{ kind: "read", path: join(theirs.tmp, "scratch") },
			{ kind: "write", path: join(theirs.tmp, "made") },
			{ kind: "list", path: theirs.folder },
			// chopin's own: the machine's token, and what its state folder holds.
			{ kind: "read", path: join(state, "machine.json") },
			{ kind: "list", path: state },
			{ kind: "list", path: join(state, "guests") },
			{ kind: "write", path: join(state, "machine.json") },
			{ kind: "list", path: launches },
			// Not even what is in its own launch folder beside what was lent: only the folder itself.
			{ kind: "list", path: mine.folder },
			// Its own tokens, lent to be read only: none changed, none added.
			{ kind: "write", path: join(mine.tokens, "github") },
			{ kind: "write", path: join(mine.tokens, "planted") },
		]);
		expect(others.filter(check => check.ok)).toEqual([]);
		for (let check of others) expect(check.error, check.path).toBe("UnauthorizedAccessException");
		// A launch's program starts in a folder its account opens: its own work folder, lent to it, but
		// never chopin's empty `check` folder in the state folder, which an agent's start check names
		// and the Windows sandbox runs in the work folder instead (`runsIn`).
		let check = join(state, "check");
		mkdirSync(check);
		let work = join(mine.folder, "work");
		mkdirSync(work);
		await folders.lend(work, a.sid, "change");
		let started = await reach([{ kind: "start", path: work }, { kind: "start", path: check }]);
		expect(started.map(start => [start.path, start.ok])).toEqual([[work, true], [check, false]]);
		// The other way round too.
		let back = await reachAs(b.name, b.password, [
			{ kind: "read", path: join(mine.tokens, "github") },
			{ kind: "read", path: join(state, "machine.json") },
			{ kind: "read", path: join(theirs.tokens, "github") },
		]);
		expect(back.map(check => check.ok)).toEqual([false, false, true]);
	},
	120_000,
);
