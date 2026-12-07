import { dlopen, FFIType, ptr, read } from "bun:ffi";
import { Duplex } from "node:stream";
import { later } from "./background";

/**
 * A named pipe opened only once its server is known: the pipe's server process, read from the open
 * pipe itself, must be a service's own process, which the service manager runs as LocalSystem from
 * the program given, and the pipe must be LocalSystem's. Any local user can make a pipe of a name no
 * one serves, as the session helper's is while it restarts, and would read what a client sends it, a
 * launch's secret among it; this client sends nothing to one of those. A standard user may not read
 * a LocalSystem process's token, so what the service manager says of the service stands for it. The
 * pipe's server process is the one that made the pipe, and a new process can be given that number
 * once its maker has ended; only LocalSystem can make a pipe LocalSystem owns, which settles that.
 */

/** The server at the other end of a pipe: its account's SID and its program, and the pipe's owner. */
export type PipeServer = { user: string; image: string; owner: string };

/** Whether `server` is the program `program` running as LocalSystem, on a pipe LocalSystem owns. */
export function trustedServer(server: PipeServer, program: string) {
	return server.user === "S-1-5-18" && server.owner === "S-1-5-18"
		&& server.image.toLowerCase() === program.toLowerCase();
}

type Calls = ReturnType<typeof open>;
let calls: Calls | undefined;

function open() {
	let kernel32 = dlopen("kernel32.dll", {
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
		GetLastError: { args: [], returns: FFIType.u32 },
		GetNamedPipeServerProcessId: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
		OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
		QueryFullProcessImageNameW: {
			args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
			returns: FFIType.i32,
		},
		WriteFile: {
			args: [FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
			returns: FFIType.i32,
		},
		ReadFile: {
			args: [FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
			returns: FFIType.i32,
		},
		PeekNamedPipe: {
			args: [FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr],
			returns: FFIType.i32,
		},
		CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
		LocalFree: { args: [FFIType.ptr], returns: FFIType.ptr },
		SetNamedPipeHandleState: {
			args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
			returns: FFIType.i32,
		},
		WaitNamedPipeW: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
	}).symbols;
	let advapi32 = dlopen("advapi32.dll", {
		OpenSCManagerW: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.ptr },
		OpenServiceW: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.ptr },
		QueryServiceStatusEx: {
			args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr],
			returns: FFIType.i32,
		},
		QueryServiceConfigW: {
			args: [FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr],
			returns: FFIType.i32,
		},
		CloseServiceHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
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
		ConvertSidToStringSidW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
	}).symbols;
	return { ...kernel32, ...advapi32 };
}

function api() {
	return calls ??= open();
}

/** Whether a call answered a handle: never null, nor `INVALID_HANDLE_VALUE` (all bits set). */
function valid(handle: unknown) {
	return !!handle && Number(handle) < Number.MAX_SAFE_INTEGER;
}

/** A string as Windows' wide-character calls take it: UTF-16, ending in a NUL. */
function wide(text: string) {
	return Buffer.from(`${text}\0`, "utf16le");
}

/**
 * The UTF-16 string, ending in a NUL, at `at`, read a unit at a time so nothing past its end is
 * touched (Windows allocates such a string to its length); "" for a null pointer.
 */
function wideAt(at: number, most = 1024) {
	if (!at) return "";
	let units: number[] = [];
	for (let offset = 0; units.length < most; offset += 2) {
		let unit = read.u16(at as never, offset);
		if (!unit) break;
		units.push(unit);
	}
	return String.fromCharCode(...units);
}

