import { existsSync } from "node:fs";
import type { LaunchLine } from "@chopin/protocol/launch-lines";
import { mkdir, open, readdir, readFile, rm, rmdir, stat, unlink } from "node:fs/promises";
import { get as httpGet } from "node:http";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import {
	CONNECTOR_AGENT_HEADER,
	CONNECTOR_AGENT_VERSION_HEADER,
	CONNECTOR_HOST_HEADER,
	CONNECTOR_PLANNER_COMMAND_HEADER,
	CONNECTOR_PLANNER_HEADER,
	CONNECTOR_PLATFORM_HEADER,
	CONNECTOR_POOL_HEADER,
	CONNECTOR_SANDBOX_FIX_HEADER,
	CONNECTOR_SANDBOX_HEADER,
	CONNECTOR_SANDBOX_REASON_HEADER,
	CONNECTOR_SERVICE_HEADER,
	CONNECTOR_STORE_PROBLEM_HEADER,
	CONNECTOR_UPDATE_REQUIRED,
	MACHINE_TOKEN_ISSUE_MS,
	parseResourceLimits,
	SANDBOX_TEXT_LIMIT,
	type SandboxReport,
} from "@chopin/protocol/connector";
import { CONNECTOR_HEADERS, ConnectorError, jsonObject, refusal, reportedHeaders } from "./mcp";
import {
	MACHINE_TOKEN_TYPE,
	PLANNER_CREDENTIAL_TYPE,
	RUN_CREDENTIAL_TYPE,
	TOKEN_EXCHANGE,
} from "@chopin/protocol/token-exchange";
import {
	AI_ACCOUNT_UNCHECKED_RUN,
	type AiProviderGrant,
	isAiProvider,
	NO_AI_ACCOUNT_RUN,
} from "@chopin/protocol/ai-credentials";
import {
	type MachineStoreAnswer,
	machineStoreAnswer,
	repositoryStoreAnswer,
	type RepositoryStoreLogin,
} from "@chopin/protocol/machine-store";
import type { Output } from "./output";
import {
	checkStatePath,
	makeStateFolder,
	protectStateFolder,
	type Reach,
	type StateEntry,
	stateEntry,
	stateVerdicts,
	type Verdict,
} from "./windows-acl";
import { writeWholeLater } from "./whole-file";
import { configFile } from "./config";
import { connectorOs } from "./capabilities";
import { every, later } from "./background";
import { errorLine, shownText } from "./terminal-text";
import {
	askImageHelper,
	imageChallenge,
	imageDocument,
	imageHelperPath,
	plainCode,
	PoolImageReplacement,
} from "./pool-image-helper";
import {
	type MemoryRefusalCode,
	type RestoreCompatibility,
	snapshotGrant,
	type SnapshotGrantResult,
} from "./snapshot-grant";
import { readSnapshotJson, snapshotObject } from "./snapshot-json";
import { nullFile } from "./null-file";

/**
 * How people run this connector: the installed `chopin` binary, or the downloaded script, which
 * keeps Bun from loading the .env and bunfig.toml of the folder it runs in.
 */
export const SELF = Bun.isStandaloneExecutable
	? "chopin"
	: `bun --no-env-file --config=${nullFile()} connector.js`;

/**
 * How a pool machine Chopin no longer takes comes back: its first boot paired it once, and it never
 * pairs itself again.
 */
export const PAIR_AGAIN = "A new VM from the pool's image takes its place, or an operator's new "
	+ "pool pairing key, in CHOPIN_POOL_KEY, pairs this one again as it connects.";

const MESSAGES: Record<string, string> = {
	"machine-revoked": `Chopin no longer accepts this machine, so it stays stopped. ${PAIR_AGAIN}`,
	"machine-reauthorize": "GitHub no longer accepts this machine's authorization, so it stays "
		+ `stopped. ${PAIR_AGAIN}`,
	"pool-key-invalid": "Chopin refused the pool pairing key: it was used, expired, or made for "
		+ "another label. Have an operator of this Chopin make a new one for this machine's label, "
		+ "then run this command again with it in CHOPIN_POOL_KEY.",
	"pool-disabled": "This Chopin has no pool machines: it has no operators.",
	"attestation-invalid": "Chopin refused this VM's attested identity: it isn't one of the VMs its "
		+ "operator lets into the pool, or the token's audience, tenant or time is wrong. Check --attest "
		+ "names the audience Chopin's operator set.",
	"attestation-not-a-vm": "Chopin refused this machine's attested identity: it names no single "
		+ "VM, as a Uniform scale set's instances share one. Pair it from a VM of its own.",
	"attestation-in-use": "Chopin already has a pool machine for this VM. Have an operator retire or "
		+ "revoke it, then pair this VM again.",
	"attestation-disabled": "This Chopin pairs no pool machines by attested identity: its operator "
		+ "set none up. Pair with a pool pairing key in CHOPIN_POOL_KEY instead.",
};

const POOL_KEY = /^chopin_pk_[A-Za-z0-9_-]{43}$/;

/**
 * The pool pairing key from CHOPIN_POOL_KEY, which pairs a pool machine once, then cleared
 * so no process this one starts inherits it. It is never taken from the command line, where other
 * users of the machine could read it, and never saved. Something that isn't one is refused before
 * Chopin is asked.
 */
export function poolKey(): string {
	let key = process.env.CHOPIN_POOL_KEY || undefined;
	delete process.env.CHOPIN_POOL_KEY;
	if (key === undefined) {
		throw new Error(
			"This machine pairs into Chopin's pool with a one-time pool pairing key in CHOPIN_POOL_KEY, "
				+ "which isn't set. Have an operator of this Chopin make one for this machine's label, "
				+ "then run this command again with it there; on an Azure VM, pair with --attest AUDIENCE "
				+ "instead.",
		);
	}
	if (!POOL_KEY.test(key)) {
		throw new Error("CHOPIN_POOL_KEY isn't a pool pairing key, which starts chopin_pk_.");
	}
	return key;
}

/** Where an Azure VM asks for a token of its own managed identity: its instance metadata service. */
export const IMDS = "http://169.254.169.254";

/**
 * A token of this Azure VM's managed identity for `audience`, from its instance metadata service
 * (`endpoint`): what the VM pairs into the pool with (`--attest`), which proves to Chopin which VM
 * it is. `clientId` (`--attest-client-id`) names the user-assigned identity, where the VM may have
 * more than one; without it the service picks the VM's only one. Asked directly, never through a
 * proxy, held only in memory, and never written or printed.
 */
export function vmIdentity(
	audience: string,
	options: { clientId?: string; endpoint?: string; timeoutMs?: number } = {},
): Promise<string> {
	let { clientId, endpoint = IMDS, timeoutMs = 10_000 } = options;
	let url = new URL("/metadata/identity/oauth2/token", endpoint);
	url.searchParams.set("api-version", "2018-02-01");
	url.searchParams.set("resource", audience);
	if (clientId) url.searchParams.set("client_id", clientId);
	let failed = (why: string) =>
		new Error(
			`--attest couldn't get this VM's identity for ${audience} from its instance metadata service `
				+ `(${why}). It needs an Azure VM with a managed identity.`,
		);
	return new Promise((resolve, reject) => {
		// node:http, which no proxy variable sends anywhere but the VM's own metadata service.
		let request = httpGet(url, { headers: { Metadata: "true" }, timeout: timeoutMs }, response => {
			let body = "";
			response.setEncoding("utf8");
			response.on("data", chunk => body += chunk);
			response.on("end", () => {
				let token: unknown;
				try {
					token = (JSON.parse(body) as { access_token?: unknown }).access_token;
				} catch {}
				if (response.statusCode === 200 && typeof token === "string" && token) resolve(token);
				else reject(failed(`HTTP ${response.statusCode}`));
			});
		});
		request.on("timeout", () => request.destroy(new Error("no answer")));
		request.on("error", error => reject(failed(error.message)));
	});
}

/** What a checkout tells Chopin when it connects. */
export type Checkout = { repository: string; commit: string; branch?: string; label: string };

/**
 * The machine token for one Chopin server. `rotate`: it may have been read, so it is replaced before
 * it is used (`machineTokenToUse`). `previous`: the token `token` was issued to replace, kept until
 * Chopin took `token`.
 */
type Server = {
	token: string;
	label: string;
	pool?: true;
	rotate?: true;
	previous?: string;
	helperKeyPending?: true;
	withoutHelper?: true;
};
type Stored = { servers: Record<string, Server> };

const MACHINE_FILE = "machine.json";

/** The machine token file; it lives in the state directory and only its owner can read it. */
export function machineFile(directory: string) {
	return join(directory, MACHINE_FILE);
}

/**
 * What chopin reads and sets of its state folder where other accounts share the disk with it: on
 * Windows, where every launch runs as an account of its own.
 */
export type StateAccess = {
	/**
	 * Refuses the folder `path`, as given, where it or a folder it is in is a link, or another account
	 * may take a folder it is in away, or put another in its place.
	 */
	check(path: string): void;
	/**
	 * Makes the folder `path` reachable by chopin's user, SYSTEM and the Administrators alone, and
	 * what it holds with it; answers how far others could reach it before, and tells `before` so
	 * before it changes it.
	 */
	protect(path: string, before: (reach: Reach, id: string) => void): Reach;
	/**
	 * Makes the folder `path` where it isn't there yet, reachable by chopin's user, SYSTEM and the
	 * Administrators alone from the call that makes it; one there already is left as it is.
	 */
	make(path: string): void;
	/** What was found of `path` before it was protected, by a chopin that stopped before it acted on it. */
	recall(path: string): Verdict;
	/** Keeps `verdict` for `path`, where only chopin's user may change it, until it is `forget`-ten. */
	remember(path: string, verdict: Verdict): void;
	forget(path: string): void;
	/** A new name, where chopin never reads, to move the old state folder `path` aside to. */
	aside(path: string): string;
	/** The identity of what is at `path`, never what a link there leads to; none where nothing is. */
	id(path: string): string | undefined;
	/**
	 * Moves the folder at `path` to `to` through one handle to it, refused unless chopin's user,
	 * SYSTEM or the Administrators own it, and made reachable by them alone before it moves; answers
	 * its identity.
	 */
	move(path: string, to: string): string;
	/**
	 * Makes a new folder at `path`, private from the call that makes it, and answers its identity;
	 * none where anything is there already.
	 */
	fresh(path: string): string | undefined;
	/**
	 * Whether chopin's user, SYSTEM or the Administrators own what is at `path`, never what a link
	 * there leads to, how many names it has, whether it is a folder, and how far its own access lets
	 * others reach it; none where nothing is.
	 */
	entry(path: string): StateEntry | undefined;
};

const WINDOWS_STATE: StateAccess = {
	check: checkStatePath,
	protect: protectStateFolder,
	make: makeStateFolder,
	entry: stateEntry,
	...stateVerdicts,
};

function stateAccess() {
	return process.platform === "win32" ? WINDOWS_STATE : undefined;
}

async function stored(directory: string): Promise<Stored> {
	try {
		let value = JSON.parse(await readFile(machineFile(directory), "utf8")) as Stored;
		return value && typeof value.servers === "object" ? value : { servers: {} };
	} catch {
		return { servers: {} };
	}
}

