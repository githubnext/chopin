import { databasesNamed, MachineStoreRefusal } from "./server";

import type { MachineStoreServer } from "./server";

export class FakeMachineStoreServer implements MachineStoreServer {
	passwords = new Map<string, string>();
	enabled = new Set<string>();
	dropped = new Set<string>();
	calls: string[] = [];
	refuse?: string;
	failAfterApplying = false;
	unreachable = false;
	provisioning?: Promise<void>;
	/** The other databases each role has CONNECT on, as the catalog would say, whatever its login. */
	reaches = new Map<string, string[]>();
	/** The roles each catalog read asked about, and a hook run after each read. */
	read: string[][] = [];
	afterRead?: () => void;
	loginUrl(role: string) {
		return `postgresql://${role}@db.example.com:5432/${role}?sslmode=verify-full`;
	}
	async provision(role: string, password: string) {
		this.calls.push(`provision ${role}`);
		await this.provisioning;
		if (this.refuse) throw new MachineStoreRefusal(this.refuse);
		let open = this.reaches.get(role) ?? [];
		if (open.length) {
			throw new MachineStoreRefusal(
				`admin can't revoke CONNECT from PUBLIC on the ${databasesNamed(open)}`,
			);
		}
		this.passwords.set(role, password);
		this.enabled.add(role);
	}
	async setPassword(role: string, password: string) {
		this.calls.push(`password ${role}`);
		if (this.refuse) throw new MachineStoreRefusal(this.refuse);
		this.passwords.set(role, password);
		if (this.failAfterApplying) throw new MachineStoreRefusal("the connection dropped");
	}
	async accepts(role: string, password: string) {
		if (this.unreachable) return undefined;
		return this.enabled.has(role) && this.passwords.get(role) === password;
	}
	async reaching(roles: readonly string[]) {
		this.read.push([...roles]);
		let found = new Map<string, string[]>();
		if (this.unreachable) {
			throw new MachineStoreRefusal("Chopin couldn't reach the database server");
		}
		for (let role of roles) {
			let open = this.reaches.get(role) ?? [];
			if (this.enabled.has(role) && open.length) found.set(role, [...open]);
		}
		this.afterRead?.();
		return found;
	}
	async disable(role: string) {
		this.calls.push(`disable ${role}`);
		if (this.refuse) throw new MachineStoreRefusal(this.refuse);
		this.enabled.delete(role);
	}
	async drop(role: string) {
		this.calls.push(`drop ${role}`);
		this.dropped.add(role);
		this.passwords.delete(role);
	}
	/** Repositories' databases made, and each launch's login: its database, password and deadline. */
	repositories = new Set<string>();
	logins = new Map<string, { database: string; password: string; validUntil: Date }>();
	#marks = new Map<
		string,
		{ state: "live" | "suspended" | "ending" | "retired"; revision: number; until: Date }
	>();
	/** The server's clock, which a lapsed drop reads. */
	clock = () => new Date();
	/** Run inside the next `ensureLogin`s, one each, before it changes anything. */
	beforeLogins: Array<() => Promise<void>> = [];
	set beforeLogin(hook: (() => Promise<void>) | undefined) {
		if (hook) this.beforeLogins.push(hook);
	}
	async provisionRepository(database: string) {
		this.calls.push(`repository ${database}`);
		if (this.refuse) throw new MachineStoreRefusal(this.refuse);
		this.repositories.add(database);
	}
	async ensureLogin(
		database: string,
		login: string,
		password: string,
		validUntil: Date,
		revision: number,
	) {
		this.calls.push(`login ${login}`);
		if (this.refuse) throw new MachineStoreRefusal(this.refuse);
		if (!this.repositories.has(database)) {
			throw new MachineStoreRefusal(`the database ${database} doesn't exist`);
		}
		await this.beforeLogins.shift()?.();
		let mark = this.#marks.get(login);
		if (this.ending.has(login) || mark?.state === "retired") {
			throw new MachineStoreRefusal("this launch's database login is ending or ended");
		}
		if (mark && mark.revision >= revision) {
			if (mark.state === "live") return;
			throw new MachineStoreRefusal("a newer change already reached this database login");
		}
		let until = mark && mark.until > validUntil ? mark.until : validUntil;
		if (validUntil <= this.clock()) {
			throw new MachineStoreRefusal("this launch's database login deadline passed");
		}
		this.logins.set(login, { database, password, validUntil: until });
		this.#marks.set(login, { state: "live", revision, until });
	}
	/**
	 * Logins whose drop the server refuses once it has shut them, as one something else still
	 * depends on: left shut and marked ending, as a drop that failed halfway leaves them.
	 */
	stuck = new Set<string>();
	/** Logins a drop for good shut and marked ending, which no ask lets in again. */
	ending = new Set<string>();
	async suspendLogin(login: string, revision: number, validUntil: Date, onlyIfLapsed = false) {
		this.calls.push(`suspend login ${login}`);
		if (this.refuse) throw new MachineStoreRefusal(this.refuse);
		let mark = this.#marks.get(login);
		if (onlyIfLapsed && (!mark || mark.until > this.clock())) return;
		if (mark && (mark.state === "retired" || mark.state === "ending" || mark.revision > revision)) {
			return;
		}
		if (!mark && validUntil <= this.clock()) return;
		this.#marks.set(login, { state: "suspended", revision, until: mark?.until ?? validUntil });
		this.logins.delete(login);
		if (this.stuck.has(login)) {
			throw new MachineStoreRefusal(
				"Chopin could not close all sessions for this repository login",
			);
		}
	}
	async dropLogin(login: string, revision: number, validUntil: Date) {
		this.calls.push(`drop login ${login}`);
		if (this.refuse) throw new MachineStoreRefusal(this.refuse);
		let mark = this.#marks.get(login);
		if (mark?.state === "retired" || (mark && mark.revision > revision)) return;
		let until = mark && mark.until > validUntil ? mark.until : validUntil;
		this.logins.delete(login);
		if (this.stuck.has(login)) {
			this.ending.add(login);
			this.#marks.set(login, { state: "ending", revision, until });
			throw new MachineStoreRefusal(`${login} can't be dropped`);
		}
		this.ending.delete(login);
		if (until > this.clock()) this.#marks.set(login, { state: "retired", revision, until });
		else this.#marks.delete(login);
	}
	async collectRetiredLogin(login: string) {
		let mark = this.#marks.get(login);
		if (mark?.state === "retired" && mark.until <= this.clock()) this.#marks.delete(login);
	}
	/** Runs once after the next list of logins is read, before it is answered. */
	afterList?: () => Promise<void>;
	async repositoryLogins() {
		let known = new Map(this.#marks);
		for (let [login, active] of this.logins) {
			if (!known.has(login)) {
				known.set(login, { state: "live", revision: 0, until: active.validUntil });
			}
		}
		let listed = [...known].sort(([a], [b]) => a < b ? -1 : 1)
			.map(([login, mark]) => ({ ...mark, login, lapsed: mark.until <= this.clock() }));
		let hook = this.afterList;
		this.afterList = undefined;
		await hook?.();
		return listed;
	}
	repositoryLoginUrl(database: string, login: string) {
		return `postgresql://${login}@db.example.com:5432/${database}?sslmode=verify-full`;
	}
	/** Whether `login`, with `password`, may connect to `database` at `now`, as the server would say. */
	admits(login: string, password: string, database: string, now: Date) {
		let kept = this.logins.get(login);
		return !!kept && kept.password === password && kept.database === database
			&& kept.validUntil > now && !this.ending.has(login);
	}
	async close() {}
}
