import { CredentialSealer } from "../auth/sealing";
import { StorageError } from "../storage/errors";
import { SUPERSEDED, whileStill } from "../external-calls";
import { newStorePassword, repositoryLoginName, repositoryStoreName } from "./names";
import { MachineStoreRefusal } from "./server";

import type { CredentialVault } from "../auth/sealing";
import type { RepositoryStoreLogin } from "@chopin/protocol/machine-store";
import type { MachineMay } from "../experiments/machine-may";
import type { Lease, RepositoryLoginSlot, StoredRepositoryLogin } from "../storage/model";
import type { SealedValue, StorageAdapter } from "../storage/port";
import type { MoveOutcome } from "../auth/credential-moves";
import type { MachineStoreServer } from "./server";

const CONTEXT = "chopin:repository-login:v1";

/**
 * How long a login lets new connections in without being asked for again: a run's an hour, as its
 * tools' token; a Planner's half that, as a Planner's credential is renewed every few minutes. A launch asks again well before, so it keeps its login for as long as it runs.
 */
export const REPOSITORY_LOGIN_MS: Record<RepositoryLoginSlot["kind"], number> = {
	run: 60 * 60_000,
	planner: 30 * 60_000,
};

/**
 * How long after its deadline Chopin forgets a login nobody asked for again, whatever its launch:
 * one that ended without saying so, its machine gone for good. Its role is dropped long before, at
 * the first sweep after its deadline; until it is forgotten, its launch asking again gets the same
 * role and password back, so an Atomic that slept through its deadline connects again unchanged.
 */
export const STALE_LOGIN_MS = 7 * 86_400_000;

/**
 * How long after it starts Chopin drops no login's role for its deadline alone: a launch whose
 * deadline passed while Chopin was away asks again within a minute of its coming back, and finds
 * its sessions still open.
 */
export const LAPSE_GRACE_MS = 10 * 60_000;

/**
 * One launch on a machine, in its document's repository. `current` checks the credential it was
 * asked for with again, now: a Planner's login Chopin closed as it stopped running that Planner on
 * the machine comes back only for a credential Chopin still takes then; a run's login is made,
 * renewed or ended only for an ask from the machine the run is on now, checked before and after.
 */
export type RepositoryLaunch = {
	machineId: string;
	repositoryId: string;
	slot: RepositoryLoginSlot;
	current?: () => Promise<boolean>;
};

type Options = {
	storage: StorageAdapter;
	lease: () => Lease;
	server: MachineStoreServer;
	key: Uint8Array;
	/** The Key Vault key launches' database passwords are sealed under (CREDENTIAL_KEY_VAULT_KEY). */
	vault?: CredentialVault;
	/**
	 * Whether this process holds the writer lease now, not only a lease it could still present:
	 * checked right before a login is set on the database server.
	 */
	writer: () => boolean;
	clock: () => Date;
	/**
	 * Whether the launch a login is for still is: false ends it, and undefined, which a server that
	 * is starting answers, keeps it.
	 */
	live(record: StoredRepositoryLogin): Promise<boolean | undefined>;
	/**
	 * The one gate every credential a machine is handed, and every use of a live one, passes
	 * (`MachineMay`): a login lasts only while its machine is not revoked, and one on a pool machine
	 * only while the machine is its document's runner.
	 */
	machineMay: MachineMay;
};

export function slotKey(machineId: string, slot: RepositoryLoginSlot): string {
	if (slot.kind === "run") return `run:${slot.runId}`;
	return `planner:${machineId}:${slot.documentId}`;
}

/**
 * Each launch's login to its repository's database, for Atomic's sessions: one role per launch (a
 * Planner of one document on one machine, or a run), which reaches
 * that repository's database alone and acts there as the repository's role, so a launch of the same
 * repository on any machine finds the sessions an earlier one kept. A machine running launches of
 * several repositories holds one login for each launch, never one for the machine.
 *
 * A launch asking again gets the same role and password for as long as its slot lasts, with a later
 * deadline: a login is never replaced under a running process. A run that moves to another machine,
 * or starts again under its ID, gets a new one, and the machine or attempt it left loses its own.
 * The server lets a login in until its deadline; the sweep drops its role once the deadline has
 * passed (asking again makes it anew), and forgets the login when its launch ends (said by its
 * machine, or found by the sweep), its machine is revoked, or a week after a deadline nobody renewed.
 */
