import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants,
	existsSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statfsSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { Duplex } from "node:stream";
import { background, later } from "./background";
import {
	BadRequest,
	credentialFolder,
	CREDENTIALS_ROOT,
	encode,
	type Ended,
	GUEST_PROTOCOL_VERSION,
	type GuestEvent,
	GuestProtocolError,
	type LaunchState,
	LineSplitter,
	linuxWorkPath,
	MAX_CHUNK,
	type Offsets,
	parseRequest,
	type RefusalCode,
	type Reply,
	type Request,
	type Signal,
	type Stream,
	TAIL_BYTES,
} from "./guest-protocol";

/**
 * The launcher inside a Planner's virtual machine: it starts the processes the host asks for, keeps
 * the last `TAIL_BYTES` of each one's stdout and stderr with their offsets, and how each ended, until
 * the host forgets it. A connection that drops changes none of that, so a host that comes back (after
 * the machine was restored from a checkpoint, or its connector restarted) attaches again and reads
 * on from where it was. Each launch's credentials are files in its own folder of
 * `<root>/launches`, on a tmpfs, written whole and removed once the launch ends. It runs as root and
 * writes nothing to the guest's disk; it logs launch ids only, never what a launch prints or is given.
 */

/** How long a launch's streams may stay open after its process exited before the launch is ended. */
const DRAIN_MS = 2_000;

/** `statfs` type of a tmpfs. */
const TMPFS_MAGIC = 0x01021994;

/** The last bytes of one stream: `start` is the offset of the first byte kept, `end` the next to come. */
class Tail {
	#chunks: Buffer[] = [];
	start = 0;
	end = 0;

	add(data: Buffer) {
		this.#chunks.push(data);
		this.end += data.length;
		while (this.end - this.start > TAIL_BYTES) {
			let first = this.#chunks[0]!;
			let over = this.end - this.start - TAIL_BYTES;
			if (first.length <= over) {
				this.#chunks.shift();
				this.start += first.length;
			} else {
				this.#chunks[0] = first.subarray(over);
				this.start += over;
			}
		}
	}

	/** At most `most` bytes kept from offset `from` on, where `start <= from < end`. */
	read(from: number, most: number): Buffer {
		let at = this.start;
		for (let chunk of this.#chunks) {
			if (from < at + chunk.length) {
				return chunk.subarray(from - at, Math.min(chunk.length, from - at + most));
			}
			at += chunk.length;
		}
		return Buffer.alloc(0);
	}
}

type Launch = {
	id: string;
	child?: ChildProcess;
	pid?: number;
	/** Settles once its process started, or with why it couldn't. */
	started?: Promise<void>;
	tails: Record<Stream, Tail>;
	ended?: Ended;
	/** Each connection attached to it, and the offsets it has been sent up to. */
	readers: Map<Connection, Offsets & { exitSent: boolean }>;
	/** Its stdin, when it was started with one: how much of it was written, and whether it closed. */
	input?: { written: number; closed: boolean };
	/** Settles once the last write to its stdin, or close of it, did: they take turns. */
	writing: Promise<unknown>;
	/** Settles once what it held was let go of after its end (see `LaunchPlatform.release`). */
	released?: Promise<void>;
};

type Connection = { socket: Duplex; waiting: boolean };

const STREAMS: Stream[] = ["stdout", "stderr"];

/** Why a request is refused, with the code the host branches on. */
export class Refused extends Error {
	constructor(readonly code: RefusalCode, message: string) {
		super(message);
	}
}

/** The stdin of `launch` the host may still write, or why it may not. */
function openInput(launch: Launch) {
	if (!launch.input) throw new Refused("no-input", `Launch ${launch.id} has no stdin.`);
	if (launch.input.closed) throw new Refused("no-input", `Launch ${launch.id}'s stdin is closed.`);
	if (launch.ended) throw new Refused("ended", `Launch ${launch.id} has ended.`);
	return launch.input;
}

/**
 * Runs `step` on `launch`'s stdin once every write and close before it settled, so a request sent
 * again sees what the pipe took of the one before it.
 */
function inTurn<T>(launch: Launch, step: () => Promise<T>) {
	let turn = launch.writing.then(step);
	launch.writing = turn.catch(() => {});
	return turn;
}

/** What the host is told of `launch`. */
function state(launch: Launch): LaunchState {
	return {
		launch: launch.id,
		pid: launch.pid!,
		ended: launch.ended ?? null,
		written: { stdout: launch.tails.stdout.end, stderr: launch.tails.stderr.end },
		input: launch.input ? { ...launch.input } : null,
	};
}

/** A launch the host asked to start, as the launcher read it. */
export type StartRequest = Extract<Request, { op: "start" }>;

