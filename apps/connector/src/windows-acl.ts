import { dlopen, FFIType, ptr, read } from "bun:ffi";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import { userHome } from "./home";
import { writeWhole } from "./whole-file";

/**
 * Folders the connector keeps on Windows, made and checked without following links: a folder is
 * made with its protected access in the one call that makes it, so there is no moment at which it
 * has the access of where it is, and a folder already there is opened as itself, never as what a
 * link in its place leads to, and refused unless it is a folder of the connector's user's, of
 * SYSTEM's or of the Administrators'.
 */

/** SYSTEM and the Administrators, who may own what the connector keeps besides its own user. */
const TRUSTED = ["S-1-5-18", "S-1-5-32-544"];

/**
 * CREATOR OWNER and OWNER RIGHTS, which an access may name besides those: they stand for whoever
 * owns what is in the folder, which only those three may make.
 */
const OWNERS = ["S-1-3-0", "S-1-3-4"];

/** `FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE | DELETE`: what Modify grants. */
const MODIFY = "0x1301bf";

let calls: ReturnType<typeof open> | undefined;

function open() {
	let kernel32 = dlopen("kernel32.dll", {
		CreateDirectoryW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
		CreateFileW: {
			args: [
				FFIType.ptr,
				FFIType.u32,
				FFIType.u32,
				FFIType.ptr,
				FFIType.u32,
				FFIType.u32,
				FFIType.ptr,
			],
			returns: FFIType.ptr,
		},
		GetFileInformationByHandle: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
		GetFileAttributesW: { args: [FFIType.ptr], returns: FFIType.u32 },
		GetLongPathNameW: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
		GetFinalPathNameByHandleW: {
			args: [FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.u32],
			returns: FFIType.u32,
		},
		SetFileInformationByHandle: {
			args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32],
			returns: FFIType.i32,
		},
		GetLastError: { args: [], returns: FFIType.u32 },
		GetCurrentProcess: { args: [], returns: FFIType.ptr },
		CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
		LocalFree: { args: [FFIType.ptr], returns: FFIType.ptr },
	}).symbols;
	let advapi32 = dlopen("advapi32.dll", {
		ConvertStringSecurityDescriptorToSecurityDescriptorW: {
			args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
			returns: FFIType.i32,
		},
		ConvertSidToStringSidW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
		ConvertSecurityDescriptorToStringSecurityDescriptorW: {
			args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.ptr],
			returns: FFIType.i32,
		},
		GetSecurityInfo: {
			args: [
				FFIType.ptr,
				FFIType.i32,
				FFIType.u32,
				FFIType.ptr,
				FFIType.ptr,
				FFIType.ptr,
				FFIType.ptr,
				FFIType.ptr,
			],
			returns: FFIType.u32,
		},
		SetKernelObjectSecurity: {
			args: [FFIType.ptr, FFIType.u32, FFIType.ptr],
			returns: FFIType.i32,
		},
		GetKernelObjectSecurity: {
			args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr],
			returns: FFIType.i32,
		},
		GetSecurityDescriptorDacl: {
			args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
			returns: FFIType.i32,
		},
		GetAce: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
		SetSecurityInfo: {
			args: [
				FFIType.ptr,
				FFIType.i32,
				FFIType.u32,
				FFIType.ptr,
				FFIType.ptr,
				FFIType.ptr,
				FFIType.ptr,
			],
			returns: FFIType.u32,
		},
		DeleteAce: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
		EqualSid: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
		ConvertStringSidToSidW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
		LookupAccountSidW: {
			args: [
				FFIType.ptr,
				FFIType.ptr,
				FFIType.ptr,
				FFIType.ptr,
				FFIType.ptr,
				FFIType.ptr,
				FFIType.ptr,
			],
			returns: FFIType.i32,
		},
		OpenProcessToken: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
		GetTokenInformation: {
			args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr],
			returns: FFIType.i32,
		},
	}).symbols;
	return { ...kernel32, ...advapi32 };
}

function api() {
	return calls ??= open();
}

/** A string as Windows' wide-character calls take it: UTF-16, ending in a NUL. */
function wide(text: string) {
	return Buffer.from(`${text}\0`, "utf16le");
}

/**
 * The UTF-16 string, ending in a NUL, at `at`, read a unit at a time, `most` units at most; "" for a
 * null pointer.
 */
function wideAt(at: number, most = 256) {
	if (!at) return "";
	let units: number[] = [];
	for (let offset = 0; units.length < most; offset += 2) {
		let unit = read.u16(at as never, offset);
		if (!unit) break;
		units.push(unit);
	}
	return String.fromCharCode(...units);
}

/** Whether a call answered a handle: never null, nor `INVALID_HANDLE_VALUE` (all bits set). */
function valid(handle: unknown) {
	return !!handle && Number(handle) < Number.MAX_SAFE_INTEGER;
}

/** The SID at `sid`, as text. */
function sidText(sid: number) {
	let k = api();
	let text = new BigUint64Array(1);
	if (!k.ConvertSidToStringSidW(sid as never, ptr(text))) return undefined;
	try {
		return wideAt(Number(text[0]));
	} finally {
		k.LocalFree(Number(text[0]) as never);
	}
}

let me: string | undefined;

