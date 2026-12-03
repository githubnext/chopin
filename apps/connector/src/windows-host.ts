import { dlopen, FFIType, ptr } from "bun:ffi";
import { resolve } from "node:path";

let kernel32: Kernel32 | undefined;

type Kernel32 = ReturnType<typeof open>;

function open() {
	return dlopen("kernel32.dll", {
		GetFileAttributesW: { args: [FFIType.ptr], returns: FFIType.u32 },
	}).symbols;
}

function api() {
	return kernel32 ??= open();
}

/** A path as Windows' wide-character calls take it: UTF-16, ending in a NUL. */
function wide(path: string) {
	return Buffer.from(`${path}\0`, "utf16le");
}

/**
 * Whether `path` itself carries `FILE_ATTRIBUTE_REPARSE_POINT` (junction, symlink, mount point,
 * AF_UNIX socket, or any other reparse tag), checked without following links via `\\?\`.
 * Resolves relative paths and forward slashes first so `\\?\` never sees unnormalized segments.
 */
export function isReparsePoint(path: string): boolean {
	if (process.platform !== "win32") return false;
	let normalized = path.startsWith("\\\\?\\") ? path : resolve(path);
	let extended = normalized.startsWith("\\\\?\\")
		? normalized
		: normalized.startsWith("\\\\")
		? `\\\\?\\UNC\\${normalized.slice(2)}`
		: `\\\\?\\${normalized}`;
	let attributes = api().GetFileAttributesW(ptr(wide(extended)));
	// INVALID_FILE_ATTRIBUTES (0xffffffff) means absent/unreadable; 0x0400 is FILE_ATTRIBUTE_REPARSE_POINT.
	return attributes !== 0xffffffff && (attributes & 0x0400) !== 0;
}
