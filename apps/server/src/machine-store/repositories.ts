import { hkdfSync } from "node:crypto";

import { decrypted, encrypted, imported } from "../auth/session";
import { newStorePassword, repositoryLoginName, repositoryStoreName } from "./names";
import { MachineStoreRefusal } from "./server";
import { StorageError } from "../storage/errors";
import { storedMachineMay } from "../experiments/machine-may";

import type { RepositoryStoreLogin } from "@chopin/protocol/machine-store";
import type { MachineMay } from "../experiments/machine-may";
import type { RepositoryLoginSlot, StoredRepositoryLogin } from "../storage/model";
import type { StorageAdapter } from "../storage/port";
import type { MachineStoreServer } from "./server";

const CONTEXT = "chopin:repository-login:v1";

/**
 * How long a login lets new connections in without being asked for again: a run's an hour, as its
 * tools' token; a Planner's and a spare's half that, as a Planner's credential is renewed every few
 * minutes. A launch asks again well before, so it keeps its login for as long as it runs.
 */
export const REPOSITORY_LOGIN_MS: Record<RepositoryLoginSlot["kind"], number> = {
	run: 60 * 60_000,
	planner: 30 * 60_000,
	spare: 30 * 60_000,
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
 * At most this many spare Planners' logins a machine holds at once, twice what a connector keeps
 * spares: a spare names itself, so this is what bounds the logins a machine can have made.
 */
export const SPARE_LOGINS = 8;

/**
 * One launch on a machine, in its document's repository. `current` checks the credential it was
 * asked for with again, now: a Planner's login Chopin closed as it stopped running that Planner on
 * the machine comes back only for a credential Chopin still takes then.
 */
export type RepositoryLaunch = {
	machineId: string;
	repositoryId: string;
	slot: RepositoryLoginSlot;
	current?: () => Promise<boolean>;
};

type Options = {
	storage: StorageAdapter;
	server: MachineStoreServer;
	key: Uint8Array;
	clock: () => Date;
	/**
	 * Whether the launch a login is for still is: false ends it, and undefined, which a server that
	 * is starting answers, keeps it.
	 */
	live(record: StoredRepositoryLogin): Promise<boolean | undefined>;
	/**
	 * The one gate every credential a machine is handed, and every use of a live one, passes
	 * (`MachineMay`): a login lasts only while its machine is not revoked, and one on a pool machine
	 * only while the machine is its document's runner. Without it, storage alone decides
	 * (`storedMachineMay`).
	 */
	machineMay?: MachineMay;
};

/** The document a slot's launch is of; none for a spare, which serves no document yet. */
function slotDocument(slot: RepositoryLoginSlot): string | undefined {
	return slot.kind === "spare" ? undefined : slot.documentId;
}

export function slotKey(machineId: string, slot: RepositoryLoginSlot): string {
	if (slot.kind === "run") return `run:${slot.runId}`;
	if (slot.kind === "planner") return `planner:${machineId}:${slot.documentId}`;
	return `spare:${machineId}:${slot.spareId}`;
}

/**
 * Each launch's login to its repository's database, for Atomic's sessions: one role per launch (a
 * Planner of one document on one machine, a run, or a repository's spare Planner), which reaches
 * that repository's database alone and acts there as the repository's role, so a launch of the same
 * repository on any machine finds the sessions an earlier one kept. A machine running launches of
 * several repositories holds one login for each launch, never one for the machine.
 *
 * A launch asking again gets the same role and password for as long as its slot lasts, with a later
 * deadline: a login is never replaced under a running process. A run that moves to another machine
 * gets a new one, and the machine it left loses its own. The server lets a login in until its
 * deadline; the sweep drops its role once the deadline has passed (asking again makes it anew), and
 * forgets the login when its launch ends (said by its machine, or found by the sweep), its machine
 * is revoked, or a week after a deadline nobody renewed.
 */
export class RepositoryStores {
	readonly #options: Options;
	readonly #key: Promise<CryptoKey>;
	readonly #queues = new Map<string, Promise<unknown>>();
	readonly #provisioned = new Set<string>();
	readonly #started: number;
	readonly #machineMay: MachineMay;

	constructor(options: Options) {
		this.#options = options;
		this.#machineMay = options.machineMay ?? storedMachineMay(options.storage.machines);
		this.#started = options.clock().getTime();
		this.#key = imported(new Uint8Array(hkdfSync("sha256", options.key, "", CONTEXT, 32)));
	}

	/** The launch's login, made when its slot has none, valid for another while. */
	open(launch: RepositoryLaunch): Promise<RepositoryStoreLogin> {
		let key = slotKey(launch.machineId, launch.slot);
		return this.#serial(key, () => this.#open(launch, key));
	}

	/**
	 * A spare's login, for the document its Planner now serves: the same role and password, the
	 * slot the document's. A login the document's Planner held on this machine before is dropped.
	 */
	bind(role: string, launch: RepositoryLaunch & { slot: { kind: "planner" } }) {
		return this.#serial(slotKey(launch.machineId, launch.slot), () => this.#bind(role, launch));
	}

	/** The repository a slot's login on this machine is for, when one is kept. */
	async held(machineId: string, slot: RepositoryLoginSlot): Promise<string | undefined> {
		let record = await this.#options.storage.repositoryLogins.bySlot(slotKey(machineId, slot));
		return record?.machineId === machineId ? record.repositoryId : undefined;
	}

	/** Ends the login a slot of this machine holds, if any. */
	async endSlot(machineId: string, slot: RepositoryLoginSlot): Promise<void> {
		let record = await this.#options.storage.repositoryLogins.bySlot(slotKey(machineId, slot));
		if (record?.machineId === machineId) {
			await this.#serial(record.role, () => this.#dropKept(record.role));
		}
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
				let marked = now.state === "withdrawn"
					|| await storage.put(
						{ ...now, state: "withdrawn", revision: now.revision + 1 },
						now.revision,
					);
				if (marked) {
					await this.#options.server.dropLogin(role);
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
		let lapsed = new Set(
			lapsing ? roles?.filter(role => role.lapsed).map(role => role.login) : [],
		);
		let present = new Set(roles?.map(role => role.login));
		let ending = new Set(roles?.filter(role => role.ending).map(role => role.login));
		let records = await storage.repositoryLogins.list();
		for (let record of records) {
			let role = record.role;
			let swept = () =>
				this.#swept(role, {
					lapsed: lapsed.has(role),
					present: present.has(role),
					ending: ending.has(role),
				});
			await this.#serial(role, swept).catch(error => {
				console.error(`chopin: could not end the database login ${role} -`, reasonOf(error));
			});
		}
		let kept = new Set(records.map(record => record.role));
		for (let { login: role } of roles ?? []) {
			if (kept.has(role)) continue;
			await this.#serial(role, async () => {
				if (await storage.repositoryLogins.get(role)) return;
				await this.#options.server.dropLogin(role);
			}).catch(error => {
				console.error(`chopin: could not drop the database login ${role} -`, reasonOf(error));
			});
		}
	}

	async close(): Promise<void> {
		await Promise.allSettled(this.#queues.values());
	}

	/**
	 * One login as the sweep finds it now: forgotten, its role dropped, or left as it is. `lapsed`:
	 * the server said its deadline had passed; `present`: the server has its role; `ending`: a drop
	 * for good began on its role and didn't finish.
	 */
	async #swept(
		role: string,
		{ lapsed, present, ending }: { lapsed: boolean; present: boolean; ending: boolean },
	) {
		let record = await this.#options.storage.repositoryLogins.get(role);
		if (!record) return;
		if (await this.#over(record, this.#options.clock().getTime())) {
			await this.#drop(record);
			return;
		}
		// Withdrawn, yet the server has its role: an ask let in before made it again and stopped. Or
		// a drop that began on its role didn't finish, though the login lives on: no ask can let it in
		// again, so it is finished, and the next ask makes the role anew.
		if (ending) {
			// Only while it is still ending: a launch's ask may have finished it and made it anew since.
			await this.#options.server.dropLogin(record.role, { ending: true });
			return;
		}
		if (record.state === "withdrawn" && present) {
			await this.#options.server.dropLogin(record.role);
			return;
		}
		if (record.state === "withdrawn") return;
		// Past its deadline nothing new gets in; its role goes now, closing what is still open, and a
		// launch that asks again gets it back. The server checks its deadline again as it drops it, so
		// a launch that asked again meanwhile, here or in another Chopin process, keeps it.
		if (lapsed) await this.#options.server.dropLogin(record.role, { lapsed: true });
	}

	async #over(record: StoredRepositoryLogin, now: number) {
		if (record.state === "dropping") return true;
		let machine = await this.#options.storage.machines.get(record.machineId);
		// One that must be authorized again holds no launch's login meanwhile, as no other credential.
		if (!machine || machine.reauthorizeAt) return true;
		if (!await this.#machineMay(machine, "repository-login", slotDocument(record.slot))) {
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

	async #password(record: StoredRepositoryLogin): Promise<string> {
		let value: unknown;
		try {
			value = await decrypted(await this.#key, this.#aad(record.role), record.ciphertext);
		} catch {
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
		if (launch.slot.kind === "spare") {
			let spares = (await storage.list()).filter(record =>
				record.machineId === launch.machineId && record.slot.kind === "spare"
			);
			if (spares.length >= SPARE_LOGINS) {
				throw new MachineStoreRefusal(
					`this machine already holds ${SPARE_LOGINS} spare Planners' database logins`,
				);
			}
		}
		let database = repositoryStoreName(launch.repositoryId);
		let role = repositoryLoginName(database);
		let password = newStorePassword();
		let now = this.#options.clock();
		return storage.claim({
			role,
			database,
			repositoryId: launch.repositoryId,
			machineId: launch.machineId,
			slot: launch.slot,
			key,
			ciphertext: await encrypted(await this.#key, this.#aad(role), { password }),
			revision: 1,
			state: "live",
			expiresAt: new Date(now.getTime() + REPOSITORY_LOGIN_MS[launch.slot.kind]),
			createdAt: now,
		});
	}

	async #open(launch: RepositoryLaunch, key: string): Promise<RepositoryStoreLogin> {
		for (let attempt = 0; attempt < 4; attempt++) {
			let record = await this.#record(launch, key);
			// The run moved, and the machine it left keeps nothing that lets it in; or its launch ended
			// and the drop is not done yet: it is finished now, and the slot gets a new login.
			if (record.machineId !== launch.machineId || record.state === "dropping") {
				await this.#serial(record.role, () => this.#dropKept(record.role));
				continue;
			}
			if (record.repositoryId !== launch.repositoryId) {
				throw new MachineStoreRefusal("this launch's database login is another repository's");
			}
			await this.#returning(record, launch);
			let renewed = await this.#renewed(record, launch.slot, key);
			if (renewed) return await this.#login(renewed);
		}
		throw new MachineStoreRefusal("this launch's database login kept changing; try again");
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
		// The withdrawal's drop of its role may not have finished: it is, before the role is made anew,
		// and only while it is still ending, never a role another ask has made anew since.
		await this.#options.server.dropLogin(record.role, { ending: true });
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
		return await this.#options.storage.repositoryLogins.put(next, record.revision)
			? next
			: undefined;
	}

	async #login(record: StoredRepositoryLogin): Promise<RepositoryStoreLogin> {
		if (!await this.#machineMay(record.machineId, "repository-login", slotDocument(record.slot))) {
			throw new MachineStoreRefusal("Chopin no longer runs this launch on this machine");
		}
		let password = await this.#password(record);
		let server = this.#options.server;
		try {
			if (!this.#provisioned.has(record.database)) {
				await server.provisionRepository(record.database);
				this.#provisioned.add(record.database);
			}
			await server.ensureLogin(record.database, record.role, password, record.expiresAt);
		} catch (error) {
			// Made again on the next ask, in case someone removed it.
			this.#provisioned.delete(record.database);
			throw error;
		}
		let expiresAt = record.expiresAt;
		for (let attempt = 0;; attempt++) {
			// A drop that came meanwhile marked the login ending, or forgot it, before it dropped the
			// role: either it dropped the role after this made it, or the role is dropped here.
			let now = await this.#options.storage.repositoryLogins.get(record.role);
			if (!now || now.state !== "live" || now.machineId !== record.machineId) {
				await server.dropLogin(record.role);
				throw new MachineStoreRefusal("this launch's database login ended");
			}
			if (now.expiresAt <= expiresAt) break;
			if (attempt >= 3) throw new MachineStoreRefusal("this launch's database login kept changing");
			// A later ask, answered meanwhile, moved the deadline on, and the role this one made after a
			// drop may have only this ask's: the server gets the later one too, checked again after.
			expiresAt = now.expiresAt;
			await server.ensureLogin(record.database, record.role, password, expiresAt);
		}
		return {
			url: server.repositoryLoginUrl(record.database, record.role),
			password,
			login: record.role,
			expiresAt: expiresAt.getTime(),
			validMs: Math.max(expiresAt.getTime() - this.#options.clock().getTime(), 0),
		};
	}

	async #bind(
		role: string,
		launch: RepositoryLaunch & { slot: { kind: "planner" } },
	): Promise<RepositoryStoreLogin> {
		let storage = this.#options.storage.repositoryLogins;
		let key = slotKey(launch.machineId, launch.slot);
		for (let attempt = 0; attempt < 4; attempt++) {
			let record = await storage.get(role);
			if (!record || record.machineId !== launch.machineId) {
				throw new MachineStoreRefusal("this machine holds no such database login");
			}
			if (record.repositoryId !== launch.repositoryId) {
				throw new MachineStoreRefusal("that database login is another repository's");
			}
			if (record.key !== key) {
				if (record.slot.kind !== "spare") {
					throw new MachineStoreRefusal("only a spare Planner's database login can be handed on");
				}
				let held = await storage.bySlot(key);
				if (held) await this.#serial(held.role, () => this.#dropKept(held.role));
			}
			await this.#returning(record, launch);
			let renewed: StoredRepositoryLogin | undefined;
			try {
				renewed = await this.#renewed(record, launch.slot, key);
			} catch (error) {
				// The document's Planner here took a login of its own meanwhile: dropped on the next try.
				if (!(error instanceof StorageError && error.failure === "conflict")) throw error;
			}
			if (renewed) return await this.#login(renewed);
		}
		throw new MachineStoreRefusal("this launch's database login kept changing; try again");
	}

	async #dropKept(role: string) {
		let record = await this.#options.storage.repositoryLogins.get(role);
		if (record) await this.#drop(record);
	}

	/**
	 * Marked ending before its role goes, so no launch renews it meanwhile, then forgotten once the
	 * server has dropped it; a drop that failed is done again by the next sweep.
	 */
	async #drop(record: StoredRepositoryLogin): Promise<void> {
		let storage = this.#options.storage.repositoryLogins;
		let ending = record;
		if (record.state !== "dropping") {
			ending = { ...record, state: "dropping", revision: record.revision + 1 };
			if (!await storage.put(ending, record.revision)) {
				let now = await storage.get(record.role);
				if (!now) return;
				return await this.#drop(now);
			}
		}
		await this.#options.server.dropLogin(ending.role);
		await storage.delete(ending.role, ending.revision);
	}
}

function reasonOf(error: unknown): string {
	return error instanceof MachineStoreRefusal
		? error.message
		: "Chopin couldn't reach the database server";
}
