import { randomBytes } from "node:crypto";
import { background, later } from "./background";
import { readSnapshotJson, snapshotObject } from "./snapshot-json";

const SAVE_REQUEST_BYTES = 1024;
const SAVE_REQUEST_MS = 5_000;
const CAPTURE_MS = 55_000;
const SAVE_MS = 9 * 60_000;
const POLL_MS = 20_000;
const KEPT_TICKETS = 32;
const TURN_ID = /^[A-Za-z0-9_-]{1,128}$/;

export type SnapshotSaveRequest = { session: string; turn: string; kind: "turn" | "job" };
type Omission = { reason: string; path?: string; bytes?: number };
export type SnapshotSavedMemory = {
	reseeds: boolean;
	keyVersion: number;
	snapshotId: string;
	keyId: string;
};
export type SnapshotServiceResult =
	| {
		saved: true;
		generation: number;
		snapshot: string;
		attestation: unknown;
		memory?: SnapshotSavedMemory;
		omitted?: Omission[];
	}
	| { saved: false; reason: string; message?: string; omitted?: Omission[] };
export type SnapshotWakeReport =
	| { restored: "none" | "base" }
	| {
		restored: "generation";
		generation: number;
		turn?: string;
		skippedUnacknowledged?: { generation: number; turn?: string };
	};
type Ticket = { ticket: string };
type SaveEntry = {
	id: string;
	ticket: string;
	capture: Promise<Ticket | SnapshotServiceResult>;
	result: Promise<SnapshotServiceResult>;
	start(): Promise<void>;
	refuse(reason: string): void;
};

function saveRequest(value: unknown): SnapshotSaveRequest | undefined {
	let data = snapshotObject(value);
	if (!data || Object.keys(data).length !== 3) return undefined;
	let { session, turn, kind } = data;
	if (
		typeof session !== "string" || !TURN_ID.test(session) || typeof turn !== "string"
		|| !TURN_ID.test(turn)
	) {
		return undefined;
	}
	if (kind !== "turn" && kind !== "job") return undefined;
	return { session, turn, kind };
}

function reply(
	result: SnapshotServiceResult | SnapshotWakeReport | Ticket | { pending: true },
	status = 200,
) {
	return Response.json(result, { status, headers: { "Cache-Control": "no-store" } });
}

async function poll(result: Promise<SnapshotServiceResult>, signal: AbortSignal) {
	let timeout: ReturnType<typeof setTimeout> | undefined;
	let finished = Promise.withResolvers<undefined>();
	let abort = () => finished.resolve(undefined);
	signal.addEventListener("abort", abort, { once: true });
	try {
		if (signal.aborted) return undefined;
		timeout = later("finish polling a snapshot ticket", POLL_MS, abort);
		return await Promise.race([result, finished.promise]);
	} finally {
		clearTimeout(timeout);
		signal.removeEventListener("abort", abort);
	}
}

