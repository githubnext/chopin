import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { ExperimentError } from "@chopin/experiment";
import type { Source } from "@chopin/experiment";
import type { ResourcesReport, SandboxReport } from "@chopin/protocol/connector";
import { DEFAULT_CAPS, fairOrder, Turns } from "./fair-share";
import type { Caps, Turn } from "./fair-share";
import { fail, fingerprint } from "./service";
import { machineUser } from "../storage/model";
import type { MachineOwner } from "../storage/model";

/**
 * One owner's paired machine, connected. Connector protocol 5 and up serves every repository its
 * owner can push to, checked per document as its work is claimed; an older connector connects
 * exactly one checkout and serves only that repository.
 */
export type Connection = {
	id: string;
	owner: string;
	login: string;
	/** The paired machine that connected; revoking it ends the connection. */
	machineId: string;
	/**
	 * The hash of the machine token it was opened with: replacing the machine's token ends it
	 * (`sameToken`).
	 */
	tokenHash?: Uint8Array;
	label: string;
	/** The checkouts it said it has, one per repository; an older connector's only one. */
	checkouts: Source[];
	/** Whether it takes work in any repository, cloning one it has no checkout of. */
	anyRepository: boolean;
	expiresAt: number;
	/**
	 * The owner let Chopin start work on this laptop by itself (rebuilds and prototypes), when
	 * pairing it. Without it only work a person presses Build or Run for reaches the connection.
	 * Stored with the machine, so a reconnect keeps it.
	 */
	autoRun?: boolean;
	/** The chopin release that opened it, when it said; known only while it is connected. */
	version?: string;
	/**
	 * The connector protocol it spoke as it connected; 4 and up can run Planners on request, 5 and
	 * up serve any repository.
	 */
	protocol?: number;
	/** What the connector said about its machine as it connected. */
	about?: About;
};

/** A connected machine as its owner sees it in Chopin; every part is optional. */
export type About = {
	hostname?: string;
	platform?: { os: string; arch: string };
	service?: boolean;
	planner?: boolean;
	/** It has a Planner command, so it can run the Planner of a document it is chosen for. */
	plannerCommand?: boolean;
	/**
	 * It runs a guest launch (one whose requester isn't the machine's owner) apart from its owner, so
	 * Chopin may place one there.
	 */
	guests?: boolean;
	/** It is draining: it finishes what runs and takes nothing new. */
	draining?: boolean;
	/** The capability labels it has, such as `os:linux` and `tool:cuda`, as its connector said. */
	capabilities?: string[];
	agent?: { name: string; version?: string };
	/** Whether the connector runs each agent in an NVX microVM, and if not, why. */
	sandbox?: SandboxReport;
	/** The host's size and the limits its agents run under, as its connector last reported them. */
	resources?: ResourcesReport;
};
export type Grant = {
	connectionId: string;
	run?: { id: string; documentId: string; generation: number; kind?: "implementation" | "rebuild" };
};

/**
 * A document whose build waits for a slot, when the build was asked for, in milliseconds, and who
 * asked for it.
 */
type Waiting = { documentId: string; at: number; user: string };
/**
 * A document whose build holds a slot, whether its connector has claimed it yet, and the turn its
 * slot gave the person who asked, undone if the slot is given back before it is claimed.
 */
type Held = Waiting & { claimed: boolean; turn?: Turn };

/** A connector that stops polling is forgotten this long after it was last heard from. */
const CONNECTION_MS = 90_000;
/** Connectors poll at least every 20 seconds while idle and heartbeat every 10 while working. */
const FRESH_MS = 45_000;

/** The first connector protocol whose connection is the machine rather than one checkout. */
export const ANY_REPOSITORY_PROTOCOL = 5;
/**
 * The first connector protocol whose build heartbeats and reports name the document, so a server
 * that restarted can find the build again and its machine can carry on with it.
 */
export const RESUME_PROTOCOL = 6;
/**
 * A connector from this protocol on takes the GitHub App's installation tokens, so its builds push
 * as the App's bot and credit the person who asked.
 */
export const APP_TOKEN_PROTOCOL = 7;
/**
 * A connector from this protocol on runs every agent, coding agent and Planner backend alike, in an
 * NVX microVM of its own. Chopin gives work, Planner credentials and AI launches to no other.
 */
export const NVX_PROTOCOL = 8;
/**
 * The first chopin release whose connector speaks `NVX_PROTOCOL`. A connector told to update is
 * never named an older one, which this server would refuse as it refused the one it runs.
 */
export const NVX_RELEASE = "0.0.32";

/** A build's run, as its durable credential names it. */
export type DurableRun = { id: string; documentId: string; kind: "implementation" | "rebuild" };
/** An investigation attempt a run credential names: its run, its document and its attempt. */
export type DurableInvestigation = { id: string; documentId: string; generation: number };
const RUN_CONTEXT = "chopin:run-credential:v1";
const RUN_PREFIX = "chopin_r_";
/** An HMAC-SHA256 signature in unpadded base64url. */
const SIGNATURE_LENGTH = 43;

/** Whether a connection may take work in a repository. */
export function serves(connection: Connection, repositoryId: string) {
	return connection.anyRepository
		|| connection.checkouts.some(value => value.repositoryId === repositoryId);
}

/**
 * Whether a connection may take a guest launch, one whose requester isn't its machine's owner: its
 * connector said it runs one apart from everything of the owner's (P3), it isn't draining, and it
 * isn't a person's own Windows machine, which takes none whatever its connector says (P2,
 * `refusesGuests`).
 */
export function takesGuests(connection: Connection) {
	return !!connection.about?.guests && !connection.about.draining && !refusesGuests(connection);
}