/** What a launcher does the way its guest's system does it. */
export type LaunchPlatform = {
	/** The guest's boot id, which a restored checkpoint keeps and a reboot changes; empty if unread. */
	boot(): string;
	/** Whether the guest reseeds its random numbers whenever a checkpoint of its memory is restored. */
	reseeds(): boolean;
	/**
	 * Makes `path` the folder the launcher writes down the launch ids it accepts in; throws unless
	 * it is a folder of the launcher's own that no other account can change.
	 */
	ledger(path: string): void;
	/** Whether a launch may start in `cwd`. */
	workPath(cwd: string): boolean;
	/**
	 * Runs before the first launch starts, which waits for it: what an earlier launcher of this guest
	 * left is ended. One that failed runs again for the next start.
	 */
	prepare?(): Promise<void>;
	/**
	 * Starts `request`'s program, resolving once its process runs with that process, whose stdio
	 * are the launch's; rejects, leaving nothing of the launch behind, when it couldn't start it.
	 */
	start(request: StartRequest): Promise<ChildProcess>;
	/** Sends `signal` to every process of launch `id`, whose program is `child`. */
	signal(id: string, child: ChildProcess, signal: Signal): void;
	/**
	 * Lets go of what launch `id` held, once it ended, or what a start of it that failed couldn't
	 * undo: `forget` answers only once this did, and asks again when it failed.
	 */
	release(id: string): Promise<void>;
	/**
	 * Whether it keeps each launch's credentials as files on a tmpfs under the launcher's root; a
	 * launcher without it refuses them (`not-tmpfs`).
	 */
	credentials: boolean;
	/**
	 * Keeps each launch's credentials its own way in place of files on a tmpfs (a Windows guest's:
	 * pipes the launcher serves): `put` answers where the launch reads one, `remove` withdraws one,
	 * and `forget`, once the launch's processes are gone, lets every one of a launch go.
	 */
	keeper?: {
		put(launch: string, name: string, data: Buffer): Promise<string>;
		remove(launch: string, name: string): Promise<boolean>;
		forget(launch: string): Promise<void>;
	};
	/**
	 * Makes the guest the machine of `chain` (see `applyIdentity`); a guest whose identity is set
	 * before its launcher starts has none, and refuses the request.
	 */
	identity?(chain: string, hostname: string, log: (line: string) => void): boolean;
};

/**
 * Whether the guest kernel's VM Generation ID driver is bound to the virtual machine's device, so
 * the kernel reseeds its random number generator whenever a checkpoint of its memory is restored.
 * Two guests restored from one checkpoint without it share their random state.
 */
function reseeds() {
	try {
		return readdirSync("/sys/bus/acpi/drivers/vmgenid").some(name => name.includes(":"));
	} catch {
		return false;
	}
}

/** Reads the guest's boot id, which a restored checkpoint keeps and a reboot changes. */
function bootId() {
	try {
		return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim().slice(0, 64);
	} catch {
		return "";
	}
}

/**
 * A Linux guest's: each launch's program runs as root in a process group of its own, which its
 * signals reach, and its credentials are files on the tmpfs.
 */