/** The SID of the user this process runs as. */
export function currentUserSid(): string {
	if (me) return me;
	let k = api();
	let token = new BigUint64Array(1);
	// TOKEN_QUERY.
	if (!k.OpenProcessToken(k.GetCurrentProcess(), 0x8, ptr(token))) {
		throw new Error(`Couldn't read which Windows user chopin runs as (${k.GetLastError()}).`);
	}
	try {
		// TokenUser: a SID_AND_ATTRIBUTES whose first field is the SID's address, in this buffer.
		let user = new BigUint64Array(64);
		let size = new Uint32Array(1);
		if (
			!k.GetTokenInformation(Number(token[0]) as never, 1, ptr(user), user.byteLength, ptr(size))
		) {
			throw new Error(`Couldn't read which Windows user chopin runs as (${k.GetLastError()}).`);
		}
		let sid = sidText(Number(user[0]));
		if (!sid) throw new Error("Couldn't read which Windows user chopin runs as.");
		return me = sid;
	} finally {
		k.CloseHandle(Number(token[0]) as never);
	}
}

/**
 * The access the connector's folders are made with: its user, SYSTEM and the Administrators, and
 * everything in it inheriting that. Whoever makes something in it may only Modify it as its owner
 * (`OWNER RIGHTS`), never change who may reach it, so an agent lent a folder can't keep the
 * connector out of what it makes there.
 */
export function privateSddl(user = currentUserSid()) {
	return `D:P(A;OICI;FA;;;${user})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;${MODIFY};;;OW)`;
}

/** A security descriptor made from `sddl`, for as long as `f` runs. */
function withDescriptor<T>(sddl: string, f: (descriptor: number) => T): T {
	let k = api();
	let descriptor = new BigUint64Array(1);
	let text = wide(sddl);
	if (
		!k.ConvertStringSecurityDescriptorToSecurityDescriptorW(ptr(text), 1, ptr(descriptor), null)
	) {
		throw new Error(`Couldn't make the access ${sddl} (${k.GetLastError()}).`);
	}
	try {
		return f(Number(descriptor[0]));
	} finally {
		k.LocalFree(Number(descriptor[0]) as never);
	}
}

/**
 * Opens `path` as itself, never what a link there leads to, and checks it is a folder owned by the
 * connector's user, SYSTEM or the Administrators; runs `f` with the handle. `access` is what the
 * handle is opened for, `READ_CONTROL` at least.
 */
function asOwnFolder<T>(path: string, access: number, f: (handle: number) => T): T {
	let k = api();
	let name = wide(path);
	// FILE_SHARE_READ | WRITE | DELETE, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS (a folder) |
	// FILE_FLAG_OPEN_REPARSE_POINT (the link itself).
	let handle = k.CreateFileW(ptr(name), access, 0x7, null, 3, 0x02000000 | 0x00200000, null);
	if (!valid(handle)) {
		let error = k.GetLastError();
		throw new Error(
			error === 2 || error === 3
				? `${path} isn't there.`
				: `Couldn't open ${path} (Windows error ${error}).`,
		);
	}
	try {
		// BY_HANDLE_FILE_INFORMATION: its attributes come first.
		let info = new Uint32Array(13);
		if (!k.GetFileInformationByHandle(handle, ptr(info))) {
			throw new Error(`Couldn't read what ${path} is (Windows error ${k.GetLastError()}).`);
		}
		// FILE_ATTRIBUTE_REPARSE_POINT, FILE_ATTRIBUTE_DIRECTORY.
		if (info[0]! & 0x400) throw new Error(`${path} is a link, which chopin never follows.`);
		if (!(info[0]! & 0x10)) throw new Error(`${path} isn't a folder.`);
		let owner = new BigUint64Array(1);
		let descriptor = new BigUint64Array(1);
		// SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION.
		let error = k.GetSecurityInfo(handle, 1, 0x1, ptr(owner), null, null, null, ptr(descriptor));
		if (error) throw new Error(`Couldn't read who owns ${path} (Windows error ${error}).`);
		let sid: string | undefined;
		try {
			sid = sidText(Number(owner[0]));
		} finally {
			k.LocalFree(Number(descriptor[0]) as never);
		}
		if (!sid || ![currentUserSid(), ...TRUSTED].includes(sid)) {
			throw new Error(
				`${path} belongs to another Windows user (${sid ?? "unknown"}), so chopin won't use it.`,
			);
		}
		return f(handle as number);
	} finally {
		k.CloseHandle(handle);
	}
}

/** Checks that `path` is a folder of the connector's user's (or SYSTEM's, or the Administrators'), not a link. */
export function checkOwnFolder(path: string) {
	// READ_CONTROL.
	asOwnFolder(path, 0x20000, () => {});
}

/**
 * Makes `path` a folder with the connector's private access (`privateSddl`), in the call that makes
 * it. One already there is refused unless `there`, when it must be the connector's own folder (see
 * `checkOwnFolder`), and is given that access, which what is in it isn't (its own is kept).
 */