export class RepositoryStores {
	readonly #options: Options;
	/** What seals and opens launches' database passwords. */
	readonly #sealer: CredentialSealer;
	readonly #queues = new Map<string, Promise<unknown>>();
	readonly #provisioned = new Set<string>();
	readonly #started: number;
	readonly #machineMay: MachineMay;

	constructor(options: Options) {
		this.#options = options;
		this.#machineMay = options.machineMay;
		this.#started = options.clock().getTime();
		this.#sealer = new CredentialSealer(
			options.key,
			CONTEXT,
			options.vault,
			() => options.clock().getTime(),
		);
	}

	/** The launch's login, made when its slot has none, valid for another while. */
	open(launch: RepositoryLaunch): Promise<RepositoryStoreLogin> {
		let key = slotKey(launch.machineId, launch.slot);
		return this.#serial(key, () => this.#open(launch, key));
	}

	/** Ends the login a slot of this machine holds, if any. */
	async endSlot(machineId: string, slot: RepositoryLoginSlot): Promise<void> {
		let record = await this.#options.storage.repositoryLogins.bySlot(slotKey(machineId, slot));
		if (record?.machineId === machineId) {
			await this.#serial(record.role, () => this.#dropKept(record.role));
		}
	}

	/**
	 * Ends the login of run `runId`, on whichever machine holds it, as the run's attempt `attempt`
	 * ends: through the run's own slot queue, so an ask under way for it finishes first and the login
	 * it handed out ends right after. A login made for a later attempt, as a retried investigation's
	 * asked for before this came, is left to that attempt. Nothing for a run that holds none, and again
	 * nothing once it is ended.
	 */
	runEnded(runId: string, attempt?: number): Promise<void> {
		let key = slotKey("", { kind: "run", documentId: "", runId });
		return this.#serial(key, async () => {
			let record = await this.#options.storage.repositoryLogins.bySlot(key);
			// Asks for the slot wait in this queue: none makes or renews its login meanwhile.
			if (record && !later(record.slot, attempt)) {
				await this.#serial(record.role, () => this.#dropKept(record.role));
			}
		});
	}

	/** Ends the login its machine says its launch no longer needs; false for none it holds. */
	end(machineId: string, role: string): Promise<boolean> {
		return this.#serial(role, async () => {
			let record = await this.#options.storage.repositoryLogins.get(role);
			if (!record || record.machineId !== machineId) return false;
			await this.#drop(record);
			return true;
		});
	}

	/**
	 * Closes the login of a document's Planner on a machine Chopin no longer asks to run it: it is
	 * marked withdrawn, then its role goes with its open sessions. It is kept, so a Planner still
	 * running there when Chopin asks the machine to run the document again gets it back unchanged
	 * under its running Atomic, but only by asking with a credential Chopin takes after this (see
	 * `RepositoryLaunch.current`): an ask let in before is refused, and drops what it made.
	 */
	async withdrawn(machineId: string, documentId: string): Promise<void> {
		let storage = this.#options.storage.repositoryLogins;
		let key = slotKey(machineId, { kind: "planner", documentId });
		let record = await storage.bySlot(key);
		if (!record) return;
		let role = record.role;
		await this.#serial(role, async () => {
			for (let attempt = 0; attempt < 4; attempt++) {
				let now = await storage.get(role);
				if (!now || now.state === "dropping") return;
				let withdrawn = now.state === "withdrawn"
					? now
					: { ...now, state: "withdrawn" as const, revision: now.revision + 1 };
				if (
					withdrawn === now || await storage.put(this.#options.lease(), withdrawn, now.revision)
				) {
					await this.#options.server.suspendLogin(role, withdrawn.revision, withdrawn.expiresAt);
					return;
				}
			}
			throw new MachineStoreRefusal("this launch's database login kept changing; try again");
		});
	}

	/** Ends every login a machine holds, as it is revoked or unpaired. */
	async machineEnded(machineId: string): Promise<void> {
		// Every one is tried, whichever fail: one that can't be dropped never keeps the rest open.
		let failed: unknown[] = [];
		for (let record of await this.#options.storage.repositoryLogins.list()) {
			if (record.machineId !== machineId) continue;
			await this.#serial(record.role, () => this.#dropKept(record.role)).catch(error => {
				failed.push(error);
			});
		}
		if (failed.length === 1) throw failed[0];
		if (failed.length) throw new AggregateError(failed, "some of a machine's database logins stay");
	}

	/**
	 * Drops the role of every login whose deadline has passed, forgets every login whose launch
	 * ended, whose machine is revoked or gone, or whose deadline passed a week ago, and drops every
	 * login role on the server Chopin keeps no record of.
	 */
	async sweep(): Promise<void> {
		let storage = this.#options.storage;
		// The server's roles are read first: a role made after this read has its record by then.
		let roles = await this.#options.server.repositoryLogins().catch(error => {
			console.error("chopin: could not list launches' database logins -", reasonOf(error));
			return undefined;
		});
		let lapsing = this.#options.clock().getTime() - this.#started >= LAPSE_GRACE_MS;
		let discovered = new Map(roles?.map(role => [role.login, role]));
		let records = await storage.repositoryLogins.list();
		for (let { role } of records) {
			let seen = discovered.get(role);
			await this.#serial(
				role,
				() => this.#swept(role, lapsing && seen?.lapsed ? seen.revision : undefined),
			).catch(error => {
				console.error(`chopin: could not end the database login ${role} -`, reasonOf(error));
			});
		}
		let kept = new Set(records.map(record => record.role));
		for (let { login: role, revision, until, state, lapsed } of roles ?? []) {
			if (kept.has(role)) continue;
			await this.#serial(role, async () => {
				if (await storage.repositoryLogins.get(role)) return;
				if (state === "retired") {
					if (lapsed) await this.#options.server.collectRetiredLogin(role);
				} else if (until) await this.#options.server.dropLogin(role, revision + 1, until);
			}).catch(error => {
				console.error(`chopin: could not drop the database login ${role} -`, reasonOf(error));
			});
		}
	}

	async close(): Promise<void> {
		await Promise.allSettled(this.#queues.values());
	}

	async #swept(role: string, lapsedRevision: number | undefined) {
		let record = await this.#options.storage.repositoryLogins.get(role);
		if (!record) return;
		if (await this.#over(record, this.#options.clock().getTime())) {
			await this.#drop(record);
			return;
		}
		if (record.state === "withdrawn") {
			await this.#options.server.suspendLogin(role, record.revision, record.expiresAt);
		} else if (lapsedRevision !== undefined) {
			await this.#options.server.suspendLogin(role, lapsedRevision, record.expiresAt, true);
		}
	}

	async #over(record: StoredRepositoryLogin, now: number) {
		if (record.state === "dropping") return true;
		let machine = await this.#options.storage.machines.get(record.machineId);
		if (!machine) return true;
		if (!await this.#machineMay(machine, "repository-login", record.slot.documentId)) {
			return true;
		}
		if (record.expiresAt.getTime() + STALE_LOGIN_MS <= now) return true;
		return await this.#options.live(record) === false;
	}

	#serial<T>(key: string, action: () => Promise<T>): Promise<T> {
		let result = (this.#queues.get(key) ?? Promise.resolve()).then(action);
		let settled = result.then(() => {}, () => {});
		this.#queues.set(key, settled);
		void settled.then(() => {
			if (this.#queues.get(key) === settled) this.#queues.delete(key);
		});
		return result;
	}

	#aad(role: string) {
		return JSON.stringify([CONTEXT, role]);
	}

	/**
	 * Moves `value`, a launch's login as storage keeps it, to the form new ones are sealed under now
	 * (`CredentialMoves`): opened for its role, sealed afresh for the same, and written in its place
	 * only while storage still holds exactly the bytes opened (`CredentialFormStore.move`). A write
	 * that landed first stands (`lost`), and the next pass reads it again. Throws where Key Vault
	 * can't open or seal it now.
	 */
	async moveStored(
		value: SealedValue & { column: "repository_logins.ciphertext" },
	): Promise<MoveOutcome> {
		let storage = this.#options.storage;
		let record = await storage.repositoryLogins.get(value.key);
		if (!record) return "gone";
		if (!Buffer.from(record.ciphertext).equals(value.bytes)) return "lost";
		let aad = this.#aad(record.role);
		let payload: unknown;
		try {
			payload = await this.#sealer.open(aad, value.bytes);
		} catch (err) {
			if (err instanceof StorageError && err.failure === "unavailable") throw err;
			return "unopenable";
		}
		let bytes = await this.#sealer.seal(aad, payload);
		return await storage.credentialForms.move(value, bytes, this.#options.lease())
			? "moved"
			: "lost";
	}

	/**
	 * Whether storage still keeps `record`'s login live, for its machine, with `password`, its
	 * password: sealed afresh by a move meanwhile (`moveStored`), it is still the same password, as
	 * opened, and storage is read again after that wait, so nothing awaited comes between the last read
	 * and what it lets go out.
	 */
	async #stillLive(record: StoredRepositoryLogin, password: string): Promise<boolean> {
		let read = () => this.#options.storage.repositoryLogins.get(record.role);
		let live = (now: StoredRepositoryLogin | undefined): now is StoredRepositoryLogin =>
			!!now && now.state === "live" && now.machineId === record.machineId;
		let now = await read();
		if (!live(now)) return false;
		if (Buffer.from(now.ciphertext).equals(record.ciphertext)) return true;
		if (await this.#password(now) !== password) return false;
		let again = await read();
		return live(again) && again.revision === now.revision
			&& Buffer.from(again.ciphertext).equals(now.ciphertext);
	}

	/** Whether this process still holds the writer lease. */
	#holdsLease(): boolean {
		return this.#options.writer();
	}

	async #password(record: StoredRepositoryLogin): Promise<string> {
		let value: unknown;
		try {
			value = await this.#sealer.open(this.#aad(record.role), record.ciphertext);
		} catch (err) {
			// Sealed under Key Vault, which can't open it now, or not by this deployment: the login
			// may still be good, so it isn't refused for good.
			if (err instanceof StorageError) throw err;
			value = undefined;
		}
		let password = (value as { password?: unknown } | undefined)?.password;
		if (typeof password !== "string" || !password) {
			throw new MachineStoreRefusal("Chopin can't read this launch's database login");
		}
		return password;
	}

	async #record(launch: RepositoryLaunch, key: string): Promise<StoredRepositoryLogin> {
		let storage = this.#options.storage.repositoryLogins;
		let kept = await storage.bySlot(key);
		if (kept) return kept;
		let database = repositoryStoreName(launch.repositoryId);
		let role = repositoryLoginName(database);
		let password = newStorePassword();
		let now = this.#options.clock();
		return storage.claim(this.#options.lease(), {
			role,
			database,
			repositoryId: launch.repositoryId,
			machineId: launch.machineId,
			slot: launch.slot,
			key,
			ciphertext: await this.#sealer.seal(this.#aad(role), { password }),
			revision: 1,
			state: "live",
			expiresAt: new Date(now.getTime() + REPOSITORY_LOGIN_MS[launch.slot.kind]),
			createdAt: now,
		});
	}

	async #open(launch: RepositoryLaunch, key: string): Promise<RepositoryStoreLogin> {
		for (let attempt = 0; attempt < 4; attempt++) {
			// A run's ask let in before the run moved makes, renews and ends nothing.
			await this.#runHere(launch);
			let record = await this.#record(launch, key);
			// The run started again since this ask was let in: the login is the later attempt's.
			if (later(record.slot, attemptOf(launch.slot))) {
				throw new MachineStoreRefusal("Chopin no longer runs this launch on this machine");
			}
			// The run moved or started again, and the machine or attempt it left keeps nothing that lets
			// it in; or its launch ended and the drop is not done yet: it is finished now, and the slot
			// gets a new login. Another machine's or attempt's login ends only for the run's machine and
			// attempt, as checked right before it does.
			let left = record.machineId !== launch.machineId
				|| later(launch.slot, attemptOf(record.slot));
			if (left || record.state === "dropping") {
				await this.#serial(record.role, async () => {
					if (left && record.state !== "dropping") await this.#runHere(launch);
					await this.#dropKept(record.role);
				});
				continue;
			}
			if (record.repositoryId !== launch.repositoryId) {
				throw new MachineStoreRefusal("this launch's database login is another repository's");
			}
			await this.#returning(record, launch);
			// Its password opens before its row is renewed or revived: where Key Vault can't open it
			// now, the stored login stays exactly as it was.
			await this.#password(record);
			let renewed = await this.#renewed(record, launch.slot, key);
			if (!renewed) continue;
			let login = await this.#login(renewed);
			if (launch.slot.kind === "run") await this.#handedOut(launch, renewed);
			return login;
		}
		throw new MachineStoreRefusal("this launch's database login kept changing; try again");
	}

	/**
	 * The last check before a run's login is handed out, nothing read after it. If the run moved while
	 * this ask made, renewed or opened its login, or the check fails, that login ends, only at the
	 * revision this ask wrote, and nothing of it is handed out.
	 */
	async #handedOut(launch: RepositoryLaunch, written: StoredRepositoryLogin) {
		let here = false;
		try {
			here = !!await launch.current?.();
		} finally {
			if (!here) await this.#serial(written.role, () => this.#drop(written, { exact: true }));
		}
		if (!here) throw new MachineStoreRefusal("Chopin no longer runs this launch on this machine");
	}

	/** Refuses a run's ask unless the run is on the asking machine now (`RepositoryLaunch.current`). */
	async #runHere(launch: RepositoryLaunch) {
		if (launch.slot.kind === "run" && !await launch.current?.()) {
			throw new MachineStoreRefusal("Chopin no longer runs this launch on this machine");
		}
	}

	/**
	 * Refuses a withdrawn login unless the credential its launch asks with is one Chopin takes now,
	 * after it stopped running that Planner on the machine: an ask let in before can't bring it back.
	 */
	async #returning(record: StoredRepositoryLogin, launch: RepositoryLaunch) {
		if (record.state !== "withdrawn") return;
		if (!await launch.current?.()) {
			throw new MachineStoreRefusal("Chopin no longer runs this launch on this machine");
		}
	}

	/**
	 * The login kept over the revision read, live, for `slot` and with a later deadline; undefined
	 * when it changed meanwhile, as another process may have changed it.
	 */
	async #renewed(
		record: StoredRepositoryLogin,
		slot: RepositoryLoginSlot,
		key: string,
	): Promise<StoredRepositoryLogin | undefined> {
		if (record.state === "dropping") {
			throw new MachineStoreRefusal("this launch's database login is ending");
		}
		let now = this.#options.clock().getTime();
		let next: StoredRepositoryLogin = {
			...record,
			slot,
			key,
			state: "live",
			revision: record.revision + 1,
			expiresAt: new Date(
				Math.max(record.expiresAt.getTime(), now + REPOSITORY_LOGIN_MS[slot.kind]),
			),
		};
		return await this.#options.storage.repositoryLogins.put(
				this.#options.lease(),
				next,
				record.revision,
			)
			? next
			: undefined;
	}

	async #login(record: StoredRepositoryLogin): Promise<RepositoryStoreLogin> {
		if (!await this.#machineMay(record.machineId, "repository-login", record.slot.documentId)) {
			throw new MachineStoreRefusal("Chopin no longer runs this launch on this machine");
		}
		let password = await this.#password(record);
		let server = this.#options.server;
		try {
			if (!this.#provisioned.has(record.database)) {
				await server.provisionRepository(record.database);
				this.#provisioned.add(record.database);
			}
			let set = await whileStill("repository-login", {
				// Storage still keeps this login live, for this machine, with this password.
				stored: () => this.#stillLive(record, password),
				writer: () => this.#holdsLease(),
				current: () => true,
			}, () =>
				server.ensureLogin(
					record.database,
					record.role,
					password,
					record.expiresAt,
					record.revision,
				));
			if (set === SUPERSEDED) {
				throw new MachineStoreRefusal("this launch's database login changed; try again");
			}
		} catch (error) {
			this.#provisioned.delete(record.database);
			let current = await this.#options.storage.repositoryLogins.get(record.role);
			if (!current || current.state !== "live") {
				throw new MachineStoreRefusal("this launch's database login ended");
			}
			throw error;
		}
		let expiresAt = record.expiresAt;
		for (let attempt = 0;; attempt++) {
			// A drop that came meanwhile marked the login ending, or forgot it, before it dropped the
			// role: either it dropped the role after this made it, or the role is dropped here.
			let now = await this.#options.storage.repositoryLogins.get(record.role);
			if (!now || now.state !== "live" || now.machineId !== record.machineId) {
				if (now?.state === "withdrawn") {
					await server.suspendLogin(now.role, now.revision, now.expiresAt);
				}
				throw new MachineStoreRefusal("this launch's database login ended");
			}
			if (now.expiresAt <= expiresAt) break;
			if (attempt >= 3) throw new MachineStoreRefusal("this launch's database login kept changing");
			// A later ask, answered meanwhile, moved the deadline on, and the role this one made after a
			// drop may have only this ask's: the server gets the later one too, checked again after.
			expiresAt = now.expiresAt;
			let later = now;
			let set = await whileStill(
				"repository-login",
				{
					stored: () => this.#stillLive(record, password),
					writer: () => this.#holdsLease(),
					current: () => true,
				},
				() => server.ensureLogin(record.database, record.role, password, expiresAt, later.revision),
			);
			if (set === SUPERSEDED) {
				throw new MachineStoreRefusal("this launch's database login changed; try again");
			}
		}
		return {
			url: server.repositoryLoginUrl(record.database, record.role),
			password,
			login: record.role,
			expiresAt: expiresAt.getTime(),
			validMs: Math.max(expiresAt.getTime() - this.#options.clock().getTime(), 0),
		};
	}

	async #dropKept(role: string) {
		let record = await this.#options.storage.repositoryLogins.get(role);
		if (record) await this.#drop(record);
	}

	/**
	 * Marked ending before its role goes, so no launch renews it meanwhile, then forgotten once the
	 * server has dropped it; a drop that failed is done again by the next sweep. An `exact` drop ends
	 * the login only at `record`'s revision, and leaves a later one to whoever wrote it.
	 */
	async #drop(record: StoredRepositoryLogin, options: { exact?: boolean } = {}): Promise<void> {
		let storage = this.#options.storage.repositoryLogins;
		let ending = record;
		if (record.state !== "dropping") {
			ending = { ...record, state: "dropping", revision: record.revision + 1 };
			if (!await storage.put(this.#options.lease(), ending, record.revision)) {
				if (options.exact) return;
				let now = await storage.get(record.role);
				if (!now) return;
				return await this.#drop(now);
			}
		}
		await this.#options.server.dropLogin(ending.role, ending.revision, ending.expiresAt);
		await storage.delete(this.#options.lease(), ending.role, ending.revision);
	}
}

/** How many times a run's login's run had started under its ID when the login was asked for. */
function attemptOf(slot: RepositoryLoginSlot): number | undefined {
	return slot.kind === "run" ? slot.attempt : undefined;
}

/** Whether `slot` is for a later attempt of its run than `attempt`: never when either is unknown. */
function later(slot: RepositoryLoginSlot, attempt: number | undefined): boolean {
	let own = attemptOf(slot);
	return own !== undefined && attempt !== undefined && own > attempt;
}

function reasonOf(error: unknown): string {
	return error instanceof MachineStoreRefusal
		? error.message
		: "Chopin couldn't reach the database server";
}