export const linuxPlatform: LaunchPlatform = {
	boot: bootId,
	reseeds,
	ledger(path) {
		// Made here if it isn't there, in a folder that is, without following anything.
		try {
			mkdirSync(path, { mode: 0o700 });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		let kept = lstatSync(path);
		if (!kept.isDirectory() || kept.uid !== process.getuid?.() || (kept.mode & 0o022) !== 0) {
			throw new Error(
				`${path} isn't a folder of the launcher's own that no other account can change, so it can't write down the launches it starts.`,
			);
		}
	},
	workPath: linuxWorkPath,
	async start(request) {
		let child = spawn(request.argv[0]!, request.argv.slice(1), {
			cwd: request.cwd,
			env: request.env,
			stdio: [request.stdin, "pipe", "pipe"],
			detached: true,
		});
		// A process that exits before reading all of its stdin makes writes fail: they are dropped.
		child.stdin?.on("error", () => {});
		child.on("error", () => {});
		await new Promise<void>((resolve, reject) => {
			child.once("spawn", resolve);
			child.once("error", reject);
		});
		return child;
	},
	signal(_id, child, signal) {
		try {
			process.kill(-child.pid!, signal);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
		}
	},
	release: async () => {},
	credentials: true,
	identity: applyIdentity,
};

/**
 * Where the launcher writes down each launch id it accepts, one folder per boot: outside the
 * service's own runtime folder, which systemd empties at each restart, and on the guest's /run, which
 * a reboot empties and a restored checkpoint keeps.
 */
export const ACCEPTED_ROOT = "/run/chopin-launcher";

export type LauncherOptions = {
	root?: string;
	accepted?: string;
	log?: (line: string) => void;
	platform?: LaunchPlatform;
};

/**
 * Starts the launcher on the unix socket `socket`, keeping credentials under `root`, which must be a
 * tmpfs; the guest's `systemd-socket-proxyd` passes each vsock connection to it. See `guestLauncher`.
 */
export function serveLauncher(options: LauncherOptions & { socket: string }) {
	let launcher = guestLauncher(options);
	let server: Server = createServer(socket => launcher.serve(socket));
	server.listen(options.socket);
	return {
		server,
		/** Stops listening; launches keep running until the process ends. */
		close: () => new Promise<void>(resolve => server.close(() => resolve())),
	};
}

/** `text` as one plain line of a log: printable ASCII, each other character `?`, at most 500 of them. */
function plainLine(text: string) {
	return text.replace(/[^\x20-\x7e]/g, "?").slice(0, 500);
}

/**
 * The launcher: it serves the host's requests on each connection it is given, keeping credentials
 * under `root`. Each launch id it accepts is written down under `accepted` for this boot before its
 * process may start, so neither it nor a later launcher of this boot (one restarted) starts that id
 * again. Its launches run as `platform` runs them: a Linux guest's way unless said.
 */
export function guestLauncher(options: LauncherOptions) {
	let platform = options.platform ?? linuxPlatform;
	let root = options.root ?? CREDENTIALS_ROOT;
	let log = options.log ?? (() => {});
	let launches = new Map<string, Launch>();
	/** Launches that ended or were forgotten: their ids never come back, and get no credentials. */
	let finished = new Set<string>();
	let boot = platform.boot();
	// Without it the host can't tell a reboot from a restore, and a later launcher of this boot that
	// read it couldn't find the launches this one wrote down.
	if (!boot) throw new Error("The launcher can't read the guest's boot id, so it doesn't serve.");
	let ledger = options.accepted ?? ACCEPTED_ROOT;
	let accepted = join(ledger, boot);
	// Each a folder of the launcher's own that no other account can change, the one it is in first:
	// no account but its own can swap one for another.
	platform.ledger(ledger);
	platform.ledger(accepted);
	/** Where `launch`, accepted in this boot, is written down. */
	let record = (launch: string) => join(accepted, launch);
	/** What an earlier launcher of this guest left, ended before any launch starts (`prepare`). */
	let preparing: Promise<void> | undefined;
	let prepared = () =>
		preparing ??= (platform.prepare?.() ?? Promise.resolve()).catch(error => {
			preparing = undefined;
			throw error;
		});
	background("end what an earlier launcher of this guest left", prepared());

	let folder = (launch: string) => credentialFolder(launch, root);

	/** Sends `launch`'s output to every reader that has room, then its end once all of it is sent. */
	let pump = (launch: Launch) => {
		for (let [connection, reader] of launch.readers) {
			if (connection.waiting || connection.socket.destroyed) continue;
			let send = (event: GuestEvent) => {
				if (!connection.socket.write(encode(event))) connection.waiting = true;
			};
			for (let stream of STREAMS) {
				let tail = launch.tails[stream];
				while (!connection.waiting && reader[stream] < tail.end) {
					if (reader[stream] < tail.start) {
						send({ event: "skipped", launch: launch.id, stream, to: tail.start });
						reader[stream] = tail.start;
						continue;
					}
					let data = tail.read(reader[stream], MAX_CHUNK);
					send({
						event: "output",
						launch: launch.id,
						stream,
						offset: reader[stream],
						data: data.toString("base64"),
					});
					reader[stream] += data.length;
				}
			}
			let caughtUp = STREAMS.every(stream => reader[stream] >= launch.tails[stream].end);
			if (launch.ended && caughtUp && !reader.exitSent && !connection.waiting) {
				reader.exitSent = true;
				send({ event: "exit", launch: launch.id, ...launch.ended });
			}
		}
	};

	let end = (launch: Launch, how: Ended) => {
		if (launch.ended) return;
		launch.ended = how;
		finished.add(launch.id);
		for (let stream of STREAMS) launch.child?.[stream]?.destroy();
		try {
			if (platform.credentials) forgetCredentials(folder(launch.id));
		} catch (error) {
			// Its forget tries again, and is refused while the folder stays.
			log(`launch ${launch.id}'s credentials stay: ${(error as NodeJS.ErrnoException).code}`);
		}
		// Its forget waits for this, and tries again if it failed.
		background(`let go of what launch ${launch.id} held`, released(launch).catch(() => {}));
		log(`launch ${launch.id} ended`);
		pump(launch);
	};

	/** Lets go of what the ended `launch` held, once; again after a try that failed. */
	let released = (launch: Launch) =>
		launch.released ??= platform.release(launch.id).catch(error => {
			launch.released = undefined;
			throw error;
		});

	let start = async (request: Extract<Request, { op: "start" }>): Promise<Reply> => {
		let launch = launches.get(request.launch);
		if (!launch && finished.has(request.launch)) {
			throw new Refused(
				"ended",
				`Launch ${request.launch} was forgotten; start it under a new id.`,
			);
		}
		// Accepted by an earlier launcher of this boot, which may have run it: never run twice.
		if (!launch && existsSync(record(request.launch))) {
			throw new Refused(
				"ended",
				`Launch ${request.launch} was started before this launcher started; start it under a new id.`,
			);
		}
		if (launch) {
			try {
				await launch.started;
			} catch {
				// That start failed and was refused; this one tries again.
				return start(request);
			}
			return { id: request.id, ok: true, launch: state(launch) };
		}
		// Written down before its process may start: a launcher that dies after this never leaves it to
		// the next one to start again.
		try {
			writeFileSync(record(request.launch), "", { flag: "wx", mode: 0o600 });
		} catch (error) {
			throw (error as NodeJS.ErrnoException).code === "EEXIST"
				? new Refused(
					"ended",
					`Launch ${request.launch} was already started; start it under a new id.`,
				)
				: new Refused(
					"failed",
					`Couldn't write down launch ${request.launch}, so it wasn't started: ${
						(error as NodeJS.ErrnoException).code ?? String(error)
					}`,
				);
		}
		let current: Launch = {
			id: request.launch,
			tails: { stdout: new Tail(), stderr: new Tail() },
			readers: new Map(),
			...request.stdin === "pipe" ? { input: { written: 0, closed: false } } : {},
			writing: Promise.resolve(),
		};
		// Held before its process may start, so the same id asked for meanwhile waits for this start.
		let started = (async () => {
			await prepared();
			current.child = await platform.start(request);
		})();
		current.started = started;
		launches.set(current.id, current);
		try {
			await started;
		} catch (error) {
			launches.delete(current.id);
			// Nothing ran: the id is free to start again.
			rmSync(record(current.id), { force: true });
			// Its own log says why in full, as what refused it said it, in one plain line.
			log(plainLine(`launch ${current.id} couldn't start: ${String(error)}`));
			// One the platform refused says why itself.
			if (error instanceof Refused) throw error;
			throw new Refused(
				"spawn-failed",
				`Couldn't start ${request.argv[0]}: ${
					(error as NodeJS.ErrnoException).code ?? String(error)
				}`,
			);
		}
		let child = current.child!;
		current.pid = child.pid;
		log(`launch ${current.id} started`);
		for (let stream of STREAMS) {
			child[stream]!.on("data", (data: Buffer) => {
				current.tails[stream].add(data);
				pump(current);
			});
		}
		let open = 2;
		let exited: Ended | undefined;
		let drained = () => {
			if (exited && open === 0) end(current, exited);
		};
		for (let stream of STREAMS) child[stream]!.once("close", () => (open--, drained()));
		child.once("exit", (code, signal) => {
			exited = { code, signal };
			drained();
			// A process it left running may hold its streams open: the launch ends anyway.
			later("end a launch whose streams stayed open", DRAIN_MS, () => end(current, exited!))
				.unref();
		});
		return { id: request.id, ok: true, launch: state(current) };
	};

	/** The launch `id`, once its process started. */
	let known = async (id: string) => {
		let launch = launches.get(id);
		if (launch) {
			try {
				await launch.started;
				return launch;
			} catch {
				// Its start was refused.
			}
		}
		throw new Refused("unknown-launch", `No launch ${id} runs in this guest.`);
	};

	/**
	 * Answers `request`; `after` runs once the reply is written, so an attach's reply comes before the
	 * output it starts.
	 */
	/** Identity requests run one at a time. */
	let identities = Promise.resolve<unknown>(undefined);

	let handle = async (
		connection: Connection,
		request: Request,
		after: (then: () => void) => void,
	): Promise<Reply> => {
		switch (request.op) {
			case "hello":
				if (request.version !== GUEST_PROTOCOL_VERSION) {
					throw new Refused(
						"version",
						`This launcher speaks version ${GUEST_PROTOCOL_VERSION}, not ${request.version}.`,
					);
				}
				return {
					id: request.id,
					ok: true,
					version: GUEST_PROTOCOL_VERSION,
					boot,
					reseeds: platform.reseeds(),
				};
			case "start":
				return await start(request);
			case "attach": {
				let launch = await known(request.launch);
				let written = launch.tails;
				if (request.from.stdout > written.stdout.end || request.from.stderr > written.stderr.end) {
					throw new BadRequest(request.id, "It asks for output past what the launch wrote.");
				}
				launch.readers.set(connection, { ...request.from, exitSent: false });
				after(() => pump(launch));
				return { id: request.id, ok: true, launch: state(launch) };
			}
			case "signal": {
				let launch = await known(request.launch);
				if (!launch.ended) platform.signal(launch.id, launch.child!, request.signal);
				return { id: request.id, ok: true };
			}
			case "put":
				if (platform.keeper) {
					// What an earlier launcher left goes before any launch's credential comes.
					await prepared();
					if (finished.has(request.launch)) {
						throw new Refused(
							"ended",
							`Launch ${request.launch} has ended or was forgotten; its credentials are gone.`,
						);
					}
					let path = await platform.keeper.put(
						request.launch,
						request.name,
						Buffer.from(request.data, "base64"),
					);
					return { id: request.id, ok: true, path };
				}
				if (!platform.credentials) {
					throw new Refused("not-tmpfs", "This guest's launcher keeps no credentials.");
				}
				writeCredential(
					root,
					request.launch,
					request.name,
					Buffer.from(request.data, "base64"),
					finished.has(request.launch),
				);
				return { id: request.id, ok: true, path: join(folder(request.launch), request.name) };
			case "remove":
				if (platform.keeper) {
					return {
						id: request.id,
						ok: true,
						removed: await platform.keeper.remove(request.launch, request.name),
					};
				}
				if (!platform.credentials) return { id: request.id, ok: true, removed: false };
				try {
					return {
						id: request.id,
						ok: true,
						removed: removeCredential(folder(request.launch), request.name),
					};
				} catch (error) {
					throw new Refused(
						"failed",
						`Couldn't remove launch ${request.launch}'s credential file ${request.name}: ${
							(error as NodeJS.ErrnoException).code
						}; a remove sent again finishes it.`,
					);
				}
			case "forget": {
				// No start under this id begins from now on, not even one retried after a start that
				// failed, and a start still under way settles first, so no process goes untracked.
				finished.add(request.launch);
				await launches.get(request.launch)?.started?.catch(() => {});
				let launch = launches.get(request.launch);
				if (launch && !launch.ended && launch.pid) {
					throw new Refused("running", `Launch ${request.launch} still runs; signal it first.`);
				}
				// What its launch held, or what a start of it that failed may have left, goes first.
				{
					try {
						await (launch ? released(launch) : platform.release(request.launch));
					} catch (error) {
						throw new Refused(
							"failed",
							`Couldn't let go of what launch ${request.launch} held: ${
								(error as Error).message
							}; a forget sent again tries again.`,
						);
					}
				}
				launches.delete(request.launch);
				await platform.keeper?.forget(request.launch);
				try {
					if (platform.credentials) forgetCredentials(folder(request.launch));
				} catch (error) {
					throw new Refused(
						"failed",
						`Couldn't remove launch ${request.launch}'s credential folder: ${
							(error as NodeJS.ErrnoException).code
						}`,
					);
				}
				return { id: request.id, ok: true };
			}
			case "list":
				return {
					id: request.id,
					ok: true,
					launches: [...launches.values()].filter(launch => launch.pid).map(state),
				};
			case "input": {
				let launch = await known(request.launch);
				let data = Buffer.from(request.data, "base64");
				return await inTurn(launch, async () => {
					let input = openInput(launch);
					// Bytes are written once, at their offset: what was written already is skipped, and bytes
					// past a gap wait for the host to send what comes first.
					let fresh = request.offset <= input.written
						? data.subarray(input.written - request.offset)
						: Buffer.alloc(0);
					if (fresh.length) {
						// They count as written once the process's pipe took them: a host never has more than
						// one request's bytes waiting here.
						let failed = await new Promise<Error | null | undefined>(resolve =>
							launch.child!.stdin!.write(fresh, resolve)
						);
						if (failed) {
							input.closed = true;
							throw new Refused(
								"no-input",
								`Launch ${launch.id}'s process closed its stdin after ${input.written} bytes.`,
							);
						}
						input.written += fresh.length;
					}
					return { id: request.id, ok: true, input: { ...input } } satisfies Reply;
				});
			}
			case "close-input": {
				let launch = await known(request.launch);
				return await inTurn(launch, async () => {
					let input = launch.input;
					if (!input) throw new Refused("no-input", `Launch ${request.launch} has no stdin.`);
					// Only at the offset the host names, so no byte it sent before goes missing.
					if (!input.closed && request.at === input.written) {
						input.closed = true;
						launch.child!.stdin!.end();
					}
					return { id: request.id, ok: true, input: { ...input } } satisfies Reply;
				});
			}
			case "identity": {
				let set = platform.identity;
				if (!set) {
					throw new Refused(
						"bad-request",
						"This guest's identity is set before its launcher starts.",
					);
				}
				let changed = identities.then(() => set(request.chain, request.hostname, log));
				identities = changed.catch(() => {});
				return { id: request.id, ok: true, changed: await changed };
			}
		}
	};

	/** Serves the host's requests on `socket`, one connection, until it closes. */
	let serve = (socket: Duplex) => {
		let connection: Connection = { socket, waiting: false };
		let lines = new LineSplitter();
		let drop = () => {
			for (let launch of launches.values()) launch.readers.delete(connection);
		};
		socket.on("drain", () => {
			connection.waiting = false;
			for (let launch of launches.values()) if (launch.readers.has(connection)) pump(launch);
		});
		socket.on("close", drop);
		socket.on("error", () => socket.destroy());
		socket.on("data", (chunk: Buffer) => {
			let received: Buffer[];
			try {
				received = lines.push(chunk);
			} catch (error) {
				log(`connection closed: ${(error as Error).message}`);
				socket.destroy();
				return;
			}
			for (let line of received) {
				let request: Request;
				try {
					request = parseRequest(line, platform.workPath);
				} catch (error) {
					if (error instanceof BadRequest) {
						socket.write(
							encode({ id: error.id, ok: false, code: "bad-request", message: error.message }),
						);
						continue;
					}
					log(`connection closed: ${(error as GuestProtocolError).message}`);
					socket.destroy();
					return;
				}
				let then: (() => void) | undefined;
				background(
					"answer a request from the host",
					handle(connection, request, next => then = next).then(
						reply => {
							if (socket.destroyed) return;
							socket.write(encode(reply));
							then?.();
						},
						error => {
							let refused = error instanceof Refused
								? error
								: error instanceof BadRequest
								? new Refused("bad-request", error.message)
								: new Refused(
									"failed",
									(error as NodeJS.ErrnoException).code ?? "The launcher failed.",
								);
							if (!socket.destroyed) {
								socket.write(
									encode({
										id: request.id,
										ok: false,
										code: refused.code,
										message: refused.message,
									}),
								);
							}
						},
					),
				);
			}
		});
	};
	return { serve };
}

/**
 * Removes the credential file `name` from the folder `into`: it leaves its name at once for the hidden
 * name `.NAME.removed`, so no process opens it after that, then it is overwritten with zeros and
 * unlinked. A file a remove left there because it couldn't finish is finished first. Throws when
 * the file can't be overwritten or unlinked, leaving it there for the next remove. Answers whether
 * there was one.
 */
function removeCredential(into: string, name: string) {
	let pending = join(into, `.${name}.removed`);
	let removed = scrub(pending);
	try {
		renameSync(join(into, name), pending);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return removed;
		throw error;
	}
	scrub(pending);
	return true;
}

/** Overwrites the file at `path` with zeros, then unlinks it; answers whether there was one. */
function scrub(path: string) {
	if (!zero(path)) return false;
	unlinkSync(path);
	return true;
}

/**
 * Overwrites the regular file at `path` with zeros through a handle opened without following a link,
 * so what is overwritten is what was checked. A link, a folder or a pipe there holds no bytes of
 * ours and is left as it is. Answers whether anything is at `path`; throws when a file there can't
 * be overwritten.
 */
function zero(path: string) {
	let fd;
	try {
		fd = openSync(path, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		let code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return false;
		if (code === "ELOOP" || code === "EISDIR" || code === "ENXIO") return true;
		throw error;
	}
	try {
		let found = fstatSync(fd);
		if (!found.isFile()) return true;
		let zeros = Buffer.alloc(found.size);
		for (let at = 0; at < zeros.length;) at += writeSync(fd, zeros, at, zeros.length - at, at);
	} finally {
		closeSync(fd);
	}
	return true;
}

/**
 * Removes a launch's credential folder, each file overwritten with zeros first, so the tmpfs pages
 * that held a credential don't keep it once they are freed. Throws when the folder is there but
 * can't be read or removed, or a file in it can't be overwritten: only a folder that is gone counts
 * as forgotten.
 */
function forgetCredentials(into: string) {
	let names: string[];
	try {
		names = readdirSync(into);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	for (let name of names) zero(join(into, name));
	rmSync(into, { recursive: true, force: true });
}

/** Where the guest records the chain its disk belongs to. */
const CHAIN_FILE = "/var/lib/chopin/chain";

/** Writes what `path` holds onto the disk: a file's content, or a folder's entries. */
function flush(path: string) {
	let handle = openSync(path, "r");
	try {
		fsyncSync(handle);
	} finally {
		closeSync(handle);
	}
}

/**
 * Writes `text` to `path` whole and onto the disk: a new file beside it, flushed, renamed over it,
 * then the folder flushed, so after a crash `path` holds the old text or the new.
 */
function replaceFile(path: string, text: string, mode: number) {
	let fresh = `${path}.chopin-${randomBytes(6).toString("hex")}`;
	writeFileSync(fresh, text, { mode, flag: "wx" });
	try {
		chmodSync(fresh, mode);
		flush(fresh);
		renameSync(fresh, path);
	} catch (error) {
		rmSync(fresh, { force: true });
		throw error;
	}
	flush(dirname(path));
}

/** Runs `program` with `args`; a program that fails or is missing fails the identity request. */
function run(program: string, args: string[]) {
	let result = spawnSync(program, args, { stdio: "ignore", timeout: 60_000 });
	if (result.error || result.status !== 0) {
		throw new Refused(
			"failed",
			`${program} ${args.join(" ")} failed while setting the guest's identity.`,
		);
	}
}

/**
 * What the identity step does with the SSH server, from what `systemctl show --property=LoadState
 * --property=ActiveState ssh.service` printed: a server whose state is inactive or failed holds no
 * keys and is left alone; any other state, running or on its way up or down, is restarted on the new
 * keys, even when its unit file is gone; output that names no state is unknown.
 */
export function sshServer(shown: string): "leave" | "restart" | "unknown" {
	let states = new Map(
		shown.trim().split("\n").map(line => {
			let at = line.indexOf("=");
			return [line.slice(0, at), line.slice(at + 1)] as const;
		}),
	);
	let active = states.get("ActiveState");
	if (!states.get("LoadState") || !active) return "unknown";
	return active === "inactive" || active === "failed" ? "leave" : "restart";
}

/**
 * Makes the guest the machine of `chain`: when its disk was recorded for another chain (a new
 * document's first launch from a shared base, or a fork of another document), it gets a fresh random
 * machine ID, new SSH host keys and `hostname`, so no two documents' guests share them. The old
 * chain's record goes first, every file is on the disk before the new chain is recorded, and the
 * chain is on the disk before the answer: a guest stopped at any point, even by losing power,
 * records no chain and does every step again on the next request, or keeps what it answered. The same chain changes nothing. Answers whether anything changed.
 */
function applyIdentity(chain: string, hostname: string, log: (line: string) => void): boolean {
	let recorded = existsSync(CHAIN_FILE) ? readFileSync(CHAIN_FILE, "utf8").trim() : undefined;
	if (recorded === chain) return false;
	// A guest stopped from here on must not name a chain whose identity it holds only in part.
	if (recorded !== undefined) {
		rmSync(CHAIN_FILE);
		flush(dirname(CHAIN_FILE));
	}
	let id = randomBytes(16);
	id[6] = (id[6]! & 0x0f) | 0x40;
	id[8] = (id[8]! & 0x3f) | 0x80;
	replaceFile("/etc/machine-id", `${id.toString("hex")}\n`, 0o444);
	let dbus = "/var/lib/dbus/machine-id";
	if (existsSync(dbus) && lstatSync(dbus).isFile()) {
		replaceFile(dbus, `${id.toString("hex")}\n`, 0o444);
	}
	spawnSync("/usr/bin/systemctl", ["restart", "systemd-journald.service"], {
		stdio: "ignore",
		timeout: 60_000,
	});
	if (existsSync("/usr/bin/ssh-keygen")) {
		let ssh = "/etc/ssh";
		for (let name of existsSync(ssh) ? readdirSync(ssh) : []) {
			if (/^ssh_host_.*_key(?:\.pub)?$/.test(name)) rmSync(join(ssh, name), { force: true });
		}
		run("/usr/bin/ssh-keygen", ["-A"]);
		for (let name of readdirSync(ssh)) {
			if (/^ssh_host_.*_key(?:\.pub)?$/.test(name)) flush(join(ssh, name));
		}
		flush(ssh);
		// A running SSH server loaded the old keys: it starts again on the new ones, or the chain isn't
		// recorded and the next identity request does every step again.
		let shown = spawnSync(
			"/usr/bin/systemctl",
			["show", "--property=LoadState", "--property=ActiveState", "ssh.service"],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60_000 },
		);
		let server = sshServer(shown.status === 0 ? shown.stdout : "");
		if (server === "unknown") {
			throw new Refused(
				"failed",
				"Couldn't tell whether the SSH server runs while setting the guest's identity.",
			);
		}
		if (server === "restart") run("/usr/bin/systemctl", ["restart", "ssh.service"]);
	}
	writeFileSync("/proc/sys/kernel/hostname", hostname);
	replaceFile("/etc/hostname", `${hostname}\n`, 0o644);
	let hosts = existsSync("/etc/hosts") ? readFileSync("/etc/hosts", "utf8").split("\n") : [];
	let named = hosts.filter(line => !/^127\.0\.1\.1\s/.test(line));
	if (named.at(-1) === "") named.pop();
	replaceFile("/etc/hosts", `${[...named, `127.0.1.1\t${hostname}`].join("\n")}\n`, 0o644);
	if (!existsSync(dirname(CHAIN_FILE))) {
		mkdirSync(dirname(CHAIN_FILE), { recursive: true, mode: 0o755 });
		flush(dirname(dirname(CHAIN_FILE)));
	}
	replaceFile(CHAIN_FILE, `${chain}\n`, 0o644);
	log(`identity set for chain ${chain}`);
	return true;
}

/**
 * Writes one credential file of a launch whole: a new file in the launch's folder, made only for
 * this write, then renamed over the old one, so a reader sees the old file or the new one, never part
 * of either. The folders and file are root's alone (0700 and 0600), on the tmpfs at `root`; a launch
 * that has ended gets nothing.
 */
function writeCredential(
	root: string,
	launch: string,
	name: string,
	data: Buffer,
	finished: boolean,
) {
	if (finished) {
		throw new Refused(
			"ended",
			`Launch ${launch} has ended or was forgotten; its credentials are gone.`,
		);
	}
	if (statfsSync(root).type !== TMPFS_MAGIC) {
		throw new Refused("not-tmpfs", `${root} isn't a tmpfs, so no credential is written there.`);
	}
	let top = lstatSync(root);
	if (!top.isDirectory() || top.uid !== process.getuid!() || (top.mode & 0o077) !== 0) {
		throw new Refused("failed", `${root} isn't a folder only the launcher's user can open.`);
	}
	let into = root;
	for (let part of ["launches", launch]) {
		into = join(into, part);
		try {
			mkdirSync(into, { mode: 0o700 });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		let found = lstatSync(into);
		if (!found.isDirectory() || found.uid !== process.getuid!()) {
			throw new Refused("failed", `${into} isn't a folder of the launcher's own.`);
		}
		chmodSync(into, 0o700);
	}
	let fresh = join(into, `.${name}.${randomBytes(6).toString("hex")}`);
	writeFileSync(fresh, data, { mode: 0o600, flag: "wx" });
	try {
		renameSync(fresh, join(into, name));
	} catch (error) {
		rmSync(fresh, { force: true });
		throw error;
	}
}

if (import.meta.main) {
	let [given, ...more] = process.argv.slice(2);
	// The tools disk's check that this launcher runs on the Node beside it: it loads, says so, and
	// serves nothing.
	if (given === "--self-check" && !more.length) {
		console.log(JSON.stringify({ ok: true, node: process.version }));
		process.exit(0);
	}
	// With no argument it serves on its usual socket; anything else but one absolute socket path is
	// called wrongly: a mistyped check never serves where it was run.
	if (more.length || (given !== undefined && !isAbsolute(given))) {
		console.error("launcher.mjs takes one absolute socket path, or --self-check.");
		process.exit(2);
	}
	let socket = given ?? join(CREDENTIALS_ROOT, "launcher.sock");
	// Its folder is its own, a real folder no other account can change, as the service's private
	// /run/chopin is.
	let uid = process.getuid?.();
	let folder = lstatSync(dirname(socket), { throwIfNoEntry: false });
	if (!folder?.isDirectory() || folder.uid !== uid || (folder.mode & 0o022) !== 0) {
		console.error(
			`launcher.mjs won't serve in ${
				dirname(socket)
			}, which isn't a folder of its own that no other account can change.`,
		);
		process.exit(1);
	}
	// It never removes anything: a path that holds anything, a socket included, is refused and kept.
	// The service's /run/chopin is made afresh each time the service starts, so its path starts empty.
	if (lstatSync(socket, { throwIfNoEntry: false })) {
		console.error(`launcher.mjs won't serve on ${socket}, where something already is.`);
		process.exit(1);
	}
	// The service's /run/chopin, by whatever path, goes at each restart, so the launch ids it accepts
	// are written down beside it on /run; a launcher serving in a folder of its own writes them down
	// there, under its socket's name, which no other path of its folder it uses has.
	let at = realpathSync(dirname(socket));
	let accepted = at === CREDENTIALS_ROOT ? ACCEPTED_ROOT : join(at, `${basename(socket)}.accepted`);
	serveLauncher({ socket, accepted, log: line => console.error(line) });
}
