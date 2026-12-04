import { dlopen, FFIType, ptr } from "bun:ffi";
import { spawn } from "node:child_process";

/**
 * Running Windows' own PowerShell as an administrator, which Windows asks the person to allow:
 * found by Windows' own answer for where System32 is (`GetSystemDirectoryW`), never by `SystemRoot`,
 * `PATH` or the working directory, which the person's environment names and an elevated process
 * would inherit; and started with `ShellExecuteExW`'s `runas`, whose refusal is an error of its
 * own, never an exit code a script could also have.
 */

let calls: ReturnType<typeof open> | undefined;

function open() {
	let kernel32 = dlopen("kernel32.dll", {
		GetSystemDirectoryW: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
		GetLastError: { args: [], returns: FFIType.u32 },
		WaitForSingleObject: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
		GetExitCodeProcess: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
		CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
	}).symbols;
	let shell32 = dlopen("shell32.dll", {
		ShellExecuteExW: { args: [FFIType.ptr], returns: FFIType.i32 },
	}).symbols;
	return { ...kernel32, ...shell32 };
}

function api() {
	return calls ??= open();
}

/** A string as Windows' wide-character calls take it: UTF-16, ending in a NUL. */
function wide(text: string) {
	return Buffer.from(`${text}\0`, "utf16le");
}

/** Windows' System32 folder, as Windows itself says. */
export function systemDirectory(): string {
	let buffer = new Uint16Array(260);
	let length = api().GetSystemDirectoryW(ptr(buffer), buffer.length);
	if (!length || length >= buffer.length) {
		throw new Error(`Windows didn't say where System32 is (${api().GetLastError()}).`);
	}
	return Buffer.from(buffer.buffer, 0, length * 2).toString("utf16le");
}

/** Windows' own PowerShell, in `system32`. */
export function windowsPowerShell(system32 = systemDirectory()) {
	return `${system32}\\WindowsPowerShell\\v1.0\\powershell.exe`;
}

/** `ERROR_CANCELLED`: the person said no to Windows' prompt. */
const CANCELLED = 1223;

/**
 * Runs `file` with `parameters` as an administrator, from `directory`, hidden, once the person
 * allows it, and answers its exit code; or `declined` when the person refused. Polls the process,
 * so the event loop goes on while it runs.
 */
export async function runAsAdministrator(
	file: string,
	parameters: string,
	directory: string,
): Promise<{ declined: true } | { declined: false; code: number }> {
	let k = api();
	let verb = wide("runas");
	let path = wide(file);
	let words = wide(parameters);
	let folder = wide(directory);
	// SHELLEXECUTEINFOW, 112 bytes on 64-bit Windows: cbSize, fMask, hwnd, lpVerb, lpFile,
	// lpParameters, lpDirectory, nShow, …, hProcess at 104.
	let info = Buffer.alloc(112);
	info.writeUInt32LE(112, 0);
	// SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI.
	info.writeUInt32LE(0x40 | 0x100 | 0x400, 4);
	info.writeBigUInt64LE(BigInt(ptr(verb)), 16);
	info.writeBigUInt64LE(BigInt(ptr(path)), 24);
	info.writeBigUInt64LE(BigInt(ptr(words)), 32);
	info.writeBigUInt64LE(BigInt(ptr(folder)), 40);
	// SW_HIDE.
	info.writeInt32LE(0, 48);
	let started = k.ShellExecuteExW(ptr(info));
	// The strings the structure points at live until the call is done.
	alive(verb, path, words, folder);
	if (!started) {
		let error = k.GetLastError();
		if (error === CANCELLED) return { declined: true };
		throw new Error(`Windows couldn't run ${file} as an administrator (${error}).`);
	}
	let process = Number(info.readBigUInt64LE(104));
	if (!process) throw new Error(`Windows ran ${file}, but gave chopin no way to wait for it.`);
	try {
		// WAIT_TIMEOUT, while it runs.
		while (k.WaitForSingleObject(process as never, 0) === 0x102) await Bun.sleep(100);
		let code = new Uint32Array(1);
		if (!k.GetExitCodeProcess(process as never, ptr(code))) {
			throw new Error(`Couldn't read how ${file} ended (${k.GetLastError()}).`);
		}
		return { declined: false, code: code[0]! };
	} finally {
		k.CloseHandle(process as never);
	}
}

/**
 * Runs `file` with `parameters` from `directory`, hidden, with this process's own token, and answers
 * its exit code: for a chopin that is an administrator's already, elevated or SYSTEM, which Windows
 * asks nothing, as at a machine's provisioning, where no one could answer a prompt.
 */
export function runElevated(
	file: string,
	parameters: string,
	directory: string,
): Promise<{ declined: false; code: number }> {
	return new Promise((resolve, reject) => {
		let child = spawn(file, parameters.split(" "), {
			cwd: directory,
			stdio: "ignore",
			windowsHide: true,
		});
		child.once("error", reject);
		child.once("exit", code => resolve({ declined: false, code: code ?? 1 }));
	});
}

/** Keeps what it is given alive until it is called. */
function alive(..._values: unknown[]) {}
