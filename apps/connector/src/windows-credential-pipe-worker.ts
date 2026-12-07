import { dlopen, FFIType, ptr, read } from "bun:ffi";

/**
 * The thread that serves a Windows guest's credential pipes (`windows-credential-pipe.ts`): it
 * makes each pipe's instances, checks each one's security before it listens, and waits, blocked in
 * WaitForMultipleObjects, for a reader to connect to any of them. A reader is served at once: the
 * instance's replacement is made first, so the name never goes free, then a reader in the launch's
 * own session gets the whole value, written within 1 s, and the instance is closed. An instance is
 * closed only while another of its pipe listens: the last one stays open, connected or not, until a
 * replacement listens, so a replacement Windows refuses never frees the name. The launcher wakes it
 * with `wake` to hand it work, and hears each change once it is made; what it can't do it says, and
 * it never serves under a name it didn't make first or on an instance whose security isn't the one
 * meant.
 */

/** How many instances of each pipe listen at once, and how many may exist. */
const LISTENING = 12;
const MOST_INSTANCES = 48;
/** The most a written value may wait for the pipe, before the instance is closed unread. */
const WRITE_MS = 1_000;
/** The most bytes a credential pipe serves: what its out buffer holds. */
const MAX_VALUE = 64 * 1024;
/** How often a pipe's readers are logged: one at once, then at most one line a minute, with a count. */
const READERS_LOG_MS = 60_000;
/** How often a pipe none of whose instances listens is made instances again. */
const KEPT_RETRY_MS = 500;
/**
 * How long that may last before the pipe is stuck: its last instance, which holds its name, may hold
 * a reader that waits for its end, which comes only once a replacement listens.
 */
const STUCK_MS = 30_000;
/** FILE_ALL_ACCESS and FILE_GENERIC_READ, as a pipe's DACL holds them once generic rights are mapped. */
const ALL_ACCESS = 0x001f01ff;
const GENERIC_READ = 0x00120089;

const k = dlopen("kernel32.dll", {
	CreateNamedPipeW: {
		args: [
			FFIType.ptr,
			FFIType.u32,
			FFIType.u32,
			FFIType.u32,
			FFIType.u32,
			FFIType.u32,
			FFIType.u32,
			FFIType.ptr,
		],
		returns: FFIType.ptr,
	},
	ConnectNamedPipe: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
	GetNamedPipeClientProcessId: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
	GetNamedPipeClientSessionId: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
	GetOverlappedResult: {
		args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.i32],
		returns: FFIType.i32,
	},
	WriteFile: {
		args: [FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
		returns: FFIType.i32,
	},
	CancelIoEx: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
	CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
	CreateEventW: {
		args: [FFIType.ptr, FFIType.i32, FFIType.i32, FFIType.ptr],
		returns: FFIType.ptr,
	},
	ResetEvent: { args: [FFIType.ptr], returns: FFIType.i32 },
	WaitForMultipleObjects: {
		args: [FFIType.u32, FFIType.ptr, FFIType.i32, FFIType.u32],
		returns: FFIType.u32,
	},
	WaitForSingleObject: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
	GetLastError: { args: [], returns: FFIType.u32 },
	LocalFree: { args: [FFIType.ptr], returns: FFIType.ptr },
}).symbols;