export function startSnapshotService(options: {
	wake: SnapshotWakeReport;
	/**
	 * Saves the launch's files. `secrets` is what the saved files must not hold: this service's key,
	 * which the launch's guest holds as part of its address.
	 */
	save(
		request: SnapshotSaveRequest,
		captured: () => void,
		signal: AbortSignal,
		secrets: readonly string[],
	): Promise<SnapshotServiceResult>;
}) {
	let secret = randomBytes(32).toString("base64url");
	let key = `/${secret}/`;
	let end = new AbortController();
	let running: Promise<void> | undefined;
	let waiting: SaveEntry | undefined;
	let entries = new Map<string, SaveEntry>();
	let tickets = new Map<string, SaveEntry>();
	function start(entry: SaveEntry) {
		let work = entry.start();
		running = work;
		background("start the next snapshot save", async () => {
			try {
				await work;
			} finally {
				running = undefined;
				let next = waiting;
				waiting = undefined;
				if (next) start(next);
			}
		});
	}
	function enqueue(input: SnapshotSaveRequest, id: string): SaveEntry {
		let ticket = randomBytes(16).toString("base64url");
		let captured = Promise.withResolvers<Ticket | SnapshotServiceResult>();
		let result = Promise.withResolvers<SnapshotServiceResult>();
		let timedOut = new AbortController();
		let signal = AbortSignal.any([end.signal, timedOut.signal, AbortSignal.timeout(SAVE_MS)]);
		let recording = false;
		let finished = false;
		let complete = (value: SnapshotServiceResult) => {
			clearTimeout(captureDeadline);
			finished = true;
			captured.resolve(value);
			result.resolve(value);
		};
		let entry: SaveEntry = {
			id,
			ticket,
			capture: captured.promise,
			result: result.promise,
			refuse: reason => complete({ saved: false, reason }),
			async start() {
				if (finished) return;
				try {
					signal.throwIfAborted();
					let saved = await options.save(
						input,
						() => {
							if (signal.aborted || recording) return;
							recording = true;
							clearTimeout(captureDeadline);
							captured.resolve({ ticket });
						},
						signal,
						[secret],
					);
					signal.throwIfAborted();
					complete(
						saved.saved && !recording
							? { saved: false, reason: "checkpoint-not-confirmed" }
							: saved,
					);
				} catch {
					complete({
						saved: false,
						reason: end.signal.aborted
							? "no-launch"
							: signal.aborted
							? "save-timed-out"
							: "save-failed",
					});
				}
			},
		};
		let captureDeadline = later("end a snapshot capture that took too long", CAPTURE_MS, () => {
			if (waiting === entry) waiting = undefined;
			timedOut.abort();
			entry.refuse("capture-timed-out");
		});
		if (tickets.size === KEPT_TICKETS) {
			let old = tickets.values().next().value!;
			tickets.delete(old.ticket);
			entries.delete(old.id);
		}
		entries.set(id, entry);
		tickets.set(ticket, entry);
		if (running) {
			waiting?.refuse("superseded");
			waiting = entry;
		} else start(entry);
		return entry;
	}
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		maxRequestBodySize: SAVE_REQUEST_BYTES,
		async fetch(request) {
			let url = new URL(request.url);
			if (end.signal.aborted || url.search || !url.pathname.startsWith(key)) {
				return reply({ saved: false, reason: "no-launch" }, 404);
			}
			let path = url.pathname.slice(key.length);
			if (request.method === "GET" && path === "wake") return reply(options.wake);
			if (request.method === "GET" && path.startsWith("save/")) {
				let entry = tickets.get(path.slice("save/".length));
				if (!entry) return reply({ saved: false, reason: "invalid-ticket" }, 404);
				let result = await poll(entry.result, AbortSignal.any([end.signal, request.signal]));
				if (end.signal.aborted) return reply({ saved: false, reason: "no-launch" }, 404);
				return result ? reply(result) : reply({ pending: true }, 202);
			}
			if (request.method !== "POST" || path !== "save") {
				return reply({ saved: false, reason: "no-route" }, 404);
			}
			let bodySignal = AbortSignal.any([
				end.signal,
				request.signal,
				AbortSignal.timeout(SAVE_REQUEST_MS),
			]);
			let input = saveRequest(await readSnapshotJson(request.body, SAVE_REQUEST_BYTES, bodySignal));
			if (end.signal.aborted) return reply({ saved: false, reason: "no-launch" }, 404);
			if (!input || bodySignal.aborted) {
				return reply({ saved: false, reason: "invalid-request" }, 400);
			}
			let id = `${input.kind}:${input.session}:${input.turn}`;
			let result = await (entries.get(id) ?? enqueue(input, id)).capture;
			return end.signal.aborted ? reply({ saved: false, reason: "no-launch" }, 404) : reply(result);
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}${key}`,
		async close() {
			if (!end.signal.aborted) {
				end.abort();
				waiting?.refuse("no-launch");
				waiting = undefined;
				await server.stop(true);
			}
			await running;
		},
	};
}