export function makePrivateFolder(path: string, there = false) {
	let k = api();
	withDescriptor(privateSddl(), descriptor => {
		// SECURITY_ATTRIBUTES: its length, the descriptor's address, and no inheritable handle.
		let attributes = Buffer.alloc(24);
		attributes.writeUInt32LE(24, 0);
		attributes.writeBigUInt64LE(BigInt(descriptor), 8);
		let name = wide(path);
		if (k.CreateDirectoryW(ptr(name), ptr(attributes))) return;
		let error = k.GetLastError();
		// ERROR_ALREADY_EXISTS.
		if (error !== 183) throw new Error(`Couldn't make ${path} (Windows error ${error}).`);
		if (!there) throw new Error(`${path} is there already, so chopin won't use it.`);
		// READ_CONTROL | WRITE_DAC; DACL_SECURITY_INFORMATION, set on this handle alone.
		asOwnFolder(path, 0x20000 | 0x40000, handle => {
			if (!k.SetKernelObjectSecurity(handle as never, 0x4, descriptor as never)) {
				throw new Error(`Couldn't make ${path} chopin's own (Windows error ${k.GetLastError()}).`);
			}
		});
	});
}

/** The SID `sid` as Windows takes one, for as long as `f` runs. */
function withSid<T>(sid: string, f: (sid: number) => T): T {
	let k = api();
	let at = new BigUint64Array(1);
	let text = wide(sid);
	if (!k.ConvertStringSidToSidW(ptr(text), ptr(at))) {
		throw new Error(`${sid} isn't a SID (Windows error ${k.GetLastError()}).`);
	}
	try {
		return f(Number(at[0]));
	} finally {
		k.LocalFree(Number(at[0]) as never);
	}
}

/**
 * Whether Windows still knows `sid` as an account's or a group's. A group deleted since it was lent
 * a folder isn't (`ERROR_NONE_MAPPED`); Windows never gives its SID to another.
 */
export function sidKnown(sid: string) {
	let k = api();
	return withSid(sid, at => {
		let name = new Uint16Array(256);
		let domain = new Uint16Array(256);
		let sizes = new Uint32Array([256, 256]);
		let use = new Uint32Array(1);
		if (
			k.LookupAccountSidW(
				null,
				at as never,
				ptr(name),
				ptr(sizes),
				ptr(domain),
				ptr(sizes, 4),
				ptr(use),
			)
		) {
			return true;
		}
		// ERROR_NONE_MAPPED: no account or group has it. Any other answer leaves it known.
		return k.GetLastError() !== 1332;
	});
}

/**
 * Takes every entry naming `sid` out of `path`'s own access, through a handle to the folder itself
 * (never what a link in its place leads to), as `lend` gave it: for a SID Windows no longer knows,
 * which icacls can't name. Answers how many went. What the folder holds keeps the entries it
 * inherited of them, which name no one once Windows no longer knows the SID.
 */
export function takeSid(path: string, sid: string) {
	let k = api();
	return withSid(sid, at =>
		// READ_CONTROL | WRITE_DAC; DACL_SECURITY_INFORMATION, read and set on this handle alone.
		asOwnFolder(path, 0x20000 | 0x40000, handle => {
			let size = new Uint32Array(1);
			k.GetKernelObjectSecurity(handle as never, 0x4, null, 0, ptr(size));
			if (!size[0]) {
				throw new Error(`Couldn't read ${path}'s access (Windows error ${k.GetLastError()}).`);
			}
			let descriptor = new Uint8Array(size[0]);
			if (
				!k.GetKernelObjectSecurity(handle as never, 0x4, ptr(descriptor), size[0]!, ptr(size))
			) {
				throw new Error(`Couldn't read ${path}'s access (Windows error ${k.GetLastError()}).`);
			}
			let present = new Int32Array(1);
			let acl = new BigUint64Array(1);
			let defaulted = new Int32Array(1);
			if (!k.GetSecurityDescriptorDacl(ptr(descriptor), ptr(present), ptr(acl), ptr(defaulted))) {
				throw new Error(`Couldn't read ${path}'s access (Windows error ${k.GetLastError()}).`);
			}
			if (!present[0] || !acl[0]) return 0;
			let list = Number(acl[0]);
			let removed = 0;
			// ACL: its revision, a byte, its size, then how many entries it holds.
			// Each entry looked at and taken out of this copy, and only a whole edit set: one Windows won't
			// read or delete leaves the folder's access as it was.
			let failed = (what: string) =>
				new Error(`Couldn't ${what} ${path}'s access (Windows error ${k.GetLastError()}).`);
			for (let index = read.u16(list as never, 4) - 1; index >= 0; index--) {
				let entry = new BigUint64Array(1);
				if (!k.GetAce(list as never, index, ptr(entry))) throw failed("read");
				let ace = Number(entry[0]);
				// ACCESS_ALLOWED_ACE or ACCESS_DENIED_ACE, not inherited: its header, its mask, its SID.
				let type = read.u8(ace as never, 0);
				let inherited = read.u8(ace as never, 1) & 0x10;
				if ((type !== 0 && type !== 1) || inherited) continue;
				if (!k.EqualSid((ace + 8) as never, at as never)) continue;
				if (!k.DeleteAce(list as never, index)) throw failed("change");
				removed++;
			}
			if (removed && !k.SetKernelObjectSecurity(handle as never, 0x4, ptr(descriptor))) {
				throw new Error(`Couldn't change ${path}'s access (Windows error ${k.GetLastError()}).`);
			}
			return removed;
		}));
}

/**
 * What changes a folder or a file, or what is in a folder: FILE_WRITE_DATA (adding a file),
 * FILE_APPEND_DATA (adding a folder), FILE_DELETE_CHILD, DELETE, WRITE_DAC, WRITE_OWNER,
 * GENERIC_ALL and GENERIC_WRITE.
 */
