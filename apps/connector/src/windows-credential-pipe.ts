import { dlopen, FFIType } from "bun:ffi";
import { randomBytes } from "node:crypto";
import type { PipeNews, PipeWork } from "./windows-credential-pipe-worker";

/**
 * A credential a Windows guest's launch reads as a file: a named pipe the launcher serves its value
 * on, which no file on the disk ever holds. Each pipe is the launcher's alone: it makes the name
 * first (`FILE_FLAG_FIRST_PIPE_INSTANCE`), lets the launch's account read it and no other, and never
 * lets the name go free while the pipe lives (a listening instance is made before a served one is
 * closed), as any account may make a pipe of a free name, readable by everyone. Who may open it is
 * the kernel's to enforce, by the pipe's DACL, which is read back from every instance before it
 * listens and must be exactly the one meant: a reader that sends nothing can't be impersonated
 * (ERROR_CANNOT_IMPERSONATE), and a standard account can't read another's process. A reader must
 * also run in the launch's own Windows session. It gets the whole value current then, and the
 * instance is closed after the write, never disconnected, so the reader reads to the end.
 *
 * Threads of their own serve the pipes (`windows-credential-pipe-worker.ts`), each waiting on its
 * pipes' instances at once and serving a reader the moment it connects. One that ends is fatal: no
 * name is left held with nothing serving it.
 */

/** The most bytes a credential pipe serves: what its out buffer holds, so one write never waits. */
export const MAX_PIPE_VALUE = 64 * 1024;

/** How many pipes one thread serves: their instances and its wake event fit one wait of 64. */
const PIPES_PER_THREAD = 2;

/** A pipe name that was already taken: the launcher never serves under one it didn't make first. */
export class PipeSquatted extends Error {
	override name = "PipeSquatted";
}

/** A new credential pipe's name: `chopin-` and 128 random bits, which no one can guess to take first. */
export function credentialPipeName() {
	return `chopin-${randomBytes(16).toString("hex")}`;
}

/** A pipe its thread serves; each change settles once the thread made it, for the next reader on. */
export type CredentialPipe = {
	/** The path the launch reads: `\\.\pipe\chopin-<32 hex>`. */
	path: string;
	/** Serves `value` from the next reader on; an empty value once the credential was withdrawn. */
	set(value: Buffer): Promise<void>;
	/** Serves readers in the launch's Windows session `session` from now on; none before. */
	session(session: number): Promise<void>;
	/** Closes every instance: the name is free from then on. */
	close(): Promise<void>;
};

type Thread = { worker: Worker; wake: number; pipes: Set<number> };

let calls: ReturnType<typeof open> | undefined;
function open() {
	return dlopen("kernel32.dll", {
		CreateEventW: {
			args: [FFIType.ptr, FFIType.i32, FFIType.i32, FFIType.ptr],
			returns: FFIType.ptr,
		},
		SetEvent: { args: [FFIType.ptr], returns: FFIType.i32 },
	}).symbols;
}
const api = () => calls ??= open();

/**
 * The launcher's credential pipes, owned by the account of SID `launcher`. `dead` hears that a
 * thread serving them ended; unless told otherwise, the launcher ends then, so the session helper
 * ends the launches it served.
 */