const a = dlopen("advapi32.dll", {
	ConvertSidToStringSidW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
	ConvertStringSecurityDescriptorToSecurityDescriptorW: {
		args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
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
	GetSecurityDescriptorControl: {
		args: [FFIType.ptr, FFIType.ptr, FFIType.ptr],
		returns: FFIType.i32,
	},
}).symbols;

const wide = (text: string) => Buffer.from(`${text}\0`, "utf16le");
const valid = (handle: unknown) => !!handle && Number(handle) < Number.MAX_SAFE_INTEGER;

function wideAt(at: number, most = 256) {
	let units: number[] = [];
	for (let offset = 0; units.length < most; offset += 2) {
		let unit = read.u16(at as never, offset);
		if (!unit) break;
		units.push(unit);
	}
	return String.fromCharCode(...units);
}

function sidAt(at: number) {
	let text = new BigUint64Array(1);
	if (!a.ConvertSidToStringSidW(at as never, ptr(text))) return undefined;
	let sid = wideAt(Number(text[0]));
	k.LocalFree(Number(text[0]) as never);
	return sid;
}

/**
 * Why the instance `handle` doesn't hold exactly the security meant, read back from it: owned by
 * `launcher`, its DACL protected, and in it exactly two allowing entries, nothing inherited: all
 * access for `launcher` and `FILE_GENERIC_READ` alone for `reader`; or undefined when it does.
 */
function securityDiffers(handle: number, launcher: string, reader: string) {
	let owner = new BigUint64Array(1);
	let dacl = new BigUint64Array(1);
	let descriptor = new BigUint64Array(1);
	// SE_KERNEL_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION.
	let status = a.GetSecurityInfo(
		handle as never,
		6,
		0x1 | 0x4,
		ptr(owner),
		null,
		ptr(dacl),
		null,
		ptr(descriptor),
	);
	if (status !== 0) return `its security couldn't be read (${status})`;
	try {
		if (sidAt(Number(owner[0])) !== launcher) return "it isn't the launcher's";
		let control = new Uint16Array(1);
		let revision = new Uint32Array(1);
		if (
			!a.GetSecurityDescriptorControl(Number(descriptor[0]) as never, ptr(control), ptr(revision))
		) {
			return "its security's control couldn't be read";
		}
		// SE_DACL_PRESENT and SE_DACL_PROTECTED.
		if ((control[0]! & 0x4) === 0 || (control[0]! & 0x1000) === 0) {
			return "its DACL isn't there, or isn't protected";
		}
		let acl = Number(dacl[0]);
		if (!acl) return "it has no DACL";
		// ACL: revision, a byte, its size, its entry count, two bytes; each entry a header (type,
		// flags, size), then, for an allowing one, its mask and SID.
		let count = read.u16(acl as never, 4);
		if (count !== 2) return `its DACL has ${count} entries, not 2`;
		let wanted = new Map([[launcher, ALL_ACCESS], [reader, GENERIC_READ]]);
		let at = acl + 8;
		for (let entry = 0; entry < count; entry++) {
			let type = read.u8(at as never, 0);
			let flags = read.u8(at as never, 1);
			let size = read.u16(at as never, 2);
			let mask = read.u32(at as never, 4);
			let sid = sidAt(at + 8);
			// ACCESS_ALLOWED_ACE_TYPE, nothing inherited or inheritable.
			if (type !== 0 || flags !== 0) return `its DACL has an entry of type ${type}, flags ${flags}`;
			if (sid === undefined || wanted.get(sid) !== mask) {
				return `its DACL gives ${sid ?? "an unreadable SID"} 0x${mask.toString(16)}`;
			}
			wanted.delete(sid);
			at += size;
		}
		return wanted.size ? "its DACL is missing an entry" : undefined;
	} finally {
		k.LocalFree(Number(descriptor[0]) as never);
	}
}

/** What the launcher hands this thread. */
export type PipeWork =
	| {
		op: "add";
		id: number;
		name: string;
		launcher: string;
		reader: string;
		value: Uint8Array;
		/** The DACL in place of the one meant: tests only. */
		dacl?: string;
	}
	| { op: "set"; id: number; ref: number; value: Uint8Array }
	| { op: "session"; id: number; ref: number; session: number }
	| { op: "close"; id: number; ref: number }
	/** Fails this thread, as a crash would: tests only. */
	| { op: "crash" }
	/** Refuses the next `count` instances made, as Windows may, and is stuck after `stuckMs`: tests only. */
	| { op: "refuse"; count: number; stuckMs?: number };

/** What this thread tells the launcher. */
export type PipeNews =
	| { op: "added"; id: number; failed?: { squatted: boolean; message: string } }
	/** The `set`, `session` or `close` numbered `ref` is made: from now on readers find it so. */
	| { op: "done"; ref: number }
	/** The pipe `id` has had no instance listening for `STUCK_MS`: its maker ends its launch. */
	| { op: "stuck"; id: number }
	| { op: "log"; line: string }
	| { op: "ready" };

type Instance = {
	pipe: Pipe;
	handle: number;
	event: number;
	overlapped: BigUint64Array;
	/** Whether its ConnectNamedPipe is still under way: its OVERLAPPED is Windows' until it ends. */
	pending: boolean;
};
type Pipe = {
	id: number;
	name: string;
	path: Buffer;
	launcher: string;
	reader: string;
	value: Buffer;
	session?: number;
	attributes: BigUint64Array;
	descriptor: number;
	instances: Set<Instance>;
	/** Instances kept open, though done with, as no other of the pipe listened: they hold its name. */
	kept: Instance[];
	/** Since when an instance was kept, and whether the pipe was said to be stuck since. */
	keptSince?: number;
	stuck?: true;
	/** The fewest instances found still listening when a reader came, logged as it falls. */
	fewestFree: number;
	/** When a reader of it was last logged, and how many came since, unlogged. */
	readersLogged: number;
	unlogged: number;
};

let pipes = new Map<number, Pipe>();
let say = (news: PipeNews) => postMessage(news);
let log = (line: string) => say({ op: "log", line });
/** How many instances still to refuse, as Windows may, and when a pipe is stuck: tests only. */
let refusing = 0;
let stuckMs = STUCK_MS;

/**
 * Makes an instance of `pipe` and starts it listening, its security checked first; the first one
 * with FILE_FLAG_FIRST_PIPE_INSTANCE. Throws, for the first, when it can't; logs otherwise.
 */
function listen(pipe: Pipe, first = false) {
	let refused = !first && refusing > 0;
	if (refused) refusing--;
	let handle = refused ? null : k.CreateNamedPipeW(
		ptr(pipe.path),
		// PIPE_ACCESS_OUTBOUND | FILE_FLAG_OVERLAPPED, and FILE_FLAG_FIRST_PIPE_INSTANCE for the first.
		0x2 | 0x40000000 | (first ? 0x00080000 : 0),
		// PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS.
		0x8,
		MOST_INSTANCES,
		MAX_VALUE,
		0,
		0,
		ptr(pipe.attributes),
	);
	if (!valid(handle)) {
		let error = k.GetLastError();
		if (first) {
			throw Object.assign(
				new Error(
					`The pipe ${pipe.name} was already there (${error}), so no credential is served under it.`,
				),
				{ squatted: true },
			);
		}
		log(`credential pipe ${pipe.name}: an instance couldn't be made (${error})`);
		return;
	}
	let differs = securityDiffers(handle as number, pipe.launcher, pipe.reader);
	if (differs) {
		k.CloseHandle(handle as never);
		if (first) throw new Error(`The pipe ${pipe.name}'s security isn't the one meant: ${differs}.`);
		log(`credential pipe ${pipe.name}: an instance closed unused, as ${differs}`);
		return;
	}
	let event = k.CreateEventW(null, 1, 0, null);
	// OVERLAPPED: Internal, InternalHigh, Offset and OffsetHigh, then hEvent.
	let overlapped = new BigUint64Array(4);
	overlapped[3] = BigInt(Number(event));
	let instance: Instance = {
		pipe,
		handle: handle as number,
		event: event as number,
		overlapped,
		pending: false,
	};
	pipe.instances.add(instance);
	if (!k.ConnectNamedPipe(handle as never, ptr(overlapped))) {
		let error = k.GetLastError();
		// ERROR_IO_PENDING: listening. ERROR_PIPE_CONNECTED: a reader came between the two calls.
		if (error === 997) instance.pending = true;
		else if (error === 535) serveNow.push(instance);
		// ERROR_NO_DATA: a reader came and went meanwhile; this instance can't listen again.
		else if (error === 232) retire(instance);
		else {
			log(`credential pipe ${pipe.name}: an instance couldn't listen (${error})`);
			retire(instance);
		}
	}
}

/**
 * Makes instances of `pipe` until `LISTENING` of them are there, as far as it can; once one listens,
 * the instances kept only for the name are closed.
 */
function fill(pipe: Pipe) {
	for (let tries = 0; pipe.instances.size < LISTENING && tries < 2 * LISTENING; tries++) {
		listen(pipe);
	}
	if (pipe.instances.size) {
		for (let kept of pipe.kept.splice(0)) close(kept);
		pipe.keptSince = undefined;
		pipe.stuck = undefined;
	}
}

/** Instances a reader reached before they were waited on. */
let serveNow: Instance[] = [];

/**
 * Closes `instance`, done with: its listening, if still under way, cancelled and waited out first,
 * as its OVERLAPPED and event are Windows' until then.
 */
function close(instance: Instance) {
	if (instance.pending) {
		k.CancelIoEx(instance.handle as never, ptr(instance.overlapped));
		let done = new Uint32Array(1);
		k.GetOverlappedResult(instance.handle as never, ptr(instance.overlapped), ptr(done), 1);
		instance.pending = false;
	}
	k.CloseHandle(instance.handle as never);
	k.CloseHandle(instance.event as never);
}

/**
 * Lets `instance` go from its pipe: closed while another instance of the pipe listens, else kept
 * open, as the last instance holds the pipe's name, until one does.
 */
function retire(instance: Instance) {
	let { pipe } = instance;
	pipe.instances.delete(instance);
	if (pipe.instances.size) close(instance);
	else {
		pipe.kept.push(instance);
		pipe.keptSince ??= performance.now();
		log(`credential pipe ${pipe.name}: no other instance listens, so a used one holds its name`);
	}
}

/** Closes every instance of `pipe`, its name free from then on. */
function drop(pipe: Pipe) {
	// A reader that reached one of them waits to be served no more: its instance is closed here.
	serveNow = serveNow.filter(instance => instance.pipe !== pipe);
	for (let instance of pipe.instances) close(instance);
	for (let instance of pipe.kept.splice(0)) close(instance);
	pipe.instances.clear();
}

/**
 * Serves the reader connected to `instance`, whose replacement is already listening: the value, then
 * closed.
 */
function answer(instance: Instance) {
	let { pipe } = instance;
	let pid = new Uint32Array(1);
	let session = new Uint32Array(1);
	let known = k.GetNamedPipeClientProcessId(instance.handle as never, ptr(pid))
		&& k.GetNamedPipeClientSessionId(instance.handle as never, ptr(session));
	if (known && pipe.session !== undefined && session[0] === pipe.session) {
		write(instance);
		reader(pipe, `served process ${pid[0]} in session ${session[0]}`);
	} else {
		reader(
			pipe,
			`refused process ${known ? pid[0] : "?"} in session ${
				known ? session[0] : "?"
			}, not the launch's session ${pipe.session ?? "(not known yet)"}`,
		);
	}
	retire(instance);
}

/**
 * Logs what became of a reader of `pipe`, at most once each `READERS_LOG_MS`: a launch that reads its
 * credential in a loop counts in the next line, never a line each.
 */
function reader(pipe: Pipe, what: string) {
	let now = performance.now();
	if (now - pipe.readersLogged < READERS_LOG_MS) {
		pipe.unlogged++;
		return;
	}
	let since = pipe.unlogged ? `; ${pipe.unlogged} more readers since its last line` : "";
	log(`credential pipe ${pipe.name}: ${what}${since}`);
	pipe.readersLogged = now;
	pipe.unlogged = 0;
}

/** Writes the whole value, waiting at most `WRITE_MS` for it to go: what doesn't is cancelled. */
function write(instance: Instance) {
	let value = instance.pipe.value;
	if (!value.length) return;
	let event = k.CreateEventW(null, 1, 0, null);
	let overlapped = new BigUint64Array(4);
	overlapped[3] = BigInt(Number(event));
	let written = new Uint32Array(1);
	try {
		if (
			k.WriteFile(instance.handle as never, ptr(value), value.length, ptr(written), ptr(overlapped))
		) {
			return;
		}
		let error = k.GetLastError();
		if (error !== 997) {
			// ERROR_NO_DATA: the reader went before it was written to.
			if (error !== 232) {
				log(`credential pipe ${instance.pipe.name}: the value couldn't be written (${error})`);
			}
			return;
		}
		// WAIT_OBJECT_0: written in time.
		if (k.WaitForSingleObject(event, WRITE_MS) !== 0) {
			k.CancelIoEx(instance.handle as never, ptr(overlapped));
			k.GetOverlappedResult(instance.handle as never, ptr(overlapped), ptr(written), 1);
			log(`credential pipe ${instance.pipe.name}: a reader took more than ${WRITE_MS} ms; closed`);
		}
	} finally {
		k.CloseHandle(event);
	}
}

function take(work: PipeWork) {
	if (work.op === "crash") throw new Error("it was made to fail");
	if (work.op === "refuse") {
		refusing = work.count;
		stuckMs = work.stuckMs ?? STUCK_MS;
		return;
	}
	if (work.op === "add") {
		let path = wide(`\\\\.\\pipe\\${work.name}`);
		let sddl = wide(
			`O:${work.launcher}${work.dacl ?? `D:P(A;;GA;;;${work.launcher})(A;;FR;;;${work.reader})`}`,
		);
		let descriptor = new BigUint64Array(1);
		if (
			!a.ConvertStringSecurityDescriptorToSecurityDescriptorW(ptr(sddl), 1, ptr(descriptor), null)
		) {
			say({
				op: "added",
				id: work.id,
				failed: {
					squatted: false,
					message: `The pipe's security couldn't be made (${k.GetLastError()}).`,
				},
			});
			return;
		}
		let pipe: Pipe = {
			id: work.id,
			name: work.name,
			path,
			launcher: work.launcher,
			reader: work.reader,
			value: Buffer.from(work.value),
			// SECURITY_ATTRIBUTES: its length, the descriptor, and no inheritable handle.
			attributes: new BigUint64Array([24n, descriptor[0]!, 0n]),
			descriptor: Number(descriptor[0]),
			instances: new Set(),
			kept: [],
			fewestFree: LISTENING,
			readersLogged: -Infinity,
			unlogged: 0,
		};
		try {
			listen(pipe, true);
		} catch (error) {
			drop(pipe);
			k.LocalFree(pipe.descriptor as never);
			say({
				op: "added",
				id: work.id,
				failed: {
					squatted: !!(error as { squatted?: boolean }).squatted,
					message: (error as Error).message,
				},
			});
			return;
		}
		fill(pipe);
		pipes.set(pipe.id, pipe);
		say({ op: "added", id: work.id });
		return;
	}
	let pipe = pipes.get(work.id);
	if (pipe) {
		if (work.op === "set") pipe.value = Buffer.from(work.value);
		else if (work.op === "session") pipe.session = work.session;
		else {
			drop(pipe);
			k.LocalFree(pipe.descriptor as never);
			pipes.delete(pipe.id);
		}
	}
	// Made: the launcher answers whoever asked for it only now.
	say({ op: "done", ref: work.ref });
}

/**
 * Waits for a reader on any instance, or for `wake`, which says there is work: then it goes back to
 * this thread's event loop, which hands it the work, and waits again.
 */
async function run(wake: number) {
	say({ op: "ready" });
	for (;;) {
		for (let work of queue.splice(0)) take(work);
		// Answering makes replacements, which a reader may reach at once too.
		for (let instance = serveNow.shift(); instance; instance = serveNow.shift()) answer(instance);
		for (let pipe of pipes.values()) fill(pipe);
		// A pipe whose last instance held its name too long: its launch ends, its name still held.
		let kept = [...pipes.values()].filter(pipe => pipe.kept.length);
		for (let pipe of kept) {
			if (!pipe.stuck && performance.now() - pipe.keptSince! >= stuckMs) {
				pipe.stuck = true;
				log(`credential pipe ${pipe.name}: no instance could listen for ${stuckMs} ms`);
				say({ op: "stuck", id: pipe.id });
			}
		}
		// Readers that came at once are served first, but never ahead of the launcher's work: the
		// thread's event loop takes a remove or close in between, and a close drops its pipe's readers.
		if (serveNow.length) {
			await Bun.sleep(0);
			continue;
		}
		let waiting = [...pipes.values()].flatMap(pipe => [...pipe.instances]);
		let handles = new BigUint64Array([
			BigInt(wake),
			...waiting.map(instance => BigInt(instance.event)),
		]);
		if (handles.length > 64) {
			throw new Error("A credential pipe thread waits on more than 64 handles.");
		}
		// Instances are made again soon for a pipe none of whose instances listens.
		let signaled = k.WaitForMultipleObjects(
			handles.length,
			ptr(handles),
			0,
			kept.length ? KEPT_RETRY_MS : 0xffffffff,
		);
		// WAIT_TIMEOUT: time to make them again.
		if (signaled === 258) continue;
		if (signaled === 0) {
			k.ResetEvent(wake as never);
			// Back to the event loop, where the launcher's work arrives.
			await Bun.sleep(0);
			continue;
		}
		if (signaled >= handles.length) {
			throw new Error(
				`Waiting for credential pipe readers failed (${signaled}, ${k.GetLastError()}).`,
			);
		}
		// Every instance a reader reached, not only the first: their replacements listen before any
		// of them is served, so the readers coming meanwhile find one.
		let reached = waiting.filter(instance =>
			k.WaitForSingleObject(instance.event as never, 0) === 0
		);
		for (let pipe of new Set(reached.map(instance => instance.pipe))) {
			let free = [...pipe.instances].filter(instance => !reached.includes(instance)).length;
			if (free < pipe.fewestFree) {
				pipe.fewestFree = free;
				log(
					`credential pipe ${pipe.name}: as few as ${free} of its instances free when readers came`,
				);
			}
		}
		for (let instance of reached) listen(instance.pipe);
		for (let instance of reached) {
			// Its listening ended, as its event says: its OVERLAPPED is this thread's again.
			instance.pending = false;
			let done = new Uint32Array(1);
			if (k.GetOverlappedResult(instance.handle as never, ptr(instance.overlapped), ptr(done), 0)) {
				answer(instance);
			} else {
				log(
					`credential pipe ${instance.pipe.name}: an instance stopped listening (${k.GetLastError()})`,
				);
				retire(instance);
			}
		}
	}
}

let queue: PipeWork[] = [];
/** The event the launcher sets when it has work, which this thread waits on beside the pipes. */
let wake = await new Promise<number>(resolve => {
	self.addEventListener(
		"message",
		(event: MessageEvent<PipeWork | { op: "wake"; event: number }>) => {
			if (event.data.op === "wake") resolve(event.data.event);
			else queue.push(event.data);
		},
	);
});
try {
	await run(wake);
} catch (error) {
	// A thread that can't serve ends: the launcher, hearing it, ends too.
	log(`the credential pipe thread failed: ${(error as Error).message}`);
	process.exit(1);
}
