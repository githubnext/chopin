import { afterEach, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import {
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	checkOwnFolder,
	checkStatePath,
	currentUserSid,
	folderId,
	letEveryoneSee,
	makePrivateFolder,
	makeStateFolder,
	protectStateFolder,
	readVerdict,
	stateEntry,
	stateVerdicts,
	writeVerdict,
} from "./windows-acl";
import { userHome } from "./home";
import { machineFile, secureState } from "./machine";
import { windowsPowerShell } from "./windows-elevate";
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

const ICACLS = join(process.env.SystemRoot || "C:\\Windows", "System32", "icacls.exe");

/** `icacls`' account of `path`'s access, by SID. */
function access(path: string) {
	return execFileSync(ICACLS, [path, "/q"]).toString();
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
			// Deleted outside chopin, as the session helper's `drop` deletes a Planner's group.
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
		expect(protectStateFolder(state)).toBe("write");
		expect(protectStateFolder(state)).toBe("none");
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

/**
 * `path`'s owner, group and access as SDDL, as Windows' own PowerShell reads them, with its own
 * modules: a `PSModulePath` a newer PowerShell set would keep it from loading them.
 */
function sddl(path: string) {
	let env = Object.fromEntries(
		Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "psmodulepath"),
	);
	return execFileSync(windowsPowerShell(), [
		"-NoProfile",
		"-NonInteractive",
		"-Command",
		`(Get-Acl -LiteralPath '${path.replaceAll("'", "''")}').Sddl`,
	], { env }).toString().trim();
}

test.skipIf(!windows)(
	"every account may see a folder of chopin's user's, its attributes alone and on it alone, in Windows' order; a link, one reached through a link, or another's is left as it is",
	() => {
		let parent = base();
		let folder = join(parent, "state");
		mkdirSync(join(folder, "guests"), { recursive: true });
		// One entry of its own beside those it inherits.
		execFileSync(ICACLS, [folder, "/grant", "*S-1-5-32-551:(RX)", "/q"]);
		let before = sddl(folder);
		expect(before).toContain("(A;;0x1200a9;;;BO)");
		expect(before).toMatch(/^O:[^:]+G:[^:]+D:AI\(/);
		expect(before).toMatch(/\(A;[A-Z]*ID[A-Z]*;/);
		let reach = stateEntry(folder)?.reach;
		let inside = sddl(join(folder, "guests"));
		expect(letEveryoneSee(folder)).toBe(true);
		// Its access as it was, flags and all, with the one entry more (FILE_READ_ATTRIBUTES, 0x80, which
		// SDDL names by its directory-service alias, LO); PowerShell lists the entries sorted its own
		// way, so their order is read from icacls, which lists them as the folder holds them: the new
		// one after the folder's own and before what it inherits.
		let after = sddl(folder);
		expect(after.replace("(A;;LO;;;BU)", "")).toBe(before);
		expect(after.match(/\(A;;LO;;;BU\)/g)).toHaveLength(1);
		let held = access(folder).split(/\r?\n/).filter(line => line.includes(":("));
		let users = held.findIndex(line => line.includes("BUILTIN\\Users:(RA)"));
		expect(users).toBeGreaterThan(held.findIndex(line => line.includes("Backup Operators:(RX)")));
		expect(users).toBe(held.findIndex(line => line.includes("(I)")) - 1);
		// Nothing twice, nothing in it changed, and seeing it alone reads nothing of chopin's state.
		expect(letEveryoneSee(folder)).toBe(true);
		expect(sddl(folder)).toBe(after);
		expect(sddl(join(folder, "guests"))).toBe(inside);
		expect(stateEntry(folder)?.reach).toBe(reach);
		// A folder chopin keeps stays protected, inheriting nothing, and reached by no one.
		let launches = join(parent, "launches");
		makePrivateFolder(launches);
		let kept = sddl(launches);
		expect(kept).toMatch(/D:P\(/);
		expect(letEveryoneSee(launches)).toBe(true);
		expect(sddl(launches).replace("(A;;LO;;;BU)", "")).toBe(kept);
		expect(sddl(launches)).toContain("(A;;LO;;;BU)");
		expect(stateEntry(launches)?.reach).toBe("none");
		// Spelled as an extended-length path, as CHOPIN_HOME may be: the same folder.
		let spelled = join(parent, "spelled");
		mkdirSync(spelled);
		expect(letEveryoneSee(`\\\\?\\${spelled}`)).toBe(true);
		expect(sddl(spelled)).toContain("(A;;LO;;;BU)");
		// A link, a folder reached through one on the way, and Windows' own folder are left as they
		// are, and so are what the link leads to and what is in it.
		let link = join(parent, "link");
		symlinkSync(folder, link, "junction");
		let linked = sddl(link);
		expect(letEveryoneSee(link)).toBe(false);
		expect(letEveryoneSee(join(link, "guests"))).toBe(false);
		expect(sddl(link)).toBe(linked);
		expect(sddl(folder)).toBe(after);
		expect(sddl(join(folder, "guests"))).toBe(inside);
		let windowsFolder = process.env.SystemRoot || "C:\\Windows";
		let theirs = sddl(windowsFolder);
		expect(letEveryoneSee(windowsFolder)).toBe(false);
		expect(sddl(windowsFolder)).toBe(theirs);
	},
);

test.skipIf(!windows)(
	"what is in chopin's state folder is read as itself: who owns it, its names, a folder",
	() => {
		let state = base();
		let file = join(state, "machine.json");
		writeFileSync(file, "{}");
		mkdirSync(join(state, "runs"));
		symlinkSync(join(state, "runs"), join(state, "link"), "junction");
		let mine = { owned: true, links: 1, folder: false, reach: "none" as const };
		expect(stateEntry(file)).toEqual(mine);
		expect(stateEntry(join(state, "runs"))).toEqual({ ...mine, folder: true });
		expect(stateEntry(join(state, "link"))).toEqual({ ...mine, folder: true });
		expect(stateEntry(join(state, "gone"))).toBeUndefined();
		linkSync(file, join(base(), "second"));
		expect(stateEntry(file)).toEqual({ ...mine, links: 2 });
		execFileSync(ICACLS, [file, "/grant", "*S-1-5-32-545:(R)", "/q"]);
		expect(stateEntry(file)?.reach).toBe("read");
		execFileSync(ICACLS, [file, "/grant", "*S-1-5-32-545:(M)", "/q"]);
		expect(stateEntry(file)?.reach).toBe("write");
	},
);

test.skipIf(!windows || !administrator())(
	"what another account owns in chopin's state folder goes, and its machine.json stops chopin",
	async () => {
		let state = join(base(), "state");
		mkdirSync(join(state, "runs"), { recursive: true });
		let planted = join(state, "machine.json.4242.tmp");
		writeFileSync(planted, "");
		writeFileSync(
			machineFile(state),
			JSON.stringify({ servers: { "https://chopin.test": { token: "t", label: "box" } } }),
		);
		let other = join(base(), "second-name");
		linkSync(machineFile(state), other);
		execFileSync(ICACLS, [planted, "/setowner", "*S-1-5-32-545", "/q"]);
		expect(stateEntry(planted)?.owned).toBe(false);
		await secureState(state);
		expect(readdirSync(state).sort()).toEqual(["machine.json", "runs"]);
		expect(stateEntry(machineFile(state))?.links).toBe(1);
		expect(
			JSON.parse(readFileSync(machineFile(state), "utf8")).servers["https://chopin.test"].rotate,
		)
			.toBe(true);
		execFileSync(ICACLS, [machineFile(state), "/setowner", "*S-1-5-32-545", "/q"]);
		let refused = (await secureState(state).catch(error => error)) as Error;
		expect(refused.message).toContain("Have Chopin's operator revoke this machine");
		expect(readdirSync(state)).toEqual([]);
		let aside = refused.message.match(/it moved it to (.+?), for you/)![1]!;
		made.push(aside);
		expect(readdirSync(aside).sort()).toEqual(["machine.json", "runs"]);
	},
);

test.skipIf(!windows)(
	"a state folder others could change keeps no token or settings of before, and one they could read has its tokens replaced",
	async () => {
		let token = JSON.stringify({
			servers: { "https://chopin.test": { token: "t", label: "box" } },
		});
		let changeable = join("C:\\", `chopin-state-written-${process.pid}`);
		made.push(changeable);
		mkdirSync(join(changeable, "runs"), { recursive: true });
		writeFileSync(machineFile(changeable), token);
		writeFileSync(join(changeable, "config.json"), "{}");
		let refused = (await secureState(changeable).catch(error => error)) as Error;
		expect(refused.message).toContain(`Other Windows accounts could change ${changeable}`);
		expect(readdirSync(changeable)).toEqual([]);
		let aside = refused.message.match(/it moved it to (.+?), for you/)![1]!;
		made.push(aside);
		expect(aside.startsWith(join(process.env.LOCALAPPDATA!, "chopin", "state-verdicts"))).toBe(
			true,
		);
		expect(readdirSync(aside).sort()).toEqual(["config.json", "machine.json", "runs"]);
		expect(access(aside)).not.toMatch(/Authenticated Users|BUILTIN\\Users|Everyone/);
		expect(access(changeable)).not.toMatch(/Authenticated Users|BUILTIN\\Users|Everyone/);
		await secureState(changeable);

		let readable = join(base(), "state");
		mkdirSync(readable);
		execFileSync(ICACLS, [readable, "/grant", "*S-1-5-32-545:(OI)(CI)(RX)", "/q"]);
		writeFileSync(machineFile(readable), token);
		writeFileSync(join(readable, "config.json"), "{}");
		await secureState(readable);
		expect(
			JSON.parse(readFileSync(machineFile(readable), "utf8")).servers["https://chopin.test"].rotate,
		)
			.toBe(true);
		expect(readdirSync(readable).sort()).toEqual(["config.json", "machine.json"]);
		execFileSync(ICACLS, [join(readable, "config.json"), "/grant", "*S-1-5-32-545:(M)", "/q"]);
		let untrusted = (await secureState(readable).catch(error => error)) as Error;
		expect(untrusted.message).toContain("Other Windows accounts could change");
		made.push(untrusted.message.match(/it moved it to (.+?), for you/)![1]!);
		expect(readdirSync(readable)).toEqual([]);
	},
);

test.skipIf(!windows)(
	"a state folder that is a link, or is in one, even one its user may not change, is refused before anything in it is touched",
	async () => {
		let root = base();
		let target = join(root, "someone's");
		mkdirSync(target);
		let before = access(target);
		let closed = join(root, "closed");
		mkdirSync(closed);
		let link = join(closed, "state-link");
		symlinkSync(target, link, "junction");
		execFileSync(ICACLS, [closed, "/deny", `*${currentUserSid()}:(W)`, "/q"]);
		try {
			for (let state of [link, join(link, "chopin", "connector")]) {
				expect(() => checkStatePath(state)).toThrow("is a link");
				await expect(secureState(state)).rejects.toThrow("is a link");
			}
		} finally {
			execFileSync(ICACLS, [closed, "/remove:d", `*${currentUserSid()}`, "/q"]);
		}
		expect(readdirSync(target)).toEqual([]);
		expect(access(target)).toBe(before);
		checkStatePath(join(root, "not-there-yet", "connector"));
		checkStatePath(join(process.env.SystemRoot || "C:\\Windows", "System32"));
		checkStatePath(join(userHome(), ".local", "state", "chopin", "connector"));
	},
);

test.skipIf(!windows)(
	"a state folder in one every account may change, as one under C:\\tools, is refused, and one at C:\\'s top is moved aside, empty as it is, and made again",
	async () => {
		let tools = join("C:\\", `chopin-tools-${process.pid}`);
		made.push(tools);
		mkdirSync(tools);
		expect(access(tools)).toMatch(/Authenticated Users:\(I\)\(M\)/);
		let state = join(tools, "chopin", "state");
		await expect(secureState(state)).rejects.toThrow(
			`Other Windows accounts may rename or replace what chopin would make in ${tools}`,
		);
		expect(readdirSync(tools)).toEqual([]);
		expect(() => checkStatePath(join(tools, "state"))).toThrow("may rename or replace");
		// Others could change it, so another account may hold it open, to write in it later.
		let moved = (await secureState(tools).catch(error => error)) as Error;
		let aside = /it moved it to (.+?), for you to look at/.exec(moved.message)?.[1];
		if (aside) made.push(aside);
		expect(moved.message).toContain(`Other Windows accounts could change ${tools}`);
		expect(aside && readdirSync(aside)).toEqual([]);
		expect(access(tools)).not.toMatch(/Authenticated Users/);
		await secureState(tools);
	},
);

test("a verdict a crash left empty or half written, or not one at all, says others could change the folder, and never throws", () => {
	let file = join(base(), "verdict");
	expect(readVerdict(file)).toEqual({ reach: "none" });
	for (let kept of ["", '{"reach":"re', "null", "[]", '"read"', '{"reach":"read","old":5}']) {
		writeFileSync(file, kept);
		expect(readVerdict(file)).toEqual({ reach: "write" });
	}
	writeFileSync(file, '{"reach":"read"}');
	expect(readVerdict(file)).toEqual({ reach: "read" });
	let found = {
		reach: "write" as const,
		old: "1:2:3",
		aside: "C:\\state.untrusted-1",
		fresh: "1:2:4",
	};
	writeFileSync(file, JSON.stringify({ ...found, more: true }));
	expect(readVerdict(file)).toEqual(found);
	rmSync(file);
	mkdirSync(file);
	expect(readVerdict(file)).toEqual({ reach: "write" });
});

test("a verdict being written as chopin stops, between making its file and writing it, leaves the one kept before", () => {
	let file = join(base(), "verdict");
	writeVerdict(file, { reach: "read" });
	let writes = spyOn(fs, "writeSync").mockImplementation(() => {
		throw new Error("chopin stopped");
	});
	try {
		expect(() => writeVerdict(file, { reach: "write", old: "1:2:3" })).toThrow("chopin stopped");
	} finally {
		writes.mockRestore();
	}
	expect(readVerdict(file)).toEqual({ reach: "read" });
	writeVerdict(file, { reach: "write", old: "1:2:3" });
	expect(readVerdict(file)).toEqual({ reach: "write", old: "1:2:3" });
	expect(readdirSync(join(file, ".."))).toEqual(["verdict"]);
});

test.skipIf(!windows)(
	"what was found of a state folder is kept in the profile, privately, until chopin acted on it",
	() => {
		let state = join(base(), "state");
		expect(stateVerdicts.recall(state)).toEqual({ reach: "none" });
		let aside = stateVerdicts.aside(state);
		expect(aside.startsWith(join(process.env.LOCALAPPDATA!, "chopin", "state-verdicts"))).toBe(
			true,
		);
		expect(stateVerdicts.aside(state)).not.toBe(aside);
		let verdict = { reach: "write" as const, old: "1:2:3", aside, fresh: "4:5:6" };
		stateVerdicts.remember(state, verdict);
		expect(stateVerdicts.recall(state.toUpperCase())).toEqual(verdict);
		let folder = join(process.env.LOCALAPPDATA!, "chopin", "state-verdicts");
		expect(access(folder)).not.toMatch(/Authenticated Users|BUILTIN\\Users|Everyone/);
		stateVerdicts.forget(state);
		expect(stateVerdicts.recall(state)).toEqual({ reach: "none" });
	},
);

test.skipIf(!windows)(
	"a chopin that stopped between finding a state folder others could change and protecting it moves it aside its user's alone",
	async () => {
		let state = join("C:\\", `chopin-state-stopped-${process.pid}`);
		made.push(state);
		mkdirSync(join(state, "runs"), { recursive: true });
		writeFileSync(machineFile(state), "{}");
		expect(access(state)).toMatch(/Authenticated Users/);
		let aside = stateVerdicts.aside(state);
		made.push(aside);
		stateVerdicts.remember(state, { reach: "write", old: folderId(state)!, aside });
		let refused = (await secureState(state).catch(error => error)) as Error;
		expect(refused.message).toContain(`it moved it to ${aside}`);
		expect(readdirSync(aside).sort()).toEqual(["machine.json", "runs"]);
		expect(access(aside)).not.toMatch(/Authenticated Users|BUILTIN\\Users|Everyone|\(I\)/);
		expect(access(join(aside, "machine.json"))).not.toMatch(/Authenticated Users|BUILTIN\\Users/);
		expect(readdirSync(state)).toEqual([]);
		expect(stateVerdicts.recall(state)).toEqual({ reach: "none" });
	},
);

test.skipIf(!windows || !administrator())(
	"another account's folder at the state folder's path is never moved where chopin keeps its own",
	async () => {
		let state = join(base(), "state");
		mkdirSync(state);
		writeFileSync(join(state, "theirs"), "");
		let aside = stateVerdicts.aside(state);
		stateVerdicts.remember(state, { reach: "write", old: folderId(state)!, aside });
		execFileSync(ICACLS, [state, "/setowner", "*S-1-5-32-545", "/q"]);
		try {
			await expect(secureState(state)).rejects.toThrow("belongs to another Windows user");
			expect(readdirSync(state)).toEqual(["theirs"]);
			expect(folderId(aside)).toBeUndefined();
		} finally {
			stateVerdicts.forget(state);
		}
	},
);

test.skipIf(!windows)(
	"a state folder chopin makes is private from the call that makes it, so one new at C:\\'s top is chopin's, never moved aside",
	async () => {
		let made1 = join("C:\\", `chopin-made-${process.pid}`);
		made.push(made1);
		makeStateFolder(made1);
		let said = access(made1);
		expect(said).not.toContain("(I)");
		expect(said).not.toMatch(/Authenticated Users|BUILTIN\\Users|Everyone/);
		let fresh = join("C:\\", `chopin-fresh-${process.pid}`);
		made.push(fresh);
		await secureState(fresh);
		expect(access(fresh)).not.toMatch(/Authenticated Users|BUILTIN\\Users|Everyone/);
		expect(stateVerdicts.recall(fresh)).toEqual({ reach: "none" });
		expect(readdirSync(fresh)).toEqual([]);
	},
);

test.skipIf(!windows)(
	"a state folder chopin would have to make folders for where every account may change them is refused before any is made",
	async () => {
		let top = join("C:\\", `chopin-new-${process.pid}`);
		made.push(top);
		await expect(secureState(join(top, "a", "b"))).rejects.toThrow("may rename or replace");
		expect(folderId(top)).toBeUndefined();
	},
);

const LINK_WITHOUT_PRIVILEGES = `
const { dlopen, FFIType, ptr } = require("bun:ffi");
const { GetCurrentProcess } = dlopen("kernel32.dll", {
	GetCurrentProcess: { args: [], returns: FFIType.ptr },
}).symbols;
const { OpenProcessToken, AdjustTokenPrivileges } = dlopen("advapi32.dll", {
	OpenProcessToken: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
	AdjustTokenPrivileges: {
		args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
		returns: FFIType.i32,
	},
}).symbols;
const token = new BigUint64Array(1);
if (!OpenProcessToken(GetCurrentProcess(), 0x28, ptr(token))) throw new Error("no token");
if (!AdjustTokenPrivileges(Number(token[0]), 1, null, 0, null, null)) throw new Error("privileges kept");
try {
	require("fs").linkSync(process.env.CHOPIN_LINK_FROM, process.env.CHOPIN_LINK_TO);
	console.log("linked");
} catch (error) {
	console.log(error.code);
}
`;

test.skipIf(!windows)("a file its account may only read can't be given a second name", () => {
	let folder = base();
	let file = join(folder, "read-only");
	writeFileSync(file, "token");
	execFileSync(ICACLS, [file, "/inheritance:r", "/grant:r", "*S-1-1-0:(R)", "/q"]);
	execFileSync(ICACLS, [
		file,
		"/remove",
		"*S-1-5-18",
		"*S-1-5-32-544",
		`*${currentUserSid()}`,
		"/q",
	]);
	let linked = Bun.spawnSync([process.execPath, "-e", LINK_WITHOUT_PRIVILEGES], {
		env: { ...process.env, CHOPIN_LINK_FROM: file, CHOPIN_LINK_TO: join(folder, "second") },
	});
	expect(linked.stderr.toString()).toBe("");
	expect(linked.stdout.toString().trim()).toBe("EPERM");
	expect(readdirSync(folder)).toEqual(["read-only"]);
});