const WRITES = 0x2 | 0x4 | 0x40 | 0x10000 | 0x40000 | 0x80000 | 0x10000000 | 0x40000000;

/** What lets one see a folder or a file and nothing of it: FILE_READ_ATTRIBUTES and SYNCHRONIZE. */
const SEES = 0x80 | 0x100000;

/** How far others may reach a folder or a file, or what a folder holds: not at all, to read, or to change. */
export type Reach = "none" | "read" | "write";

/**
 * The owner and the access of what `handle` opens, for as long as `f` runs: the owner's SID as
 * text, and the address of its access list, 0 for none at all.
 */
function withSecurity<T>(
	handle: number,
	path: string,
	f: (owner: string | undefined, acl: number) => T,
) {
	let k = api();
	let owner = new BigUint64Array(1);
	let acl = new BigUint64Array(1);
	let descriptor = new BigUint64Array(1);
	// SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION.
	let error = k.GetSecurityInfo(
		handle as never,
		1,
		0x1 | 0x4,
		ptr(owner),
		null,
		ptr(acl),
		null,
		ptr(descriptor),
	);
	if (error) throw new Error(`Couldn't read ${path}'s access (Windows error ${error}).`);
	try {
		return f(sidText(Number(owner[0])), Number(acl[0]));
	} finally {
		k.LocalFree(Number(descriptor[0]) as never);
	}
}

/**
 * Each entry of the access list at `acl`, in order: its kind (ACCESS_ALLOWED_ACE 0,
 * ACCESS_DENIED_ACE 1, others), its flags, its mask, and, for those two kinds, its SID as text.
 */
function* entries(acl: number, path: string) {
	let k = api();
	// ACL: its revision, a byte, its size, then how many entries it holds.
	for (let index = 0; index < read.u16(acl as never, 4); index++) {
		let entry = new BigUint64Array(1);
		if (!k.GetAce(acl as never, index, ptr(entry))) {
			throw new Error(`Couldn't read ${path}'s access (Windows error ${k.GetLastError()}).`);
		}
		let ace = Number(entry[0]);
		// Its header (kind, flags, size), its mask, then its SID.
		let type = read.u8(ace as never, 0);
		yield {
			type,
			flags: read.u8(ace as never, 1),
			mask: read.u32(ace as never, 4),
			sid: type === 0 || type === 1 ? sidText(ace + 8) : undefined,
		};
	}
}

/**
 * How far the access of what `handle` opens lets anyone but chopin's user, SYSTEM and the
 * Administrators reach it, or what it holds: an entry letting another in, inherited or not, to
 * change it (`WRITES`) or else to read it, or no access list at all. An entry of a kind this
 * doesn't read counts as letting another change it.
 */
function othersReach(handle: number, path: string): Reach {
	let own = new Set([currentUserSid(), ...TRUSTED, ...OWNERS]);
	return withSecurity(handle, path, (_owner, acl) => {
		if (!acl) return "write";
		let reach: Reach = "none";
		for (let entry of entries(acl, path)) {
			if (entry.type === 1) continue;
			if (entry.type !== 0) return "write";
			if (entry.sid && own.has(entry.sid)) continue;
			if (entry.mask & WRITES) return "write";
			// One that lets others see attributes alone, as `letEveryoneSee` gives, reads nothing.
			if (!(entry.mask & ~SEES)) continue;
			reach = "read";
		}
		return reach;
	});
}

/** BUILTIN\\Users: every account that signs in to this machine, a launch's among them. */
const USERS = "S-1-5-32-545";

/**
 * Lets every account see the folder `path` itself, its attributes alone: neither what is in it nor
 * what its names are. Set through a handle to the folder itself, never what a link in its place
 * leads to, and on it alone, so nothing in it changes. Node finds where a folder really is by reading
 * the attributes of every folder it is in, which in a profile no other account may. Answers false,
 * changing nothing, for one that isn't a folder of chopin's (its user's, SYSTEM's or the
 * Administrators', as `checkOwnFolder` takes them): another's, one whose access it may not change, a
 * link, or one reached through a link on the way (`opensAsNamed`).
 */
