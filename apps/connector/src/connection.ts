import {
	parseResourceLimits,
	type PlannerAssignment,
	type PlannerControl,
	type PlannerPoll,
	type ResourceLimits,
} from "@chopin/protocol/connector";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { classifyConnectorError, connectorMessage, errorCode } from "./machine";
import type { Classify, ErrorClass } from "./machine";
import { ConnectorError } from "./mcp";
import type { remote } from "./mcp";
import type { Output } from "./output";
import {
	backoff,
	cancelled,
	CONNECT_TIMEOUT_MS,
	connectHold,
	delay,
	FORGET_MS,
	HEALTHY_MS,
	LIMITED_CAP_MS,
	LIMITED_CODES,
	RETRY_AFTER_MOST_MS,
	transient,
} from "./reconnect";
import { forgottenMessage } from "./told-chopin";
import { background, later } from "./background";
import { shownText } from "./terminal-text";

/** What a call that depends on its connection knows of it: whether its Chopin takes `held`. */
export type Connected = { readonly takesHeld?: boolean };
/** A connection to Chopin; `takesHeld` where its answer said its Planner poll takes `held`. */
type Api = Awaited<ReturnType<typeof remote>> & Connected;
/** The calls a run makes; they go to whichever connection is current. */
export type Link = Pick<Api, "call"> & {
	/**
	 * Calls `name` with what `args` makes for the very connection the call goes over, opened first
	 * where none is up, so what it says fits the Chopin that hears it.
	 */
	callOn?(
		name: string,
		args: (connection: Connected) => Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<unknown>;
};
export type WorkKind = "experiment" | "implementation";

/**
 * Runs `call` with a signal that aborts when `one` or `other` does, listening on each only while
 * it runs: a long poll sent for hours on one signal leaves nothing behind on it.
 */
async function either<T>(
	one: AbortSignal,
	other: AbortSignal,
	call: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	let both = new AbortController();
	let abort = () => both.abort();
	if (one.aborted || other.aborted) abort();
	one.addEventListener("abort", abort, { once: true });
	other.addEventListener("abort", abort, { once: true });
	try {
		return await call(both.signal);
	} finally {
		one.removeEventListener("abort", abort);
		other.removeEventListener("abort", abort);
	}
}

/** Retries announced one by one; after these the connector stays quiet until it reconnects. */
const ANNOUNCED = 3;

/** The connector cannot continue: the reason is a sentence for the terminal. */
export class ConnectorStopped extends Error {
	constructor(readonly reason: Exclude<ErrorClass, "retry">, message: string) {
		super(message);
	}
}

function stopped(reason: Exclude<ErrorClass, "retry" | "forgotten">, error: unknown) {
	let code = errorCode(error);
	// A revoked machine is told to pair again. The server's refusal of an outdated connector says
	// which release to install, so it is shown as it came.
	let message = connectorMessage(error)
		?? (reason === "update-required"
			? error instanceof ConnectorError && error.status === 409
				? error.message
				: "This Chopin server needs a newer connector. Update it, then connect again."
			: code === "repository-forbidden"
			? "Chopin refused the connection: you no longer have push access to this repository."
			: (error instanceof Error && shownText(error.message)) || "Connector failed");
	return new ConnectorStopped(reason, message);
}

/**
 * An error message's first sentence, as the terminal shows it, since it can quote the server's
 * words, and without the MCP client's prefixes.
 */
function sentence(message: string) {
	return shownText(message.split("\n")[0]!)
		.replace(/^Streamable HTTP error:\s*/, "")
		.replace(/^Error POSTing to endpoint:\s*/, "")
		.replace(/\.(\s.*)?$/, "")
		.trim()
		.slice(0, 120);
}

/** The server's error code for `error`, as the terminal shows it, where it has one. */
function shownCode(error: unknown) {
	return shownText(errorCode(error) ?? "") || undefined;
}

/**
 * A failure's short cause for the terminal: the server's error code, else the HTTP status, else
 * the network error's code, each with the first sentence of its message. A gateway answering for
 * a restarting server sends no body, so the MCP client's own message can be empty.
 */
export function failureCause(error: unknown) {
	let code = shownCode(error);
	if (code) return code;
	let fallback: string | undefined;
	let current = error;
	// fetch may wrap the socket's error as its `cause`.
	for (let depth = 0; current instanceof Error && depth < 5; depth++) {
		let detail = sentence(current.message);
		let status = (current as { code?: unknown }).code;
		let name = current instanceof StreamableHTTPError && typeof status === "number" && status >= 100
			? `HTTP ${status}`
			: typeof status === "string"
			? status
			: undefined;
		if (name) {
			// Bun's fetch, since 1.4.4, also starts its message with the code; name it once.
			if (detail.startsWith(`${name}: `)) detail = detail.slice(name.length + 2);
			return detail ? `${name}: ${detail}` : name;
		}
		fallback ??= detail || undefined;
		current = current.cause;
	}
	return fallback ?? "connection closed";
}

/**
 * A failure's kind alone, without any of its message, so nothing it quotes can reach the
 * terminal: the HTTP status and the server's error code, else the network error's code, from the
 * error or anything it wraps as its `cause`.
 */
export function failureKind(error: unknown) {
	let code = shownCode(error);
	let current = error;
	for (let depth = 0; current instanceof Error && depth < 5; depth++) {
		code ??= shownCode(current);
		let own = (current as { code?: unknown }).code;
		// The MCP client's HTTP error carries its status as `code`; a refused registration as `status`.
		let status = current instanceof StreamableHTTPError
			? own
			: current instanceof ConnectorError
			? current.status
			: undefined;
		if (typeof status === "number" && status >= 100) {
			// A refusal without a code of its own is named `http-<status>`, which the status says.
			return code && code !== `http-${status}` ? `HTTP ${status} ${code}` : `HTTP ${status}`;
		}
		if (!code && typeof own === "string" && /^[A-Za-z_]+$/.test(own)) return own;
		if (!code && current.name === "TimeoutError") return "timed out";
		current = current.cause;
	}
	return code ?? "no answer";
}

/** `promise`, or its signal's reason once `signal` aborts first; the promise itself carries on. */
function abandoned<T>(promise: Promise<T>, signal?: AbortSignal) {
	if (!signal) return promise;
	return new Promise<T>((resolve, reject) => {
		let give = () => reject(signal.reason);
		if (signal.aborted) give();
		signal.addEventListener("abort", give, { once: true });
		let done = () => signal.removeEventListener("abort", give);
		background(
			"hand on an answer",
			promise.then(value => {
				done();
				resolve(value);
			}, error => {
				done();
				reject(error);
			}),
		);
	});
}

/**
 * Wait for work and run it, reconnecting after a transient failure: once at once when a working
 * connection drops, then with capped full-jitter backoff. The ladder starts over once a
 * connection has stayed up for a minute. Builds run side by side, as many at once as `builds`
 * says, read again before each claim; an investigation runs alone. Runs go on while
 * the connection is made again. It returns when `signal` aborts, after its runs have ended and it
 * told the server it is leaving, and throws `ConnectorStopped` when retrying cannot help, once its
 * runs have ended.
 */
export async function serveWork(options: {
	/**
	 * Opens a connection. Its signal aborts when the attempt runs out of time, and for a connection
	 * the connector itself opens also on Ctrl-C, which abandons the handshake; a run's report after
	 * Ctrl-C still reconnects.
	 */
	connect: (signal: AbortSignal) => Promise<Api>;
	run: (api: Link, kind: WorkKind, claim: unknown) => Promise<void>;
	signal: AbortSignal;
	output: Output;
	classify?: Classify;
	random?: () => number;
	sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
	now?: () => number;
	/** How long only `forgotten` refusals may last before the connector stops; two minutes. */
	forgetMs?: number;
	/** How long one attempt to connect may take before it counts as failed; 15 seconds. */
	connectTimeoutMs?: number;
	/**
	 * With a Planner command: the Planners Chopin asked this machine to run, polled for beside the
	 * work, and how to start and stop them.
	 */
	planners?: Planners;
	/**
	 * Hears the limits its owner saved for the machine's agents, as every answer to the work poll
	 * carries them (`{}`, the defaults, where it carries none), in the order they come, and says
	 * whether what the machine's agents get changed, which ends a wait on work left for want of room.
	 */
	limits?: (saved: ResourceLimits) => boolean;
	/** How many builds may run at once now; one if not said. */
	builds?: () => number;
	claimBuilder?: (signal: AbortSignal) => Promise<BaseBuild | undefined>;
	/**
	 * Connects, and leaves at once without asking for work or Planners: what proves the machine
	 * pairs and reaches Chopin before its service takes over (`connect --install-service`). Work it
	 * took would lease the machine for a launch it then left.
	 */
	connectOnly?: boolean;
}) {
	let { signal, output } = options;
	let classify = options.classify ?? classifyConnectorError;
	let sleep = options.sleep ?? delay;
	let now = options.now ?? Date.now;
	let forgetMs = options.forgetMs ?? FORGET_MS;
	let connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
	let attempt = 0;
	/** Failed attempts since the connection was last up; zero while connected. */
	let failures = 0;
	let connectedAt: number | undefined;
	/** Since when every failure has been a `forgotten` refusal. */
	let forgottenSince: number | undefined;
	/**
	 * The wait a refused connection's `Retry-After` asked for, set where the refusal comes back
	 * (`open`), which every way of connecting waits out first: the loop here, and a run's call that
	 * connects again by itself. The loop's own backoff needs no hold: while runs go on, the loop
	 * leaves connecting again to their calls.
	 */
	let held = connectHold(ms => sleep(ms, signal));
	/** Whether any connection has been up, so a failure is a drop rather than a failed start. */
	let connected = false;
	let current: Api | undefined;
	let connecting: Promise<Api> | undefined;
	/**
	 * Runs in progress, kept across connections; a connection that drops under one is said, since
	 * Chopin may see a new one.
	 */
	let running = new Map<Promise<void>, WorkKind>();
	/** The first run that failed in a way that ends serving, as `ConnectorStopped` does. */
	let failed: { error: unknown } | undefined;
	/**
	 * Woken whenever a run ends, the limits saved change what agents get, or a connection is made
	 * again, so work left for want of room, or a poll waiting for the connection, goes on.
	 */
	let waiters = new Set<() => void>();
	let wake = () => {
		for (let waiter of waiters) waiter();
	};
	let builds = options.builds ?? (() => 1);
	let room = () => running.size < builds() && ![...running.values()].includes("experiment");
	let start = (api: Link, kind: WorkKind, claim: unknown) => {
		let run: Promise<void> = options.run(api, kind, claim).catch(error => {
			failed ??= { error };
		}).then(() => {
			running.delete(run);
			wake();
		});
		running.set(run, kind);
	};
	/** Resolves once `wake` is called or `signal` aborts. */
	let vacancy = (signal: AbortSignal) =>
		new Promise<void>(resolve => {
			let done = () => {
				waiters.delete(done);
				signal.removeEventListener("abort", done);
				resolve();
			};
			waiters.add(done);
			signal.addEventListener("abort", done, { once: true });
			if (signal.aborted) done();
		});
	/**
	 * Resolves once a connection is up again, which the runs' reports make, or no run goes on, when
	 * whoever calls next makes it.
	 */
	let reconnected = async (signal: AbortSignal) => {
		for (;;) {
			if (current || !running.size || signal.aborted) return;
			await vacancy(signal);
		}
	};
	/**
	 * Waits `ms`, or less once a run ends or the limits saved change what agents get, so room that
	 * came is used at once.
	 */
	let pause = async (ms: number, outer: AbortSignal) => {
		let cut = new AbortController();
		let signal = AbortSignal.any([outer, cut.signal]);
		await Promise.race([sleep(ms, signal), vacancy(signal)]);
		cut.abort();
	};
	/** Waits for every run in progress, those that start meanwhile included, to end. */
	let ended = async () => {
		while (running.size) await Promise.all(running.keys());
	};
	/**
	 * The requests whose answers the limits saved are taken from, numbered as they are sent: the work
	 * poll, of which one is out at a time, and each registration, made while none is; and the newest
	 * whose answer was applied, so an answer to an older one, as a poll a registration replaced,
	 * changes nothing. The Planner poll's answers bring them too but are never taken: a long poll sent
	 * later can be answered sooner, so two polls' answers can't be put in order by when they were
	 * sent, and every change wakes the work poll anyway.
	 */
	let asked = 0;
	let applied = 0;
	let ask = () => ++asked;
	let heard = (request: number, saved: ResourceLimits) => {
		if (request <= applied) return;
		applied = request;
		if (options.limits?.(saved)) wake();
	};
	/** An offer whose claim may have landed with its answer lost, which is claimed again first. */
	let unanswered: { offer?: Offer } = {};
	let drop = (api: Api) => {
		if (current === api) current = undefined;
		background("close a connection to Chopin", api.close().catch(() => {}));
	};
	// An attempt that gets no answer, as when the network drops and TCP waits on its handshake,
	// fails after the time limit, so the backoff advances instead of waiting out the outage. A
	// connection that opens after its attempt gave up is closed unused.
	let open = async (outer?: AbortSignal) => {
		await held.waited();
		let timeout = new AbortController();
		let timer = later(
			"give up connecting",
			connectTimeoutMs,
			() =>
				timeout.abort(
					new DOMException(`no answer within ${connectTimeoutMs / 1000}s`, "TimeoutError"),
				),
		);
		let attempt = outer ? AbortSignal.any([outer, timeout.signal]) : timeout.signal;
		// Registering brings the limits saved too, which an older poll's answer can't take back.
		let request = ask();
		try {
			let opening = options.connect(attempt);
			background(
				"close a connection opened too late",
				opening.then(late => attempt.aborted ? late.close().catch(() => {}) : undefined, () => {}),
			);
			let opened = await abandoned(opening, attempt);
			applied = Math.max(applied, request);
			return opened;
		} catch (error) {
			// Chopin said when to connect again: no way of connecting tries sooner.
			if (error instanceof ConnectorError && error.retryAfterMs !== undefined) {
				background(
					"hold connecting for the time Chopin asked",
					held.hold(Math.min(error.retryAfterMs, RETRY_AFTER_MOST_MS)),
				);
			}
			throw error;
		} finally {
			clearTimeout(timer);
		}
	};
	// A call that fails transiently drops its connection, so a run's next report connects anew,
	// as the token of a connection the server forgot is refused for good. A call Ctrl-C cut short
	// keeps it, so the stop report and the disconnect that gives back claimed work still go out,
	// and so does one its caller gave up, as a run ending gives up its heartbeat.
	let through = async (
		name: string,
		args: (connection: Connected) => Record<string, unknown>,
		callSignal?: AbortSignal,
	) => {
		let api = current ?? await abandoned(
			connecting ??= (async () => {
				try {
					let value = await open();
					if (running.size) output.runReconnected();
					current = value;
					wake();
					return value;
				} finally {
					connecting = undefined;
				}
			})(),
			callSignal,
		);
		try {
			return await api.call(name, args(api), callSignal);
		} catch (error) {
			if (!signal.aborted && !cancelled(callSignal) && transient(classify(error))) {
				if (running.size && current === api) output.runConnectionLost(failureCause(error));
				drop(api);
			}
			throw error;
		}
	};
	let link: Link = {
		call: (name, args, callSignal) => through(name, () => args ?? {}, callSignal),
		callOn: through,
	};
	/** Whether Chopin answered a poll or a claim on the connection made last. */
	let answered = false;
	while (!signal.aborted) {
		let api: Api | undefined;
		try {
			answered = false;
			api = current = await open(signal);
			if (failures) output.reconnected();
			failures = 0;
			forgottenSince = undefined;
			connected = true;
			connectedAt = now();
			if (options.connectOnly) {
				await api.call("disconnect_workspace", {}, AbortSignal.timeout(5000)).catch(() => {});
				drop(api);
				break;
			}
			await serveBoth(link, {
				...options,
				start: (kind, claim) => start(link, kind, claim),
				room,
				busy: () => running.size > 0,
				reconnected,
				pause,
				ending: () => !!failed,
				ask,
				heard,
				unanswered,
				answered: () => {
					answered = true;
				},
				classify,
				sleep,
			});
			if (failed) throw failed.error;
			await ended();
			// Leaving promptly matters more than being heard: a silent connection also expires.
			let last = current;
			if (last) {
				await last.call("disconnect_workspace", {}, AbortSignal.timeout(5000)).catch(() => {});
				drop(last);
			}
			break;
		} catch (error) {
			if (api) drop(api);
			// A run that failed so serving ends says why, whatever its polls met as they ended.
			let cause = failed?.error ?? error;
			failed = undefined;
			if (signal.aborted) {
				await ended();
				return;
			}
			// A run that found its connection forgotten has already stopped its agent.
			if (cause instanceof ConnectorStopped) {
				await ended();
				throw cause;
			}
			let kind = classify(cause);
			if (!transient(kind)) {
				await ended();
				throw stopped(kind, cause);
			}
			// Only refusals from a server that forgot this connection, for the whole window: retrying
			// cannot help until someone pairs again. A network error or 5xx starts the window over.
			if (kind === "forgotten") forgottenSince ??= now();
			else forgottenSince = undefined;
			if (forgottenSince !== undefined && now() - forgottenSince >= forgetMs) {
				await ended();
				throw new ConnectorStopped("forgotten", forgottenMessage());
			}
			if (connectedAt !== undefined) {
				if (now() - connectedAt >= HEALTHY_MS) {
					attempt = 0;
					answered = true;
				}
				connectedAt = undefined;
			}
			failures++;
			// A connection that was working, as one Chopin answered a poll or a claim on, or one up for a
			// minute, and just failed its liveness check is tried again at once. One that failed before
			// either, as when Chopin refuses the first call each time, climbs the ladder instead of
			// registering again and again at once.
			let wait = failures === 1 && attempt === 0 && api && answered
				? 0
				: backoff(attempt++, options.random);
			// A connection limit frees up as connections end: the backoff waits no more than a minute.
			let limited = cause instanceof ConnectorError && LIMITED_CODES.has(cause.code);
			if (limited) wait = Math.min(wait, LIMITED_CAP_MS);
			// Chopin said when to try again, as it does when this machine's connections or the pool's
			// are at their limit: wait that long, up to ten minutes.
			if (cause instanceof ConnectorError && cause.retryAfterMs !== undefined) {
				wait = Math.max(wait, Math.min(cause.retryAfterMs, RETRY_AFTER_MOST_MS));
			}
			// The last try for a forgotten connection comes as its window ends.
			if (forgottenSince !== undefined) {
				wait = Math.min(wait, forgottenSince + forgetMs - now());
			}
			// A refusal at a connection limit says Chopin's reason at every attempt, as it may change.
			if (limited) {
				output.refusedForNow((cause as ConnectorError).said ?? failureCause(cause), wait);
			} else {
				if (failures === 1) output.unreachable(failureCause(cause), connected);
				if (failures <= ANNOUNCED) output.reconnecting(wait);
				else if (failures === ANNOUNCED + 1) output.stillReconnecting();
			}
			if (wait) await sleep(wait, signal);
		}
	}
	await ended();
}

/** The Planners Chopin asks a connector to run, and how it starts and stops them. */
export type Planners = {
	/** The documents whose Planners it runs because Chopin asked, by id, those held included. */
	running(): string[];
	/**
	 * Those of them stopped for good here, as a start would be refused the same way every time: they
	 * start again only once a person asks. Named apart (`held`) to a Chopin that takes them.
	 */
	held?(): string[];
	/**
	 * The documents Chopin withdrew as they yield whose launch here hasn't gone yet: its sandbox, its
	 * credentials and repository login, or its slot. Only a Chopin that sends `yielded` takes them.
	 */
	leaving?(): string[];
	/**
	 * Aborts once what the poll names changed without an answer of Chopin's: a backend exited by
	 * itself, or a withdrawn one's launch has gone. The poll is asked again at once.
	 */
	changed?(): AbortSignal;
	/**
	 * Run exactly these, starting the new ones and stopping the others; those in `retry` a person
	 * asked to have started again now, if they are not running; those in `yielded` Chopin withdraws
	 * as their Planner yields (see `PlannerControl.yielded`).
	 */
	assign(
		planners: PlannerAssignment[],
		stopped?: Record<string, string>,
		retry?: string[],
		yielded?: string[],
	): void;
	/** Chopin answered a poll that named `asked` without a change, so it wants exactly those. */
	unchanged?(asked: string[]): void;
};

type BaseBuild = (signal: AbortSignal) => Promise<void>;
const BUILDER_POLL_MS = 20_000;

async function serveBoth(
	link: Link,
	options: {
		start: (kind: WorkKind, claim: unknown) => void;
		room: () => boolean;
		/** Whether any run is going. */
		busy: () => boolean;
		reconnected: (signal: AbortSignal) => Promise<void>;
		pause: (ms: number, signal: AbortSignal) => Promise<void>;
		/** Whether a run failed so serving ends, which both polls look at before each next step. */
		ending: () => boolean;
		/** Numbers a request that brings the limits saved, as it is sent. */
		ask: () => number;
		/** Hears the limits saved on the answer to the request numbered `request`. */
		heard: (request: number, saved: ResourceLimits) => void;
		unanswered: { offer?: Offer };
		/** Says Chopin answered a poll or a claim on the connection. */
		answered: () => void;
		signal: AbortSignal;
		planners?: Planners;
		claimBuilder?: (signal: AbortSignal) => Promise<BaseBuild | undefined>;
		classify: Classify;
		sleep: (ms: number, signal: AbortSignal) => Promise<void>;
		random?: () => number;
	},
) {
	let heard = (request: number, answer: unknown) =>
		options.heard(
			request,
			parseResourceLimits((answer as { resources?: unknown } | null)?.resources),
		);
	let work = {
		signal: options.signal,
		start: options.start,
		room: options.room,
		busy: options.busy,
		reconnected: options.reconnected,
		pause: options.pause,
		ending: options.ending,
		ask: options.ask,
		unanswered: options.unanswered,
		answered: options.answered,
		classify: options.classify,
		sleep: options.sleep,
		...(options.random ? { random: options.random } : {}),
		heard,
	};
	let planners = options.planners;
	if (!planners && !options.claimBuilder) return serve(link, work);
	let ordinary = new AbortController();
	let signal = AbortSignal.any([options.signal, ordinary.signal]);
	let failure: { error: unknown } | undefined;
	let fail = (error: unknown) => {
		failure ??= { error };
		ordinary.abort();
	};
	let claim = options.claimBuilder;
	let take = async () => {
		if (
			!claim || signal.aborted || options.ending() || options.busy() || planners?.running().length
		) {
			return;
		}
		return claim(signal);
	};
	let builder = await take();
	if (!builder && !signal.aborted) {
		let pollBuilder = async () => {
			if (!claim) return;
			while (!signal.aborted && !options.ending()) {
				await options.sleep(BUILDER_POLL_MS, signal);
				builder = await take();
				if (builder) {
					ordinary.abort();
					return;
				}
			}
		};
		await Promise.all([
			serve(link, { ...work, signal }).catch(fail),
			planners && pollPlanners(link, planners, signal, {
				classify: options.classify,
				ending: options.ending,
				answered: options.answered,
				...(options.random ? { random: options.random } : {}),
			}).catch(fail),
			pollBuilder().catch(fail),
		]);
	}
	if (builder) return serveBuilder(link, builder, options);
	if (failure && !options.signal.aborted) throw failure.error;
}

async function serveBuilder(
	link: Link,
	build: BaseBuild,
	options: { signal: AbortSignal; classify: Classify; answered: () => void },
) {
	let stop = new AbortController();
	let signal = AbortSignal.any([options.signal, stop.signal]);
	let terminal: { error: unknown } | undefined;
	let heartbeats = async () => {
		while (!signal.aborted) {
			try {
				await link.call("wait_for_work", {}, signal);
				options.answered();
			} catch (error) {
				if (signal.aborted) return;
				if (!transient(options.classify(error))) {
					terminal = { error };
					stop.abort();
					return;
				}
			}
			await delay(1_000, signal);
		}
	};
	let connection = heartbeats();
	try {
		await build(signal);
	} finally {
		stop.abort();
		await connection;
	}
	if (terminal && !options.signal.aborted) {
		let kind = options.classify(terminal.error);
		if (kind !== "retry" && kind !== "forgotten") throw stopped(kind, terminal.error);
	}
}

/**
 * The Planner poll (protocol 4): `wait_for_work` naming the Planners this connector runs, those
 * of them stopped for good (`held`) apart where the connection's Chopin takes them, and the
 * withdrawn ones whose launch here hasn't gone yet, which Chopin answers with the ones it should
 * run once they differ, or else, when the wait ends, says it is still waiting: it wants exactly the
 * ones named. It is asked again at once when what it names changes here. A transient failure is
 * retried on the reconnect backoff; another is thrown. It returns when `signal` aborts.
 */
async function pollPlanners(
	api: Link,
	planners: Planners,
	signal: AbortSignal,
	options: {
		classify: Classify;
		ending: () => boolean;
		answered: () => void;
		random?: () => number;
	},
) {
	let attempt = 0;
	/** Connections whose Chopin refused `held` anyway: over them, held Planners are named as running. */
	let refusing = new WeakSet<Connected>();
	for (;;) {
		if (signal.aborted || options.ending()) return;
		let answer: Partial<PlannerControl>;
		let asked = planners.running();
		let leaving = planners.leaving?.() ?? [];
		/** What went out, and over which connection, where the link says. */
		let sent: { held: boolean; on?: Connected } | undefined;
		// Made for the connection it goes over: only a Chopin that said it takes them hears which are
		// held; one from before would refuse them, and is told they run, as before.
		let poll = (connection?: Connected): PlannerPoll => {
			let held = connection?.takesHeld && !refusing.has(connection) ? planners.held?.() ?? [] : [];
			sent = { held: held.length > 0, ...connection ? { on: connection } : {} };
			return {
				planners: asked.filter(id => !held.includes(id)),
				...held.length ? { held } : {},
				...leaving.length ? { leaving } : {},
			};
		};
		let ask = (signal: AbortSignal) =>
			api.callOn
				? api.callOn("wait_for_work", poll, signal)
				: api.call("wait_for_work", poll(), signal);
		let poke = planners.changed?.();
		try {
			answer = await (poke ? either(signal, poke, ask) : ask(signal)) as Partial<PlannerControl>;
			options.answered();
			attempt = 0;
		} catch (error) {
			if (signal.aborted) return;
			// What it names changed: asked again at once.
			if (poke?.aborted) continue;
			// A Chopin that refuses the field after all, as one from before does: that connection's next
			// polls name them as running.
			if (sent?.held && sent.on && refusesHeld(error)) {
				refusing.add(sent.on);
				continue;
			}
			if (!transient(options.classify(error))) throw error;
			await delay(backoff(attempt++, options.random), signal);
			continue;
		}
		if (signal.aborted) return;
		if (answer.kind === "planners" && Array.isArray(answer.planners)) {
			let stopped = answer.stopped && typeof answer.stopped === "object"
				? answer.stopped
				: undefined;
			let ids = (value: unknown) =>
				Array.isArray(value)
					? value.filter((id): id is string => typeof id === "string")
					: undefined;
			planners.assign(answer.planners, stopped, ids(answer.retry), ids(answer.yielded));
		} else planners.unchanged?.(asked);
	}
}

/** Whether `error` is a Chopin's refusal of the Planner poll's `held`, as a field it doesn't know. */
function refusesHeld(error: unknown) {
	return error instanceof ConnectorError && error.code === "invalid-request"
		&& /unrecognized.key/i.test(error.message) && /\bheld\b/.test(error.message);
}

/**
 * Refusals of a claim that are about the work offered, not this machine: it is no longer this
 * connection's to take now, or no one's, as when its document was archived, locked or deleted, or
 * its machine's owner can no longer push to its repository. Other work goes on.
 */
const TAKEN = new Set([
	"workspace-busy",
	"build-already-claimed",
	"invalid-state",
	// Offered on a connection a run's report replaced before the claim went out.
	"build-forbidden",
	"connection-forbidden",
	"build-expired",
	"build-inactive",
	"document-archived",
	"document-locked",
	"not-found",
	"repository-forbidden",
	// A claim sent again whose document a Chopin from before doesn't take, as after it is rolled back.
	"invalid-request",
]);

/** Work Chopin offered: what it is, and the document it names. */
type Offer = { id: string; kind: WorkKind; documentId?: string };

/**
 * The long poll for work: one `wait_for_work` out whether the machine is full or not, so every
 * answer brings the limits saved now, and a raise is heard and reported on the next request, but
 * for the waits below, when none is; each run is started without waiting for it to end. It returns only when `signal` aborts. A build is claimed only while
 * there is room for it, and an investigation only while nothing runs; work offered
 * that can't be claimed, or whose claim Chopin refused as about that work, is left for Chopin to
 * offer again after a second, twice as long each time in a row up to 30 seconds, or at once when a
 * run ends. A claim whose answer was lost may have landed, so it is sent again, the same, before
 * anything else, on the connection made again, until Chopin answers it either way. While runs go
 * on, a poll or claim that failed in a way retrying can help is tried again on the reconnect
 * backoff once their reports have made the connection again, rather than end serving, which would
 * connect beside them, or register the machine itself.
 */
async function serve(
	api: Link,
	options: {
		start: (kind: WorkKind, claim: unknown) => void;
		room: () => boolean;
		busy: () => boolean;
		reconnected: (signal: AbortSignal) => Promise<void>;
		pause: (ms: number, signal: AbortSignal) => Promise<void>;
		ending: () => boolean;
		ask: () => number;
		heard: (request: number, answer: unknown) => void;
		unanswered: { offer?: Offer };
		answered: () => void;
		signal: AbortSignal;
		classify: Classify;
		sleep: (ms: number, signal: AbortSignal) => Promise<void>;
		random?: () => number;
	},
) {
	let { signal, sleep, unanswered } = options;
	/** Offers in a row this connector left or Chopin refused it, each waited on twice as long. */
	let passed = 0;
	let attempt = 0;
	let wait = () => options.pause(Math.min(30_000, 1000 * 2 ** passed++), signal);
	let retried = async (error: unknown) => {
		if (signal.aborted || !options.busy() || !transient(options.classify(error))) return false;
		await sleep(backoff(attempt++, options.random), signal);
		await options.reconnected(signal);
		return true;
	};
	/** The next work to claim, or undefined where there is none now or it must wait. */
	let next = async (): Promise<Offer | undefined> => {
		let request = options.ask();
		let offered: { id?: unknown; kind?: unknown; documentId?: unknown };
		try {
			offered = await api.call("wait_for_work", {}, signal) as typeof offered;
		} catch (error) {
			if (await retried(error)) return;
			throw error;
		}
		options.answered();
		attempt = 0;
		if (signal.aborted) return;
		options.heard(request, offered);
		let { id, kind, documentId } = offered;
		if (typeof id !== "string" || kind !== "implementation" && kind !== "experiment") {
			passed = 0;
			return;
		}
		if (options.ending()) return;
		if (kind === "implementation" ? !options.room() : options.busy()) {
			await wait();
			return;
		}
		// Only a Chopin that names the document offered takes it back on the claim.
		return {
			id,
			kind,
			...(kind === "implementation" && typeof documentId === "string" ? { documentId } : {}),
		};
	};
	try {
		while (!signal.aborted && !options.ending()) {
			let offer = unanswered.offer ?? await next();
			if (!offer || signal.aborted) continue;
			let claim;
			try {
				claim = await api.call(
					offer.kind === "implementation" ? "claim_implementation_build" : "claim_experiment",
					{ id: offer.id, ...(offer.documentId ? { documentId: offer.documentId } : {}) },
					signal,
				);
			} catch (error) {
				if (error instanceof ConnectorError && TAKEN.has(error.code)) {
					options.answered();
					delete unanswered.offer;
					await wait();
					continue;
				}
				if (!signal.aborted && transient(options.classify(error))) unanswered.offer = offer;
				if (await retried(error)) continue;
				throw error;
			}
			options.answered();
			delete unanswered.offer;
			passed = 0;
			// A claim answered after Ctrl-C is not run; leaving disconnects, which gives it back.
			if (signal.aborted) break;
			options.start(offer.kind, claim);
		}
	} catch (error) {
		if (!signal.aborted) throw error;
	}
}