/** The account and program a service runs as, and its process now, as the service manager says. */
function serviceOf(service: string): { user: string; image: string; pid: number } | undefined {
	let k = api();
	// SC_MANAGER_CONNECT; SERVICE_QUERY_CONFIG | SERVICE_QUERY_STATUS, which every user is given.
	let manager = k.OpenSCManagerW(null, null, 0x1);
	if (!valid(manager)) return undefined;
	try {
		let name = wide(service);
		let handle = k.OpenServiceW(manager, ptr(name), 0x1 | 0x4);
		if (!valid(handle)) return undefined;
		try {
			// SERVICE_STATUS_PROCESS: its type, its state, …, and its process id, the eighth field. Only a
			// service of its own process (SERVICE_WIN32_OWN_PROCESS) that runs (SERVICE_RUNNING) has one.
			let status = new Uint32Array(9);
			let needed = new Uint32Array(1);
			if (!k.QueryServiceStatusEx(handle, 0, ptr(status), status.byteLength, ptr(needed))) {
				return undefined;
			}
			if (status[0] !== 0x10 || status[1] !== 4 || !status[7]) return undefined;
			let config = new BigUint64Array(1024);
			if (!k.QueryServiceConfigW(handle, ptr(config), config.byteLength, ptr(needed))) {
				return undefined;
			}
			// QUERY_SERVICE_CONFIGW: three DWORDs, then the program's command line, …, and its account.
			let command = wideAt(Number(config[2]));
			let account = wideAt(Number(config[6]));
			let image = /^"([^"]+)"/.exec(command)?.[1] ?? command.split(" ")[0] ?? "";
			let system = /^(LocalSystem|NT AUTHORITY\\SYSTEM)$/i.test(account);
			return { pid: status[7]!, image, user: system ? "S-1-5-18" : account };
		} finally {
			k.CloseServiceHandle(handle);
		}
	} finally {
		k.CloseServiceHandle(manager);
	}
}

/** The program of process `pid`, where this user may read it. */
function imageOf(pid: number): string | undefined {
	let k = api();
	// PROCESS_QUERY_LIMITED_INFORMATION.
	let process = k.OpenProcess(0x1000, 0, pid);
	if (!valid(process)) return undefined;
	try {
		let path = new Uint16Array(1024);
		let size = new Uint32Array([path.length]);
		if (!k.QueryFullProcessImageNameW(process, 0, ptr(path), ptr(size))) return undefined;
		return Buffer.from(path.buffer, 0, size[0]! * 2).toString("utf16le");
	} finally {
		k.CloseHandle(process);
	}
}

/** The SID of the owner of the object `handle` is open on, read from that handle. */
function ownerOf(handle: number): string | undefined {
	let k = api();
	let owner = new BigUint64Array(1);
	let descriptor = new BigUint64Array(1);
	// SE_KERNEL_OBJECT, OWNER_SECURITY_INFORMATION.
	if (
		k.GetSecurityInfo(handle as never, 6, 0x1, ptr(owner), null, null, null, ptr(descriptor)) !== 0
	) {
		return undefined;
	}
	try {
		let text = new BigUint64Array(1);
		if (!k.ConvertSidToStringSidW(Number(owner[0]) as never, ptr(text))) return undefined;
		let sid = wideAt(Number(text[0]));
		k.LocalFree(Number(text[0]) as never);
		return sid;
	} finally {
		k.LocalFree(Number(descriptor[0]) as never);
	}
}

/**
 * Who serves `pipe`, and who owns it: service `service` as the service manager runs it, when its
 * process is the pipe's server; otherwise that server's program where it can be read, under no
 * account.
 */
function serverOf(pipe: number, service: string): PipeServer | undefined {
	let pid = new Uint32Array(1);
	if (!api().GetNamedPipeServerProcessId(pipe as never, ptr(pid))) return undefined;
	let owner = ownerOf(pipe) ?? "unknown";
	let known = serviceOf(service);
	if (known && known.pid === pid[0]) return { user: known.user, image: known.image, owner };
	let image = imageOf(pid[0]!);
	return image === undefined ? undefined : { user: `process ${pid[0]}`, image, owner };
}

/** Why a pipe couldn't be asked: `missing` while no one serves it, `busy` while every instance is taken. */
export class PipeFailed extends Error {
	override name = "PipeFailed";
	constructor(readonly reason: "missing" | "busy" | "untrusted" | "broken", message: string) {
		super(message);
	}
}

/**
 * Sends `line` on `pipe`, once its server is service `service`'s process, which the service manager
 * runs as LocalSystem from `program`, and the pipe is LocalSystem's; answers the first line the
 * server sends back, within `waitMs`. Nothing is sent to any other server.
 */