export function letEveryoneSee(path: string): boolean {
	let k = api();
	let name = wide(path);
	// READ_CONTROL | WRITE_DAC; FILE_SHARE_READ | WRITE | DELETE, OPEN_EXISTING,
	// FILE_FLAG_BACKUP_SEMANTICS (a folder) | FILE_FLAG_OPEN_REPARSE_POINT (the link itself).
	let handle = k.CreateFileW(
		ptr(name),
		0x20000 | 0x40000,
		0x7,
		null,
		3,
		0x02000000 | 0x00200000,
		null,
	);
	if (!valid(handle)) {
		let error = k.GetLastError();
		// ERROR_ACCESS_DENIED.
		if (error === 5) return false;
		throw new Error(`Couldn't open ${path} (Windows error ${error}).`);
	}
	try {
		// BY_HANDLE_FILE_INFORMATION: its attributes come first.
		let info = new Uint32Array(13);
		if (!k.GetFileInformationByHandle(handle, ptr(info))) {
			throw new Error(`Couldn't read what ${path} is (Windows error ${k.GetLastError()}).`);
		}
		// A folder (FILE_ATTRIBUTE_DIRECTORY), not a link (FILE_ATTRIBUTE_REPARSE_POINT).
		if ((info[0]! & 0x410) !== 0x10) return false;
		if (!opensAsNamed(handle as number, path)) return false;
		let owner = new BigUint64Array(1);
		let acl = new BigUint64Array(1);
		let descriptor = new BigUint64Array(1);
		// SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION.
		let error = k.GetSecurityInfo(
			handle,
			1,
			0x1 | 0x4,
			ptr(owner),
			null,
			ptr(acl),
			null,
			ptr(descriptor),
		);
		if (error) throw new Error(`Couldn't read ${path}'s access (Windows error ${error}).`);
		try {
			if (![currentUserSid(), ...TRUSTED].includes(sidText(Number(owner[0])) ?? "")) return false;
			// None at all lets everyone in already.
			if (!acl[0]) return true;
			for (let entry of entries(Number(acl[0]), path)) {
				// Not INHERIT_ONLY_ACE: it applies to the folder itself.
				if (entry.type === 0 && entry.sid === USERS && !(entry.flags & 0x8) && entry.mask & 0x80) {
					return true;
				}
			}
			let text = new BigUint64Array(1);
			let length = new Uint32Array(1);
			// SDDL_REVISION_1, DACL_SECURITY_INFORMATION.
			if (
				!k.ConvertSecurityDescriptorToStringSecurityDescriptorW(
					Number(descriptor[0]) as never,
					1,
					0x4,
					ptr(text),
					ptr(length),
				)
			) {
				throw new Error(`Couldn't read ${path}'s access (Windows error ${k.GetLastError()}).`);
			}
			let sddl: string;
			try {
				sddl = wideAt(Number(text[0]), length[0]! + 1);
			} finally {
				k.LocalFree(Number(text[0]) as never);
			}
			withDescriptor(seeing(sddl), made => {
				// DACL_SECURITY_INFORMATION, set on this handle alone: Windows passes nothing on to what is in it.
				if (!k.SetKernelObjectSecurity(handle as never, 0x4, made as never)) {
					throw new Error(
						`Couldn't let every account see ${path} (Windows error ${k.GetLastError()}).`,
					);
				}
			});
			return true;
		} finally {
			k.LocalFree(Number(descriptor[0]) as never);
		}
	} finally {
		k.CloseHandle(handle);
	}
}

/**
 * Whether `handle` opens the folder `path` names, by the way it names: Windows follows a link in any
 * folder on the way to the last, so what it opened is where its final path, as Windows resolves it,
 * is `path` in full (its long form, as an 8.3 name would differ), letter for letter: in a folder
 * whose names Windows tells apart by case, a name that differs only in case is another folder. Both
 * are read as extended-length paths (`\\?\C:\…`), however `path` is spelled.
 */
function opensAsNamed(handle: number, path: string) {
	let k = api();
	let text = (units: Uint16Array, length: number) =>
		Buffer.from(units.buffer, 0, length * 2).toString("utf16le");
	let named = new Uint16Array(32_768);
	let long = k.GetLongPathNameW(ptr(wide(path)), ptr(named), named.length);
	if (!long || long >= named.length) return false;
	let opened = new Uint16Array(32_768);
	// FILE_NAME_NORMALIZED | VOLUME_NAME_DOS: `\\?\C:\…`.
	let final = k.GetFinalPathNameByHandleW(handle as never, ptr(opened), opened.length, 0);
	if (!final || final >= opened.length) return false;
	let asked = text(named, long);
	return text(opened, final) === (asked.startsWith("\\\\?\\") ? asked : `\\\\?\\${asked}`);
}

/**
 * The access `sddl` (`D:`, its flags, then its entries) with one more entry, letting every account
 * read the folder's attributes, on it alone (`(A;;0x80;;;BU)`): after the folder's own entries and
 * before those it inherits (`ID`), the order Windows keeps them in. An access that takes part in
 * Windows' automatic inheritance (`AI`) asks to keep doing so (`AR`), which Windows otherwise
 * drops as the access is set on a handle; it carries nothing to what is in the folder by that.
 */
function seeing(sddl: string) {
	let entries = sddl.indexOf("(");
	let flags = sddl.slice(2, entries < 0 ? sddl.length : entries);
	if (flags.includes("AI") && !flags.includes("AR")) {
		sddl = `D:${flags.replace("AI", "ARAI")}${entries < 0 ? "" : sddl.slice(entries)}`;
	}
	let at = sddl.length;
	let depth = 0;
	let start = 0;
	for (let index = sddl.indexOf("("); index >= 0 && index < sddl.length; index++) {
		let char = sddl[index];
		if (char === "(" && depth++ === 0) start = index;
		if (char !== ")" || --depth !== 0) continue;
		// Its kind, then its flags, each two letters.
		let flags = sddl.slice(start + 1, index).split(";")[1] ?? "";
		if (flags.match(/../g)?.includes("ID")) {
			at = start;
			break;
		}
	}
	return `${sddl.slice(0, at)}(A;;0x80;;;BU)${sddl.slice(at)}`;
}

/** TrustedInstaller, which owns Windows' own folders, as C:\'s may be. */
const INSTALLER = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";

/** What takes a folder away: DELETE, WRITE_DAC, WRITE_OWNER and GENERIC_ALL. */
const REMOVES = 0x10000 | 0x40000 | 0x80000 | 0x10000000;