/**
 * Keeps chopin's state folder, which holds the machine token, its user's alone. On Windows the mode
 * is ignored: the folder gets an access of its own (its user, SYSTEM and the Administrators, nothing
 * of where it is), so it is private wherever it is, a `CHOPIN_HOME` outside the
 * profile included, where every signed-in account, a launch's among them, could read it otherwise.
 * One not there yet is made with that access in the call that makes it. The folder is taken as
 * given (`StateAccess.check`), before it is made and once it is: one that is a link, or is in one,
 * or that another account could take away or replace, is refused. What is directly in it that
 * another account owns, or a file there with a second name, goes: a launch that could write there
 * before may have put it there, for chopin to write a token into or read as its own. machine.json
 * and config.json are left to `secureState`, as is all of it where others could change it, which
 * isn't swept. Answers what was found (`Verdict`): how far others could reach the folder before, or
 * what a chopin that stopped before it acted on that found, kept until it is
 * (`StateAccess.remember`). Throws, saying why, where it can't.
 */
export async function keepStatePrivate(
	directory: string,
	access = stateAccess(),
): Promise<Verdict> {
	access?.check(directory);
	// Its parent as well, unless there, as a drive's root always is, which can't be made.
	if (!existsSync(dirname(directory))) {
		await mkdir(dirname(directory), { recursive: true, mode: 0o700 });
	}
	if (!access) {
		await mkdir(directory, { recursive: true, mode: 0o700 });
		return { reach: "none" };
	}
	// A finding that others could change it, not acted on yet, is finished first (`setAside`):
	// nothing at its path is protected or swept as chopin's own before then.
	let kept = access.recall(directory);
	if (kept.reach === "write") return kept;
	access.make(directory);
	access.check(directory);
	let verdict: Verdict = kept;
	try {
		access.protect(directory, (found, id) => {
			let reach: Reach = found === "write" ? "write" : found === "read" ? "read" : kept.reach;
			verdict = reach === "write"
				? { reach, old: id, aside: access.aside(directory) }
				: { reach };
			if (reach !== "none") access.remember(directory, verdict);
		});
	} catch (error) {
		throw new Error(
			`chopin keeps this machine's token in ${directory}, and couldn't make that folder yours alone (${
				error instanceof Error ? error.message : String(error)
			}). Give a folder of your own with CHOPIN_HOME.`,
			{ cause: error },
		);
	}
	// Even one that holds nothing: another account may hold it open, to write in it later.
	if (verdict.reach === "write") return verdict;
	for (let name of await readdir(directory)) {
		if (name === MACHINE_FILE || name === CONFIG_FILE) continue;
		let entry = access.entry(join(directory, name));
		if (entry && (!entry.owned || !entry.folder && entry.links > 1)) {
			await removeStranger(join(directory, name));
		}
	}
	return verdict;
}

const CONFIG_FILE = basename(configFile("."));

/** Removes the file, link or empty folder at `path`, never what a link there leads to. */
async function removeStranger(path: string) {
	try {
		await unlink(path);
		return;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
	}
	try {
		await rmdir(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw new Error(
			`${path}, in chopin's state folder, is another Windows account's or has a second name, and `
				+ `chopin couldn't remove it (${
					error instanceof Error ? error.message : String(error)
				}). Remove it as an administrator, then start chopin again.`,
			{ cause: error },
		);
	}
}

/**
 * Makes chopin's state folder private (`keepStatePrivate`), then checks machine.json, which holds the
 * machine tokens, and config.json, which says what chopin runs. Where others could change the
 * folder, or either file, or another account owns one, nothing in it is trusted, whoever owns it: a
 * launch could have changed anything chopin reads or runs from it, the sessions database's adapter
 * and the sandboxes' MXC and tools included (`setAside`). Answers whether the tokens must be
 * replaced (`rotate`): others could read the folder, or machine.json, or it had a second name
 * through which it could be read; and `settle`, to call once that is done.
 */
async function inspectState(directory: string, access: StateAccess | undefined) {
	let found = await keepStatePrivate(directory, access);
	let settle = () => access?.forget(directory);
	if (!access) return { rotate: false, settle };
	if (found.reach !== "write") {
		let token = access.entry(machineFile(directory));
		let config = access.entry(configFile(directory));
		if (![token, config].some(entry => entry && (!entry.owned || entry.reach === "write"))) {
			return {
				rotate: !!token && (found.reach === "read" || token.reach === "read" || token.links > 1),
				settle,
			};
		}
		found = { reach: "write", old: access.id(directory), aside: access.aside(directory) };
		access.remember(directory, found);
	}
	return setAside(directory, access, found);
}

/**
 * Moves the state folder `directory` that others could change aside, under `found.aside`, where
 * chopin never reads it, makes a new one, private from the start, and stops, saying to revoke the
 * machine and pair it again. What happens is kept (`StateAccess.remember`) before it does, so a
 * chopin that stopped halfway finishes at its next start:
 * - The folder found (`found.old`) is moved unless the folder at `aside` is that very one; where
 *   another is at that name, it goes to a new one. It moves through a handle that makes it chopin's
 *   own first, and only if chopin's user owns it (`StateAccess.move`).
 * - Then anything at the state folder's path that isn't the new folder made for this finding
 *   (`found.fresh`) goes aside too, and a new one is made, never one there taken for it.
 */
async function setAside(directory: string, access: StateAccess, found: Verdict): Promise<never> {
	let verdict = { ...found };
	let aside = verdict.aside ?? access.aside(directory);
	let note = () => access.remember(directory, { ...verdict, aside });
	if (verdict.old && access.id(aside) !== verdict.old) {
		if (access.id(aside) !== undefined) {
			aside = access.aside(directory);
			note();
		}
		if (access.id(directory) === verdict.old) access.move(directory, aside);
	}
	for (;;) {
		let at = access.id(directory);
		if (at !== undefined && at === verdict.fresh) break;
		if (at !== undefined) access.move(directory, access.aside(directory));
		let made = access.fresh(directory);
		if (made) {
			verdict.fresh = made;
			note();
			break;
		}
	}
	let paired = existsSync(join(aside, MACHINE_FILE));
	access.forget(directory);
	throw new Error(
		`Other Windows accounts could change ${directory}, so chopin trusts nothing in it: it moved it to `
			+ `${aside}, for you to look at, and keeps its state in a new folder there. `
			+ (paired
				? `Have Chopin's operator revoke this machine, as its token may have been read. ${PAIR_AGAIN} `
				: "Run this command again. ")
			+ "Its sessions database setup (agent-store), and its cached tools and MXC, are set up again "
			+ "as it connects.",
	);
}

/**
 * Stops a running chopin once another finds that others could change its state folder (or has
 * moved it aside): what this one read from there is trusted no more. Checked every `everyMs`, by the
 * finding kept for it and by the folder's identity; `stop` hears why, as it does when it can't check.
 */
export function watchState(
	directory: string,
	stop: (why: string) => void,
	access = stateAccess(),
	everyMs = 5_000,
) {
	if (!access) return () => {};
	let id = access.id(directory);
	let timer = every("check the state folder", everyMs, () => {
		let why: string;
		try {
			if (access.recall(directory).reach !== "write" && access.id(directory) === id) return;
			why =
				`Other Windows accounts could change ${directory}, so chopin stopped: it trusts nothing `
				+ `it read there. Run \`${SELF} status\` to see where it went and what to do.`;
		} catch (error) {
			why = `chopin couldn't check ${directory} (${
				error instanceof Error ? error.message : String(error)
			}), so it stopped: it trusts nothing it read there until it can. Run \`${SELF} status\`.`;
		}
		clearInterval(timer);
		stop(why);
	});
	timer.unref?.();
	return () => clearInterval(timer);
}

/**
 * Makes chopin's state folder private and checks what it keeps there (`inspectState`), before a
 * command reads or writes anything in it: every command runs it first. Tokens that may have been
 * read are marked to be replaced (`rotate`), and machine.json is written anew, with one name.
 */
export async function secureState(directory: string, access = stateAccess()) {
	let { rotate, settle } = await inspectState(directory, access);
	if (rotate) await update(directory, () => {}, access, true);
	settle();
}

/**
 * Written whole (`writeWhole`), through a new private file renamed over machine.json, so the token
 * is never readable by others even for a moment, and a crash never leaves it half written.
 */
async function save(directory: string, value: Stored) {
	await writeWholeLater(machineFile(directory), JSON.stringify(value, null, "\t") + "\n");
}

const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 30_000;

/**
 * Change machine.json under a lock file beside it, so connectors pairing or unpairing at once
 * never lose each other's tokens: the file is read again inside the lock and written whole. The
 * state folder is made private, and what it keeps checked (`inspectState`), before the lock is
 * taken, so a lock another account left goes first. Tokens that may have been read, or all with
 * `rotate`, are marked to be replaced.
 */
async function update(
	directory: string,
	change: (value: Stored) => void,
	access = stateAccess(),
	rotate = false,
) {
	let inspected = await inspectState(directory, access);
	let replace = inspected.rotate || rotate;
	let lock = `${machineFile(directory)}.lock`;
	let deadline = Date.now() + LOCK_WAIT_MS;
	let file;
	for (let wait = 10;; wait = Math.min(wait * 2, 200)) {
		try {
			file = await open(lock, "wx", 0o600);
			break;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
		}
		if (await staleLock(lock)) {
			await rm(lock, { force: true });
			continue;
		}
		if (Date.now() >= deadline) {
			throw new Error(
				`Another chopin process is changing ${machineFile(directory)}. `
					+ `If none is running, remove ${lock}.`,
			);
		}
		await Bun.sleep(wait);
	}
	try {
		await file.writeFile(JSON.stringify({ pid: process.pid, time: Date.now() }));
		let value = await stored(directory);
		if (replace) { for (let server of Object.values(value.servers)) server.rotate = true; }
		change(value);
		await save(directory, value);
		inspected.settle();
	} finally {
		await file.close().catch(() => {});
		await rm(lock, { force: true });
	}
}

/**
 * A lock is stale once it is older than any change takes, or, where processes can be checked,
 * once the process that holds it is gone. A lock still being written counts by its file's age.
 */
async function staleLock(path: string): Promise<boolean> {
	let held: { pid?: unknown; time?: unknown } | null = null;
	let modified: number | undefined;
	try {
		modified = (await stat(path)).mtimeMs;
		held = JSON.parse(await readFile(path, "utf8"));
	} catch (err) {
		// Gone already, so the next attempt takes it; otherwise it is still being written.
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
	}
	let time = typeof held?.time === "number" ? held.time : modified;
	if (time !== undefined && Date.now() - time > LOCK_STALE_MS) return true;
	let pid = held?.pid;
	if (process.platform === "win32" || !Number.isSafeInteger(pid) || (pid as number) <= 0) {
		return false;
	}
	try {
		process.kill(pid as number, 0);
		return false;
	} catch (err) {
		// EPERM means the process exists but belongs to someone else.
		return (err as NodeJS.ErrnoException).code === "ESRCH";
	}
}

/** The label this machine was paired under for one Chopin server, without its token. */
export async function machineLabel(directory: string, origin: string) {
	let entry = (await stored(directory)).servers[origin];
	return entry?.token ? entry.label : undefined;
}

/** Each Chopin server this machine holds a token of, by its origin. */
export async function pairedServers(directory: string) {
	let { servers } = await stored(directory);
	return Object.keys(servers).filter(origin => servers[origin]?.token);
}

/** The machine token stored for one Chopin server. */
export async function machineToken(directory: string, origin: string) {
	return (await stored(directory)).servers[origin]?.token;
}

/** Whether this machine paired with `origin` without a pool image helper (snapshot images off). */
export async function machinePairedWithoutHelper(directory: string, origin: string) {
	return (await stored(directory)).servers[origin]?.withoutHelper === true;
}

/** Whether this machine paired through a pool image helper and still owes its key registration. */
export async function machineHelperKeyPending(directory: string, origin: string) {
	return (await stored(directory)).servers[origin]?.helperKeyPending === true;
}

/** Refusal when `helper` is required for snapshot images on this OS but absent or untrusted. */
export function untrustedHelperError(helper: string) {
	return new Error(
		`The image helper's socket ${helper} isn't there, or isn't one only root could have placed, so nothing was paired or started. It must be a socket root owns that only root and the socket's group can open, at its real path, in folders only root can change. Start the helper, or make the image again with ${SELF} init --image-helper SOCKET.`,
	);
}

/**
 * What this process says of its agents on every request: nothing but while a `connect` that found
 * they run in sandboxes of their own here goes on, for Chopin hands its work and credentials only to
 * a connector that says they do.
 */
let agentsRun: Record<string, string> = {};

/** Say on every request where this process runs its agents (see `SandboxReport`), or that it no longer does. */
export function runAgentsIn(report: Exclude<SandboxReport, { engine: "none" }> | undefined) {
	agentsRun = report ? { [CONNECTOR_SANDBOX_HEADER]: report.engine } : {};
}

function postResponse(
	url: string,
	body: string,
	token?: string,
	signal?: AbortSignal,
	headers: Record<string, string> = {},
	redirect?: RequestRedirect,
) {
	return fetch(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			...agentsRun,
			...reportedHeaders(),
			...headers,
			...CONNECTOR_HEADERS,
			...(token ? { authorization: `Bearer ${token}` } : {}),
		},
		body,
		signal,
		...redirect === undefined ? {} : { redirect },
	});
}