/**
 * Whether a connection's machine takes no guest launch whatever its connector says (P2): a person's
 * own Windows machine, where a launch's account reaches whatever Windows opens to every signed-in
 * account, the owner's folders among them. A Windows pool machine has no owner and holds no one's
 * folders, so it takes them where its connector runs them apart.
 */
export function refusesGuests(connection: Pick<Connection, "about" | "owner">) {
	return windows(connection) && !isPool(connection);
}

/** Whether a connection's machine runs Windows, as its sandbox or capabilities say. */
export function windows(connection: Pick<Connection, "about">) {
	return connection.about?.sandbox?.engine === "windows"
		|| !!connection.about?.capabilities?.includes("os:windows");
}

/**
 * The owner a pool machine's connections carry. It is no person's user id, so every launch on a
 * pool machine is a guest launch.
 */
export const POOL_OWNER = "chopin:pool";
/** What a pool machine's connections are called where a person's login would be. */
export const POOL_LOGIN = "Chopin pool";

/** The owner a machine's connections carry: its owner's user id, or `POOL_OWNER`. */
export function connectionOwner(machine: { owner: MachineOwner }) {
	return machineUser(machine) ?? POOL_OWNER;
}

/** Whether a connection is a pool machine's. */
export function isPool(connection: Pick<Connection, "owner">) {
	return connection.owner === POOL_OWNER;
}

/** Every repository's connector waits on this key too, when it serves any repository. */
const ANY = "*";
/** The key a machine's polls wait under beside its repositories', which no repository id takes. */
function machineKey(machineId: string) {
	return `machine:${machineId}`;
}

/** How many live connections one person's machines may have at once, together. */
const OWNER_CONNECTIONS = 32;
/**
 * How many live connections one pool machine may have at once: enough for its service to hand over
 * to a new process while the old connection still lives. Pool machines all carry `POOL_OWNER`, so
 * each is capped on its own rather than together, and the pool grows with its machines.
 */
export const POOL_MACHINE_CONNECTIONS = 4;
/** How many connections one pool machine may open in `POOL_OPEN_WINDOW_MS`, so a connector that crashes or reconnects in a loop can't churn. */
export const POOL_MACHINE_OPENS = 6;
/** The window `POOL_MACHINE_OPENS` counts a pool machine's opened connections in. */
export const POOL_OPEN_WINDOW_MS = 60_000;
/** How many live pool connections one server process takes at once, unless POOL_CONNECTIONS_MAX says otherwise. */
export const POOL_CONNECTIONS_MAX = 4096;
/** How long a pool machine refused for the pool being full waits before it tries again. */
const POOL_FULL_RETRY_SECONDS = 30;

/**
 * A pool machine's connection refused for now: it may connect again once `retryAfter` seconds have
 * passed, which the refusal's `Retry-After` says, with `status` 429 for this machine's own limits
 * and 503 for the pool's.
 */
export class ConnectLater extends ExperimentError {
	constructor(
		code: "connection-limit" | "connection-rate-limited" | "pool-connections-full",
		message: string,
		readonly status: 429 | 503,
		readonly retryAfter: number,
	) {
		super(code, message);
		this.name = "ConnectLater";
	}
}

/** Whole seconds from `now` until `at`, at least one. */
function secondsUntil(at: number, now: number) {
	return Math.max(1, Math.ceil((at - now) / 1000));
}
/** How many runs' documents a process remembers, newest first, so a moved run can be found. */
const RUNS = 1000;
/** How long a process remembers a connection that ended, to tell it from one it never knew. */
const ENDED_MS = 60 * 60_000;

/**
 * Put a build in line by when it was asked for: after those asked for at the same time, or, for one
 * that held a slot before them (`back`), ahead of them.
 */
function line(waiting: Waiting[], entry: Waiting, back = false) {
	let after = waiting.findIndex(value => back ? value.at >= entry.at : value.at > entry.at);
	if (after < 0) waiting.push(entry);
	else waiting.splice(after, 0, entry);
}