/**
 * Whether an account other than chopin's user, SYSTEM, the Administrators or TrustedInstaller may do
 * any of `rights` to the folder `path` itself: it owns it, so may change its access, or an entry of
 * its access that applies to the folder itself lets it. One whose access chopin may not read
 * counts as letting them.
 */
function othersMay(path: string, rights: number, toFolders = false) {
	let k = api();
	let name = wide(path);
	// READ_CONTROL; FILE_SHARE_READ | WRITE | DELETE, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS |
	// FILE_FLAG_OPEN_REPARSE_POINT.
	let handle = k.CreateFileW(ptr(name), 0x20000, 0x7, null, 3, 0x02000000 | 0x00200000, null);
	if (!valid(handle)) return true;
	try {
		let trusted = new Set([currentUserSid(), ...TRUSTED, INSTALLER, "S-1-3-4"]);
		return withSecurity(handle as number, path, (owner, acl) => {
			if (!acl || !owner || !trusted.has(owner)) return true;
			for (let entry of entries(acl, path)) {
				// INHERIT_ONLY_ACE applies to what the folder holds, not to it; CONTAINER_INHERIT_ACE
				// to the folders made in it.
				if (toFolders ? !(entry.flags & 0x2) : entry.flags & 0x8) continue;
				if (!(entry.mask & rights) || entry.type === 1) continue;
				if (entry.type !== 0 || !entry.sid || !trusted.has(entry.sid)) return true;
			}
			return false;
		});
	} finally {
		k.CloseHandle(handle);
	}
}

/**
 * Refuses chopin's state folder `path`, as given, unless nothing on its way can lead chopin, or
 * the token, anywhere else: neither it nor any folder it is in is a link (a junction or a symbolic
 * link), and no other account may take any folder it is in away, nor put another in its place. That
 * is, none may delete, rename, or change the access of a folder it is in (DELETE, WRITE_DAC,
 * WRITE_OWNER, owning it), nor delete what that folder's own parent holds (FILE_DELETE_CHILD), up to
 * the volume. A folder under C:\'s top made by a person, as C:\tools, lets every account change it,
 * so it is refused; one at C:\'s top itself, or under the profile, is not. What isn't there yet is
 * checked once it is made, and before, by the deepest folder that is there: folders made in it
 * between it and the state folder, which itself is made private, would have its access for folders.
 */
export function checkStatePath(path: string) {
	let k = api();
	let chain: string[] = [];
	for (let at = resolve(path);; at = dirname(at)) {
		chain.push(at);
		if (dirname(at) === at) break;
	}
	let there = chain.map(at => k.GetFileAttributesW(ptr(wide(at))));
	for (let [index, at] of chain.entries()) {
		// INVALID_FILE_ATTRIBUTES for what isn't there yet; FILE_ATTRIBUTE_REPARSE_POINT.
		if (there[index] !== 0xffffffff && there[index]! & 0x400) {
			throw new Error(
				`${at} is a link, which chopin never follows to keep this machine's token. Give a folder `
					+ "under your profile with CHOPIN_HOME.",
			);
		}
	}
	let missing = there.findLastIndex(attributes => attributes === 0xffffffff);
	let deepest = chain[missing + 1];
	if (missing >= 0 && deepest) {
		let taken = othersMay(deepest, 0x40 | REMOVES)
			|| missing > 0 && othersMay(deepest, 0x40 | REMOVES, true);
		if (taken) {
			throw new Error(
				`Other Windows accounts may rename or replace what chopin would make in ${deepest}, on the way `
					+ `to ${path}, so chopin won't keep this machine's token there. Give a folder under your `
					+ "profile with CHOPIN_HOME.",
			);
		}
	}
	for (let [index, at] of chain.entries()) {
		let parent = chain[index + 1];
		if (!parent || there[index] === 0xffffffff) continue;
		// The state folder's own access is replaced as it is protected.
		let taken = index > 0 && othersMay(at, REMOVES)
			? at
			: othersMay(parent, 0x40 | REMOVES)
			? parent
			: "";
		if (taken) {
			throw new Error(
				`Other Windows accounts may rename or replace ${taken}, which ${path} is in, so chopin won't `
					+ "keep this machine's token there. Give a folder under your profile with CHOPIN_HOME.",
			);
		}
	}
}

/**
 * Makes `path`, chopin's state folder, which holds this machine's token, reachable by its user,
 * SYSTEM and the Administrators alone, and what is in it with it: its access protected, so nothing
 * of where it is reaches it (outside the profile, C:\'s every signed-in user's Modify, every launch's
 * account among them). Made where it isn't there yet. Set through a handle to the folder itself,
 * never what a link in its place leads to; Windows carries the change to what is inside, which
 * keeps its own entries (what chopin lends there). Answers how far others could reach it, or what
 * it holds, before (`Reach`), and tells `before` so before it changes it.
 */
export function protectStateFolder(
	path: string,
	before?: (reach: Reach, id: string) => void,
): Reach {
	try {
		mkdirSync(path, { recursive: true });
	} catch { /* Opened below, which says what is wrong. */ }
	// READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES.
	return asOwnFolder(path, 0x20000 | 0x40000 | 0x80, handle => {
		let reached = othersReach(handle, path);
		before?.(reached, identity(handle, path));
		makeStateOwn(handle, path);
		return reached;
	});
}

/** The access of chopin's state folder: its user's, SYSTEM's and the Administrators', protected. */
function stateSddl() {
	return `D:P(A;OICI;FA;;;${currentUserSid()})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`;
}

