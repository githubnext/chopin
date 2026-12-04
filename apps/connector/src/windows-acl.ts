import { dlopen, FFIType, ptr, read } from "bun:ffi";
import { mkdirSync } from "node:fs";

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

/** The UTF-16 string, ending in a NUL, at `at`, read a unit at a time; "" for a null pointer. */
function wideAt(at: number) {
	if (!at) return "";
	let units: number[] = [];
	for (let offset = 0; units.length < 256; offset += 2) {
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
 * Whether the access of what `handle` opens lets anyone in but chopin's user, SYSTEM and the
 * Administrators, into it or into what it holds: an entry letting another in, inherited or not, or
 * none at all. An entry of a kind this doesn't read counts as letting another in.
 */
function reachedByOthers(handle: number, path: string) {
	let k = api();
	let acl = new BigUint64Array(1);
	let descriptor = new BigUint64Array(1);
	// SE_FILE_OBJECT, DACL_SECURITY_INFORMATION.
	let error = k.GetSecurityInfo(
		handle as never,
		1,
		0x4,
		null,
		null,
		ptr(acl),
		null,
		ptr(descriptor),
	);
	if (error) throw new Error(`Couldn't read ${path}'s access (Windows error ${error}).`);
	try {
		if (!acl[0]) return true;
		let list = Number(acl[0]);
		let own = new Set([currentUserSid(), ...TRUSTED, ...OWNERS]);
		// ACL: its revision, a byte, its size, then how many entries it holds.
		for (let index = 0; index < read.u16(list as never, 4); index++) {
			let entry = new BigUint64Array(1);
			if (!k.GetAce(list as never, index, ptr(entry))) {
				throw new Error(`Couldn't read ${path}'s access (Windows error ${k.GetLastError()}).`);
			}
			let ace = Number(entry[0]);
			// ACCESS_DENIED_ACE lets no one in; ACCESS_ALLOWED_ACE, its header, its mask, its SID, lets
			// that SID in.
			let type = read.u8(ace as never, 0);
			if (type === 1) continue;
			if (type !== 0) return true;
			let sid = sidText(ace + 8);
			if (!sid || !own.has(sid)) return true;
		}
		return false;
	} finally {
		k.LocalFree(Number(descriptor[0]) as never);
	}
}

/**
 * Makes `path`, chopin's state folder, which holds this machine's token, reachable by its user,
 * SYSTEM and the Administrators alone, and what is in it with it: its access protected, so nothing
 * of where it is reaches it (outside the profile, C:\'s every signed-in user's Modify, every launch's
 * account among them). Made where it isn't there yet. Set through a handle to the folder itself,
 * never what a link in its place leads to; Windows carries the change to what is inside, which
 * keeps its own entries (what chopin lends there). Answers whether anyone else could reach it, or
 * what it holds, before.
 */
export function protectStateFolder(path: string) {
	let k = api();
	try {
		mkdirSync(path, { recursive: true });
	} catch { /* Opened below, which says what is wrong. */ }
	let sddl = `D:P(A;OICI;FA;;;${currentUserSid()})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`;
	return withDescriptor(sddl, descriptor => {
		let present = new Int32Array(1);
		let acl = new BigUint64Array(1);
		let defaulted = new Int32Array(1);
		if (!k.GetSecurityDescriptorDacl(descriptor as never, ptr(present), ptr(acl), ptr(defaulted))) {
			throw new Error(`Couldn't make the access ${sddl} (${k.GetLastError()}).`);
		}
		// READ_CONTROL | WRITE_DAC; SE_FILE_OBJECT, DACL_SECURITY_INFORMATION |
		// PROTECTED_DACL_SECURITY_INFORMATION, carried to what is inside.
		return asOwnFolder(path, 0x20000 | 0x40000, handle => {
			let reached = reachedByOthers(handle, path);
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
			return reached;
		});
	});
}

/**
 * What is at `path`, read through a handle to it, never what a link there leads to: whether
 * chopin's user, SYSTEM or the Administrators own it, how many names it has, and whether it is a
 * folder. None where nothing is; one whose owner chopin may not read is another's.
 */
export function stateEntry(
	path: string,
): { owned: boolean; links: number; folder: boolean } | undefined {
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
		if (error === 5) return { owned: false, links: 1, folder: false };
		throw new Error(`Couldn't open ${path} (Windows error ${error}).`);
	}
	try {
		// BY_HANDLE_FILE_INFORMATION: its attributes first, how many names it has eleventh.
		let info = new Uint32Array(13);
		if (!k.GetFileInformationByHandle(handle, ptr(info))) {
			throw new Error(`Couldn't read what ${path} is (Windows error ${k.GetLastError()}).`);
		}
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
		return {
			owned: !!sid && [currentUserSid(), ...TRUSTED].includes(sid),
			links: info[10]!,
			// FILE_ATTRIBUTE_DIRECTORY.
			folder: !!(info[0]! & 0x10),
		};
	} finally {
		k.CloseHandle(handle);
	}
}
