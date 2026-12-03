import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import type { Source } from "@chopin/experiment";
import type { ResourcesReport, SandboxReport } from "@chopin/protocol/connector";
import { admit, DEFAULT_CAPS, fairOrder, Turns, under } from "./fair-share";
import type { Caps, Turn } from "./fair-share";
import { fail, fingerprint } from "./service";
import { machineUser } from "../storage/model";
import type { MachineOwner } from "../storage/model";

/** What a connector says about itself when it asks to pair; a checkout is optional. */
export type PairingInput = Partial<Omit<Source, "repositoryId">> & { label: string };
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
	/**
	 * Its owner shares the machine with teammates, who may choose it for a document's work; Default
	 * machine may also run the Planner of a document whose creator has no machine that can. Stored
	 * with the machine.
	 */
	shared?: boolean;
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
	/** The capability labels it has, such as `os:linux` and `tool:verus`, as its connector said. */
	capabilities?: string[];
	agent?: { name: string; version?: string };
	/** Whether the connector runs each agent in an NVX microVM, and if not, why. */
	sandbox?: SandboxReport;
	storeProblem?: string;
	/** The host's size and the limits its agents run under, as its connector last reported them. */
	resources?: ResourcesReport;
};
/** The browser's approval of a pairing, waiting for GitHub to authorize the machine. */
export type Approval = {
	owner: string;
	login: string;
	autoRun: boolean;
	shared?: boolean;
	repositoryId?: string;
};
type Pending = {
	id: string;
	input: PairingInput;
	proof: string;
	/** Shown by both the connector and the pairing page so a person can cross-check them. */
	code: string;
	expiresAt: number;
	approval?: Approval;
	machineId?: string;
	/** The machine token, handed once to the connector that holds the pairing secret. */
	token?: string;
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
 * connector said it runs one apart from everything of the owner's, and it isn't draining.
 */
export function takesGuests(connection: Connection) {
	return !!connection.about?.guests && !connection.about.draining;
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

/** The checkout a connection said it has of a repository, if any. */
export function checkoutOf(connection: Connection, repositoryId: string) {
	return connection.checkouts.find(value => value.repositoryId === repositoryId);
}

/** Every repository's connector waits on this key too, when it serves any repository. */
const ANY = "*";
/** The key a machine's polls wait under beside its repositories', which no repository id takes. */
function machineKey(machineId: string) {
	return `machine:${machineId}`;
}

/** How many live connections one owner may have at once. */
const OWNER_CONNECTIONS = 32;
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

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function confirmation() {
	let bytes = randomBytes(8);
	let code = [...bytes].map(byte => CODE_ALPHABET[byte % CODE_ALPHABET.length]).join("");
	return `${code.slice(0, 4)}-${code.slice(4)}`;
}

export class Connections {
	#pending = new Map<string, Pending>();
	#connections = new Map<string, Connection>();
	#tokens = new Map<string, Grant>();
	/** Tokens of revoked machines' connections, so they keep saying why instead of vanishing. */
	#revoked = new Map<string, string>();
	#runTokens = new Map<string, string>();
	/** Each run's document, by run id, for the newest runs this process handed out. */
	#runs = new Map<string, string>();
	/** When each connection that ended in the last hour ended, by id. */
	#ended = new Map<string, number>();
	/** When each live connection opened, by id. */
	#opened = new Map<string, number>();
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
	/**
	 * Whose turn it is on each machine that takes several people's builds, by machine: its owner's
	 * go first, and everyone else's in turn.
	 */
	#turns = new Map<string, Turns>();
	/**
	 * How many builds one person may have holding slots at once on a machine that isn't theirs, and
	 * how many Planners there; the operator sets them.
	 */
	caps: Caps = DEFAULT_CAPS;
	/**
	 * Until a starting process has found the builds an earlier one left waiting, nothing starts: a
	 * build asked for now waits in line, and those found join it by when they were asked for.
	 */
	#recovering = false;
	#used = new Map<string, string>();
	/** Each person's machine for a document, keyed by document and person; none is automatic. */
	#choices = new Map<string, string>();
	/** Each person's favorite machine, which Automatic prefers, by person. */
	#favorites = new Map<string, string>();
	/** False from unread() until restore(): the stored choices could not be read yet. */
	#choicesRead = true;
	#locks = new Map<string, Promise<unknown>>();
	/** What each machine's newest connection said about it, kept once it disconnects. */
	#about = new Map<string, About>();
	/** Called once with each connection that ends: disconnected, expired, or its machine revoked. */
	onEnded?: (connection: Connection) => void;
	/** Signs build run credentials so they can be checked again after a restart; none without a key. */
	#runKey: Buffer | undefined;
	constructor(
		private now = () => Date.now(),
		/** The deployment's SESSION_ENCRYPTION_KEY, from which build run credentials are derived. */
		key?: Uint8Array,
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
	#durableToken(run: DurableRun) {
		let payload = Buffer.from([run.documentId, run.id, run.kind].join("\n")).toString("base64url");
		// The signature first, at its fixed length, keeps the whole token one base64url word.
		return `${RUN_PREFIX}${this.#sign(payload).toString("base64url")}${payload}`;
	}
	/** The run a durable build credential names, when this deployment signed it. */
	durableRun(token: string): DurableRun | undefined {
		if (!this.#runKey || !token.startsWith(RUN_PREFIX) || token.length > 512) return undefined;
		let body = token.slice(RUN_PREFIX.length);
		let signature = body.slice(0, SIGNATURE_LENGTH);
		let payload = body.slice(SIGNATURE_LENGTH);
		if (!payload || !/^[A-Za-z0-9_-]+$/.test(body)) return undefined;
		let given = Buffer.from(signature, "base64url");
		let expected = this.#sign(payload);
		if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
		let [documentId, id, kind, rest] = Buffer.from(payload, "base64url").toString("utf8")
			.split("\n");
		if (!documentId || !id || rest !== undefined) return undefined;
		if (kind !== "implementation" && kind !== "rebuild") return undefined;
		return { documentId, id, kind };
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
	create(input: PairingInput) {
		this.sweep();
		if (this.#pending.size >= 100) fail("pairing-capacity");
		let secret = randomBytes(32).toString("base64url");
		let id = crypto.randomUUID();
		let code = confirmation();
		this.#pending.set(id, {
			id,
			input,
			proof: fingerprint(secret),
			code,
			expiresAt: this.now() + 300_000,
		});
		return { id, secret, code };
	}
	pending(id: string) {
		let value = this.#pending.get(id);
		if (!value || value.expiresAt <= this.now()) fail("pairing-expired");
		return value;
	}
	/** Record who approved a pairing in the browser; another account cannot take it over. */
	approve(id: string, approval: Approval) {
		let value = this.pending(id);
		if (value.approval && value.approval.owner !== approval.owner) fail("already-paired");
		if (!value.machineId) value.approval = approval;
		return value;
	}
	/** The machine GitHub authorized for an approved pairing, and its token for the connector. */
	paired(id: string, machineId: string, token: string) {
		let value = this.pending(id);
		value.machineId = machineId;
		value.token = token;
	}
	claim(id: string, secret: string) {
		let value = this.pending(id);
		if (value.proof !== fingerprint(secret)) fail("pairing-forbidden");
		return value.token ? { token: value.token } : { waiting: true as const };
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
			shared?: boolean;
			version?: string;
			protocol?: number;
		},
		label: string,
		checkouts: Source[],
		about: About = {},
	) {
		this.sweep();
		let anyRepository = (machine.protocol ?? 1) >= ANY_REPOSITORY_PROTOCOL;
		let owned = [...this.#connections.values()].filter(value =>
			value.owner === machine.owner && value.expiresAt > this.now()
		);
		if (
			owned.length >= OWNER_CONNECTIONS
			|| !anyRepository
				&& checkouts.some(checkout =>
					owned.filter(value => serves(value, checkout.repositoryId)).length >= 8
				)
		) fail("connection-limit");
		let connection: Connection = {
			id: crypto.randomUUID(),
			owner: machine.owner,
			login: machine.login,
			machineId: machine.id,
			label,
			checkouts,
			anyRepository,
			expiresAt: this.now() + CONNECTION_MS,
			autoRun: machine.autoRun,
			...(machine.shared ? { shared: true } : {}),
			...(machine.version ? { version: machine.version } : {}),
			...(machine.protocol !== undefined ? { protocol: machine.protocol } : {}),
			about: this.#drained.has(machine.id) ? { ...about, draining: true } : about,
		};
		let token = randomBytes(32).toString("base64url");
		this.#connections.set(connection.id, connection);
		this.#opened.set(connection.id, this.now());
		// A machine that had no live connection starts what waited for it, as this one says it may.
		this.#promote(machine.id);
		this.#about.set(machine.id, about);
		this.#tokens.set(fingerprint(token), { connectionId: connection.id });
		return { connection, token };
	}
	/** Its owner shared a machine with teammates or stopped: its live connections follow at once. */
	share(machineId: string, shared: boolean) {
		for (let connection of this.machine(machineId)) {
			if (shared) connection.shared = true;
			else delete connection.shared;
		}
	}
	/**
	 * Live connections of machines their owners share with teammates, other than `owner`'s, that
	 * serve a repository and take guest launches: each owner's favorite first, then the most
	 * recently heard from.
	 */
	shared(repositoryId: string, owner: string) {
		return this.list(repositoryId).filter(value =>
			value.shared && value.owner !== owner && takesGuests(value)
		)
			.sort((a, b) =>
				Number(this.#favorites.get(b.owner) === b.machineId)
				- Number(this.#favorites.get(a.owner) === a.machineId)
			);
	}
	/** Live connections of pool machines. */
	pooled() {
		return [...this.#connections.values()].filter(value =>
			isPool(value) && value.expiresAt > this.now()
		);
	}
	/** Live connections of one paired machine. */
	machine(machineId: string) {
		return [...this.#connections.values()].filter(value =>
			value.machineId === machineId && value.expiresAt > this.now()
		);
	}
	/** Since when a paired machine has been connected: its oldest live connection's opening. */
	connectedSince(machineId: string) {
		let opened = this.machine(machineId).map(value => this.#opened.get(value.id) ?? this.now());
		return opened.length ? Math.min(...opened) : undefined;
	}
	/** What a machine last said about itself while this server ran, connected or not. */
	about(machineId: string): About | undefined {
		return this.#about.get(machineId);
	}
	/** Whether a token is a run's, which the coding agent itself presents. */
	run(token: string) {
		return !!this.#tokens.get(fingerprint(token))?.run || !!this.durableRun(token);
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
		return value && value.expiresAt > this.now() ? value : undefined;
	}
	touch(connection: Connection) {
		connection.expiresAt = this.now() + CONNECTION_MS;
	}
	/**
	 * Heard from within about two of its long-poll or heartbeat intervals. A silent connection
	 * stays usable until it expires, but new work should not be queued on it.
	 */
	fresh(connection: Connection) {
		return connection.expiresAt - CONNECTION_MS > this.now() - FRESH_MS;
	}
	/** Live connections that serve a repository, most recently heard from first. */
	list(repositoryId: string, owner?: string) {
		return [...this.#connections.values()].filter(value =>
			serves(value, repositoryId) && value.expiresAt > this.now()
			&& (owner === undefined || value.owner === owner)
		).sort((a, b) => b.expiresAt - a.expiresAt);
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
	 * The builds waiting on a machine in the order they start, as admission takes them: its owner's
	 * first, in line, then the others' in turn (`fairOrder`); and after all of those, a person's
	 * that their cap holds back until one of theirs ends.
	 */
	#order(machineId: string) {
		let turns = this.#turnsOn(machineId);
		let owner = this.newest(machineId)?.owner;
		let fair = fairOrder(
			this.#slots.get(machineId)?.waiting ?? [],
			owner,
			user => turns.last(user),
			waiting => waiting.user,
		);
		let free = admit(fair, owner, Infinity, (user, more) => this.#underCap(machineId, user, more));
		return [...free, ...fair.filter(entry => !free.includes(entry))];
	}
	/** Whether `user` may hold `more` slots on a machine beside those they hold now. */
	#underCap(machineId: string, user: string, more: number) {
		return under(this.caps.runs, this.#working(machineId, user) + more);
	}
	#turnsOn(machineId: string) {
		let turns = this.#turns.get(machineId) ?? new Turns();
		this.#turns.set(machineId, turns);
		return turns;
	}
	/** How many builds `user` asked for hold slots on a machine. */
	#working(machineId: string, user: string) {
		return (this.#slots.get(machineId)?.held ?? []).filter(held => held.user === user).length;
	}
	/**
	 * Other work waiting on a machine (its investigations), in the order it starts there: its
	 * owner's first, then everyone else's in the same turns as its builds.
	 */
	fairly<T extends { user: string }>(machineId: string, waiting: readonly T[]): T[] {
		let turns = this.#turnsOn(machineId);
		return fairOrder(
			waiting,
			this.newest(machineId)?.owner,
			user => turns.last(user),
			value => value.user,
		);
	}
	/**
	 * Whether `user` may start one more piece of work on a machine now, beside `running` of theirs
	 * that holds no build slot: always on their own machine, else while under `caps.runs`.
	 */
	underCap(machineId: string, user: string, running = 0) {
		return this.newest(machineId)?.owner === user || this.#underCap(machineId, user, running);
	}
	/** Work of `user`'s other than a build started on a machine: it was their turn. */
	served(machineId: string, user: string) {
		this.#turnsOn(machineId).served(user);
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
	 * the owner's builds start first, and everyone else's in turn, each while they hold fewer slots
	 * than `caps.runs`.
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
	/** The builds an earlier process left are back in line: what waits starts, earliest first. */
	recovered() {
		this.#recovering = false;
		for (let machineId of this.#slots.keys()) this.#promote(machineId);
	}
	/** The documents whose builds hold a slot or wait for one on a machine. */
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
			slots.held = held;
			slots.waiting = waiting;
			this.#promote(machineId);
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
	 * asked for of the builds not claimed yet go back into line by when they were asked for, which
	 * puts them at its head, others' before its owner's; below it, what waits starts in `#order`:
	 * the machine owner's builds first, earliest asked for first, then everyone else's in turn,
	 * skipping a person who already holds `caps.runs` slots there, where that is set. A claimed build
	 * keeps its slot, whatever the count.
	 */
	#promote(machineId: string) {
		let slots = this.#slots.get(machineId);
		if (!slots || this.#recovering) return;
		let capacity = this.capacity(machineId);
		let owner = this.newest(machineId)?.owner;
		while (slots.held.length > capacity) {
			// Others' slots go back before its owner's, so the owner's work still goes first.
			let latest = (others: boolean) =>
				slots.held.reduce<Held | undefined>(
					(found, value) =>
						!value.claimed && (value.user !== owner) === others
							&& (!found || value.at >= found.at)
							? value
							: found,
					undefined,
				);
			let back = latest(true) ?? latest(false);
			if (!back) break;
			this.#giveBack(machineId, back);
		}
		let turns = this.#turnsOn(machineId);
		let starting = admit(
			this.#order(machineId),
			owner,
			capacity - slots.held.length,
			(user, more) => this.#underCap(machineId, user, more),
		);
		for (let entry of starting) {
			slots.waiting = slots.waiting.filter(value => value !== entry);
			slots.held.push({ ...entry, claimed: false, turn: turns.served(entry.user) });
		}
		if (starting.length) this.wakeMachine(machineId);
	}
	/** Remember the connection that last ran work for a document, to prefer it next time. */
	use(documentId: string, connectionId: string) {
		this.#used.set(documentId, connectionId);
	}
	/**
	 * `owner`'s live connections that serve a repository and may take their work on `documentId`:
	 * every machine of theirs on connector protocol 5 and up, whatever checkouts it has, and an
	 * older one connected for this repository. Whether the machine's owner can push to it is
	 * checked as the work is claimed. A chosen
	 * machine's connections only, so an offline choice leaves none rather than falling back to
	 * another machine. Automatic offers all of them: the owner's favorite machine first, then the
	 * one last used for the document.
	 */
	candidates(
		repositoryId: string,
		owner: string,
		documentId: string,
		/** Null asks what automatic would pick, whatever the person chose. */
		chosen: string | null | undefined = this.chosen(documentId, owner),
	) {
		// Until the stored choices are read, nobody knows which machine may take the work.
		if (!this.#choicesRead && chosen !== null) return [];
		let last = this.#used.get(documentId);
		let favorite = chosen ? undefined : this.#favorites.get(owner);
		// A machine that drains takes nothing new.
		return this.list(repositoryId, owner).filter(value =>
			(!chosen || value.machineId === chosen) && !value.about?.draining
		)
			.sort((a, b) =>
				Number(b.machineId === favorite) - Number(a.machineId === favorite)
				|| Number(b.id === last) - Number(a.id === last)
			);
	}
	/**
	 * The live connections of the teammate's shared machine `machineId`, for `owner`. Whether its
	 * owner can push to the repository is checked where work is queued and claimed.
	 */
	#sharedOn(repositoryId: string, owner: string, machineId: string | undefined) {
		return !machineId || !this.#choicesRead
			? []
			: this.list(repositoryId).filter(value =>
				value.machineId === machineId && value.owner !== owner && value.shared
				&& takesGuests(value)
			);
	}
	/** The live connections of the teammate's shared machine `owner` chose for `documentId`. */
	chosenShared(repositoryId: string, owner: string, documentId: string) {
		return this.#sharedOn(repositoryId, owner, this.chosen(documentId, owner));
	}
	/**
	 * The live connections of the teammate's shared machine that is `owner`'s favorite, while they
	 * chose no machine for `documentId`: Automatic prefers it where it serves the repository.
	 */
	favoriteShared(repositoryId: string, owner: string, documentId: string) {
		return this.chosen(documentId, owner)
			? []
			: this.#sharedOn(repositoryId, owner, this.#favorites.get(owner));
	}
	/**
	 * The connections that may take the work `owner` asks for on `documentId`: a teammate's shared
	 * machine that is their favorite, then those candidates() offers, then the teammate's shared
	 * machine they chose. Never for work Chopin starts by itself, which stays on its own owner's
	 * machines.
	 */
	requested(repositoryId: string, owner: string, documentId: string) {
		return [
			...this.favoriteShared(repositoryId, owner, documentId),
			...this.candidates(repositoryId, owner, documentId),
			...this.chosenShared(repositoryId, owner, documentId),
		];
	}
	/**
	 * Whether a connection may take `person`'s work on `documentId` (its owner's unless said), as
	 * candidates() decides. A teammate's machine takes only the work of someone who chose it, or,
	 * where they chose none, made it their favorite.
	 */
	allows(documentId: string, connection: Connection, person = connection.owner) {
		if (!this.#choicesRead) return false;
		let chosen = this.chosen(documentId, person);
		// A machine that drains takes nothing new of anyone's, its owner's rebuilds included.
		return connection.owner === person
			? (chosen === undefined || connection.machineId === chosen) && !connection.about?.draining
			: connection.machineId === (chosen ?? this.#favorites.get(person)) && takesGuests(connection);
	}
	/**
	 * Whether the stored choices have been read. Until they are, no connection takes anyone's
	 * work: a choice that cannot be read is never taken for automatic.
	 */
	get choicesRead() {
		return this.#choicesRead;
	}
	/** The stored choices are not read yet; work waits for restore(). */
	unread() {
		this.#choicesRead = false;
	}
	/** The stored choices and favorites, read; work may be routed again. */
	restore(
		choices: { channelId: string; userId: string; machineId: string }[],
		favorites: { userId: string; machineId: string }[] = [],
	) {
		for (let value of choices) this.choose(value.channelId, value.userId, value.machineId);
		for (let value of favorites) this.favor(value.userId, value.machineId);
		this.#choicesRead = true;
	}
	/** The machine `owner` prefers when a document is on Automatic, if any. */
	favorite(owner: string) {
		return this.#favorites.get(owner);
	}
	/** Remember a stored favorite; without a machine, the person has none. */
	favor(owner: string, machineId?: string) {
		if (machineId) this.#favorites.set(owner, machineId);
		else this.#favorites.delete(owner);
	}
	/** The machine `owner` chose for `documentId`, or undefined for automatic. */
	chosen(documentId: string, owner: string) {
		return this.#choices.get(`${documentId}\n${owner}`);
	}
	/** Remember a stored choice; without a machine, the person is back to automatic. */
	choose(documentId: string, owner: string, machineId?: string) {
		let key = `${documentId}\n${owner}`;
		if (machineId) this.#choices.set(key, machineId);
		else this.#choices.delete(key);
	}
	/** The machines people chose for a document's work, one per person at most. */
	chosenFor(documentId: string) {
		return [...this.#choices].filter(([key]) => key.startsWith(`${documentId}\n`))
			.map(([, machineId]) => machineId);
	}
	/** The documents whose work someone chose a machine for. */
	choosing(machineId: string) {
		return [...this.#choices].filter(([, value]) => value === machineId).map(([key]) => {
			let [documentId, owner] = key.split("\n") as [string, string];
			return { documentId, owner };
		});
	}
	/** A revoked machine is nobody's choice, or favorite, any more. */
	unchoose(machineId: string) {
		for (let [key, value] of this.#choices) if (value === machineId) this.#choices.delete(key);
		this.unfavor(machineId);
	}
	/** Forget everyone's favorite of a machine, except `keep`'s: its owner's own stays. */
	unfavor(machineId: string, keep?: string) {
		for (let [owner, value] of this.#favorites) {
			if (value === machineId && owner !== keep) this.#favorites.delete(owner);
		}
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
		// A build's credential can be checked again after a restart; an investigation's cannot.
		let token = kind && this.#runKey
			? this.#durableToken({ id, documentId, kind })
			: randomBytes(32).toString("base64url");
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
		if (this.#used.get(documentId) === from) this.#used.set(documentId, to.id);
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
		this.#opened.delete(id);
		if (connection) this.#ended.set(id, this.now());
		for (let [document, used] of this.#used) if (used === id) this.#used.delete(document);
		for (let key of this.#runTokens.keys()) {
			if (key.startsWith(`${id}:`)) this.#runTokens.delete(key);
		}
		for (let [key, grant] of this.#tokens) if (grant.connectionId === id) this.#tokens.delete(key);
		if (connection) {
			this.wakeConnection(connection);
			this.onEnded?.(connection);
		}
	}
	/** When a connection this process knew ended, within the last hour. */
	endedAt(id: string) {
		return this.#ended.get(id);
	}
	/** The live connection of a machine that opened last, which its connector polls on now. */
	newest(machineId: string) {
		return this.machine(machineId).reduce<Connection | undefined>(
			(found, value) =>
				!found || (this.#opened.get(value.id) ?? 0) >= (this.#opened.get(found.id) ?? 0)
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
	sweep() {
		for (let [id, pending] of this.#pending) {
			if (pending.expiresAt <= this.now()) this.#pending.delete(id);
		}
		for (let [id, connection] of this.#connections) {
			if (connection.expiresAt <= this.now()) this.revoke(id);
		}
		for (let [id, at] of this.#ended) if (at <= this.now() - ENDED_MS) this.#ended.delete(id);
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
			connection.about = on ? { ...about, draining: true } : about;
		}
		this.#promote(machineId);
		this.wakeMachine(machineId);
	}
	/** Whether the server marked a machine draining. */
	drained(machineId: string) {
		return this.#drained.has(machineId);
	}
	/** The pool's line changed: every pool machine's polls are woken to admit what they can. */
	wakePool() {
		let machines = new Set(
			[...this.#connections.values()].filter(isPool).map(value => value.machineId),
		);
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