/**
 * Gives the folder `handle` opens the state folder's access (`stateSddl`): SE_FILE_OBJECT,
 * DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, which Windows carries to what is
 * inside.
 */
function makeStateOwn(handle: number, path: string) {
	let k = api();
	let sddl = stateSddl();
	withDescriptor(sddl, descriptor => {
		let present = new Int32Array(1);
		let acl = new BigUint64Array(1);
		let defaulted = new Int32Array(1);
		if (!k.GetSecurityDescriptorDacl(descriptor as never, ptr(present), ptr(acl), ptr(defaulted))) {
			throw new Error(`Couldn't make the access ${sddl} (${k.GetLastError()}).`);
		}
		let error = k.SetSecurityInfo(
			handle as never,
			1,
			0x4 | 0x80000000,
			null,
			null,
			Number(acl[0]) as never,
			null,
		);
		if (error) throw new Error(`Couldn't make ${path} yours alone (Windows error ${error}).`);
	});
}

/** The identity of what `handle` opens on its volume: its volume's serial and its file index. */
function identity(handle: number, path: string) {
	let k = api();
	// BY_HANDLE_FILE_INFORMATION: its volume's serial eighth, its file index twelfth and thirteenth.
	let info = new Uint32Array(13);
	if (!k.GetFileInformationByHandle(handle as never, ptr(info))) {
		throw new Error(`Couldn't read what ${path} is (Windows error ${k.GetLastError()}).`);
	}
	return `${info[7]}:${info[11]}:${info[12]}`;
}

/** What is at a path in chopin's state folder (`stateEntry`). */
export type StateEntry = { owned: boolean; links: number; folder: boolean; reach: Reach };

/**
 * What is at `path`, read through a handle to it, never what a link there leads to: whether
 * chopin's user, SYSTEM or the Administrators own it, how many names it has, whether it is a
 * folder, and how far its own access lets others reach it. None where nothing is; one whose owner
 * chopin may not read is another's.
 */
export function stateEntry(path: string): StateEntry | undefined {
	let k = api();
	let name = wide(path);
	// READ_CONTROL | FILE_READ_ATTRIBUTES; FILE_SHARE_READ | WRITE | DELETE, OPEN_EXISTING,
	// FILE_FLAG_BACKUP_SEMANTICS (a folder too) | FILE_FLAG_OPEN_REPARSE_POINT (the link itself).
	let handle = k.CreateFileW(
		ptr(name),
		0x20000 | 0x80,
		0x7,
		null,
		3,
		0x02000000 | 0x00200000,
		null,
	);
	if (!valid(handle)) {
		let error = k.GetLastError();
		// ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND; ERROR_ACCESS_DENIED.
		if (error === 2 || error === 3) return undefined;
		if (error === 5) return { owned: false, links: 1, folder: false, reach: "write" };
		throw new Error(`Couldn't open ${path} (Windows error ${error}).`);
	}
	try {
		// BY_HANDLE_FILE_INFORMATION: its attributes first, how many names it has eleventh.
		let info = new Uint32Array(13);
		if (!k.GetFileInformationByHandle(handle, ptr(info))) {
			throw new Error(`Couldn't read what ${path} is (Windows error ${k.GetLastError()}).`);
		}
		let sid = withSecurity(handle as number, path, owner => owner);
		return {
			owned: !!sid && [currentUserSid(), ...TRUSTED].includes(sid),
			links: info[10]!,
			// FILE_ATTRIBUTE_DIRECTORY.
			folder: !!(info[0]! & 0x10),
			reach: othersReach(handle as number, path),
		};
	} finally {
		k.CloseHandle(handle);
	}
}

/**
 * What chopin found of a state folder before it protected it: how far others could reach it; and,
 * where they could change it, the identity of the folder it found (`old`, see `folderId`), the name
 * it moves that folder aside to (`aside`), where chopin never reads it, and the identity of the new
 * folder it made in its place (`fresh`), once it did.
 */
export type Verdict = { reach: Reach; old?: string; aside?: string; fresh?: string };

/**
 * What chopin found of each state folder (`Verdict`), kept until it acted on it, so a chopin that
 * stopped in between acts on it at its next start: in a folder of its own in the profile, which
 * only its user, SYSTEM and the Administrators may change. Old folders moved aside go there too,
 * when they are on its volume.
 */
export const stateVerdicts = {
	recall: (path: string) => readVerdict(verdictFile(path)),
	remember: (path: string, verdict: Verdict) => writeVerdict(verdictFile(path), verdict),
	forget(path: string) {
		rmSync(verdictFile(path), { force: true });
	},
	/**
	 * A new name, with a random part, for the old state folder `path` to be moved aside to: in the
	 * profile's private folder where that is on its volume, else beside it.
	 */
	aside(path: string) {
		let name = `untrusted-${randomBytes(8).toString("hex")}`;
		let profile = verdictFile(path);
		return parse(resolve(path)).root.toLowerCase() === parse(profile).root.toLowerCase()
			? `${profile}.${name}`
			: `${resolve(path)}.${name}`;
	},
	id: folderId,
	move: moveStateAside,
	fresh: makeFreshStateFolder,
};

/**
 * The verdict kept in `file`, none where there is none. One that can't be read, or isn't one, as
 * one a crash left empty or half written, says others could change the folder: nothing in it is
 * trusted, rather than chopin failing at every start.
 */
