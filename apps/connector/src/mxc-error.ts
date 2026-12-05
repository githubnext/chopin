/**
 * MXC's error as `wxc-exec` and `lxc-exec` print it when a step of theirs fails, its wire envelope's
 * `error`: `{"error":{"code","message","operation","nativeCode","remediation"}}`.
 */
export type MxcError = {
	code: string;
	message: string;
	/** The platform call that failed, such as `IsoSessionOps.RunProcessWithOptionsAsync`. */
	operation?: string;
	/** The platform's status: an HRESULT such as `0x8007065f` on Windows, an errno elsewhere. */
	nativeCode?: string;
	/** What to do about it, when MXC knows. */
	remediation?: string;
};

/** Win32's names for the errors Windows has given MXC's launches, by their number. */
const WIN32_NAMES = new Map([
	[1450, "ERROR_NO_SYSTEM_RESOURCES"],
	[1631, "ERROR_CREATE_FAILED"],
]);

/** `value` where it is words. */
function words(value: unknown) {
	return typeof value === "string" && value ? value : undefined;
}

/**
 * The MXC error `line` is, if it is one: a line of JSON with the code and message every one has.
 */
export function mxcError(line: string): MxcError | undefined {
	let error: unknown;
	try {
		error = JSON.parse(line.trim())?.error;
	} catch {
		return undefined;
	}
	if (!error || typeof error !== "object") return undefined;
	let fields = error as Record<string, unknown>;
	let code = words(fields.code);
	let message = words(fields.message);
	if (!code || !message) return undefined;
	return {
		code,
		message,
		operation: words(fields.operation),
		nativeCode: words(fields.nativeCode),
		remediation: words(fields.remediation),
	};
}

/**
 * `nativeCode` as Windows' own: an HRESULT that wraps a Win32 error also gives its number, and its
 * name where it is one Windows has given MXC's launches.
 */
function nativeWords(nativeCode: string) {
	let win32 = /^0x8007([0-9a-f]{4})$/i.exec(nativeCode);
	if (!win32) return nativeCode;
	let number = Number.parseInt(win32[1]!, 16);
	let name = WIN32_NAMES.get(number);
	return `${nativeCode}, Win32 error ${number}${name ? ` ${name}` : ""}`;
}

/** `error` in full: what failed, the call that failed and the platform's code for why, then what to do. */
export function mxcWords(error: MxcError) {
	let call = [error.operation, error.nativeCode && nativeWords(error.nativeCode)]
		.filter(Boolean)
		.join(": ");
	return [error.message, call && `(${call})`, error.remediation].filter(Boolean).join(" ");
}
