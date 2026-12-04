import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	checkOwnFolder,
	currentUserSid,
	makePrivateFolder,
	protectStateFolder,
} from "./windows-acl";
import { icaclsFolders } from "./windows-sandbox";

const windows = process.platform === "win32";
let made: string[] = [];
afterEach(() => {
	for (let folder of made.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function base() {
	let folder = mkdtempSync(join(tmpdir(), "chopin-acl-"));
	made.push(folder);
	return folder;
}

/** `icacls`' account of `path`'s access, by SID. */
function access(path: string) {
	return execFileSync(join(process.env.SystemRoot || "C:\\Windows", "System32", "icacls.exe"), [
		path,
		"/q",
	]).toString();
}

test.skipIf(!windows)(
	"a folder chopin keeps is made reachable by it, SYSTEM and Administrators alone, from the moment it is",
	() => {
		let folder = join(base(), "launches");
		makePrivateFolder(folder);
		let said = access(folder);
		expect(said).not.toContain("(I)");
		expect(said).not.toMatch(/BUILTIN\\Users|Authenticated Users|Everyone/);
		expect(said).toContain("NT AUTHORITY\\SYSTEM:(OI)(CI)(F)");
		expect(said).toContain("BUILTIN\\Administrators:(OI)(CI)(F)");
		expect(said).toContain("OWNER RIGHTS:(OI)(CI)(M)");
		expect(() => makePrivateFolder(folder)).toThrow("is there already");
		makePrivateFolder(folder, true);
		checkOwnFolder(folder);
		expect(currentUserSid()).toMatch(/^S-1-5-/);
	},
);

test.skipIf(!windows)(
	"chopin never follows a link where a folder of its was, nor lends one",
	async () => {
		let root = base();
		let target = join(root, "someone's");
		mkdirSync(target);
		let before = access(target);
		let link = join(root, "planners");
		symlinkSync(target, link, "junction");
		expect(() => makePrivateFolder(link, true)).toThrow("is a link");
		expect(() => checkOwnFolder(link)).toThrow("is a link");
		await expect(icaclsFolders().lend(link, "S-1-5-32-545", "change")).rejects.toThrow("is a link");
		await expect(icaclsFolders().take(link, "S-1-5-32-545")).rejects.toThrow("is a link");
		expect(access(target)).toBe(before);
	},
);

/** Whether this runs as an administrator, as CI's Windows runner does. */
function administrator() {
	try {
		execFileSync("net.exe", ["session"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

test.skipIf(!windows || !administrator())(
	"a Planner's group deleted since it was lent a folder has nothing to take back, and forgetting the Planner goes on",
	async () => {
		let name = `chopin-acl-${process.pid}`;
		let folder = join(base(), "planner");
		makePrivateFolder(folder);
		execFileSync("net.exe", ["localgroup", name, "/add"]);
		try {
			let sid = execFileSync("powershell.exe", [
				"-NoProfile",
				"-Command",
				`(New-Object Security.Principal.NTAccount('${name}')).Translate([Security.Principal.SecurityIdentifier]).Value`,
			]).toString().trim();
			expect(sid).toMatch(/^S-1-5-21-/);
			await icaclsFolders().lend(folder, sid, "change");
			expect(access(folder)).toContain(`${name}:(OI)(CI)(M)`);
			// Deleted outside chopin, as `chopin windows uninstall` deletes every group the helper made.
			execFileSync("net.exe", ["localgroup", name, "/delete"]);
			expect(access(folder)).toContain(`${sid}:(OI)(CI)(M)`);
			await icaclsFolders().take(folder, sid);
			// Its entry is gone, and the folder's own access is as it was made.
			expect(access(folder)).not.toContain(sid);
			expect(access(folder)).toContain("OWNER RIGHTS:(OI)(CI)(M)");
			// What else goes wrong still says so.
			await expect(icaclsFolders().take(join(folder, "gone"), sid)).rejects.toThrow();
		} finally {
			try {
				execFileSync("net.exe", ["localgroup", name, "/delete"], { stdio: "ignore" });
			} catch { /* Deleted above. */ }
		}
	},
);

test.skipIf(!windows || !administrator())(
	"chopin's state folder is its user's alone wherever it is, and what is in it with it, lends kept",
	async () => {
		// Outside the profile, at C:\'s top, where every signed-in account gets Modify.
		let state = join("C:\\", `chopin-state-test-${process.pid}`);
		made.push(state);
		mkdirSync(join(state, "lent"), { recursive: true });
		writeFileSync(join(state, "machine.json"), "{}");
		expect(access(join(state, "machine.json"))).toMatch(/Authenticated Users/);
		await icaclsFolders().lend(join(state, "lent"), "S-1-5-32-545", "read");
		protectStateFolder(state);
		let folder = access(state);
		expect(folder).not.toContain("(I)");
		expect(folder).not.toMatch(/Authenticated Users|BUILTIN\\Users|Everyone/);
		for (let who of ["NT AUTHORITY\\SYSTEM:(OI)(CI)(F)", "BUILTIN\\Administrators:(OI)(CI)(F)"]) {
			expect(folder).toContain(who);
		}
		// What is in it now inherits that alone, and keeps what chopin lent of it.
		let token = access(join(state, "machine.json"));
		expect(token).not.toMatch(/Authenticated Users|BUILTIN\\Users|Everyone/);
		expect(token).toContain("NT AUTHORITY\\SYSTEM:(I)(F)");
		expect(access(join(state, "lent"))).toContain("BUILTIN\\Users:(OI)(CI)(RX)");
		// Never a link in its place.
		let link = join(base(), "state-link");
		symlinkSync(state, link, "junction");
		expect(() => protectStateFolder(link)).toThrow("is a link");
	},
);

test.skipIf(!windows)("a launch may see its own folder, and nothing in it by that", async () => {
	let folder = join(base(), "launch");
	makePrivateFolder(folder);
	await icaclsFolders().lend(folder, "S-1-5-32-545", "see");
	let said = access(folder);
	expect(said).toContain("BUILTIN\\Users:(RA)");
	expect(said).not.toMatch(/BUILTIN\\Users:\(OI\)|BUILTIN\\Users:\(CI\)/);
});