async function post(
	url: string,
	body: unknown,
	token?: string,
	signal?: AbortSignal,
	headers?: Record<string, string>,
	redirect?: "manual",
) {
	let response = await postResponse(url, JSON.stringify(body), token, signal, headers, redirect);
	if (redirect === "manual" && response.status >= 300 && response.status < 400) {
		await response.body?.cancel().catch(() => {});
		throw new ConnectorError(
			"pairing-redirect",
			"Chopin answered this machine's pairing with a redirect, which would carry its pairing key or "
				+ "VM identity to another address. Set CHOPIN_URL to the server's final https:// address.",
			response.status,
		);
	}
	let refused = await refusal(response);
	if (refused) throw refused;
	let value = await jsonObject(response);
	if (!response.ok) throw chopinRefusal(response, value);
	return value;
}

/**
 * Chopin's refusal of a request, which answered `response` with `value`: its code, else its HTTP
 * status; what Chopin said of it, as the terminal shows it; and what the person is told of it:
 * chopin's own words for its code; else what Chopin said, as a refusal chopin has no words for yet
 * names what to fix there; else that Chopin refused it, naming its code.
 */
function chopinRefusal(response: Response, value: Record<string, unknown>) {
	let code = typeof value.error === "string" ? value.error : `http-${response.status}`;
	let said = (typeof value.message === "string" && shownText(value.message)) || undefined;
	let words = Object.hasOwn(MESSAGES, code)
		? MESSAGES[code]!
		: said ?? `Chopin refused the request (${shownText(code) || `http-${response.status}`}).`;
	return new ConnectorError(
		code,
		words,
		response.status,
		said,
		retryAfterMs(response.headers.get("retry-after")),
	);
}

/**
 * How long a refusal's `Retry-After` says to wait, in milliseconds: whole seconds, or an HTTP date
 * as Chopin's proxies may write it; none for anything else.
 */
export function retryAfterMs(value: string | null) {
	let wait = imageRetryAfter(value);
	return value === null || !Number.isFinite(wait) ? undefined : wait;
}

/**
 * Pair this machine with a Chopin server and store the machine token. With a pairing key it pairs
 * at once; otherwise it prints the link and code and waits for the owner to confirm in the
 * browser. Returns undefined when stopped first. The key is sent once and kept nowhere.
 */
export async function pair(options: {
	url: string;
	label: string;
	directory: string;
	output: Output;
	signal: AbortSignal;
	/** A pool pairing key: this machine joins the server's pool, which owns it. */
	pool?: string;
	attestation?: {
		legacy: () => Promise<string>;
		helperPath?: string | undefined;
		resourceId?: string | undefined;
	};
	/** Record in `machine.json` that this machine paired without using a saved pool image helper. */
	withoutHelper?: boolean;
	/** Saved helper path that was untrusted or absent at startup; refused if snapshots turn on mid-connect. */
	untrustedHelper?: string | undefined;
}) {
	let attestation = options.attestation;
	let snapshotsOn = attestation || options.untrustedHelper !== undefined
		? await snapshotPairingEnabled(options.url, options.signal)
		: false;
	if (snapshotsOn && options.untrustedHelper !== undefined) {
		throw untrustedHelperError(options.untrustedHelper);
	}
	let image = attestation && snapshotsOn ? attestation : undefined;
	let legacy = image ? undefined : await attestation?.legacy();
	try {
		return await pairOnce(options, legacy, image);
	} catch (error) {
		throw pairingFailure(error, options.url);
	}
}

/** What stopped a pairing, in words that say what to do next. */
export function pairingFailure(error: unknown, url: string) {
	let again = "then run this command again.";
	if (!(error instanceof ConnectorError) && classifyConnectorError(error) === "retry") {
		let cause = error instanceof Error ? errorLine(error) : "no answer";
		return new Error(
			`Can't reach Chopin at ${url} (${cause}). Check CHOPIN_URL, your network and any proxy, `
				+ again,
		);
	}
	return error;
}

export async function snapshotPairingEnabled(
	url: string,
	signal: AbortSignal,
	timeoutMs = IMAGE_REQUEST_MS,
) {
	let { ok, status, value: body } = await imageRequest(url, "version", signal, {
		liveFor: timeoutMs,
	});
	if (!ok) throw new Error(`Can't check pairing support at ${url} (HTTP ${status}).`);
	let version = body?.version;
	if (
		!body || !isProtocolRange(body.protocol)
		|| (version !== undefined && version !== null && typeof version !== "string")
	) {
		throw new Error(`Can't check pairing support at ${url}: invalid server version reply.`);
	}
	if (body.snapshotImages !== undefined && typeof body.snapshotImages !== "boolean") {
		throw new Error(`Can't check pairing support at ${url}: invalid snapshotImages flag.`);
	}
	let os = body.snapshotImagesOs;
	if (os !== undefined && (!Array.isArray(os) || os.some(value => typeof value !== "string"))) {
		throw new Error(`Can't check pairing support at ${url}: invalid snapshot OS list.`);
	}
	if (body.snapshotImages !== true) return false;
	if (os === undefined) return true;
	let platform = connectorOs();
	return platform !== undefined && os.includes(platform);
}

export const IMAGE_REQUEST_MS = 30_000;
/**
 * How long a base build's report waits for Chopin's answer: Chopin reads a base sealed under a key
 * whole before it answers, and keeps the report's connection 4 minutes for that.
 */
const BASE_REPORT_MS = 250_000;
const IMAGE_CHALLENGE_WAIT_MS = 120_000;
const IMAGE_REPLY_BYTES = 16 * 1024;
const SNAPSHOT_GRANT_REPLY_BYTES = 32 * 1024;

async function imageRequest(
	url: string,
	endpoint: string,
	signal: AbortSignal,
	options?: { body?: string; token?: string; liveFor?: number },
) {
	let timedOut = () =>
		new ConnectorError(
			"pool-image-request-timed-out",
			"Chopin didn't answer the pool pairing request in time. Check the server and VM clocks.",
		);
	let ms = Math.floor(Math.min(IMAGE_REQUEST_MS, options?.liveFor ?? Infinity));
	if (ms <= 0) throw timedOut();
	let deadline = AbortSignal.timeout(ms);
	let requestSignal = AbortSignal.any([signal, deadline]);
	let address = `${url}/api/connector/${endpoint}`;
	try {
		let response = options?.body !== undefined
			? await postResponse(address, options.body, options.token, requestSignal, undefined, "manual")
			: await fetch(address, {
				headers: CONNECTOR_HEADERS,
				redirect: "manual",
				signal: requestSignal,
			});
		if (response.status >= 300 && response.status < 400) {
			await response.body?.cancel().catch(() => {});
			throw new ConnectorError(
				"pool-image-redirect",
				"Chopin answered with a redirect. Set CHOPIN_URL to the server's final https:// address.",
				response.status,
			);
		}
		let size = 0;
		let chunks: Uint8Array[] = [];
		if (response.body) {
			for await (let chunk of response.body) {
				size += chunk.byteLength;
				if (size > IMAGE_REPLY_BYTES) {
					throw new ConnectorError(
						"pool-image-reply-too-large",
						"Chopin returned an oversized pool pairing reply. Check the server version.",
					);
				}
				chunks.push(chunk);
			}
		}
		requestSignal.throwIfAborted();
		let answer: unknown;
		if (size) {
			try {
				answer = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
			} catch {}
		}
		let value = answer && typeof answer === "object" && !Array.isArray(answer)
			? answer as Record<string, unknown>
			: undefined;
		if (response.status === 409 && value?.error === CONNECTOR_UPDATE_REQUIRED) {
			throw new ConnectorError(
				CONNECTOR_UPDATE_REQUIRED,
				"Chopin requires a compatible connector. Rebuild the pool image with the server's recommended release.",
				409,
			);
		}
		return {
			ok: response.ok,
			status: response.status,
			value,
			retryAfter: response.headers.get("retry-after"),
		};
	} catch (error) {
		signal.throwIfAborted();
		if (error instanceof ConnectorError) throw error;
		if (deadline.aborted) throw timedOut();
		throw new ConnectorError(
			"pool-image-request-failed",
			"Can't reach Chopin to finish setting up this pool VM. Check CHOPIN_URL and network settings.",
		);
	}
}

