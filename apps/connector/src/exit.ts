import { dlopen, FFIType } from "bun:ffi";

/**
 * Whether a process can end with exit code `code` whole here. On Windows an exit code is 32 bits, and Windows' own
 * conventions use codes above 255, as `chopin windows setup`'s 3010 (`ERROR_SUCCESS_REBOOT_REQUIRED`, Windows'
 * "succeeded, restart required") does. Bun keeps only an exit code's low byte, though: its `process.exitCode` holds
 * 194 once given 3010, and that is what a process it runs, the compiled chopin among them, ends with. Elsewhere an
 * exit code is a byte, so every code is whole.
 */
export function exitsWhole(code: number, platform: NodeJS.Platform = process.platform) {
	return platform !== "win32" || (Number.isInteger(code) && code >= 0 && code <= 255);
}

/** The code chopin ends with, as `setExitCode` was given it, which `process.exitCode` doesn't keep whole. */
let ending: number | undefined;

/**
 * Sets the code chopin ends with: every command that ends with a code other than 0 says so here, never through
 * `process.exitCode` alone, so `endWhole` ends with it whole.
 */
export function setExitCode(code: number) {
	ending = code;
	process.exitCode = code;
}

/**
 * Ends chopin with the code `setExitCode` set, whole: where Bun's own end would keep only its low byte, it flushes
 * standard output and error, runs the process's `exit` listeners, as any end does, and ends through kernel32's
 * `ExitProcess` with the whole code. Otherwise it leaves the end to Bun, so whatever is still running finishes first.
 */
export async function endWhole(
	options: { platform?: NodeJS.Platform; exit?: (code: number) => void } = {},
) {
	let code = ending ?? Number(process.exitCode ?? 0);
	if (exitsWhole(code, options.platform)) return;
	await Promise.all(
		[process.stdout, process.stderr].map(stream =>
			new Promise<void>(resolve => stream.write("", () => resolve()))
		),
	);
	process.emit("exit", code);
	(options.exit ?? exitProcess)(code);
}

/** kernel32's `ExitProcess`, which ends this process with all 32 bits of `code`. */
function exitProcess(code: number) {
	dlopen("kernel32.dll", { ExitProcess: { args: [FFIType.u32], returns: FFIType.void } }).symbols
		.ExitProcess(code);
}
