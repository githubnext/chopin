import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkOwnFolder, currentUserSid, makePrivateFolder } from "./windows-acl";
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