export function credentialPipes(options: {
	launcher: string;
	log?: (line: string) => void;
	dead?: (why: string) => void;
}) {
	let log = options.log ?? (() => {});
	let dead = options.dead ?? ((why: string) => {
		console.error(`chopin-guest-launcher: ${why}; it stops, so its launches end.`);
		process.exit(70);
	});
	let threads: Thread[] = [];
	let closing = false;
	let next = 1;
	let waiting = new Map<number, (news: Extract<PipeNews, { op: "added" }>) => void>();
	/** What each pipe's maker hears if the pipe can't listen again, by pipe. */
	let stuck = new Map<number, () => void>();
	/** The changes asked of a thread and not yet made, by number. */
	let changing = new Map<number, () => void>();
	let nextChange = 1;
	let thread = () => {
		let free = threads.find(thread => thread.pipes.size < PIPES_PER_THREAD);
		if (free) return free;
		let wake = Number(api().CreateEventW(null, 1, 0, null));
		let worker = new Worker(new URL("./windows-credential-pipe-worker.ts", import.meta.url));
		let made: Thread = { worker, wake, pipes: new Set() };
		worker.addEventListener("message", (event: MessageEvent<PipeNews>) => {
			let news = event.data;
			if (news.op === "log") log(news.line);
			else if (news.op === "stuck") stuck.get(news.id)?.();
			else if (news.op === "done") {
				changing.get(news.ref)?.();
				changing.delete(news.ref);
			} else if (news.op === "added") {
				waiting.get(news.id)?.(news);
				waiting.delete(news.id);
			}
		});
		worker.addEventListener("error", event => {
			if (!closing) dead(`a credential pipe thread failed: ${event.message}`);
		});
		worker.addEventListener("close", () => {
			if (!closing) dead("a credential pipe thread ended");
		});
		worker.postMessage({ op: "wake", event: wake }, []);
		threads.push(made);
		return made;
	};
	let send = (to: Thread, work: PipeWork) => {
		to.worker.postMessage(work, []);
		api().SetEvent(to.wake as never);
	};
	/** Asks `to` for a change of a pipe, settling once it is made; a thread that dies ends all. */
	let change = (
		to: Thread,
		work:
			| { op: "set"; id: number; value: Uint8Array }
			| { op: "session"; id: number; session: number }
			| { op: "close"; id: number },
	) =>
		new Promise<void>(resolve => {
			let ref = nextChange++;
			changing.set(ref, resolve);
			send(to, { ...work, ref });
		});
	let serve = (
		pipe: { name: string; reader: string; value: Buffer; stuck?: () => void; dacl?: string },
	) => {
		if (pipe.value.length > MAX_PIPE_VALUE) {
			throw new Error(`A credential is at most ${MAX_PIPE_VALUE} bytes.`);
		}
		let to = thread();
		let id = next++;
		to.pipes.add(id);
		if (pipe.stuck) stuck.set(id, pipe.stuck);
		return new Promise<CredentialPipe>((resolve, reject) => {
			waiting.set(id, news => {
				if (news.failed) {
					to.pipes.delete(id);
					stuck.delete(id);
					reject(
						news.failed.squatted
							? new PipeSquatted(news.failed.message)
							: new Error(news.failed.message),
					);
					return;
				}
				resolve({
					path: `\\\\.\\pipe\\${pipe.name}`,
					async set(value) {
						if (value.length > MAX_PIPE_VALUE) {
							throw new Error(`A credential is at most ${MAX_PIPE_VALUE} bytes.`);
						}
						await change(to, { op: "set", id, value });
					},
					session: session => change(to, { op: "session", id, session }),
					async close() {
						await change(to, { op: "close", id });
						to.pipes.delete(id);
						stuck.delete(id);
					},
				});
			});
			send(to, {
				op: "add",
				id,
				name: pipe.name,
				launcher: options.launcher,
				reader: pipe.reader,
				value: pipe.value,
				...pipe.dacl ? { dacl: pipe.dacl } : {},
			});
		});
	};
	return {
		/**
		 * Serves `value` on a new pipe named `name` (`credentialPipeName`) that the account of SID
		 * `reader` alone may read, readers in no session until told it. Rejects with `PipeSquatted`
		 * when the name is taken. `stuck` hears, once, that Windows has refused it a listening instance
		 * for `STUCK_MS`, its last instance still holding the name and its reader waiting on it.
		 */
		serve: (pipe: { name: string; reader: string; value: Buffer; stuck?: () => void }) =>
			serve(pipe),
		/** Ends the threads: tests only, as the launcher's own end does it otherwise. */
		close() {
			closing = true;
			for (let thread of threads) thread.worker.terminate();
		},
		[testingServe]: serve,
		[testingThreads]: threads,
		[testingCrash]: () => {
			let first = threads[0];
			if (first) send(first, { op: "crash" });
		},
		[testingRefuse]: (count: number, stuckMs?: number) => {
			for (let thread of threads) {
				send(thread, { op: "refuse", count, ...stuckMs === undefined ? {} : { stuckMs } });
			}
		},
	};
}

const testingServe = Symbol("serve with another DACL");
const testingThreads = Symbol("the threads");
const testingCrash = Symbol("make a thread fail");
const testingRefuse = Symbol("refuse new instances");

/**
 * What only tests reach: a pipe made with `dacl` in place of the one meant, which every instance's
 * check must refuse before it serves anything. No module but a test imports it.
 */
export const testing = {
	serveWithDacl: (
		pipes: ReturnType<typeof credentialPipes>,
		pipe: { name: string; reader: string; value: Buffer },
		dacl: string,
	) => pipes[testingServe]({ ...pipe, dacl }),
	/** Makes a serving thread fail, as a crash would. */
	crashThread: (pipes: ReturnType<typeof credentialPipes>) => pipes[testingCrash](),
	/** How many serving threads there are. */
	threads: (pipes: ReturnType<typeof credentialPipes>) => pipes[testingThreads].length,
	/**
	 * Has each thread refuse the next `count` instances it makes, as Windows may refuse them, and
	 * call a pipe stuck after `stuckMs` in place of `STUCK_MS`.
	 */
	refuseInstances: (pipes: ReturnType<typeof credentialPipes>, count: number, stuckMs?: number) =>
		pipes[testingRefuse](count, stuckMs),
};
