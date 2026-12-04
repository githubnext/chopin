import { MACHINE_STORE_REASON_LIMIT, POOL_STORE_BRIDGE } from "@chopin/protocol/machine-store";
import { databasesNamed, MachineStoreRefusal } from "./server";

import type { StoredMachineDatabase } from "../storage/model";
import type { StorageAdapter } from "../storage/port";
import type { MachineStoreServer } from "./server";

type Options = {
	storage: StorageAdapter;
	server: MachineStoreServer;
	clock: () => Date;
	retentionMs?: number;
};

function reasonOf(error: unknown): string {
	let text = error instanceof MachineStoreRefusal
		? error.message
		: "Chopin couldn't keep this machine's database login";
	return text.length > MACHINE_STORE_REASON_LIMIT
		? `${text.slice(0, MACHINE_STORE_REASON_LIMIT - 1)}…`
		: text;
}

/**
 * The database server pool machines' launches log in to, and what is left of people's own machines'
 * databases there: each is turned off once its machine is revoked, as every person's machine is, and
 * dropped after the retention. No machine is given a database of its own any more.
 */
export class MachineStores {
	readonly #options: Options;
	readonly #queues = new Map<string, Promise<unknown>>();

	constructor(options: Options) {
		this.#options = options;
	}

	/**
	 * The database server a pool machine's launches log in to: a pool machine gets no role or
	 * database of its own, only each launch's login to its repository's, which names this same host
	 * and port. The user and database the URL names (`POOL_STORE_BRIDGE`) exist nowhere and are
	 * never logged in as or to: chopin 0.0.67 takes no answer without them.
	 */
	serverOnly(): { url: string; repositoriesOnly: true } {
		return { url: this.#options.server.loginUrl(POOL_STORE_BRIDGE), repositoriesOnly: true };
	}

	async disable(machineId: string): Promise<void> {
		try {
			await this.#serial(machineId, () => this.#disable(machineId));
		} catch (error) {
			throw error instanceof MachineStoreRefusal ? error : new MachineStoreRefusal(reasonOf(error));
		}
	}

	async sweep(): Promise<void> {
		let now = this.#options.clock();
		let retention = this.#options.retentionMs;
		let dropBefore = retention === undefined ? undefined : new Date(now.getTime() - retention);
		for (let record of await this.#options.storage.machineDatabases.settling(dropBefore)) {
			try {
				if (record.state === "disabled") {
					await this.#serial(record.machineId, () => this.#drop(record.machineId));
				} else await this.disable(record.machineId);
			} catch (error) {
				console.error(
					`chopin: could not settle the database login of machine ${record.machineId} -`,
					reasonOf(error),
				);
			}
		}
		await this.#recheck().catch(error => {
			console.error("chopin: could not check machines' database logins -", reasonOf(error));
		});
	}

	async close(): Promise<void> {
		await Promise.allSettled(this.#queues.values());
		await this.#options.server.close();
	}

	#serial<T>(machineId: string, action: () => Promise<T>): Promise<T> {
		let result = (this.#queues.get(machineId) ?? Promise.resolve()).then(action);
		let settled = result.then(() => {}, () => {});
		this.#queues.set(machineId, settled);
		void settled.then(() => {
			if (this.#queues.get(machineId) === settled) this.#queues.delete(machineId);
		});
		return result;
	}

	async #put(record: StoredMachineDatabase) {
		if (!await this.#options.storage.machineDatabases.put(record)) {
			throw new MachineStoreRefusal("this machine's database login changed while Chopin kept it");
		}
	}

	async #disable(machineId: string): Promise<void> {
		let record = await this.#options.storage.machineDatabases.get(machineId);
		if (!record || record.state === "disabled" || record.state === "dropped") return;
		await this.#options.server.disable(record.role);
		let { candidate: _, failure: __, ...rest } = record;
		let now = this.#options.clock();
		await this.#put({ ...rest, state: "disabled", disabledAt: now, updatedAt: now });
	}

	/**
	 * A login is checked to reach no other database as it is turned on; a database opened to every
	 * role since (or no longer named in `MACHINE_STORE_OPEN_DATABASES`) would let a machine in until
	 * its next connect, so every sweep reads, once for all of them, which logins that are on reach one.
	 */
	async #recheck(): Promise<void> {
		let records = await this.#options.storage.machineDatabases.active();
		if (!records.length) return;
		let reached = await this.#options.server.reaching(records.map(record => record.role));
		for (let record of records) {
			if (!reached.has(record.role)) continue;
			await this.#serial(record.machineId, () => this.#cutOff(record.machineId)).catch(error => {
				console.error(
					`chopin: could not turn off the database login of machine ${record.machineId} -`,
					reasonOf(error),
				);
			});
		}
	}

	/**
	 * Turns off a login another database lets in, read again in the machine's queue so a connect that
	 * ran meanwhile, or a database closed meanwhile, is seen. The record says why before the login is
	 * turned off: a ready record whose login is off would be handed out and never provisioned again.
	 * Its next connect provisions it, which closes those databases where the administrator can and
	 * turns the login on only once none lets it in.
	 */
	async #cutOff(machineId: string): Promise<void> {
		let record = await this.#options.storage.machineDatabases.get(machineId);
		if (!record || record.state === "disabled" || record.state === "dropped") return;
		let databases = (await this.#options.server.reaching([record.role])).get(record.role);
		if (!databases?.length) return;
		let they = databases.length > 1 ? "them" : "it";
		let failure = reasonOf(
			new MachineStoreRefusal(
				`the ${databasesNamed(databases)} let this machine connect after its login was on, so `
					+ `Chopin turned the login off; revoke CONNECT on ${they} from PUBLIC, or name ${they} in `
					+ "MACHINE_STORE_OPEN_DATABASES if the service keeps "
					+ `${they} open to every role, and its next connect turns it on`,
			),
		);
		await this.#put({ ...record, state: "failed", failure, updatedAt: this.#options.clock() });
		await this.#options.server.disable(record.role);
		console.warn(`chopin: turned off the database login of machine ${machineId} - ${failure}`);
	}

	async #drop(machineId: string): Promise<void> {
		let record = await this.#options.storage.machineDatabases.get(machineId);
		if (!record || record.state !== "disabled") return;
		await this.#options.server.drop(record.role);
		let now = this.#options.clock();
		await this.#put({ ...record, state: "dropped", droppedAt: now, updatedAt: now });
	}
}