export async function askPipe(
	pipe: string,
	service: string,
	program: string,
	line: string,
	waitMs: number,
): Promise<string> {
	let k = api();
	// GENERIC_READ | GENERIC_WRITE, OPEN_EXISTING, and no impersonation level beyond identification:
	// SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, so a server can tell who asks but never act as them.
	let name = wide(pipe);
	let handle = k.CreateFileW(
		ptr(name),
		0xC0000000,
		0,
		null,
		3,
		0x00100000 | 0x00010000,
		null,
	);
	if (!valid(handle)) {
		let error = k.GetLastError();
		// ERROR_FILE_NOT_FOUND, ERROR_PIPE_BUSY.
		throw error === 2
			? new PipeFailed("missing", "no one serves it")
			: error === 231
			? new PipeFailed("busy", "every instance is taken")
			: new PipeFailed("broken", `Windows refused to open it (${error})`);
	}
	try {
		let server = serverOf(handle as number, service);
		if (!server || !trustedServer(server, program)) {
			throw new PipeFailed(
				"untrusted",
				server
					? `its server is ${server.image} (${server.user}) on a pipe ${server.owner} owns, not ${program} run by the service manager as LocalSystem on a pipe LocalSystem owns`
					: "its server couldn't be told apart",
			);
		}
		let bytes = Buffer.from(line);
		let written = new Uint32Array(1);
		if (
			!k.WriteFile(handle, ptr(bytes), bytes.length, ptr(written), null)
			|| written[0] !== bytes.length
		) {
			throw new PipeFailed("broken", "the request didn't go whole");
		}
		// Bytes until the first newline, decoded once whole: a character may span two reads.
		let said = Buffer.alloc(0);
		let deadline = Date.now() + waitMs;
		let waiting = new Uint32Array(1);
		let buffer = Buffer.alloc(4096);
		let got = new Uint32Array(1);
		while (!said.includes(0x0a)) {
			if (!k.PeekNamedPipe(handle, null, 0, null, ptr(waiting), null)) break;
			if (waiting[0]) {
				if (!k.ReadFile(handle, ptr(buffer), buffer.length, ptr(got), null)) break;
				said = Buffer.concat([said, buffer.subarray(0, got[0])]);
				continue;
			}
			if (Date.now() > deadline) throw new PipeFailed("broken", "no answer came in time");
			await Bun.sleep(2);
		}
		let end = said.indexOf(0x0a);
		if (end < 0) throw new PipeFailed("broken", "the answer didn't arrive whole");
		return said.subarray(0, end).toString("utf8");
	} finally {
		k.CloseHandle(handle);
	}
}

/**
 * Whether `server` is the program `program` that the service manager runs as LocalService, on a pipe
 * the service's own SID `sid` owns: a service that runs with the least an account can have, whose
 * pipe only it, not LocalService at large, could have made.
 */
export function trustedLocalService(server: PipeServer, program: string, sid: string) {
	return /^NT AUTHORITY\\LocalService$/i.test(server.user) && server.owner === sid
		&& server.image.toLowerCase() === program.toLowerCase();
}

/**
 * Opens a client handle on `pipe` once its server passes `trusted`: the server process, read from
 * the open handle, as the service manager runs `service`. The handle reads, writes and reads the
 * pipe's owner, and lets the server identify its client but never act as it. A pipe whose instances
 * are all taken is waited for once, briefly. Nothing is written here; one that fails the check is
 * closed at once.
 */
export function openTrustedPipe(
	pipe: string,
	service: string,
	trusted: (server: PipeServer) => boolean,
): number {
	let k = api();
	let name = wide(pipe);
	let open = () =>
		// FILE_READ_DATA | FILE_WRITE_DATA | FILE_WRITE_ATTRIBUTES (to make the handle nonblocking) |
		// READ_CONTROL | SYNCHRONIZE, OPEN_EXISTING, and SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION.
		// Not GENERIC_WRITE, whose FILE_APPEND_DATA is FILE_CREATE_PIPE_INSTANCE, which a client isn't given.
		k.CreateFileW(ptr(name), 0x00120103, 0, null, 3, 0x00100000 | 0x00010000, null);
	let handle = open();
	if (!valid(handle) && k.GetLastError() === 231) {
		k.WaitNamedPipeW(ptr(name), 2_000);
		handle = open();
	}
	if (!valid(handle)) {
		let error = k.GetLastError();
		throw error === 2
			? new PipeFailed("missing", "no one serves it")
			: error === 231
			? new PipeFailed("busy", "every instance is taken")
			: new PipeFailed("broken", `Windows refused to open it (${error})`);
	}
	let server = serverOf(handle as number, service);
	if (!server || !trusted(server)) {
		k.CloseHandle(handle);
		throw new PipeFailed(
			"untrusted",
			server
				? `its server is ${server.image} (${server.user}) on a pipe ${server.owner} owns`
				: "its server couldn't be told apart",
		);
	}
	return handle as number;
}