export async function requestSnapshotGrant(
	url: string,
	machine: string,
	planner: string,
	document: string,
	signal: AbortSignal,
	memory?: {
		runner?: RestoreCompatibility;
		memoryRefused?: { generation: number; code: MemoryRefusalCode };
	},
): Promise<SnapshotGrantResult> {
	let requestSignal = AbortSignal.any([signal, AbortSignal.timeout(IMAGE_REQUEST_MS)]);
	let response: Response;
	try {
		response = await postResponse(
			`${url}/api/connector/snapshot-store`,
			JSON.stringify({
				planner,
				...(memory?.runner ? { runner: memory.runner } : {}),
				...(memory?.memoryRefused ? { memoryRefused: memory.memoryRefused } : {}),
			}),
			machine,
			requestSignal,
			undefined,
			"error",
		);
	} catch {
		signal.throwIfAborted();
		throw new ConnectorError(
			"snapshot-grant-unreachable",
			"Can't reach Chopin to restore saved files.",
		);
	}
	let value = await readSnapshotJson(response.body, SNAPSHOT_GRANT_REPLY_BYTES, requestSignal);
	signal.throwIfAborted();
	if (response.ok) {
		let grant = snapshotGrant(value, document);
		if (grant) return { kind: "image", grant };
		throw new ConnectorError(
			"snapshot-grant-invalid",
			"Chopin returned an invalid snapshot grant. Check the server and connector releases.",
		);
	}
	let code = snapshotObject(value)?.error;
	if (
		(response.status === 404 && (code === "not-found" || code === "snapshot-unsupported-os"))
		|| (response.status === 409 && code === "snapshot-launch-legacy")
	) return { kind: "legacy" };
	if (memory?.memoryRefused && response.status === 409 && code === "snapshot-generation-stale") {
		throw new ConnectorError(
			"snapshot-generation-stale",
			"The generation whose memory wasn't restored isn't the one Chopin restores now.",
			409,
		);
	}
	if (response.status === 503) {
		let reason = code === "snapshot-settlement-pending"
			? "settlement-pending" as const
			: code === "snapshot-base-unavailable"
			? "base-unavailable" as const
			: code === "snapshot-store-unavailable"
			? "store-unavailable" as const
			: code === "snapshot-keys-unavailable"
			? "keys-unavailable" as const
			: undefined;
		if (reason) {
			let retryAfter = response.headers.get("retry-after");
			let retryAfterMs = retryAfter !== null && /^[0-9]{1,5}$/.test(retryAfter)
				? Number(retryAfter) * 1000
				: undefined;
			return { kind: "pending", reason, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
		}
	}
	if (response.status === 409 && code === "snapshot-keys-unfit") {
		throw new ConnectorError(
			"snapshot-keys-unfit",
			"Chopin hands this machine no encryption key: it keeps keys in memory alone only with swap off, its private key folder in memory, and a snapshot engine that reads key files.",
			response.status,
		);
	}
	throw new ConnectorError(
		"snapshot-grant-refused",
		"Chopin refused access to this Planner's saved files. Check its machine and lease.",
		response.status,
	);
}

/** How many times a restore's report is sent while Chopin waits for its snapshot store. */
const RESTORED_TRIES = 5;
/** The longest a restore's report waits before it is sent again. */
const RESTORED_WAIT_MS = 10_000;

async function sendSnapshotRequest(
	url: string,
	endpoint: "alias" | "rollback" | "status",
	machine: string,
	body: Record<string, unknown>,
	signal: AbortSignal,
) {
	let deadline = AbortSignal.any([signal, AbortSignal.timeout(IMAGE_REQUEST_MS)]);
	let response = await postResponse(
		`${url}/api/connector/snapshot-store/${endpoint}`,
		JSON.stringify(body),
		machine,
		deadline,
		undefined,
		"error",
	);
	let parsed = await readSnapshotJson(response.body, IMAGE_REPLY_BYTES, deadline);
	deadline.throwIfAborted();
	let retryAfter = response.headers.get("retry-after");
	return {
		status: response.status,
		value: snapshotObject(parsed),
		...(retryAfter !== null && /^[0-9]{1,5}$/.test(retryAfter)
			? { retryAfterMs: Number(retryAfter) * 1000 }
			: {}),
	};
}

export function snapshotAlias(url: string, machine: string, planner: string) {
	return {
		async begin(signal: AbortSignal) {
			let answer = await sendSnapshotRequest(
				url,
				"alias",
				machine,
				{ planner, action: "begin" },
				signal,
			);
			if (answer.status === 204) return undefined;
			let data = answer.value;
			if (
				answer.status !== 200 || typeof data?.generation !== "number"
				|| typeof data.fromGeneration !== "number"
			) {
				throw new ConnectorError(
					"snapshot-alias-refused",
					"Chopin didn't approve restoring past a newer save.",
				);
			}
			return { generation: data.generation, fromGeneration: data.fromGeneration };
		},
		async finish(generation: number, signal: AbortSignal) {
			let answer = await sendSnapshotRequest(url, "alias", machine, {
				planner,
				action: "finish",
				generation,
			}, signal);
			if (answer.status !== 200 || answer.value?.generation !== generation) {
				throw new ConnectorError(
					"snapshot-alias-refused",
					"Chopin didn't confirm the restored generation.",
				);
			}
		},
		/**
		 * Tells Chopin saved point `from`, the one the wake named, is published as `generation`. While
		 * Chopin answers that it waits for its snapshot store, it asks again, after the wait Chopin
		 * names, a few times.
		 */
		async restored(generation: number, from: number, signal: AbortSignal) {
			for (let tries = 1;; tries++) {
				let answer = await sendSnapshotRequest(url, "rollback", machine, {
					planner,
					from,
					generation,
				}, signal);
				if (answer.status === 200 && answer.value?.generation === generation) return;
				if (
					answer.status !== 503 || answer.value?.error !== "snapshot-settlement-pending"
					|| tries >= RESTORED_TRIES
				) {
					throw new ConnectorError(
						"snapshot-rollback-refused",
						"Chopin didn't confirm the restored saved point.",
					);
				}
				await delay(Math.min(answer.retryAfterMs ?? RESTORED_WAIT_MS, RESTORED_WAIT_MS), signal);
			}
		},
	};
}

export async function reportSnapshotStatus(
	url: string,
	machine: string,
	planner: string,
	state: "restoring" | "store-unavailable" | "base-unavailable" | "ready",
	signal: AbortSignal,
	/** With `ready`, a Planner woken from its repository's base whose branch moved on since. */
	moved?: { baseCommit: string; head: string },
) {
	let answer = await sendSnapshotRequest(
		url,
		"status",
		machine,
		{ planner, state, ...moved },
		signal,
	);
	if (answer.status !== 204) {
		throw new ConnectorError(
			"snapshot-status-refused",
			"Chopin didn't accept this Planner's restore status.",
		);
	}
}

export async function serverBuildsBases(url: string, signal: AbortSignal) {
	let response = await imageRequest(url, "version", signal);
	return response.ok && response.value?.snapshotImages === true
		&& response.value?.baseBuilds === true;
}

const GIT_RELAY_RETRY_MS = 250;
const GIT_RELAY_ATTEMPTS = 3;

function isProtocolRange(value: unknown): boolean {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	let { min, max } = value as { min?: unknown; max?: unknown };
	return typeof min === "number" && Number.isInteger(min) && min > 0
		&& typeof max === "number" && Number.isInteger(max) && max >= min;
}

function waitGitRelayRetry(ms: number, signal: AbortSignal): Promise<void> {
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise((resolve, reject) => {
		let onAbort = () => {
			clearTimeout(timer);
			reject(signal.reason);
		};
		let timer = later("retry git relay capability check", ms, () => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		});
		timer.unref?.();
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

/** Hosted service capabilities advertised by Chopin's `GET /api/connector/version`. */
export type HostedCapabilities = {
	gitRelay: boolean;
	githubTools: boolean;
	gitPush: boolean;
};

export async function serverHostedCapabilities(
	url: string,
	signal: AbortSignal,
	retryMs = GIT_RELAY_RETRY_MS,
): Promise<HostedCapabilities> {
	let lastError: unknown;
	for (let attempt = 0; attempt < GIT_RELAY_ATTEMPTS; attempt++) {
		signal.throwIfAborted();
		let response: Awaited<ReturnType<typeof imageRequest>>;
		try {
			response = await imageRequest(url, "version", signal);
		} catch (error) {
			if (signal.aborted) throw error;
			lastError = error;
			if (
				error instanceof ConnectorError
				&& (error.code === CONNECTOR_UPDATE_REQUIRED || error.code === "pool-image-redirect"
					|| error.code === "pool-image-reply-too-large")
			) {
				throw error;
			}
			if (attempt === GIT_RELAY_ATTEMPTS - 1) throw error;
			await waitGitRelayRetry(retryMs * 2 ** attempt, signal);
			continue;
		}
		if (response.ok) {
			let value = response.value;
			let version = value?.version;
			if (
				!value || !isProtocolRange(value.protocol)
				|| (version !== undefined && version !== null && typeof version !== "string")
			) {
				throw new Error(
					`Can't check hosted capabilities at ${url}: invalid server version reply.`,
				);
			}
			for (let key of ["gitRelay", "githubTools", "gitPush"] as const) {
				let flag = value[key];
				if (flag !== undefined && typeof flag !== "boolean") {
					throw new Error(
						`Can't check hosted capabilities at ${url}: invalid ${key} value in version reply.`,
					);
				}
			}
			let gitRelay = value.gitRelay === true;
			let githubTools = value.githubTools === true;
			let gitPush = value.gitPush === true;
			if ((githubTools || gitPush) && !gitRelay) {
				throw new Error(
					`Can't check hosted capabilities at ${url}: invalid version reply (githubTools and gitPush require gitRelay).`,
				);
			}
			// Pre-activation servers with GITHUB_TOOLS=on and GIT_PROXY_PUSH=off validly advertise
			// `{ gitRelay: true, githubTools: true }` without `gitPush`; keep ordinary relay available
			// and activate `githubTools` only when `gitPush` is also advertised.
			return { gitRelay, githubTools: githubTools && gitPush, gitPush };
		}
		let retryable = response.status === 429 || response.status === 502
			|| response.status === 503 || response.status === 504;
		lastError = new Error(
			`Can't check hosted capabilities at ${url} (HTTP ${response.status}).`,
		);
		if (!retryable || attempt === GIT_RELAY_ATTEMPTS - 1) throw lastError;
		await waitGitRelayRetry(retryMs * 2 ** attempt, signal);
	}
	throw lastError;
}

export async function serverGitRelay(
	url: string,
	signal: AbortSignal,
	retryMs = GIT_RELAY_RETRY_MS,
): Promise<boolean> {
	return (await serverHostedCapabilities(url, signal, retryMs)).gitRelay;
}

export async function baseBuildRequest(
	url: string,
	machine: string,
	path: "base-build" | "base-build/result",
	body: unknown,
	signal: AbortSignal,
) {
	let deadline = AbortSignal.any([
		signal,
		AbortSignal.timeout(path === "base-build/result" ? BASE_REPORT_MS : IMAGE_REQUEST_MS),
	]);
	let response = await postResponse(
		`${url}/api/connector/${path}`,
		JSON.stringify(body),
		machine,
		deadline,
		undefined,
		"error",
	);
	let value = snapshotObject(await readSnapshotJson(response.body, IMAGE_REPLY_BYTES, deadline));
	deadline.throwIfAborted();
	if (response.status === 204) return undefined;
	if (!response.ok) {
		if (
			path === "base-build" && (response.status === 404
				|| response.status === 403 && value?.error === "attestation-required")
		) return undefined;
		let code = value?.error === CONNECTOR_UPDATE_REQUIRED || value?.error === "machine-revoked"
				|| (response.status === 400 && value?.error === "invalid-request")
			? value.error
			: `http-${response.status}`;
		throw new ConnectorError(
			code,
			`Chopin refused the base build request (HTTP ${response.status}).`,
			response.status,
		);
	}
	if (!value) {
		throw new ConnectorError(
			"base-build-reply-invalid",
			"Chopin returned an invalid base build reply. Check the server and connector releases.",
		);
	}
	return value;
}

function imageChallengeTimeLeft(expiresAt: number) {
	let deadline = performance.now() + expiresAt - Date.now();
	return () => Math.min(expiresAt - Date.now(), deadline - performance.now());
}

type ImageRetryEndpoint = "pair-challenges" | "pairings" | "register-key";

/** The refusals Chopin answers a pairing with before it pairs anything: any other `503` may follow one. */
const BEFORE_PAIRING = new Set([
	"attestation-clock",
	"attestation-busy",
	"attestation-not-registered",
]);
/** One of those, as Chopin sends it: a string, never a value that only reads like one as text. */
function isBeforePairing(error: unknown) {
	return typeof error === "string" && BEFORE_PAIRING.has(error);
}

function retryImageReply(endpoint: ImageRetryEndpoint, status: number, error: unknown) {
	if (endpoint === "pairings") {
		return status === 429 || status === 502 || status === 503 || status === 504;
	}
	if (endpoint === "pair-challenges") {
		return status === 429
			|| status === 503 && (error === "attestation-not-registered" || error === "attestation-busy");
	}
	return status === 503 && (error === "attestation-clock" || error === "attestation-busy");
}

function imageRetryAfter(value: string | null) {
	if (value === null) return 0;
	if (/^\d+$/.test(value)) return Number(value) * 1000;
	if (!/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)) {
		return Infinity;
	}
	let date = new Date(value);
	return date.toUTCString() === value ? Math.max(0, date.getTime() - Date.now()) : Infinity;
}

async function retryImagePost(
	url: string,
	endpoint: ImageRetryEndpoint,
	signal: AbortSignal,
	options: {
		body: string;
		token?: string;
		liveFor: () => number;
		/** Told the code of each refusal it waits out to try again. */
		refused?: (error: unknown) => void;
	},
) {
	let { liveFor, refused, ...request } = options;
	let failure: ConnectorError | undefined;
	let lostAnswer = false;
	for (let backoff = 1000; liveFor() >= 1; backoff = Math.min(backoff * 2, 60_000)) {
		signal.throwIfAborted();
		let retryAfter = 0;
		try {
			let response = await imageRequest(url, endpoint, signal, { ...request, liveFor: liveFor() });
			if (lostAnswer && response.status === 409 && response.value?.error === "attestation-in-use") {
				throw new PoolImageReplacement("pairing-conflict");
			}
			if (!retryImageReply(endpoint, response.status, response.value?.error)) return response;
			refused?.(response.value?.error);
			// A gateway's error or timeout, or any 503 but Chopin's refusals before pairing, can follow a
			// pairing Chopin made.
			if (
				endpoint === "pairings"
				&& (response.status === 502 || response.status === 504
					|| response.status === 503 && !isBeforePairing(response.value?.error))
			) lostAnswer = true;
			failure = undefined;
			retryAfter = imageRetryAfter(response.retryAfter);
		} catch (error) {
			if (
				endpoint !== "pairings" || !(error instanceof ConnectorError)
				|| error.code !== "pool-image-request-failed"
					&& error.code !== "pool-image-request-timed-out"
			) {
				throw error;
			}
			failure = error;
			lostAnswer = true;
		}
		let wait = Math.max(retryAfter, Math.floor(backoff * (0.5 + Math.random() / 2)));
		if (wait >= liveFor()) break;
		await delay(wait, signal);
	}
	signal.throwIfAborted();
	if (failure) throw failure;
	return undefined;
}

async function pairPoolImage(
	url: string,
	path: string,
	resourceId: string,
	signal: AbortSignal,
) {
	let issueDeadline = performance.now() + IMAGE_CHALLENGE_WAIT_MS;
	let lastRefusal: unknown;
	let issued = await retryImagePost(url, "pair-challenges", signal, {
		body: JSON.stringify({ resourceId }),
		liveFor: () => issueDeadline - performance.now(),
		refused: error => {
			lastRefusal = error;
		},
	});
	if (!issued) {
		throw new ConnectorError(
			"pool-image-challenge-wait",
			lastRefusal === "attestation-not-registered"
				? "Chopin has no usable pairing registration for this VM's resource ID: the scaler hasn't registered it, the server's pool settings (CHOPIN_POOL_ATTESTATION_RESOURCES and CHOPIN_POOL_ATTESTATION_WINDOWS_RESOURCES) don't allow it, or it already paired once, even without getting its token, and can't pair again. Check the scaler's log for this VM and the server's pool settings. A VM that paired before is replaced by the scaler."
				: "Chopin didn't issue a pairing challenge in time. Check the scaler registration and server availability.",
		);
	}
	if (!issued.ok) {
		throw new ConnectorError(
			"pool-image-challenge-refused",
			"Chopin didn't issue a pairing challenge. Check that the scaler registered this VM's resource ID.",
			issued.status,
		);
	}
	let { challenge, expiresAt } = imageChallenge(issued.value?.challenge);
	let liveFor = imageChallengeTimeLeft(expiresAt);
	let identity = await askImageHelper(path, { op: "identity-token", challenge }, signal, expiresAt);
	if (typeof identity.token !== "string" || !identity.token) {
		throw new ConnectorError(
			"pool-image-helper",
			"The pool image helper returned no pairing token. Check its service logs.",
		);
	}
	let body = JSON.stringify({
		pool: true,
		attestation: identity.token,
		challenge,
		document: imageDocument(identity.attested),
	});
	let response = await retryImagePost(url, "pairings", signal, { body, liveFor });
	if (!response) {
		throw new ConnectorError(
			"pool-image-pairing-expired",
			"This VM's pairing challenge expired or can't be retried in time; the scaler replaces this VM.",
		);
	}
	if (!response.ok) {
		// A refusal Chopin names gets its fixed words here; any other reply text is never shown.
		throw new ConnectorError(
			"pool-image-pairing-refused",
			response.value?.error === "attestation-issuer-unpinned"
				? "Chopin doesn't pin the Microsoft certificate that signed this VM's Azure document. Compare the issuer in the server log with Azure's published certificate authorities, then rotate the server's IMDS certificate pins."
				: "Chopin refused this VM's pairing proof. Check the scaler registration and VM identity settings.",
			response.status,
		);
	}
	let token = response.value?.token;
	if (typeof token !== "string" || !token) throw new Error("Missing machine token.");
	return token;
}

async function pairOnce(
	options: Parameters<typeof pair>[0],
	attestation?: string,
	image?: { resourceId?: string | undefined; helperPath?: string | undefined },
) {
	let token: string | undefined;
	if (image) {
		let path = imageHelperPath(image.helperPath);
		if (!image.resourceId) {
			throw new Error(
				"Snapshot pairing requires this VM's Azure resource ID. Pass --pool-resource-id RESOURCE_ID from VM provisioning.",
			);
		}
		token = await pairPoolImage(options.url, path, image.resourceId, options.signal);
	} else if (attestation) {
		// The VM's identity is in the body, which a redirect would send on: none is followed.
		let paired = await post(
			options.url + "/api/connector/pairings",
			{ pool: true, attestation },
			undefined,
			options.signal,
			undefined,
			"manual",
		);
		if (typeof paired.token !== "string") throw new Error("Missing machine token.");
		token = paired.token;
	} else if (options.pool) {
		// The pool key is in the body, which a redirect would send on: none is followed.
		let paired = await post(
			options.url + "/api/connector/pairings",
			{ label: options.label, pool: true, key: options.pool },
			undefined,
			options.signal,
			undefined,
			"manual",
		);
		if (typeof paired.token !== "string") throw new Error("Missing machine token.");
		token = paired.token;
	} else {
		throw new Error("A pool machine pairs with a pool pairing key or its VM's attested identity.");
	}
	if (!token) return undefined;
	let paired = token;
	await update(options.directory, value => {
		value.servers[options.url] = {
			token: paired,
			label: options.label,
			pool: true as const,
			...image ? { helperKeyPending: true as const } : {},
			...!image && options.withoutHelper ? { withoutHelper: true as const } : {},
		};
	});
	return token;
}

function keyRegistrationRefused(status: number | undefined, error: unknown): never {
	if (
		status === 409 && error === "key-registration-refused"
		|| status === 401 && error === "machine-revoked"
	) throw new PoolImageReplacement("key");
	throw new ConnectorError(
		"pool-image-key-registration",
		"Chopin didn't confirm this VM's helper key. Check the server and helper, then run connect again.",
		status,
	);
}

export async function registerPendingImageKey(options: {
	url: string;
	directory: string;
	token: string;
	helperPath: string | undefined;
	signal: AbortSignal;
}) {
	let { url, directory, token, helperPath, signal } = options;
	let entry = (await stored(directory)).servers[url];
	if (entry?.token !== token) {
		throw new Error("The saved machine token changed before connecting. Run connect again.");
	}
	if (entry.helperKeyPending !== true) return;
	let path = imageHelperPath(helperPath);
	let { publicKey } = await askImageHelper(path, { op: "public-key" }, signal);
	if (typeof publicKey !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(publicKey)) {
		throw new Error(
			"The pool image helper returned an invalid public key. Check its service logs.",
		);
	}
	let issued = await imageRequest(url, "register-key-challenges", signal, {
		body: JSON.stringify({ publicKey }),
		token,
	});
	if (!issued.ok) keyRegistrationRefused(issued.status, issued.value?.error);
	let { challenge, expiresAt } = imageChallenge(issued.value?.challenge);
	let liveFor = imageChallengeTimeLeft(expiresAt);
	let key = await askImageHelper(path, { op: "register-key", challenge }, signal, expiresAt);
	if (
		key.publicKey !== publicKey || typeof key.proof !== "string"
		|| !/^[A-Za-z0-9_-]{86}$/.test(key.proof)
	) {
		throw new Error("The pool image helper returned an invalid key proof. Check its service logs.");
	}
	let bound = await retryImagePost(url, "register-key", signal, {
		body: JSON.stringify({
			challenge,
			document: imageDocument(key.attested),
			proof: key.proof,
		}),
		token,
		liveFor,
	});
	if (bound?.status !== 204) keyRegistrationRefused(bound?.status, bound?.value?.error);
	await update(directory, value => {
		let current = value.servers[url];
		if (current?.token === token) delete current.helperKeyPending;
	});
}

/** What a connector tells its owner's Chopin about the machine as it connects. */
export type About = {
	service?: boolean;
	planner?: boolean;
	/** It has a Planner command, so Chopin may ask it to run the Planner of a document. */
	plannerCommand?: boolean;
	agent?: { name: string; version?: string };
	/** Where its agents run (MXC sandboxes or Windows sessions); or why they can't, and the fix. */
	sandbox?: SandboxReport;
	storeProblem?: string;
	/** It is a pool machine, which the server owns (see `CONNECTOR_POOL_HEADER`). */
	pool?: boolean;
};

/** `about` and this machine's hostname and platform, as headers; a value headers can't carry goes. */
function aboutHeaders(about: About): Record<string, string> {
	let headers: Record<string, string | undefined> = {
		[CONNECTOR_HOST_HEADER]: hostname(),
		[CONNECTOR_PLATFORM_HEADER]: `${process.platform} ${process.arch}`,
		...(about.service ? { [CONNECTOR_SERVICE_HEADER]: "1" } : {}),
		...(about.planner ? { [CONNECTOR_PLANNER_HEADER]: "1" } : {}),
		...(about.plannerCommand ? { [CONNECTOR_PLANNER_COMMAND_HEADER]: "1" } : {}),
		...(about.pool ? { [CONNECTOR_POOL_HEADER]: "1" } : {}),
		[CONNECTOR_AGENT_HEADER]: about.agent?.name,
		[CONNECTOR_AGENT_VERSION_HEADER]: about.agent?.version,
		[CONNECTOR_SANDBOX_HEADER]: about.sandbox?.engine,
		...(about.sandbox?.engine === "none"
			? {
				[CONNECTOR_SANDBOX_REASON_HEADER]: about.sandbox.reason,
				[CONNECTOR_SANDBOX_FIX_HEADER]: about.sandbox.fix,
			}
			: {}),
		[CONNECTOR_STORE_PROBLEM_HEADER]: about.storeProblem?.replace(/[^\x20-\x7e]/g, "?").slice(
			0,
			300,
		),
	};
	return Object.fromEntries(
		Object.entries(headers).filter((entry): entry is [string, string] =>
			!!entry[1] && /^[\x20-\x7e]+$/.test(entry[1])
		),
	);
}

/**
 * Connect the machine with its token. A pool machine has no checkout of its own, so it names none.
 * The returned token lasts while the server runs, and `resources` holds the limits saved for its
 * agents (`{}`, the defaults, where none are); `takesHeld`, that its Planner poll may name the held
 * Planners apart (`PlannerPoll`), which a Chopin from before refuses.
 */
export async function register(
	url: string,
	token: string,
	machine: { label: string; checkouts: Array<Omit<Checkout, "label">> },
	signal?: AbortSignal,
	about: About = {},
) {
	let value = await post(
		url + "/api/connector/connections",
		machine,
		token,
		signal,
		aboutHeaders(about),
	);
	if (typeof value.token !== "string") throw new Error("Missing connection token.");
	return {
		token: value.token,
		resources: parseResourceLimits(value.resources),
		...(value.takesHeld === true ? { takesHeld: true as const } : {}),
	};
}

/** Tell Chopin which agent a connection runs, learned at its first job; best-effort. */
export async function reportAgent(url: string, token: string, agent: About["agent"] & {}) {
	await post(url + "/api/connector/agent", agent, token).catch(() => {});
}

/**
 * A short-lived credential for this machine's Planner backend to attach one document, and the
 * document's id and repository in Chopin when Chopin names them.
 */
export async function plannerCredential(
	url: string,
	token: string,
	document: string,
	signal?: AbortSignal,
) {
	let value = await post(url + "/api/connector/planner", { document }, token, signal);
	if (typeof value.token !== "string" || typeof value.expiresAt !== "number") {
		throw new Error("Missing Planner credential.");
	}
	let { id, repository } = (value.document ?? {}) as { id?: unknown; repository?: unknown };
	return {
		token: value.token,
		expiresAt: value.expiresAt,
		...(typeof id === "string" && id ? { document: id } : {}),
		...(typeof repository === "string" && /^[\w.-]+\/[\w.-]+$/.test(repository)
			? { repository }
			: {}),
		// Its sessions run on people's AI accounts in Chopin: the backend gets nothing of the owner's
		// agent setup. A Chopin from before says nothing, and the backend starts as before.
		...(value.ai === "chopin" ? { ai: true as const } : {}),
		// When a writer last reset the Planner: a disk made before then goes.
		...(Number.isSafeInteger(value.reset) && (value.reset as number) >= 0
			? { reset: value.reset as number }
			: {}),
		// It runs for someone other than the machine's owner: a guest launch (see `guests.ts`).
		...(value.guest === true ? { guest: true as const } : {}),
		// This Chopin takes a failed start's `lines`, which an older one refuses.
		...(value.takesLines === true ? { takesLines: true as const } : {}),
	};
}

/**
 * Chopin's answer to whether a Planner's guest machine may have the network (the server's
 * `runnerFence`): yes, or not yet, with what it waits on, as a plain code, and when to ask again.
 */
export type PlannerFence =
	| { open: true }
	| { open: false; waiting: string; retryAfterMs: number };

/**
 * Asks Chopin, as this machine, whether the guest machine of `document`'s Planner may have the
 * network: only once every earlier runner of its key is spent and every GitHub token it was handed is
 * known ended. Only the runner leased for the document may ask. Only Chopin's own answer, in exactly
 * one of its two shapes, counts: a redirect, or any other shape, refuses, and the guest stays fenced.
 */
export async function askPlannerFence(
	url: string,
	machine: string,
	document: string,
	signal: AbortSignal,
): Promise<PlannerFence> {
	let invalid = () =>
		new ConnectorError(
			"planner-fence-invalid",
			"Chopin answered whether the Planner's machine may reach the network with something this connector doesn't read. Check the server and connector releases.",
		);
	let response = await postResponse(
		url + "/api/connector/planner/fence",
		JSON.stringify({ document }),
		machine,
		signal,
		undefined,
		"manual",
	);
	// Another address answering for Chopin authorizes nothing.
	if (response.status >= 300 && response.status < 400) {
		await response.body?.cancel().catch(() => {});
		throw invalid();
	}
	let refused = await refusal(response);
	if (refused) throw refused;
	let value = await jsonObject(response);
	if (!response.ok) throw chopinRefusal(response, value);
	let keys = Object.keys(value).sort().join(",");
	if (value.open === true && keys === "open") return { open: true };
	let { waiting, retryAfterMs, runner } = value;
	if (
		value.open === false && typeof waiting === "string" && typeof retryAfterMs === "number"
		&& Number.isSafeInteger(retryAfterMs) && retryAfterMs >= 0
		&& (runner === undefined || typeof runner === "string")
		&& (keys === "open,retryAfterMs,waiting" || keys === "open,retryAfterMs,runner,waiting")
	) {
		return { open: false, waiting: plainCode(waiting), retryAfterMs };
	}
	throw invalid();
}

/** Why a document's Planner backend keeps failing to start, as the connector tells Chopin. */
export type PlannerStartFailure = {
	/** How many launches in a row exited before staying up. */
	attempts: number;
	/** How the last one ended, where it is `exit <code>` or `signal <name>` (`checkedHow`), else empty. */
	how: string;
	/**
	 * The kind of failure the last meaningful line it printed tells (`startFailureKind`): the line
	 * itself stays in this machine's terminal and log, as it can echo a provider's key.
	 */
	reason?: string;
	/**
	 * The last lines its stderr carried, its launcher's own first, scrubbed (see `launchLines`): sent
	 * only to a Chopin that takes them, as its Planner credential said (`takesLines`).
	 */
	lines?: LaunchLine[];
	/** When it exited (ms). */
	at: number;
};

/**
 * Tell Chopin why `document`'s Planner backend on this machine keeps failing to start, so the
 * people in the document can read it; without `failure`, that it no longer does. Chopin shows it
 * only for a Planner it asked this machine to run. A server that does not know the route answers
 * 404, which the caller takes to mean it never will.
 */
export async function reportPlannerFailure(
	url: string,
	token: string,
	document: string,
	failure: PlannerStartFailure | undefined,
	signal?: AbortSignal,
) {
	await post(
		url + "/api/connector/planner/failure",
		{ document, ...(failure ? { failure } : {}) },
		token,
		signal,
	);
}

/**
 * The machine's GitHub token for its processes to push to `repository` (`owner/name`) and open
 * draft pull requests as its owner, and when it expires (ms). Chopin refuses when it holds no such
 * token, the owner can't push there, or its GitHub App can't write there.
 */
/** A GitHub account as Chopin names it: the App's bot that writes, or the person who started. */
export type GitHubAccount = { login: string; id: number; name: string; email: string };

/** What a launch asks Chopin's GitHub token for: its repository, and the work that needs it. */
export type GitHubGrantRequest = {
	repository: string;
	purpose: "planner" | "run";
	/** The run's id, for a build or investigation. */
	run?: string;
	/** The document's id, when the launch knows it. */
	document?: string;
	/** Hosted services the launch declared before spawn (for example, `["relay-git"]`). */
	uses?: readonly string[];
};

function account(value: unknown): GitHubAccount | undefined {
	if (!value || typeof value !== "object") return undefined;
	let { login, id, name, email } = value as Record<string, unknown>;
	if (typeof login !== "string" || !login || typeof id !== "number") return undefined;
	if (typeof email !== "string" || !email) return undefined;
	return { login, id, name: typeof name === "string" && name ? name : login, email };
}

/**
 * The GitHub token Chopin gives this machine for one launch: the token, when it expires (ms), the
 * account its commits are made as and the person they are made for. A refusal rejects with the
 * server's code (see `errorCode`); so does an answer without a token or an identity.
 */
export async function machineGitHubToken(
	url: string,
	token: string,
	request: GitHubGrantRequest,
	signal?: AbortSignal,
) {
	let value = await post(url + "/api/connector/github-token", request, token, signal);
	let identity = account(value.identity);
	if (typeof value.token !== "string" || typeof value.expiresAt !== "number" || !identity) {
		throw new Error("Chopin's answer had no GitHub token or identity.");
	}
	let starter = account(value.starter);
	return {
		token: value.token,
		expiresAt: value.expiresAt,
		identity,
		...(starter ? { starter } : {}),
	};
}

/**
 * A token for Chopin's own tools at `/mcp`, for one launch: minted from the launch's own
 * credential, a Planner's or a run's, and lasting no longer than it. A Chopin whose metadata says it
 * takes token exchange is asked at `/oauth/token`; any other at `/api/connector/mcp-token`.
 */
export async function machineMcpToken(
	url: string,
	token: string,
	credential: { planner: string } | { run: string },
	signal?: AbortSignal,
) {
	if (await exchanges(url, signal)) {
		let exchanged = await exchangeMcpToken(url, token, credential, signal);
		if (exchanged) return exchanged;
	}
	let value = await post(url + "/api/connector/mcp-token", credential, token, signal);
	if (typeof value.token !== "string" || typeof value.expiresAt !== "number") {
		throw new Error("Missing token for Chopin's tools.");
	}
	return { token: value.token, expiresAt: value.expiresAt };
}

/** Whether each Chopin, by its URL, takes token exchange, as last learned. */
let exchanging = new Map<string, boolean>();
/** The read of each Chopin's metadata under way, which every launch asking meanwhile waits for. */
let reading = new Map<string, { answer: Promise<boolean | undefined> }>();
/**
 * How many times each Chopin's answer was learned or forgotten. A metadata read writes what it
 * read only if nothing was learned since it began, so an older read never undoes a rollback.
 */
let learnings = new Map<string, number>();

function learn(url: string, takes: boolean | undefined) {
	if (takes === undefined) exchanging.delete(url);
	else exchanging.set(url, takes);
	learnings.set(url, (learnings.get(url) ?? 0) + 1);
}

/**
 * Whether the Chopin at `url` takes token exchange at `/oauth/token` (RFC 8693), as its
 * authorization server metadata says (RFC 8414). Read once, by one read that every launch asking
 * meanwhile shares; an answer that couldn't be read, or wasn't metadata, is read again next time,
 * and meanwhile the connector's own route is used.
 */
async function exchanges(url: string, signal?: AbortSignal) {
	let known = exchanging.get(url);
	if (known !== undefined) return known;
	let pending = reading.get(url)?.answer;
	if (!pending) {
		let since = learnings.get(url) ?? 0;
		let read = {} as { answer: Promise<boolean | undefined> };
		read.answer = (async () => {
			try {
				let takes = await metadataTakesExchange(url);
				// Something newer was learned while this read was under way: that, not this, holds.
				if ((learnings.get(url) ?? 0) !== since) return exchanging.get(url);
				if (takes !== undefined) learn(url, takes);
				return takes;
			} finally {
				if (reading.get(url) === read) reading.delete(url);
			}
		})();
		reading.set(url, read);
		pending = read.answer;
	}
	signal?.throwIfAborted();
	let aborted = signal && new Promise<never>((_, reject) => {
		signal.addEventListener("abort", () => reject(signal.reason), { once: true });
	});
	return (await (aborted ? Promise.race([pending, aborted]) : pending)) ?? false;
}

/** What the Chopin at `url` says of token exchange; undefined when it didn't say, or said nothing readable. */
async function metadataTakesExchange(url: string): Promise<boolean | undefined> {
	try {
		let response = await fetch(url + "/.well-known/oauth-authorization-server", {
			signal: AbortSignal.timeout(METADATA_MS),
			redirect: "error",
		});
		if (response.status === 404) return false;
		if (!response.ok) return undefined;
		let metadata: unknown = await response.json().catch(() => undefined);
		if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return undefined;
		// RFC 8414 lets metadata leave the list out; a list that isn't one says nothing readable.
		let grants = (metadata as Record<string, unknown>).grant_types_supported;
		if (grants === undefined) return false;
		if (!Array.isArray(grants) || grants.some(grant => typeof grant !== "string")) return undefined;
		return grants.includes(TOKEN_EXCHANGE);
	} catch {
		return undefined;
	}
}

/** How long one read of a Chopin's metadata, shared by every launch waiting on it, may take. */
const METADATA_MS = 10_000;

/** Forgets what each Chopin's metadata said of token exchange, as a restart does. */
export function forgetExchanges() {
	exchanging.clear();
	reading.clear();
	learnings.clear();
}

/**
 * The `/mcp` token a token exchange answers for `credential`, with this machine's token as the
 * actor; undefined when that Chopin no longer exchanges tokens after all (as after a rollback), which
 * it then isn't asked to again. A refusal is thrown as the connector's own route would throw it,
 * with Chopin's own code for it.
 */
async function exchangeMcpToken(
	url: string,
	token: string,
	credential: { planner: string } | { run: string },
	signal?: AbortSignal,
) {
	let [subject, type] = "planner" in credential
		? [credential.planner, PLANNER_CREDENTIAL_TYPE]
		: [credential.run, RUN_CREDENTIAL_TYPE];
	let response = await fetch(url + "/oauth/token", {
		method: "POST",
		headers: {
			"content-type": "application/x-www-form-urlencoded",
			...agentsRun,
			...reportedHeaders(),
			...CONNECTOR_HEADERS,
		},
		body: new URLSearchParams({
			grant_type: TOKEN_EXCHANGE,
			resource: url + "/mcp",
			subject_token: subject,
			subject_token_type: type,
			actor_token: token,
			actor_token_type: MACHINE_TOKEN_TYPE,
		}),
		// The machine's token is in the body, which a redirect would send on: none is followed.
		redirect: "error",
		signal,
	});
	let value = await jsonObject(response);
	if (response.status === 404 || value.error === "unsupported_grant_type") {
		learn(url, false);
		return undefined;
	}
	// A Chopin from before token exchange takes this for a client it doesn't know. Every refusal
	// of an exchange Chopin does take names its own code, so this one is asked at its own route,
	// and its metadata read again next time.
	if (
		response.status === 401 && value.error === "invalid_client" && value.chopin_error === undefined
	) {
		learn(url, undefined);
		return undefined;
	}
	if (!response.ok) {
		let code = typeof value.chopin_error === "string"
			? value.chopin_error
			: typeof value.error === "string"
			? value.error
			: undefined;
		throw chopinRefusal(response, {
			...(code ? { error: code } : {}),
			...(typeof value.error_description === "string" ? { message: value.error_description } : {}),
		});
	}
	if (typeof value.access_token !== "string" || typeof value.expires_in !== "number") {
		throw new Error("Missing token for Chopin's tools.");
	}
	return { token: value.access_token, expiresAt: Date.now() + value.expires_in * 1_000 };
}

/**
 * A short-lived Chopin git token (`aud = <origin>/git`) exchanged from a launch's Planner or run
 * credential at `/oauth/token` (RFC 8693), with the machine's token as `actor_token`. Used by the
 * connector's launch relay to reach Chopin's separate git proxy without any GitHub App write token
 * ever existing on the machine.
 */
export async function machineGitToken(
	url: string,
	token: string,
	credential: { planner: string } | { run: string },
	signal?: AbortSignal,
): Promise<{
	token: string;
	expiresAt: number;
	identity?: GitHubAccount;
	starter?: GitHubAccount;
}> {
	let [subject, type] = "planner" in credential
		? [credential.planner, PLANNER_CREDENTIAL_TYPE]
		: [credential.run, RUN_CREDENTIAL_TYPE];
	let origin = url.replace(/\/$/, "");
	let response = await fetch(`${origin}/oauth/token`, {
		method: "POST",
		headers: {
			"content-type": "application/x-www-form-urlencoded",
			...agentsRun,
			...reportedHeaders(),
			...CONNECTOR_HEADERS,
		},
		body: new URLSearchParams({
			grant_type: TOKEN_EXCHANGE,
			resource: `${origin}/git`,
			subject_token: subject,
			subject_token_type: type,
			actor_token: token,
			actor_token_type: MACHINE_TOKEN_TYPE,
		}),
		// The machine's token is in the body, which a redirect would send on: none is followed.
		redirect: "error",
		signal,
	});
	let value = await jsonObject(response);
	if (!response.ok) {
		let code = typeof value.chopin_error === "string"
			? value.chopin_error
			: typeof value.error === "string"
			? value.error
			: undefined;
		throw chopinRefusal(response, {
			...(code ? { error: code } : {}),
			...(typeof value.error_description === "string" ? { message: value.error_description } : {}),
		});
	}
	if (
		typeof value.access_token !== "string" || !value.access_token
		|| typeof value.expires_in !== "number" || !Number.isFinite(value.expires_in)
		|| value.expires_in <= 0
	) {
		throw new Error("Missing token for Chopin's git proxy.");
	}
	let identity = value.identity === undefined ? undefined : account(value.identity);
	if (value.identity !== undefined && !identity) {
		throw new Error("Chopin's git token answer carried an invalid commit identity.");
	}
	let starter = value.starter === undefined ? undefined : account(value.starter);
	if (value.starter !== undefined && !starter) {
		throw new Error("Chopin's git token answer carried an invalid starter identity.");
	}
	return {
		token: value.access_token,
		expiresAt: Date.now() + value.expires_in * 1_000,
		...(identity ? { identity } : {}),
		...(starter ? { starter } : {}),
	};
}

/**
 * What Chopin hands one run for the models its agent calls: the launch's own credential and
 * deadline, one stand-in per granted provider, and the providers the person connected that the
 * launch was not given, with why.
 */
export type RunAiLaunch = {
	launch: string;
	expiresAt: number;
	providers: AiProviderGrant[];
	withheld: Array<{ provider: string; reason: string }>;
};

/**
 * Chopin answered a run's launch that the person it runs for has no AI account it can use: the
 * run starts no agent, and its end says so in these words. The machine owner's own sign-ins are
 * never used in their place.
 */
export class NoAiAccount extends Error {
	override name = "NoAiAccount";
	/**
	 * Whether Chopin couldn't finish checking the person's accounts (Copilot or a sign-in couldn't be
	 * asked), rather than finding none: asking again later may give them back.
	 */
	readonly unchecked: boolean;
	constructor(message: string, options?: ErrorOptions & { unchecked?: boolean }) {
		super(message, options);
		this.unchecked = options?.unchecked ?? message === AI_ACCOUNT_UNCHECKED_RUN;
	}
}

/**
 * Withheld for a question nobody answered: GitHub, or the person's own sign-in, couldn't be asked,
 * or a subscription's sign-in couldn't be renewed.
 */
export const UNANSWERED = new Set([
	"copilot-unavailable",
	"sign-in-unavailable",
	"renew-unavailable",
]);

const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

function aiGrant(value: unknown): AiProviderGrant | undefined {
	if (!value || typeof value !== "object") return undefined;
	let { provider, baseUrl, placeholder, keyVariable } = value as Record<string, unknown>;
	if (
		!isAiProvider(provider) || typeof baseUrl !== "string" || !URL.canParse(baseUrl)
		|| typeof placeholder !== "string" || !placeholder || typeof keyVariable !== "string"
		|| !VARIABLE.test(keyVariable)
	) return undefined;
	return { provider, baseUrl, placeholder, keyVariable };
}

/**
 * Asks Chopin for a run's AI launch with the run's own credential. Undefined from a Chopin that
 * hands out none (404: one from before AI launches, or without people's AI credentials): the run's
 * agent then uses its own models, as before. A Chopin that answers the person has no AI account it
 * can use, refusing with `no-ai-account` or handing out no provider at all, rejects with
 * `NoAiAccount`, in its words or, for an answer without them, in the same words chosen from what
 * was withheld: the run starts no agent. Any other refusal rejects with the server's code.
 */
export async function machineAiLaunch(
	url: string,
	token: string,
	run: string,
	signal?: AbortSignal,
): Promise<RunAiLaunch | undefined> {
	let value: Record<string, unknown>;
	try {
		value = await post(url + "/api/connector/ai-launch", { run }, token, signal);
	} catch (error) {
		if (error instanceof ConnectorError && (error.code === "not-found" || error.status === 404)) {
			return undefined;
		}
		if (error instanceof ConnectorError && error.code === "no-ai-account") {
			throw new NoAiAccount(error.said ?? NO_AI_ACCOUNT_RUN, { cause: error });
		}
		throw error;
	}
	let providers = Array.isArray(value.providers) ? value.providers.map(aiGrant) : undefined;
	let withheld = Array.isArray(value.withheld)
		? value.withheld.flatMap(item => {
			let { provider, reason } = (item ?? {}) as Record<string, unknown>;
			return typeof provider === "string" && typeof reason === "string"
				? [{ provider, reason }]
				: [];
		})
		: [];
	if (!providers || providers.some(grant => !grant)) {
		throw new Error("Chopin's answer had no usable AI grants.");
	}
	if (!providers.length) {
		throw new NoAiAccount(
			withheld.some(item => UNANSWERED.has(item.reason))
				? AI_ACCOUNT_UNCHECKED_RUN
				: NO_AI_ACCOUNT_RUN,
		);
	}
	if (typeof value.launch !== "string" || typeof value.expiresAt !== "number") {
		throw new Error("Chopin's answer had no launch credential for its AI grants.");
	}
	return {
		launch: value.launch,
		expiresAt: value.expiresAt,
		providers: providers as AiProviderGrant[],
		withheld,
	};
}

export const UNUSABLE_STORE_LOGIN =
	"Chopin's answer wasn't a database login without a password in its URL, so it wasn't used.";

export async function machineStoreLogin(
	url: string,
	token: string,
	signal?: AbortSignal,
): Promise<MachineStoreAnswer | undefined> {
	let value: Record<string, unknown>;
	try {
		value = await post(url + "/api/connector/machine-store", {}, token, signal);
	} catch (error) {
		if (error instanceof ConnectorError && (error.code === "not-found" || error.status === 404)) {
			return undefined;
		}
		throw error;
	}
	// The database server alone, where its launches ask logins of their own: the machine keeps none.
	let answer = machineStoreAnswer(value);
	if (!answer) throw new Error(UNUSABLE_STORE_LOGIN);
	return answer;
}

/** What a launch shows Chopin for its login to its repository's database: its Planner credential or its run credential. */
export type RepositoryStoreCredential = { planner: string } | { run: string };

/**
 * A launch's login to its repository's database, the same on every ask for as long as the launch
 * lasts, with a later deadline; undefined from a Chopin that keeps no repository databases.
 */
export async function repositoryStoreLogin(
	url: string,
	token: string,
	credential: RepositoryStoreCredential,
	signal?: AbortSignal,
): Promise<RepositoryStoreLogin | undefined> {
	let value: Record<string, unknown>;
	try {
		value = await post(url + "/api/connector/repository-store", credential, token, signal);
	} catch (error) {
		if (error instanceof ConnectorError && error.status === 404) return undefined;
		throw error;
	}
	let login = repositoryStoreAnswer(value);
	if (!login) throw new Error(UNUSABLE_STORE_LOGIN);
	return login;
}

/** Ends a launch's login to its repository's database, as the launch has ended. */
export async function endRepositoryStore(
	url: string,
	token: string,
	login: string,
	signal?: AbortSignal,
): Promise<void> {
	await post(url + "/api/connector/repository-store/end", { login }, token, signal);
}

/**
 * Tell Chopin this machine can't run agents in sandboxes of their own, and why, so it says so while
 * the machine is away and Chopin never chooses it; one that can again says so as it connects.
 */
export async function reportCapability(
	url: string,
	token: string,
	support: { reason: string; fix?: string },
	signal?: AbortSignal,
): Promise<void> {
	await post(
		url + "/api/connector/capability",
		{
			reason: support.reason.slice(0, SANDBOX_TEXT_LIMIT),
			...support.fix ? { fix: support.fix.slice(0, SANDBOX_TEXT_LIMIT) } : {},
		},
		token,
		signal,
	);
}

/** Ends a run's AI launch with its own credential, so its stand-ins stop working at once. */
export async function endMachineAiLaunch(
	url: string,
	token: string,
	launch: string,
	signal?: AbortSignal,
): Promise<void> {
	await post(url + "/api/connector/ai-launch/end", { launch }, token, signal);
}

/** Why Chopin gives no GitHub token for a launch; none of these is retried. */
export const GITHUB_REFUSALS = new Set([
	"repository-forbidden",
	"app-cannot-push",
	"starter-cannot-push",
	"run-unknown",
	"no-grant",
	"github-token-forbidden",
]);

/**
 * The machine token to connect to `url` with. One marked to be replaced (`rotate`), as it may have
 * been read, is replaced first: Chopin issues a new token, which is stored with the old one beside
 * it, then used once, which makes it the machine's token and the old one stop working; only then is
 * the old one forgotten. A new token Chopin never took, as one stored after it went unused too long,
 * gives way to the old one, which is replaced again. A Chopin that can't replace tokens yet gets the
 * token as it is, replaced at a later start. Chopin out of reach is waited for, as connecting does.
 */
export async function machineTokenToUse(
	url: string,
	directory: string,
	output: Output,
	signal: AbortSignal,
): Promise<string | undefined> {
	for (let wait = 1000;; wait = Math.min(wait * 2, 60_000)) {
		try {
			return await replaceIfDue(url, directory, output, signal);
		} catch (error) {
			if (signal.aborted || classifyConnectorError(error) !== "retry") throw error;
			await delay(Math.floor(wait * (0.5 + Math.random() / 2)), signal);
		}
	}
}

async function replaceIfDue(url: string, directory: string, output: Output, signal: AbortSignal) {
	for (;;) {
		let server = (await stored(directory)).servers[url];
		if (!server || signal.aborted) return server?.token;
		if (server.previous) {
			let taken: boolean;
			try {
				taken = await takes(url, server.token, signal);
			} catch (error) {
				// A machine Chopin revoked, or must authorize again, is told so as it connects.
				if (classifyConnectorError(error) === "revoked") return server.token;
				throw error;
			}
			await update(directory, value => {
				let now = value.servers[url];
				if (now?.token !== server.token || !now.previous) return;
				let { previous, ...rest } = now;
				value.servers[url] = taken ? rest : { ...rest, token: previous, rotate: true };
			});
			continue;
		}
		if (!server.rotate) return server.token;
		let token: string;
		try {
			let issued = await post(`${url}/api/connector/machine/token`, {}, server.token, signal);
			if (typeof issued.token !== "string") throw new Error("Chopin issued no machine token.");
			token = issued.token;
		} catch (error) {
			if (error instanceof ConnectorError && error.status === 429) {
				await delay(MACHINE_TOKEN_ISSUE_MS, signal);
				continue;
			}
			if (error instanceof ConnectorError && error.status === 404) {
				output.say(
					`${url} can't replace this machine's token yet, which may have been read. chopin uses `
						+ "it as it is, and replaces it once Chopin can.",
				);
				return server.token;
			}
			if (classifyConnectorError(error) === "revoked") return server.token;
			throw error;
		}
		await update(directory, value => {
			let now = value.servers[url];
			if (now?.token === server.token) {
				let { rotate: _replaced, ...rest } = now;
				value.servers[url] = { ...rest, token, previous: now.token };
			}
		});
	}
}

/**
 * Whether Chopin takes `token` as this machine's, asked with it: a new token's first use makes it
 * the machine's token.
 */
async function takes(url: string, token: string, signal: AbortSignal) {
	let response = await fetch(`${url}/api/connector/machine`, {
		headers: { ...CONNECTOR_HEADERS, authorization: `Bearer ${token}` },
		signal,
	});
	let refused = await refusal(response);
	if (refused) throw refused;
	if (response.ok) return true;
	let value = await jsonObject(response);
	let code = typeof value.error === "string" ? value.error : `http-${response.status}`;
	if (code === "machine-revoked") return false;
	throw chopinRefusal(response, value);
}

/**
 * Delete the token stored for `url`, as Chopin revoked it or no longer accepts it. A pairing that
 * finished meanwhile stored a new token, which stays.
 */
export async function forget(url: string, directory: string, token: string) {
	await update(directory, value => {
		if (value.servers[url]?.token === token) delete value.servers[url];
	});
}

/**
 * What to do about a failed connector call: `retry` on a transient failure, and `forgotten` when
 * Chopin no longer recognizes the connection, as after a restart while connections live in
 * memory; that is retried too, but only for a while. Otherwise stop, because the machine was
 * revoked, the server needs a newer connector, or retrying cannot help.
 */
export type ErrorClass = "retry" | "forgotten" | "revoked" | "update-required" | "fatal";
export type Classify = (error: unknown) => ErrorClass;

/**
 * Codes a restarting or briefly overloaded server answers with. `owner-sign-in-required` clears
 * once the owner signs in to Chopin again in a browser, and `requester-sign-in-required`, for a
 * guest Planner, once the person it runs for does, or Chopin places it elsewhere.
 */
const RETRY_CODES = new Set([
	"unavailable",
	"owner-sign-in-required",
	"requester-sign-in-required",
	// A connection limit, this machine's or the pool's, frees up as connections end.
	"connection-limit",
	"connection-rate-limited",
	"pool-connections-full",
]);
/** Codes for a connection token Chopin no longer knows. */
const FORGOTTEN_CODES = new Set(["connection-unavailable", "authentication-required"]);
const REVOKED_CODES = new Set(["machine-revoked", "machine-reauthorize"]);

/** The server's error code, from a tool's `code: message` text or a refused call's JSON body. */
export function errorCode(error: unknown) {
	if (error instanceof ConnectorError) return error.code;
	let message = error instanceof Error ? error.message : "";
	return message.match(/"error"\s*:\s*"([a-z][a-z0-9-]*)"/)?.[1];
}

/** What to tell the person when the server refused this machine, wherever the refusal came from. */
export function connectorMessage(error: unknown): string | undefined {
	let code = errorCode(error);
	return code && Object.hasOwn(MESSAGES, code) ? MESSAGES[code] : undefined;
}

/**
 * How a connector should treat a failed request, from pairing, registering or any connector call:
 * retry transient failures, retry a forgotten connection for a while, stop and tell the person on
 * a revoked machine or an outdated connector, and stop on anything else.
 */
export const classifyConnectorError: Classify = error => {
	let code = errorCode(error);
	if (code && REVOKED_CODES.has(code)) return "revoked";
	if (code === CONNECTOR_UPDATE_REQUIRED) return "update-required";
	if (code && FORGOTTEN_CODES.has(code)) return "forgotten";
	if (code && RETRY_CODES.has(code)) return "retry";
	// fetch rejects with a TypeError when the network or the server is unreachable, and with a
	// system error code when a socket breaks mid-request.
	if (error instanceof TypeError) return "retry";
	if (!(error instanceof Error)) return "fatal";
	if (error.name === "TimeoutError") return "retry";
	// A refused pairing or registration carries its HTTP status; the MCP client's errors carry it,
	// or their own code, as `code`.
	let status = error instanceof ConnectorError
		? error.status
		: (error as { code?: unknown }).code;
	if (typeof status === "string") {
		return /^(E[A-Z]+|Connection\w+|FailedToOpenSocket|UND_ERR\w*)$/.test(status)
			? "retry"
			: "fatal";
	}
	if (typeof status !== "number") {
		return !code && /timed out|ECONNRESET|ECONNREFUSED|socket/i.test(error.message)
			? "retry"
			: "fatal";
	}
	// The MCP client's request timeout and closed connection, then an HTTP status refusal.
	if (status === -32001 || status === -32000) return "retry";
	if (status === 401) return "forgotten";
	// A 4xx that carries none of Chopin's own error codes came from something in front of it, such
	// as a proxy with no upstream during a restart, and says nothing about this machine.
	if (!code && status >= 400 && status < 500) return "retry";
	return status >= 500 || status === 429 || status === 408 ? "retry" : "fatal";
};

export function delay(ms: number, signal: AbortSignal) {
	return new Promise<void>(resolve => {
		let finish = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", finish);
			resolve();
		};
		let timer = later("end a wait", ms, finish);
		signal.addEventListener("abort", finish, { once: true });
		if (signal.aborted) finish();
	});
}
