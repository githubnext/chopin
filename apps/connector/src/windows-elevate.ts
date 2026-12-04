import { dlopen, FFIType, ptr } from "bun:ffi";
import { spawn } from "node:child_process";

/**
 * Running Windows' own PowerShell from an administrator's chopin: found by Windows' own answer for
 * where System32 is (`GetSystemDirectoryW`), never by `SystemRoot`, `PATH` or the working directory,
 * which the caller's environment names and the elevated process would inherit.
 */

let calls: ReturnType<typeof open> | undefined;

function open() {
	return dlopen("kernel32.dll", {
		GetSystemDirectoryW: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
		GetLastError: { args: [], returns: FFIType.u32 },
	}).symbols;
}

function api() {
	return calls ??= open();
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

/**
 * Runs `file` with `parameters` from `directory`, hidden, with this process's own token, and answers
 * its exit code: for a chopin that is an administrator's already, elevated or SYSTEM, which Windows
 * asks nothing, as at a pool machine's provisioning, where no one could answer a prompt.
 */
export function runElevated(file: string, parameters: string, directory: string): Promise<number> {
	return new Promise((resolve, reject) => {
		let child = spawn(file, parameters.split(" "), {
			cwd: directory,
			stdio: "ignore",
			windowsHide: true,
		});
		child.once("error", reject);
		child.once("exit", code => resolve(code ?? 1));
	});
}
