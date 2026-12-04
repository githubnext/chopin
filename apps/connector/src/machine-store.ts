import {
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

import {
	MACHINE_STORE_ADAPTER,
	type MachineStoreLogin,
	passwordlessStoreUrl,
	type RepositoryStoreLogin,
} from "@chopin/protocol/machine-store";
import { failureCause } from "./connection";
import {
	classifyConnectorError,
	endRepositoryStore,
	errorCode,
	machineStoreLogin,
	type RepositoryStoreCredential,
	repositoryStoreLogin,
} from "./machine";
import { ConnectorError } from "./mcp";
import { delay, renewalDelay, retryDelay, transient } from "./reconnect";
import type { Output } from "./output";
import { readOwn, realDirectory, writeOwn } from "./ai-agent";
import { loopbackUrlInGuest } from "./nvx";
import { background, later } from "./background";
import { redacted, shownText } from "./terminal-text";

/** The adapter releases agents here are given, as the Atomic they run. */
export const STORE_ADAPTER_RANGE = "^0.10.30";
export const STORE_ADAPTER_SPEC = `${MACHINE_STORE_ADAPTER}@${STORE_ADAPTER_RANGE}`;
export const STORE_MAX_CONNECTIONS = 4;
export const UNUSABLE_SAVED_STORE =
	"The saved database settings for this machine's agents have no URL without a password, so they "
	+ "weren't used.";
const STORE_PACKAGE = `npm:${MACHINE_STORE_ADAPTER}`;
const INSTALL_TIMEOUT_MS = 180_000;

export function storeFolder(directory: string) {
	return join(directory, "agent-store");
}

function adapterManifest(root: string) {
	return join(root, "node_modules", ...MACHINE_STORE_ADAPTER.split("/"), "package.json");
}

/** Whether `root` holds an adapter release in `STORE_ADAPTER_RANGE`. */
function adapterInRange(root: string): boolean {
	let version: unknown;
	try {
		version = (JSON.parse(readFileSync(adapterManifest(root), "utf8")) as { version?: unknown })
			.version;
	} catch {
		return false;
	}
	return typeof version === "string" && Bun.semver.satisfies(version, STORE_ADAPTER_RANGE);
}

/** An agent's Atomic directory is shared writable with its microVM, so nothing a link names is written. */
function writePrivate(path: string, text: string) {
	writeOwn(path, text);
}

export function storageSettings(url: string, passwordFile: string) {
	if (!passwordlessStoreUrl(url)) throw new Error(UNUSABLE_SAVED_STORE);
	return {
		adapter: MACHINE_STORE_ADAPTER,
		options: { url, maxConnections: STORE_MAX_CONNECTIONS },
		secrets: { password: { file: passwordFile } },
	};
}

export function saveMachineStore(directory: string, login: MachineStoreLogin) {
	let folder = storeFolder(directory);
	mkdirSync(folder, { recursive: true, mode: 0o700 });
	let password = join(folder, "password");
	let settings = storageSettings(login.url, password);
	writePrivate(password, login.password);
	writePrivate(
		join(folder, "settings.json"),
		JSON.stringify({ storage: settings }, null, "\t") + "\n",
	);
}

export function savedMachineStore(directory: string): MachineStoreLogin | undefined {
	let folder = storeFolder(directory);
	let text: string;
	try {
		text = readFileSync(join(folder, "settings.json"), "utf8");
	} catch {
		return undefined;
	}
	let url: unknown;
	try {
		url = (JSON.parse(text) as { storage?: { options?: { url?: unknown } } }).storage?.options?.url;
	} catch {
		throw new Error(UNUSABLE_SAVED_STORE);
	}
	if (!passwordlessStoreUrl(url)) throw new Error(UNUSABLE_SAVED_STORE);
	let password = readFileSync(join(folder, "password"), "utf8");
	if (!password) throw new Error(UNUSABLE_SAVED_STORE);
	return { url, password };
}

export function forgetMachineStore(directory: string) {
	let folder = storeFolder(directory);
	rmSync(join(folder, "password"), { force: true });
	rmSync(join(folder, "settings.json"), { force: true });
}

export type AdapterInstaller = (root: string, signal?: AbortSignal) => Promise<void>;

export const npmInstall: AdapterInstaller = async (root, signal) => {
	let npm = Bun.which("npm");
	if (!npm) throw new Error("npm isn't on this machine's PATH");
	let child = Bun.spawn(
		[
			npm,
			"install",
			STORE_ADAPTER_SPEC,
			"--prefix",
			root,
			"--legacy-peer-deps",
			"--omit=dev",
			"--ignore-scripts",
			"--no-audit",
			"--no-fund",
		],
		{
			cwd: root,
			stdin: "ignore",
			stdout: "ignore",
			stderr: "pipe",
			signal: AbortSignal.any([AbortSignal.timeout(INSTALL_TIMEOUT_MS), ...signal ? [signal] : []]),
		},
	);
	let [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
	if (code !== 0) {
		let line = redacted(stderr).split("\n").map(value => value.trim()).findLast(Boolean);
		throw new Error(`npm install failed${line ? `: ${line.slice(0, 200)}` : ` (exit ${code})`}`);
	}
};

export async function storeAdapter(
	directory: string,
	install: AdapterInstaller = npmInstall,
	signal?: AbortSignal,
): Promise<string> {
	let root = join(storeFolder(directory), "npm");
	if (adapterInRange(root)) return root;
	// An install goes to a folder of its own and replaces the cached one only once it holds a
	// release in range, so a failed install never leaves an older or broken adapter to be served.
	let staging = `${root}.${process.pid}.${crypto.randomUUID()}`;
	mkdirSync(staging, { recursive: true, mode: 0o700 });
	try {
		writeFileSync(join(staging, "package.json"), '{"private": true}\n', { mode: 0o600 });
		await install(staging, signal);
		if (!adapterInRange(staging)) {
			throw new Error(`the install left no ${STORE_ADAPTER_SPEC}`);
		}
		rmSync(root, { recursive: true, force: true });
		renameSync(staging, root);
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
	return root;
}

function agentSettings(path: string): Record<string, unknown> {
	try {
		// Never what a link a guest left there names: that could be any of the person's files.
		let parsed: unknown = JSON.parse(readOwn(path) ?? "");
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? parsed as Record<string, unknown>
			: {};
	} catch {
		return {};
	}
}

function generatedStorage(storage: unknown, passwordFile: string) {
	let settings = storage as
		| { adapter?: unknown; secrets?: { password?: { file?: unknown } } }
		| undefined;
	return settings?.adapter === MACHINE_STORE_ADAPTER
		&& settings.secrets?.password?.file === passwordFile;
}

export function forgetAgentStore(atomicDirectory: string) {
	let password = join(atomicDirectory, "storage-password");
	let path = join(atomicDirectory, "settings.json");
	if (existsSync(path)) {
		let existing = agentSettings(path);
		if (generatedStorage(existing.storage, password)) {
			let { storage: _, packages, ...kept } = existing;
			let remaining = Array.isArray(packages)
				? packages.filter(value => value !== STORE_PACKAGE)
				: packages;
			writePrivate(
				path,
				JSON.stringify(
					{
						...kept,
						...(Array.isArray(remaining) && remaining.length === 0 ? {} : { packages: remaining }),
					},
					null,
					"\t",
				) + "\n",
			);
		}
	}
	rmSync(password, { force: true });
}

/** Where an agent keeps its Atomic sessions: written into its own Atomic directory as it starts. */
export interface SessionStore {
	/** The database server's host and port, which agents' sandboxes let them reach. */
	readonly host: string;
	write(atomicDirectory: string): void;
	/** Passwords handed out, to mask wherever an agent might print one. */
	secrets(): string[];
}

/**
 * The URL an agent in a microVM reaches the database `url` names by. One on this machine's loopback,
 * which in the microVM is its own, is named as the microVM reaches this machine, `HOST_NAME`, through
 * the proxy, which allows its port there (see `Sandbox.allow`). The adapter connects to a database on
 * loopback without TLS when its URL names no `sslmode`, and asks `verify-full` of any other host, so
 * such a URL gets `sslmode=disable`: the database is reached as it was on this machine. One that
 * names an `sslmode` keeps it; `verify-full` then needs a certificate that names `HOST_NAME`.
 */
export function guestStoreUrl(url: string) {
	let renamed = loopbackUrlInGuest(url, () => true);
	if (renamed === undefined) return url;
	let parsed = new URL(renamed);
	if (!parsed.searchParams.has("sslmode")) parsed.searchParams.set("sslmode", "disable");
	return parsed.href;
}

/**
 * Writes `login` and the adapter into an agent's Atomic directory as its storage settings, its URL
 * as the agent's microVM reaches the database (see `guestStoreUrl`).
 */
function writeStore(atomicDirectory: string, adapter: string, login: MachineStoreLogin) {
	realDirectory(atomicDirectory);
	// Made new, as a link a guest left in its place would send the copy elsewhere.
	rmSync(join(atomicDirectory, "npm"), { recursive: true, force: true });
	cpSync(adapter, join(atomicDirectory, "npm"), { recursive: true });
	let password = join(atomicDirectory, "storage-password");
	let storage = storageSettings(guestStoreUrl(login.url), password);
	writePrivate(password, login.password);
	let path = join(atomicDirectory, "settings.json");
	let existing = agentSettings(path);
	let packages = Array.isArray(existing.packages) ? existing.packages : [];
	writePrivate(
		path,
		JSON.stringify(
			{
				...existing,
				packages: packages.includes(STORE_PACKAGE) ? packages : [...packages, STORE_PACKAGE],
				storage,
			},
			null,
			"\t",
		) + "\n",
	);
}

function hostOf(url: string) {
	let parsed = new URL(url);
	return `${parsed.hostname}:${parsed.port || "5432"}`;
}

/**
 * This machine's login to its own database, and the adapter its agents reach a database with.
 * With `chopin`, each managed launch asks Chopin for a login of its own to its repository's
 * database instead (`launchStore`), on the same server. A pool machine has no login of its own
 * (`repositoriesOnly`): only the server, where its launches ask theirs, so none is ever written.
 */
export class AgentStore implements SessionStore {
	constructor(
		readonly login: MachineStoreLogin,
		readonly adapter: string,
		readonly chopin?: { url: string; machine: string },
		readonly repositoriesOnly = false,
	) {}

	get host(): string {
		return hostOf(this.login.url);
	}

	write(atomicDirectory: string) {
		if (this.repositoriesOnly) throw new Error("This machine has no database login of its own.");
		writeStore(atomicDirectory, this.adapter, this.login);
	}

	secrets() {
		return this.login.password ? [this.login.password] : [];
	}
}

/** How soon a renewal that failed for want of a connection is tried again. */
const STORE_RETRY_MS = 30_000;
/** How soon a renewal Chopin refused, though not for the launch being over, is tried again. */
const STORE_REFUSED_RETRY_MS = 5 * 60_000;
/** Refusals that mean the launch asking is over, so nothing it asks again could change them. */
const STORE_OVER = new Set([
	"run-unknown",
	"credential-invalid",
	"not-found",
	"machine-revoked",
	"machine-reauthorize",
]);
/** How long one request about a launch's login may go unanswered. */
const STORE_REQUEST_MS = 15_000;
/**
 * The first wait before a launch's first ask for its login, which failed for now, is tried again:
 * doubled each time, 15 times it all told (1, 2, 4 and 8 seconds), as its start waits meanwhile.
 */
const STORE_START_RETRY_MS = 1_000;

/**
 * One launch's login to its repository's database, in its own Atomic directory for as long as it
 * runs (see `launchStore`): asked for again before each deadline with the launch's credential as it
 * is then, and ended with the launch.
 */
export class LaunchStore implements SessionStore {
	#login: RepositoryStoreLogin;
	/** What the launch shows Chopin now, never with a spare's login: that is `#handing`. */
	#credential: RepositoryStoreCredential;
	/**
	 * A spare's login being handed to the document its Planner took: shown with each ask until one
	 * that showed it is answered, whatever credential comes meanwhile.
	 */
	#handing: string | undefined;
	#seen: string[];
	#timer: ReturnType<typeof setTimeout> | undefined;
	#current: Promise<void> | undefined;
	#stopped = false;

	constructor(
		readonly options: {
			url: string;
			machine: string;
			adapter: string;
			directory: string;
			ask: typeof repositoryStoreLogin;
			end: typeof endRepositoryStore;
			retryMs?: number;
			refusedRetryMs?: number;
		},
		credential: RepositoryStoreCredential,
		login: RepositoryStoreLogin,
	) {
		this.#credential = credential;
		this.#login = login;
		this.#seen = [login.password];
		this.#schedule(login, 0);
	}

	/** Its login's name in Chopin. */
	get login(): string {
		return this.#login.login;
	}

	get host(): string {
		return hostOf(this.#login.url);
	}

	write(atomicDirectory: string) {
		writeStore(atomicDirectory, this.options.adapter, this.#login);
	}

	secrets() {
		return [...this.#seen];
	}

	/**
	 * Asks again now with the launch's credential as it is now: a Planner's renewed one, or the
	 * Planner credential of the document a spare is handed, with the spare's login.
	 */
	async renew(credential: RepositoryStoreCredential): Promise<void> {
		if ("planner" in credential && credential.login) {
			this.#handing = credential.login;
			this.#credential = { planner: credential.planner };
		} else {
			this.#credential = credential;
		}
		await this.#single();
	}

	/**
	 * Stops asking, and ends the login at Chopin, best-effort: else it lapses at its deadline. An ask
	 * on its way, which nothing waits for, ends the login it brings back once it is answered.
	 */
	async stop(): Promise<void> {
		if (this.#stopped) return;
		this.#stopped = true;
		clearTimeout(this.#timer);
		await this.options.end(
			this.options.url,
			this.options.machine,
			this.#login.login,
			AbortSignal.timeout(STORE_REQUEST_MS),
		).catch(() => {});
	}

	/**
	 * Asked for again halfway through what is left of it, counted from now by how long Chopin said
	 * it lasts, whatever this machine's clock says: a Chopin away for less than that half never
	 * finds it lapsed.
	 */
	#schedule(login: RepositoryStoreLogin, floor: number) {
		let left = login.validMs ?? login.expiresAt - Date.now();
		this.#later(renewalDelay(left / 2, floor));
	}

	#later(ms: number) {
		if (this.#stopped) return;
		clearTimeout(this.#timer);
		this.#timer = later("renew a launch's database login", ms, () => this.#single());
		this.#timer.unref?.();
	}

	/** One ask at a time: one wanted while another runs starts once that one ends. */
	#single(): Promise<void> {
		let next = (this.#current ?? Promise.resolve()).then(() =>
			this.#stopped ? undefined : this.#ask()
		);
		this.#current = next;
		let done = () => {
			if (this.#current === next) this.#current = undefined;
		};
		background("finish a launch's database login", next.then(done, done));
		return next;
	}

	async #ask(): Promise<void> {
		let retry = this.options.retryMs ?? STORE_RETRY_MS;
		let handing = this.#handing;
		let sent: RepositoryStoreCredential = handing && "planner" in this.#credential
			? { planner: this.#credential.planner, login: handing }
			: this.#credential;
		try {
			let next = await this.options.ask(
				this.options.url,
				this.options.machine,
				sent,
				AbortSignal.timeout(STORE_REQUEST_MS),
			);
			// An answer once the launch has stopped holds a login Chopin made or renewed meanwhile: it
			// ends too.
			if (this.#stopped) {
				if (next) {
					await this.options.end(
						this.options.url,
						this.options.machine,
						next.login,
						AbortSignal.timeout(STORE_REQUEST_MS),
					).catch(() => {});
				}
				return;
			}
			if (!next || next.login !== this.#login.login || hostOf(next.url) !== this.host) {
				// Never another login under a running Atomic: this one lasts until its deadline, and the
				// one Chopin made instead ends now.
				if (next && next.login !== this.#login.login) {
					await this.options.end(
						this.options.url,
						this.options.machine,
						next.login,
						AbortSignal.timeout(STORE_REQUEST_MS),
					).catch(() => {});
				}
				return;
			}
			// Handed over: its renewals show the Planner credential alone from now on.
			if ("login" in sent && this.#handing === handing) this.#handing = undefined;
			if (next.password !== this.#login.password) this.#seen.push(next.password);
			this.#login = next;
			// Atomic reads the password again for each new connection.
			try {
				writePrivate(join(this.options.directory, "storage-password"), next.password);
			} catch {}
			this.#schedule(next, retry);
		} catch (error) {
			if (this.#stopped) return;
			if (transient(classifyConnectorError(error))) this.#later(retryDelay(retry));
			else if (!STORE_OVER.has(errorCode(error) ?? "")) {
				// What it holds still lets it in until its deadline; the next ask comes later.
				this.#later(retryDelay(this.options.refusedRetryMs ?? STORE_REFUSED_RETRY_MS));
			}
		}
	}
}

/**
 * Chopin keeps its repositories' databases, but couldn't give a guest launch a login of its own to
 * its repository's (`why`): it doesn't start, rather than keep its sessions where no later launch
 * finds them, or in the machine's own database, which every launch here shares.
 */
export class GuestStoreUnavailable extends Error {
	override name = "GuestStoreUnavailable";
	constructor(readonly why: string) {
		super(`Chopin couldn't give this launch a login to its repository's database (${why}).`);
	}
}

/**
 * Where a managed launch keeps its Atomic sessions, for `keepSessionsIn` to write into its own
 * Atomic directory, `atomicDirectory`: a login of its own to its repository's database, asked for
 * with its credential, when Chopin keeps those; this machine's own database from a Chopin that
 * keeps none; undefined (its sessions stay on this machine) when there is no store, or Chopin
 * refused one or couldn't be asked, which it says. A `guest` launch, for someone other than the
 * machine's owner, never gets the machine's own database, which every launch here would share: its
 * sessions stay in its own agent state, which goes when it ends, where Chopin keeps no repository
 * databases, and where it does but couldn't give it a login of its own, it doesn't start
 * (`GuestStoreUnavailable`). A launch's own login ends with `stopLaunchStore`.
 */
export async function launchStore(
	store: AgentStore | undefined,
	credential: RepositoryStoreCredential,
	atomicDirectory: string,
	options: {
		output?: Output;
		signal?: AbortSignal;
		ask?: typeof repositoryStoreLogin;
		end?: typeof endRepositoryStore;
		retryMs?: number;
		refusedRetryMs?: number;
		/** The first wait before a launch's first ask is tried again, doubled each time; for tests. */
		startRetryMs?: number;
		/** A launch for someone other than the machine's owner: never the machine's own database. */
		guest?: boolean;
	} = {},
): Promise<SessionStore | undefined> {
	/** What it has where Chopin keeps no repository databases: the machine's, but never a guest's. */
	let machineOwn = options.guest || store?.repositoriesOnly ? undefined : store;
	if (!store?.chopin) return machineOwn;
	let ask = options.ask ?? repositoryStoreLogin;
	let login: RepositoryStoreLogin | undefined;
	let why: string | undefined;
	// Its Atomic starts with what it is given, for good: Chopin out of reach, or its database server
	// for now, is asked again for a while first.
	let waited = 0;
	for (let attempt = 0;; attempt++) {
		why = undefined;
		try {
			login = await ask(
				store.chopin.url,
				store.chopin.machine,
				credential,
				AbortSignal.any([
					AbortSignal.timeout(STORE_REQUEST_MS),
					...options.signal ? [options.signal] : [],
				]),
			);
			if (!login) return machineOwn;
			// Only on the server this machine's own login names, which its sandbox lets agents reach.
			if (hostOf(login.url) !== store.host) why = "Chopin named another database server";
			break;
		} catch (error) {
			why = error instanceof ConnectorError && error.said
				? error.said
				: transient(classifyConnectorError(error))
				? `Chopin couldn't be asked (${failureCause(error)})`
				: error instanceof Error
				? redacted(error.message)
				: "Chopin refused";
			let again = transient(classifyConnectorError(error))
				|| errorCode(error) === "machine-store-unavailable";
			let first = options.startRetryMs ?? STORE_START_RETRY_MS;
			let wait = first * 2 ** attempt;
			if (!again || options.signal?.aborted || waited + wait > 15 * first) break;
			await delay(wait, options.signal ?? new AbortController().signal);
			waited += wait;
		}
	}
	if (login && !why) {
		return new LaunchStore(
			{
				url: store.chopin.url,
				machine: store.chopin.machine,
				adapter: store.adapter,
				directory: atomicDirectory,
				ask,
				end: options.end ?? endRepositoryStore,
				...options.retryMs === undefined ? {} : { retryMs: options.retryMs },
				...options.refusedRetryMs === undefined ? {} : { refusedRetryMs: options.refusedRetryMs },
			},
			credential,
			login,
		);
	}
	if (options.guest) throw new GuestStoreUnavailable(why ?? "Chopin refused");
	try {
		forgetAgentStore(atomicDirectory);
	} catch {}
	options.output?.say(
		options.output.style.dim(
			`  This agent keeps its sessions on this machine: no login to its repository's database (${
				shownText(why ?? "")
			}).`,
		),
	);
	return undefined;
}

/** Stops a launch's own store, once the launch has ended: its login ends with it. */
export async function stopLaunchStore(store: SessionStore | undefined): Promise<void> {
	if (store instanceof LaunchStore) await store.stop();
}

export function keepSessionsIn(store: SessionStore, atomicDirectory: string, output?: Output) {
	try {
		store.write(atomicDirectory);
	} catch (error) {
		try {
			forgetAgentStore(atomicDirectory);
		} catch {}
		let code = (error as { code?: unknown }).code;
		output?.say(
			output.style.dim(
				`  This agent keeps its sessions on this machine: its database settings couldn't be `
					+ `written${typeof code === "string" ? ` (${code})` : ""}.`,
			),
		);
	}
}

export type MachineStoreOutcome =
	| { state: "off" }
	| { state: "ready"; store: AgentStore; saved?: true }
	| { state: "failed"; reason: string };

export async function provideMachineStore(options: {
	url: string;
	token: string;
	directory: string;
	signal?: AbortSignal;
	install?: AdapterInstaller;
	ask?: typeof machineStoreLogin;
}): Promise<MachineStoreOutcome> {
	let ask = options.ask ?? machineStoreLogin;
	let login: MachineStoreLogin | undefined;
	let saved = false;
	let repositoriesOnly = false;
	try {
		let answer = await ask(options.url, options.token, options.signal);
		if (answer && "repositoriesOnly" in answer) {
			// A pool machine's: no login of its own to save, only the server its launches ask theirs on.
			forgetMachineStore(options.directory);
			repositoriesOnly = true;
			login = { url: answer.url, password: "" };
		} else login = answer;
	} catch (error) {
		if (error instanceof ConnectorError && error.code === "machine-store-unavailable") {
			return { state: "failed", reason: error.said ?? "Chopin couldn't make it" };
		}
		if (classifyConnectorError(error) !== "retry") {
			return {
				state: "failed",
				reason: error instanceof Error ? redacted(error.message) : "Chopin refused",
			};
		}
		try {
			login = savedMachineStore(options.directory);
		} catch (savedError) {
			return { state: "failed", reason: (savedError as Error).message };
		}
		if (!login) {
			return { state: "failed", reason: `Chopin couldn't be asked (${failureCause(error)})` };
		}
		saved = true;
	}
	if (!login) {
		forgetMachineStore(options.directory);
		return { state: "off" };
	}
	try {
		if (!saved && !repositoriesOnly) saveMachineStore(options.directory, login);
		let adapter = await storeAdapter(options.directory, options.install, options.signal);
		return {
			state: "ready",
			store: new AgentStore(
				login,
				adapter,
				{ url: options.url, machine: options.token },
				repositoriesOnly,
			),
			...saved ? { saved: true } : {},
		};
	} catch (error) {
		return {
			state: "failed",
			reason: `its storage adapter couldn't be set up: ${
				error instanceof Error ? redacted(error.message, [login.password]) : "unknown error"
			}`,
		};
	}
}

export function storeReport(
	outcome: MachineStoreOutcome,
): { line: string; failed: boolean } | undefined {
	if (outcome.state === "off") return undefined;
	if (outcome.state === "ready" && outcome.store.repositoriesOnly) {
		return {
			failed: false,
			line:
				`Agents here keep their sessions in their repository's database at ${outcome.store.host}.`,
		};
	}
	if (outcome.state === "ready") {
		return {
			failed: false,
			line:
				`Agents here keep their sessions in this machine's own database at ${outcome.store.host}${
					outcome.saved ? ", with the login saved here, as Chopin couldn't be asked now" : ""
				}.`,
		};
	}
	return {
		failed: true,
		line:
			`Chopin couldn't set up this machine's database for agent sessions: ${
				shownText(outcome.reason)
			}. `
			+ "Pairing still worked. Agents here keep their sessions on this machine until a later "
			+ "connect sets it up.",
	};
}