export function readVerdict(file: string): Verdict {
	let kept: unknown;
	try {
		kept = JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT"
			? { reach: "none" }
			: { reach: "write" };
	}
	if (!kept || typeof kept !== "object" || Array.isArray(kept)) return { reach: "write" };
	let { reach, old, aside, fresh } = kept as Record<string, unknown>;
	if (
		[old, aside, fresh].some(value => value !== undefined && typeof value !== "string")
	) return { reach: "write" };
	if (reach === "read") return { reach: "read" };
	return {
		reach: "write",
		...typeof old === "string" ? { old } : {},
		...typeof aside === "string" ? { aside } : {},
		...typeof fresh === "string" ? { fresh } : {},
	};
}

/** Keeps `verdict` in `file`, whole (`writeWhole`), so a crash never leaves it half written. */
export function writeVerdict(file: string, verdict: Verdict) {
	writeWhole(file, JSON.stringify(verdict));
}

function verdictFile(path: string) {
	let folder = join(
		process.env.LOCALAPPDATA || join(userHome(), "AppData", "Local"),
		"chopin",
		"state-verdicts",
	);
	mkdirSync(dirname(folder), { recursive: true });
	makePrivateFolder(folder, true);
	return join(folder, createHash("sha256").update(resolve(path).toLowerCase()).digest("hex"));
}

/**
 * Makes chopin's state folder `path` where it isn't there yet, reachable by its user, SYSTEM and the
 * Administrators alone from the call that makes it, so a new one never has the access of where it
 * is, even for a moment. One there already is left as it is.
 */
export function makeStateFolder(path: string) {
	// INVALID_FILE_ATTRIBUTES: not there yet.
	if (api().GetFileAttributesW(ptr(wide(path))) !== 0xffffffff) return;
	makeFreshStateFolder(path);
}

/**
 * Makes a new state folder at `path`, with its access (`stateSddl`) from the call that makes it,
 * and answers its identity; none where anything is there already, which it never takes for one.
 */
export function makeFreshStateFolder(path: string): string | undefined {
	let k = api();
	return withDescriptor(stateSddl(), descriptor => {
		// SECURITY_ATTRIBUTES: its length, the descriptor's address, and no inheritable handle.
		let attributes = Buffer.alloc(24);
		attributes.writeUInt32LE(24, 0);
		attributes.writeBigUInt64LE(BigInt(descriptor), 8);
		if (k.CreateDirectoryW(ptr(wide(path)), ptr(attributes))) return folderId(path);
		let error = k.GetLastError();
		// ERROR_ALREADY_EXISTS.
		if (error === 183) return undefined;
		throw new Error(`Couldn't make ${path} (Windows error ${error}).`);
	});
}

/**
 * The identity of what is at `path` on its volume (`identity`), read through a handle to it, never
 * what a link there leads to; none where nothing is.
 */
export function folderId(path: string): string | undefined {
	let k = api();
	// FILE_READ_ATTRIBUTES; FILE_SHARE_READ | WRITE | DELETE, OPEN_EXISTING,
	// FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT.
	let handle = k.CreateFileW(ptr(wide(path)), 0x80, 0x7, null, 3, 0x02000000 | 0x00200000, null);
	if (!valid(handle)) {
		let error = k.GetLastError();
		if (error === 2 || error === 3) return undefined;
		throw new Error(`Couldn't open ${path} (Windows error ${error}).`);
	}
	try {
		return identity(handle as number, path);
	} finally {
		k.CloseHandle(handle);
	}
}

/**
 * Moves the state folder `path` aside, to `to` on its volume, never what a link there leads to:
 * refused unless chopin's user, SYSTEM or the Administrators own it, and given the state folder's
 * access, which Windows carries to what is inside, before it moves, so it lands where it goes
 * reachable by them alone, whatever was done to `path` meanwhile. Windows carries an access only
 * through a handle that can't delete, so the move goes through a second one, opened as the first
 * (never a link, even one the folder was made into since) and only while it is that very folder.
 * Answers the identity of the folder it moved.
 */
export function moveStateAside(path: string, to: string): string {
	let k = api();
	// READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES.
	return asOwnFolder(path, 0x20000 | 0x40000 | 0x80, handle => {
		let id = identity(handle, path);
		makeStateOwn(handle, path);
		// DELETE | READ_CONTROL | FILE_READ_ATTRIBUTES, opened as the first: refused unless it is a
		// folder of theirs, never a link, as one made of it since would be.
		asOwnFolder(path, 0x10000 | 0x20000 | 0x80, mover => {
			if (identity(mover, path) !== id) {
				throw new Error(`${path} changed while chopin moved it aside, so it moved nothing.`);
			}
			// FILE_RENAME_INFO: its flags (not replacing), its root folder (none), the new name's
			// length in bytes, then the new name, in NT form.
			let name = Buffer.from(`\\??\\${resolve(to)}`, "utf16le");
			let info = Buffer.alloc(Math.ceil((20 + name.length + 2) / 8) * 8);
			info.writeUInt32LE(name.length, 16);
			name.copy(info, 20);
			// FileRenameInfo.
			if (!k.SetFileInformationByHandle(mover as never, 3, ptr(info), info.length)) {
				throw new Error(`Couldn't move ${path} to ${to} (Windows error ${k.GetLastError()}).`);
			}
		});
		return id;
	});
}