/** How long the pipe stream waits between looks at a pipe that had nothing, at most. */
const IDLE_POLL_MS = 50;

/**
 * A pipe client `handle` as a stream, in nonblocking mode: it looks for bytes often while they come
 * and less often while none do, and writes what the pipe takes, trying again for the rest, so a
 * server that stops reading holds up this stream's writes alone, never the process. The pipe's end,
 * from either side, ends the stream. It owns the handle and closes it once destroyed.
 */
export class PipeStream extends Duplex {
	#handle: number;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#idle = 1;
	#reading = true;
	#buffer = Buffer.alloc(64 * 1024);

	constructor(handle: number) {
		super({ allowHalfOpen: false });
		this.#handle = handle;
		// PIPE_READMODE_BYTE | PIPE_NOWAIT.
		let mode = new Uint32Array([0x00000001]);
		if (!api().SetNamedPipeHandleState(handle as never, ptr(mode), null, null)) {
			api().CloseHandle(handle as never);
			throw new PipeFailed(
				"broken",
				`Windows wouldn't make the pipe nonblocking (${api().GetLastError()})`,
			);
		}
		this.#look(0);
	}

	#look(ms: number) {
		clearTimeout(this.#timer);
		this.#timer = later("look for a pipe's bytes", ms, () => this.#poll());
	}

	#poll() {
		if (this.destroyed || !this.#reading) return;
		let k = api();
		let got = new Uint32Array(1);
		if (
			!k.ReadFile(this.#handle as never, ptr(this.#buffer), this.#buffer.length, ptr(got), null)
		) {
			let error = k.GetLastError();
			// ERROR_NO_DATA: nothing now.
			if (error === 232) {
				this.#idle = Math.min(this.#idle * 2, IDLE_POLL_MS);
				this.#look(this.#idle);
				return;
			}
			// ERROR_BROKEN_PIPE, ERROR_PIPE_NOT_CONNECTED: the other side closed.
			if (error === 109 || error === 233) {
				this.push(null);
				this.destroy();
				return;
			}
			this.destroy(new PipeFailed("broken", `Windows couldn't read the pipe (${error})`));
			return;
		}
		this.#idle = 1;
		if (got[0]) this.#reading = this.push(Buffer.from(this.#buffer.subarray(0, got[0])));
		if (this.#reading) this.#look(0);
	}

	override _read() {
		if (this.#reading) return;
		this.#reading = true;
		this.#look(0);
	}

	override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
		let k = api();
		let at = 0;
		let wait = 1;
		let step = () => {
			if (this.destroyed) return done(new PipeFailed("broken", "the pipe closed"));
			let written = new Uint32Array(1);
			let rest = chunk.subarray(at);
			if (!k.WriteFile(this.#handle as never, ptr(rest), rest.length, ptr(written), null)) {
				let error = k.GetLastError();
				return done(new PipeFailed("broken", `Windows couldn't write to the pipe (${error})`));
			}
			at += written[0]!;
			if (at >= chunk.length) return done();
			// The pipe took part, or nothing: the rest goes once the server has read.
			wait = written[0] ? 1 : Math.min(wait * 2, IDLE_POLL_MS);
			later("write the rest to a pipe", wait, step);
		};
		step();
	}

	override _destroy(error: Error | null, done: (error?: Error | null) => void) {
		clearTimeout(this.#timer);
		api().CloseHandle(this.#handle as never);
		done(error);
	}
}