export class Connections {
	#connections = new Map<string, Connection>();
	#tokens = new Map<string, Grant>();
	/** Tokens of revoked machines' connections, so they keep saying why instead of vanishing. */
	#revoked = new Map<string, string>();
	#runTokens = new Map<string, string>();
	/** Each run's document, by run id, for the newest runs this process handed out. */
	#runs = new Map<string, string>();
	/** When each connection that ended in the last hour ended, by id, on the clock that only moves forward. */
	#ended = new Map<string, number>();
	/** When each live connection opened on the clock that only moves forward (`elapsed`). */
	#openedElapsed = new Map<string, number>();
	/**
	 * When each live connection was last heard from, on that clock: it lives `CONNECTION_MS` from
	 * then, so a step of the wall clock neither ends it nor keeps it.
	 */
	#heard = new Map<string, number>();
	/** The order this process opened each connection it knows (`known`) in, from 1. */
	#openOrder = new Map<string, number>();
	#opens = 0;
	/**
	 * When each pool machine opened its connections in the last `POOL_OPEN_WINDOW_MS`, oldest first,
	 * on the clock that only moves forward (`elapsed`).
	 */
	#poolOpens = new Map<string, number[]>();
	#waiters = new Map<string, Set<() => void>>();
	/** How many times each machine's polls were woken for it (`wakeMachine`). */
	#machineWakes = new Map<string, number>();
	#released = false;
	/**
	 * Each paired machine's builds, by machine: the documents whose builds hold one of its slots,
	 * claimed or for its connector to claim, in the order they got one, and those waiting for one,
	 * earliest asked for first (ones asked for in the same millisecond in the order they came).
	 * Which of the machine's connections a build is bound to is the build's own `connectionId`.
	 */
	#slots = new Map<string, { held: Held[]; waiting: Waiting[] }>();
	/** Whose turn it is on each machine that takes several people's builds, by machine. */
	#turns = new Map<string, Turns>();
	/**
	 * How many Planners, and builds and investigations together, one person may run at once from the
	 * line every machine takes from, unless the operator set theirs; the operator sets them.
	 */
	caps: Caps = DEFAULT_CAPS;
	/**
	 * Until a starting process has found the builds an earlier one left waiting, nothing starts: a
	 * build asked for now waits in line, and those found join it by when they were asked for.
	 */
	#recovering = false;
	#locks = new Map<string, Promise<unknown>>();
	/** What each machine's newest connection said about it, kept once it disconnects. */
	#about = new Map<string, About>();
	#expiring = new Set<Promise<void>>();
	#expiryStopped = false;
	/** Called once with each connection that ends: disconnected, expired, or its machine revoked. */
	onEnded?: (connection: Connection) => Promise<void>;
	/** Signs build run credentials so they can be checked again after a restart; none without a key. */
	#runKey: Buffer | undefined;
	constructor(
		private now = () => Date.now(),
		/** The deployment's SESSION_ENCRYPTION_KEY, from which build run credentials are derived. */
		key?: Uint8Array,
		/** POOL_CONNECTIONS_MAX: how many live pool connections this process takes at once. */
		private poolConnectionsMax = POOL_CONNECTIONS_MAX,
		/**
		 * A clock that only moves forward, which times a pool machine's opens: a step of the wall clock
		 * neither lets a machine open more nor makes it wait longer.
		 */
		private elapsed = () => performance.now(),
	) {
		this.#runKey = key
			? Buffer.from(hkdfSync("sha256", key, "", RUN_CONTEXT, 32))
			: undefined;
	}
	/** Whether build run credentials outlive this process, so a build can resume after a restart. */
	get durable() {
		return !!this.#runKey;
	}
	#sign(payload: string) {
		return createHmac("sha256", this.#runKey!).update(payload).digest();
	}
	/**
	 * A build's run credential: its run, signed with a key derived from the deployment's own, so a
	 * restarted server can check it without having stored it. The build's state still decides
	 * whether it is accepted: it ends with the build.
	 */
	#durableToken(fields: string[]) {
		let payload = Buffer.from(fields.join("\n")).toString("base64url");
		// The signature first, at its fixed length, keeps the whole token one base64url word.
		return `${RUN_PREFIX}${this.#sign(payload).toString("base64url")}${payload}`;
	}
	/** The fields of a durable run credential this deployment signed. */
	#durableFields(token: string): string[] | undefined {
		if (!this.#runKey || !token.startsWith(RUN_PREFIX) || token.length > 512) return undefined;
		let body = token.slice(RUN_PREFIX.length);
		let signature = body.slice(0, SIGNATURE_LENGTH);
		let payload = body.slice(SIGNATURE_LENGTH);
		if (!payload || !/^[A-Za-z0-9_-]+$/.test(body)) return undefined;
		let given = Buffer.from(signature, "base64url");
		let expected = this.#sign(payload);
		if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
		return Buffer.from(payload, "base64url").toString("utf8").split("\n");
	}
	/** The run a durable build credential names, when this deployment signed it. */
	durableRun(token: string): DurableRun | undefined {
		let [documentId, id, kind, rest] = this.#durableFields(token) ?? [];
		if (!documentId || !id || rest !== undefined) return undefined;
		if (kind !== "implementation" && kind !== "rebuild") return undefined;
		return { documentId, id, kind };
	}
	/**
	 * The investigation attempt a durable run credential names, when this deployment signed it. It
	 * is accepted only once its run is moved to its machine's current connection (`runToken`).
	 */
	durableInvestigation(token: string): DurableInvestigation | undefined {
		let [documentId, id, kind, generation, rest] = this.#durableFields(token) ?? [];
		if (!documentId || !id || kind !== "investigation" || rest !== undefined) return undefined;
		if (!generation || !/^[1-9][0-9]{0,15}$/.test(generation)) return undefined;
		return { documentId, id, generation: Number(generation) };
	}
	/**
	 * Accept a durable build credential this process has not seen, as after a restart, for the
	 * connection that now holds its build.
	 */
	adopt(token: string, connectionId: string, run: DurableRun) {
		if (!this.#connections.has(connectionId)) return;
		this.#runTokens.set(`${connectionId}:${run.id}:1:${run.kind}`, token);
		this.#tokens.set(fingerprint(token), {
			connectionId,
			run: { id: run.id, documentId: run.documentId, generation: 1, kind: run.kind },
		});
		this.#remember(run.id, run.documentId);
	}
	/** Whether this process already holds a credential, or refused it. */
	holds(token: string) {
		let key = fingerprint(token);
		return this.#tokens.has(key) || this.#revoked.has(key);
	}
	/**
	 * A paired machine comes online with the checkouts it has: protocol 5 and up for any repository
	 * its owner can push to, an older connector for its one checkout's. Its token lives only in this
	 * process.
	 */
	open(
		machine: {
			id: string;
			owner: string;
			login: string;
			autoRun: boolean;
			tokenHash?: Uint8Array;
			version?: string;
			protocol?: number;
		},
		label: string,
		checkouts: Source[],
		about: About = {},
	) {
		this.#expire();
		let anyRepository = (machine.protocol ?? 1) >= ANY_REPOSITORY_PROTOCOL;
		let live = [...this.#connections.values()].filter(value => this.#live(value));
		if (machine.owner === POOL_OWNER) this.#admitPool(machine.id, live);
		else {
			let owned = live.filter(value => value.owner === machine.owner);
			if (
				owned.length >= OWNER_CONNECTIONS
				|| !anyRepository
					&& checkouts.some(checkout =>
						owned.filter(value => serves(value, checkout.repositoryId)).length >= 8
					)
			) fail("connection-limit");
		}
		let connection: Connection = {
			id: crypto.randomUUID(),
			owner: machine.owner,
			login: machine.login,
			machineId: machine.id,
			...machine.tokenHash ? { tokenHash: new Uint8Array(machine.tokenHash) } : {},
			label,
			checkouts,
			anyRepository,
			expiresAt: this.now() + CONNECTION_MS,
			autoRun: machine.autoRun,
			...(machine.version ? { version: machine.version } : {}),
			...(machine.protocol !== undefined ? { protocol: machine.protocol } : {}),
			about: this.#drained.has(machine.id) ? { ...about, draining: true } : about,
		};
		if (about.draining) this.#ownDraining.add(connection.id);
		let token = randomBytes(32).toString("base64url");
		this.#connections.set(connection.id, connection);
		this.#openedElapsed.set(connection.id, this.elapsed());
		this.#heard.set(connection.id, this.elapsed());
		this.#openOrder.set(connection.id, ++this.#opens);
		if (machine.owner === POOL_OWNER) {
			this.#poolOpens.set(machine.id, [...this.#poolOpens.get(machine.id) ?? [], this.elapsed()]);
		}
		// A machine that had no live connection starts what waited for it, as this one says it may.
		this.#promote(machine.id);
		this.#about.set(machine.id, about);
		this.#tokens.set(fingerprint(token), { connectionId: connection.id });
		return { connection, token };
	}
	/**
	 * Refuses a pool machine's new connection, for now, past its own limits or the pool's: its live
	 * connections (`POOL_MACHINE_CONNECTIONS`), the connections it opened in the last minute
	 * (`POOL_MACHINE_OPENS`), or the pool's live connections in this process (POOL_CONNECTIONS_MAX).
	 * Each refusal says when to try again. A refused connection is not counted as opened.
	 */
	#admitPool(machineId: string, live: Connection[]) {
		let own = live.filter(value => value.machineId === machineId);
		if (own.length >= POOL_MACHINE_CONNECTIONS) {
			throw new ConnectLater(
				"connection-limit",
				`This pool machine already has ${POOL_MACHINE_CONNECTIONS} live connections. Chopin takes another as one ends: connect again after the time in Retry-After.`,
				429,
				Math.max(1, Math.ceil(Math.min(...own.map(value => this.#left(value))) / 1000)),
			);
		}
		let elapsed = this.elapsed();
		let opens = (this.#poolOpens.get(machineId) ?? []).filter(at =>
			at > elapsed - POOL_OPEN_WINDOW_MS
		);
		this.#poolOpens.set(machineId, opens);
		if (opens.length >= POOL_MACHINE_OPENS) {
			throw new ConnectLater(
				"connection-rate-limited",
				`This pool machine opened ${POOL_MACHINE_OPENS} connections in the last minute. Connect again after the time in Retry-After.`,
				429,
				secondsUntil(opens[0]! + POOL_OPEN_WINDOW_MS, elapsed),
			);
		}
		if (live.filter(isPool).length >= this.poolConnectionsMax) {
			throw new ConnectLater(
				"pool-connections-full",
				`This server already has its most live pool connections (POOL_CONNECTIONS_MAX, ${this.poolConnectionsMax}). Connect again after the time in Retry-After.`,
				503,
				POOL_FULL_RETRY_SECONDS,
			);
		}
	}
	/**
	 * What this process keeps of pool machines' opens: how many machines, and how many opens in all.
	 * A machine is kept while its last open is within `POOL_OPEN_WINDOW_MS` (a sweep drops it after);
	 * its older opens go as it next connects, so it keeps at most `POOL_MACHINE_OPENS` of them. That
	 * bounds the record by the machines that opened in the last minute, however many ever connected,
	 * though an older open of a kept machine may still be counted.
	 */
	poolOpenRecord() {
		let opens = 0;
		for (let list of this.#poolOpens.values()) opens += list.length;
		return { machines: this.#poolOpens.size, opens };
	}
	/** Whether any machine is connected now. */
	any() {
		return this.all().length > 0;
	}
	/** Every live connection, in the order they opened. */
	all() {
		return [...this.#connections.values()].filter(value => this.#live(value));
	}
	/** Live connections of pool machines. */
	pooled() {
		return [...this.#connections.values()].filter(value => isPool(value) && this.#live(value));
	}
	/** Live connections of one paired machine. */
	machine(machineId: string) {
		return [...this.#connections.values()].filter(value =>
			value.machineId === machineId && this.#live(value)
		);
	}
	/**
	 * How long a paired machine has been connected: since its oldest live connection opened, on the
	 * clock that only moves forward, so a step of the wall clock neither ages it nor makes it
	 * younger. None while it has no live connection.
	 */
	connectedFor(machineId: string) {
		let ages = this.machine(machineId).map(value =>
			this.elapsed() - (this.#openedElapsed.get(value.id) ?? this.elapsed())
		);
		return ages.length ? Math.max(...ages) : undefined;
	}
	/**
	 * How long a machine has been back on a live connection it opened after `since`, one of its
	 * connections this process knows: the newest of them, on the clock that only moves forward, so a
	 * step of the wall clock neither ages it nor makes it younger. None while it has none.
	 */
	backFor(machineId: string, since: string): number | undefined {
		let after = this.#openOrder.get(since);
		if (after === undefined) return undefined;
		let ages = this.machine(machineId)
			.filter(value => (this.#openOrder.get(value.id) ?? 0) > after)
			.map(value => this.elapsed() - (this.#openedElapsed.get(value.id) ?? this.elapsed()));
		return ages.length ? Math.min(...ages) : undefined;
	}
	/** What a machine last said about itself while this server ran, connected or not. */
	about(machineId: string): About | undefined {
		return this.#about.get(machineId);
	}
	/** Whether a token is a run's, which the coding agent itself presents. */
	run(token: string) {
		return !!this.#tokens.get(fingerprint(token))?.run || !!this.durableRun(token)
			|| !!this.durableInvestigation(token);
	}
	lookup(token: string) {
		let refused = this.#revoked.get(fingerprint(token));
		if (refused) fail(refused);
		let grant = this.#tokens.get(fingerprint(token));
		let connection = grant && this.get(grant.connectionId);
		if (!grant || !connection) fail("connection-unavailable");
		return { grant, connection };
	}
	get(id: string) {
		let value = this.#connections.get(id);
		return value && this.#live(value) ? value : undefined;
	}
	/**
	 * Hears from `connection`, which lives `CONNECTION_MS` on, and answers whether it did: one that
	 * ended, or whose life ran out, while it was heard stays so.
	 */
	touch(connection: Connection): boolean {
		if (this.#connections.get(connection.id) !== connection || !this.#live(connection)) {
			return false;
		}
		connection.expiresAt = this.now() + CONNECTION_MS;
		this.#heard.set(connection.id, this.elapsed());
		return true;
	}
	/** How long a connection has left to live unless it is heard from: none once it has ended. */
	#left(connection: Connection) {
		let heard = this.#heard.get(connection.id);
		return heard === undefined ? 0 : heard + CONNECTION_MS - this.elapsed();
	}
	/** Whether a connection is live: heard from within `CONNECTION_MS`, on the clock that only moves forward. */
	#live(connection: Connection) {
		return this.#left(connection) > 0;
	}
	/**
	 * Heard from within about two of its long-poll or heartbeat intervals. A silent connection
	 * stays usable until it expires, but new work should not be queued on it.
	 */
	fresh(connection: Connection) {
		return this.#left(connection) > CONNECTION_MS - FRESH_MS;
	}
	/** Live connections that serve a repository, most recently heard from first. */
	list(repositoryId: string, owner?: string) {
		return [...this.#connections.values()].filter(value =>
			serves(value, repositoryId) && this.#live(value)
			&& (owner === undefined || value.owner === owner)
		).sort((a, b) => this.#left(b) - this.#left(a));
	}
	/**
	 * How many builds a connection's machine runs at once, as its connector last reported; one for a
	 * connector that reports none, which runs one at a time.
	 */
	slots(connectionId: string) {
		return this.#connections.get(connectionId)?.about?.resources?.applied?.builds ?? 1;
	}
	/** The builds of a connection's machine. */
	#machineSlots(connectionId: string) {
		let machineId = this.#connections.get(connectionId)?.machineId;
		return machineId === undefined ? undefined : this.#slots.get(machineId);
	}
	/**
	 * The documents whose builds hold a slot on a connection's machine: running, or for its
	 * connector to claim next.
	 */
	heldBy(connectionId: string): string[] {
		return (this.#machineSlots(connectionId)?.held ?? []).map(held => held.documentId);
	}
	holding(connectionId: string, documentId: string) {
		return this.heldBy(connectionId).includes(documentId);
	}
	/** Documents whose builds wait for a slot on a connection's machine, in the order they start. */
	queued(connectionId: string): string[] {
		let machineId = this.#connections.get(connectionId)?.machineId;
		return machineId === undefined
			? []
			: this.#order(machineId).map(waiting => waiting.documentId);
	}
	/**
	 * The builds waiting on a machine in the order they start: in turn by person (`fairOrder`), its
	 * owner's like anyone's. The line every machine takes from holds people to their caps.
	 */
	#order(machineId: string) {
		let turns = this.#turnsOn(machineId);
		return fairOrder(
			this.#slots.get(machineId)?.waiting ?? [],
			user => turns.last(user),
			waiting => waiting.user,
		);
	}
	#turnsOn(machineId: string) {
		let turns = this.#turns.get(machineId) ?? new Turns();
		this.#turns.set(machineId, turns);
		return turns;
	}
	/** Whether a live connection's machine has a slot for another build. */
	room(connectionId: string) {
		let connection = this.get(connectionId);
		return !!connection && !this.#recovering
			&& (this.#slots.get(connection.machineId)?.held.length ?? 0)
				< this.capacity(connection.machineId);
	}
	/**
	 * Give a live connection's machine a document's build, asked for at `at`: it waits in line by when
	 * it was asked for, and holds a slot as soon as every build asked for before it has one, at once
	 * when there is room. Says whether it holds a slot or waits; nothing for a connection that is gone.
	 * A restart forgets every slot and the line: builds come back as their documents are seen again,
	 * so a build asked for after the restart may start before an older one that comes back later.
	 * One that `existed` before (given back after a restart, or moved to its machine's new connection)
	 * was asked for before any build asked for in the same millisecond since: it goes ahead of them,
	 * whether they wait or hold a slot not claimed yet. `user` asked for it (its owner, unless said):
	 * everyone's start in turn.
	 */
	take(
		connectionId: string,
		documentId: string,
		at = this.now(),
		existed = false,
		user?: string,
	): "held" | "queued" | undefined {
		let connection = this.get(connectionId);
		if (!connection) return undefined;
		let slots = this.#placed(documentId, connection.machineId);
		let held = () => slots.held.some(value => value.documentId === documentId);
		if (!held() && !slots.waiting.some(waiting => waiting.documentId === documentId)) {
			if (existed) {
				// Builds not claimed yet that it was asked for no later than give their slots back first,
				// so it lands ahead of them in line.
				for (let value of slots.held.filter(value => !value.claimed && value.at >= at)) {
					this.#giveBack(connection.machineId, value);
				}
			}
			line(slots.waiting, { documentId, at, user: user ?? connection.owner }, existed);
			this.#promote(connection.machineId);
		}
		return held() ? "held" : "queued";
	}
	/** A slot not claimed yet goes back to the head of its machine's line, with its turn. */
	#giveBack(machineId: string, value: Held) {
		let slots = this.#slots.get(machineId)!;
		slots.held = slots.held.filter(item => item !== value);
		if (value.turn) this.#turnsOn(machineId).undo(value.user, value.turn);
		line(slots.waiting, { documentId: value.documentId, at: value.at, user: value.user }, true);
	}
	/**
	 * A build its connector claimed holds a slot on the machine, whatever the count, as it runs: on
	 * its claim, and on its renewals after a restart forgot every slot. `user` asked for it, as for
	 * `take`.
	 */
	hold(connectionId: string, documentId: string, at = this.now(), user?: string) {
		let connection = this.#connections.get(connectionId);
		if (!connection) return;
		let slots = this.#placed(documentId, connection.machineId);
		let waited = slots.waiting.find(waiting => waiting.documentId === documentId);
		slots.waiting = slots.waiting.filter(waiting => waiting.documentId !== documentId);
		let held = slots.held.find(value => value.documentId === documentId);
		if (held) held.claimed = true;
		else {
			let who = user ?? waited?.user ?? connection.owner;
			slots.held.push({
				documentId,
				at,
				user: who,
				claimed: true,
				turn: this.#turnsOn(connection.machineId).served(who),
			});
		}
		// One more claimed build may leave a slot too many reserved for one not claimed yet.
		this.#promote(connection.machineId);
	}
	/** A machine's builds, once a document's build is off every other machine. */
	#placed(documentId: string, machineId: string) {
		this.#unplace(documentId, machineId);
		let slots = this.#slots.get(machineId) ?? { held: [], waiting: [] };
		this.#slots.set(machineId, slots);
		return slots;
	}
	/**
	 * Forget a document's finished, deleted or unreachable build so it cannot strand a slot: on the
	 * machine it ran on, `machineId`, so a newer build of the document on another machine keeps its
	 * place, or on any machine when that isn't known. The builds waiting there take the slot it
	 * frees, earliest asked for first, and the machine is woken to claim them.
	 */
	release(documentId: string, machineId?: string) {
		if (machineId === undefined) this.#unplace(documentId);
		else this.#unplace(documentId, undefined, machineId);
	}
	/** How many builds its connector claimed hold slots on a machine, leaving out `except`'s. */
	claimedOn(machineId: string, except?: string) {
		return (this.#slots.get(machineId)?.held ?? []).filter(held =>
			held.claimed && held.documentId !== except
		).length;
	}
	/**
	 * Admit work to a machine one admission at a time: a build taking its place in line, a claim,
	 * a new limit its connector reports, its connection opening or its disconnection. Each sees the
	 * last one's slots, so none starts work another would have refused.
	 */
	admitting<T>(machineId: string, action: () => Promise<T>): Promise<T> {
		return this.locked(`machine:${machineId}`, action);
	}
	/** A starting process looks for the builds an earlier one left: nothing starts until `recovered`. */
	recovering() {
		this.#recovering = true;
	}
	/** Whether a starting process is still looking for the builds an earlier one left. */
	get restoring() {
		return this.#recovering;
	}
	/** The builds an earlier process left are back in line: what waits starts, earliest first. */
	recovered() {
		this.#recovering = false;
		for (let machineId of this.#slots.keys()) this.#promote(machineId);
		// What waits in the line may start too: every machine's poll looks again.
		this.wakePool();
	}
	/** The documents whose builds hold a slot or wait for one on a machine. */
	/** How many of a machine's build slots are held now. */
	machineHeld(machineId: string) {
		return this.#slots.get(machineId)?.held.length ?? 0;
	}
	machineDocuments(machineId: string): string[] {
		let slots = this.#slots.get(machineId);
		return slots
			? [...slots.held, ...slots.waiting].map(value => value.documentId)
			: [];
	}
	/**
	 * Take a document's build off every machine but `keep`, or off `only`, as a document has one
	 * build at a time: the slot it frees goes to what waits there.
	 */
	#unplace(documentId: string, keep?: string, only?: string) {
		for (let [machineId, slots] of this.#slots) {
			if (machineId === keep || only !== undefined && machineId !== only) continue;
			let held = slots.held.filter(value => value.documentId !== documentId);
			let waiting = slots.waiting.filter(value => value.documentId !== documentId);
			if (held.length === slots.held.length && waiting.length === slots.waiting.length) continue;
			let freed = held.length < slots.held.length;
			slots.held = held;
			slots.waiting = waiting;
			this.#promote(machineId);
			// A slot it frees may take what waits in the line: the machine's poll looks again.
			if (freed) this.wakeMachine(machineId);
			if (!slots.held.length && !slots.waiting.length) this.#slots.delete(machineId);
		}
	}
	/**
	 * Its connector reported how many builds it runs at once again. More start what waits at once;
	 * fewer put the latest builds not claimed yet back at the head of the line, in order, and never
	 * take a slot from a claimed one.
	 */
	resized(connectionId: string) {
		let connection = this.#connections.get(connectionId);
		if (connection) this.#promote(connection.machineId);
	}
	/**
	 * Where a document's build stands on a connection's machine: whether it holds a slot, how many
	 * builds wait ahead of it while it waits, and the documents whose builds hold the machine's slots.
	 */
	place(connectionId: string, documentId: string) {
		let slots = this.#machineSlots(connectionId);
		let ahead = this.queued(connectionId).indexOf(documentId);
		let holding = (slots?.held ?? []).map(held => held.documentId);
		return {
			held: holding.includes(documentId),
			...(ahead >= 0 ? { ahead } : {}),
			holding,
		};
	}
	/**
	 * How many builds a machine runs at once, as the connection its connector polls on reports; none
	 * while it drains.
	 */
	capacity(machineId: string) {
		let newest = this.newest(machineId);
		return newest && !newest.about?.draining ? this.slots(newest.id) : 0;
	}
	/**
	 * Fit what holds a machine's slots to how many builds it runs at once: past it, the latest
	 * asked for of the builds not claimed yet go back into the machine's line by when they were
	 * asked for, which puts them at its head (one the line every machine takes from gave it goes
	 * back there at its next poll); below it, what waits starts in `#order`, in turn by person. A
	 * claimed build keeps its slot, whatever the count.
	 */
	#promote(machineId: string) {
		let slots = this.#slots.get(machineId);
		if (!slots || this.#recovering) return;
		let capacity = this.capacity(machineId);
		while (slots.held.length > capacity) {
			let latest = slots.held.reduce<Held | undefined>(
				(found, value) => !value.claimed && (!found || value.at >= found.at) ? value : found,
				undefined,
			);
			if (!latest) break;
			this.#giveBack(machineId, latest);
		}
		let turns = this.#turnsOn(machineId);
		let starting = this.#order(machineId).slice(0, Math.max(0, capacity - slots.held.length));
		for (let entry of starting) {
			slots.waiting = slots.waiting.filter(value => value !== entry);
			slots.held.push({ ...entry, claimed: false, turn: turns.served(entry.user) });
		}
		if (starting.length) this.wakeMachine(machineId);
	}
	runToken(
		connectionId: string,
		documentId: string,
		id: string,
		generation: number,
		kind?: "implementation" | "rebuild",
	) {
		let key = `${connectionId}:${id}:${generation}:${kind ?? "experiment"}`;
		let existing = this.#runTokens.get(key);
		if (existing) return existing;
		let token = !this.#runKey
			? randomBytes(32).toString("base64url")
			: this.#durableToken(
				kind ? [documentId, id, kind] : [documentId, id, "investigation", String(generation)],
			);
		this.#runTokens.set(key, token);
		this.#tokens.set(fingerprint(token), {
			connectionId,
			run: { id, documentId, generation, ...(kind ? { kind } : {}) },
		});
		this.#remember(id, documentId);
		return token;
	}
	#remember(id: string, documentId: string) {
		this.#runs.delete(id);
		this.#runs.set(id, documentId);
		for (let old of this.#runs.keys()) {
			if (this.#runs.size <= RUNS) break;
			this.#runs.delete(old);
		}
	}
	/** A build was offered for a document, so its claim finds the document without naming it. */
	offered(buildId: string, documentId: string) {
		this.#remember(buildId, documentId);
	}
	/** The document of a run this process handed out, whichever connection holds it now. */
	runDocument(id: string) {
		return this.#runs.get(id);
	}
	/**
	 * Whether this process opened the connection, connected or ended within the last hour. One it
	 * never knew was opened before the server restarted.
	 */
	known(id: string) {
		return this.#connections.has(id) || this.#ended.has(id);
	}
	/**
	 * Move a run from one connection of a machine to a newer one of the same machine: the run
	 * credential the agent holds, which keeps working once the old connection ends. It keeps its slot
	 * on the machine.
	 */
	rebind(from: string, to: Connection, documentId: string, runId: string) {
		this.hold(to.id, documentId);
		for (let [key, token] of this.#runTokens) {
			if (!key.startsWith(`${from}:${runId}:`)) continue;
			this.#runTokens.delete(key);
			this.#runTokens.set(`${to.id}:${key.slice(from.length + 1)}`, token);
		}
		for (let grant of this.#tokens.values()) {
			if (grant.connectionId === from && grant.run?.id === runId) grant.connectionId = to.id;
		}
	}
	revoke(id: string) {
		let connection = this.#connections.get(id);
		this.#connections.delete(id);
		this.#ownDraining.delete(id);
		this.#openedElapsed.delete(id);
		this.#heard.delete(id);
		if (connection) this.#ended.set(id, this.elapsed());
		for (let key of this.#runTokens.keys()) {
			if (key.startsWith(`${id}:`)) this.#runTokens.delete(key);
		}
		for (let [key, grant] of this.#tokens) if (grant.connectionId === id) this.#tokens.delete(key);
		if (connection) {
			this.wakeConnection(connection);
			return this.onEnded?.(connection);
		}
	}
	/**
	 * How long ago a connection this process knew ended, within the last hour, on the clock that only
	 * moves forward.
	 */
	endedFor(id: string) {
		let at = this.#ended.get(id);
		return at === undefined ? undefined : this.elapsed() - at;
	}
	/**
	 * The live connection of a machine that opened last, in the order this process opened them,
	 * which its connector polls on now.
	 */
	newest(machineId: string) {
		return this.machine(machineId).reduce<Connection | undefined>(
			(found, value) =>
				!found || (this.#openOrder.get(value.id) ?? 0) >= (this.#openOrder.get(found.id) ?? 0)
					? value
					: found,
			undefined,
		);
	}
	revokeMachine(machineId: string, code = "machine-revoked") {
		for (let connection of this.#connections.values()) {
			if (connection.machineId !== machineId) continue;
			for (let [key, grant] of this.#tokens) {
				if (grant.connectionId === connection.id) this.#revoked.set(key, code);
			}
			this.revoke(connection.id);
		}
	}
	sweep(): Promise<void> | undefined {
		this.#expire();
		return this.#waitForExpiry();
	}
	stopExpiring(): Promise<void> | undefined {
		this.#expiryStopped = true;
		return this.#waitForExpiry();
	}
	#expire() {
		if (this.#expiryStopped) return;
		for (let [id, connection] of this.#connections) {
			if (this.#live(connection)) continue;
			let ended = this.revoke(id);
			if (!ended) continue;
			this.#expiring.add(ended);
			let forget = () => this.#expiring.delete(ended);
			void ended.then(forget, forget);
		}
		for (let [id, at] of this.#ended) {
			if (at > this.elapsed() - ENDED_MS) continue;
			this.#ended.delete(id);
			this.#openOrder.delete(id);
		}
		let elapsed = this.elapsed();
		for (let [id, opens] of this.#poolOpens) {
			if ((opens.at(-1) ?? -Infinity) <= elapsed - POOL_OPEN_WINDOW_MS) this.#poolOpens.delete(id);
		}
	}
	#waitForExpiry() {
		if (this.#expiring.size) return Promise.allSettled(this.#expiring).then(() => {});
	}
	/** Wake every connector waiting for work in a repository, and every one serving any. */
	wake(repositoryId: string) {
		for (let key of new Set([repositoryId, ANY])) {
			for (let resolve of this.#waiters.get(key) ?? []) resolve();
		}
	}
	/**
	 * The server is about to stop listening: every connector waiting for work is woken to its
	 * ordinary empty answer, and none waits again. It asks again, and reaches the next process.
	 */
	stopWaiting() {
		this.#released = true;
		for (let waiters of this.#waiters.values()) for (let resolve of waiters) resolve();
	}
	/**
	 * Whether the waits were stopped: a poll woken by that answers with what it already found, asking
	 * the pool nothing more, so the cut that waits for it is not held by work it would then do.
	 */
	get waitsStopped(): boolean {
		return this.#released;
	}
	/** Wake the connectors that wait on what this connection serves. */
	wakeConnection(connection: Connection) {
		if (connection.anyRepository) this.wake(ANY);
		for (let checkout of connection.checkouts) this.wake(checkout.repositoryId);
	}
	/**
	 * Wake every poll of one paired machine, which answers with its owner's resource limits even when
	 * there is no work. A poll about to wait that read the machine before this is not kept waiting
	 * either (`machineWakes`).
	 */
	wakeMachine(machineId: string) {
		this.#machineWakes.set(machineId, this.machineWakes(machineId) + 1);
		for (let resolve of this.#waiters.get(machineKey(machineId)) ?? []) resolve();
	}
	/** Pool machines the server marked draining, whatever their connectors say. */
	#drained = new Set<string>();
	/** The connections whose connector itself says it drains, whatever the server's mark. */
	#ownDraining = new Set<string>();
	/** What a connection's connector says, on every request, of whether it drains. */
	ownDraining(connectionId: string, draining: boolean) {
		if (draining) this.#ownDraining.add(connectionId);
		else this.#ownDraining.delete(connectionId);
	}
	/**
	 * The server marked a pool machine draining, or lifted the mark: its live connections take
	 * nothing new while it stands, and one that opens later starts draining. Lifting it leaves a
	 * connector that says it drains draining, as its next request says again.
	 */
	drain(machineId: string, on: boolean) {
		if (on) this.#drained.add(machineId);
		else this.#drained.delete(machineId);
		for (let connection of this.machine(machineId)) {
			let { draining: _was, ...about } = connection.about ?? {};
			// The mark lifted, a connector that says it drains still does.
			connection.about = on || this.#ownDraining.has(connection.id)
				? { ...about, draining: true }
				: about;
		}
		this.#promote(machineId);
		this.wakeMachine(machineId);
	}
	/** Whether the server marked a machine draining. */
	drained(machineId: string) {
		return this.#drained.has(machineId);
	}
	/** The line changed: every machine's polls are woken to admit what they can. */
	wakePool() {
		let machines = new Set([...this.#connections.values()].map(value => value.machineId));
		for (let machineId of machines) this.wakeMachine(machineId);
	}
	/**
	 * How many times a machine's polls have been woken, read before a poll reads the machine: a
	 * wake between that read and its wait, which no waiter heard, makes the wait end at once.
	 */
	machineWakes(machineId: string) {
		return this.#machineWakes.get(machineId) ?? 0;
	}
	/**
	 * Wait, at most 20 seconds, for work this connection may take, or a change to its machine; not
	 * at all if its machine was woken since `wakes` was read.
	 */
	wait(connection: Connection, signal: AbortSignal, wakes?: number) {
		if (this.#released) return Promise.resolve();
		if (wakes !== undefined && this.machineWakes(connection.machineId) !== wakes) {
			return Promise.resolve();
		}
		let keys = [
			machineKey(connection.machineId),
			...connection.anyRepository
				? [ANY]
				: connection.checkouts.map(checkout => checkout.repositoryId),
		];
		return new Promise<void>(resolve => {
			let finish = () => {
				clearTimeout(timer);
				for (let key of keys) {
					let set = this.#waiters.get(key);
					set?.delete(finish);
					if (set && !set.size) this.#waiters.delete(key);
				}
				signal.removeEventListener("abort", finish);
				resolve();
			};
			let timer = setTimeout(finish, 20_000);
			for (let key of keys) {
				let set = this.#waiters.get(key) ?? new Set();
				this.#waiters.set(key, set);
				set.add(finish);
			}
			signal.addEventListener("abort", finish, { once: true });
			if (signal.aborted) finish();
		});
	}
	async locked<T>(id: string, action: () => Promise<T>): Promise<T> {
		let next = (this.#locks.get(id) ?? Promise.resolve()).catch(() => {}).then(action);
		this.#locks.set(id, next);
		try {
			return await next;
		} finally {
			if (this.#locks.get(id) === next) this.#locks.delete(id);
		}
	}
}
