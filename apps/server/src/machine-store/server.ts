import { SQL } from "bun";

import { databaseOfLogin, quotedIdentifier as id, quotedLiteral, scramVerifier } from "./names";

import type { MachineStoreConfig } from "./config";

export class MachineStoreRefusal extends Error {
	override name = "MachineStoreRefusal";
}

export interface MachineStoreServer {
	loginUrl(role: string): string;
	provision(role: string, password: string): Promise<void>;
	setPassword(role: string, password: string): Promise<void>;
	accepts(role: string, password: string): Promise<boolean | undefined>;
	/**
	 * For each of these roles Chopin made whose login is on, the connectable databases other than its
	 * own and those named in `MACHINE_STORE_OPEN_DATABASES` it has `CONNECT` on, in one read of the
	 * catalog. A role whose login is off, or that reaches no other database, is absent.
	 */
	reaching(roles: readonly string[]): Promise<Map<string, string[]>>;
	disable(role: string): Promise<void>;
	drop(role: string): Promise<void>;
	/**
	 * Makes a repository's database ready for its launches' logins, once or again: the role it is
	 * named after, which logs in nowhere and owns its `atomic` schema, and the database, which no
	 * other role may reach.
	 */
	provisionRepository(database: string): Promise<void>;
	/**
	 * A launch's login, reaching `database` alone until `validUntil`: made with `password` when the
	 * server lacks it, else let in again with its deadline moved to `validUntil` if that is later,
	 * its password kept. Every session it opens acts as the repository's role, so what one launch's
	 * Atomic makes there the next one can use.
	 */
	ensureLogin(database: string, login: string, password: string, validUntil: Date): Promise<void>;
	/**
	 * Ends a launch's login: no new session, every open one closed, and the role gone. With `lapsed`,
	 * only once its deadline has passed on the server's clock, and never one let in again meanwhile.
	 */
	dropLogin(login: string, options?: { lapsed?: boolean }): Promise<void>;
	/**
	 * Every launch's login Chopin made that the server still has, whether its deadline has passed
	 * on the server's clock, and whether a drop for good began on it and didn't finish.
	 */
	repositoryLogins(): Promise<{ login: string; lapsed: boolean; ending: boolean }[]>;
	repositoryLoginUrl(database: string, login: string): string;
	close(): Promise<void>;
}

export const ATOMIC_SCHEMA = "atomic";
/** The administrator's schema for extensions: an extension's script runs with elevated rights. */
export const EXTENSION_SCHEMA = "extensions";
export const MANAGED_ROLE_MARK = "chopin:machine-store";
export const MANAGED_DATABASE_MARK = MANAGED_ROLE_MARK;
export const CREATING_DATABASE_MARK = `${MANAGED_ROLE_MARK}:creating-database`;
const ROLE_MARKS = [MANAGED_ROLE_MARK, CREATING_DATABASE_MARK];
/** A repository's role and database. */
export const REPOSITORY_MARK = "chopin:repository-store";
const CREATING_REPOSITORY_MARK = `${REPOSITORY_MARK}:creating-database`;
const REPOSITORY_MARKS = [REPOSITORY_MARK, CREATING_REPOSITORY_MARK];
/** A launch's login to its repository's database. */
export const REPOSITORY_LOGIN_MARK = "chopin:repository-login";
/**
 * A launch's login Chopin has begun to drop for good: no ask lets it in again, and every role so
 * marked is still one of Chopin's.
 */
const LOGIN_ENDING_MARK = `${REPOSITORY_LOGIN_MARK}:ending`;
const LOGIN_MARKS = [REPOSITORY_LOGIN_MARK, LOGIN_ENDING_MARK];
/** Names the advisory lock each change to a launch's login holds. */
const LOGIN_LOCK = `${REPOSITORY_LOGIN_MARK}:`;
/**
 * Names the advisory lock a repository's database is made under, and that each grant or revoke on
 * it takes, as PostgreSQL refuses two changes to one database's privileges at once.
 */
const DATABASE_LOCK = `${REPOSITORY_MARK}:`;
const UNREACHABLE_DATABASES = ["postgres", "template1"];
const REASON_CHARS = 280;

type Me = { name: string; superuser: boolean; database: string };
type ServerError = { errno?: unknown; code?: unknown; message?: unknown };

function serverCode(error: unknown): string | undefined {
	let errno = (error as ServerError | undefined)?.errno;
	return typeof errno === "string" && /^[0-9A-Z]{5}$/.test(errno) ? errno : undefined;
}

/** "database a", "databases a and b", or "databases a, b and 3 more". */
export function databasesNamed(names: readonly string[]): string {
	return names.length > 2
		? `databases ${names.slice(0, 2).join(", ")} and ${names.length - 2} more`
		: `database${names.length > 1 ? "s" : ""} ${names.join(" and ")}`;
}

function shortened(text: string) {
	let line = text.replace(/\s+/g, " ").trim();
	return line.length > REASON_CHARS ? `${line.slice(0, REASON_CHARS - 1)}…` : line;
}

export class PostgresMachineStoreServer implements MachineStoreServer {
	readonly #base: URL;
	readonly #password: string | undefined;
	readonly #admin: SQL;
	readonly #unreachable: readonly string[];
	readonly #open: ReadonlySet<string>;

	constructor(config: MachineStoreConfig, unreachable: readonly string[] = UNREACHABLE_DATABASES) {
		this.#base = new URL(config.url);
		this.#password = config.password;
		this.#unreachable = unreachable;
		this.#open = new Set(config.openDatabases);
		this.#admin = new SQL({
			url: this.#base.href,
			...(config.password ? { password: config.password } : {}),
			max: 2,
			idleTimeout: 30,
			connectionTimeout: 10,
		});
	}

	get #where() {
		return `${this.#base.hostname}:${this.#base.port || "5432"}`;
	}

	loginUrl(role: string): string {
		let url = new URL(`postgresql://${this.#base.host}`);
		url.username = role;
		url.pathname = `/${role}`;
		let mode = this.#base.searchParams.get("sslmode");
		if (mode) url.searchParams.set("sslmode", mode);
		return url.href;
	}

	repositoryLoginUrl(database: string, login: string): string {
		let url = new URL(this.loginUrl(login));
		url.pathname = `/${database}`;
		return url.href;
	}

	#urlOf(database: string) {
		let url = new URL(this.#base.href);
		url.pathname = `/${encodeURIComponent(database)}`;
		return url.href;
	}

	async provision(role: string, password: string): Promise<void> {
		await this.#refusing(async () => {
			let me = await this.#me();
			await this.#checkOpen(role, me);
			let [existing] = await this.#admin<{ name: string }[]>`
				SELECT rolname AS name FROM pg_roles WHERE rolname = ${role}
			`;
			if (existing) await this.#checkRole(role);
			else {
				await this.#admin.begin(async transaction => {
					await transaction.unsafe(
						`CREATE ROLE ${id(role)} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION `
							+ "NOBYPASSRLS NOINHERIT",
					);
					await transaction.unsafe(
						`COMMENT ON ROLE ${id(role)} IS ${quotedLiteral(MANAGED_ROLE_MARK)}`,
					);
				});
			}
			if (!me.superuser) {
				await this.#admin.unsafe(`GRANT ${id(role)} TO CURRENT_USER`).catch(() => {});
			}
			await this.#database(role, me);
			await this.#closeOthers(role, me);
			await this.#checkRole(role);
			await this.#admin.unsafe(
				`ALTER ROLE ${id(role)} WITH LOGIN PASSWORD ${quotedLiteral(scramVerifier(password))}`,
			);
			await this.#checkConnections(role, password, me);
		});
	}

	async setPassword(role: string, password: string): Promise<void> {
		await this.#refusing(async () => {
			let me = await this.#me();
			await this.#checkRole(role);
			await this.#checkDatabase(role, me);
			await this.#admin.unsafe(
				`ALTER ROLE ${id(role)} WITH PASSWORD ${quotedLiteral(scramVerifier(password))}`,
			);
			await this.#terminate(role);
		});
	}

	async accepts(role: string, password: string): Promise<boolean | undefined> {
		try {
			await this.#connectAs(role, password, role);
			return true;
		} catch (error) {
			let code = serverCode(error);
			let message = String((error as ServerError | undefined)?.message);
			return code === "28P01" || (code === "28000" && message.includes("not permitted to log in"))
				? false
				: undefined;
		}
	}

	reaching(roles: readonly string[]): Promise<Map<string, string[]>> {
		return this.#refusing(async () => {
			let found = new Map<string, string[]>();
			if (!roles.length) return found;
			let rows = await this.#admin<{ role: string; database: string }[]>`
				SELECT r.rolname AS role, d.datname AS database
				FROM pg_roles r JOIN pg_database d ON d.datallowconn AND d.datname <> r.rolname
				WHERE r.rolname IN ${this.#admin([...roles])} AND r.rolcanlogin
					AND coalesce(shobj_description(r.oid, 'pg_authid') IN ${this.#admin(ROLE_MARKS)}, false)
					AND has_database_privilege(r.oid, d.oid, 'CONNECT')
				ORDER BY r.rolname, d.datname
			`;
			for (let { role, database } of rows) {
				if (this.#open.has(database)) continue;
				found.set(role, [...found.get(role) ?? [], database]);
			}
			return found;
		});
	}

	async disable(role: string): Promise<void> {
		await this.#refusing(async () => {
			let me = await this.#me();
			if (await this.#managedRole(role)) {
				await this.#admin.unsafe(`ALTER ROLE ${id(role)} NOLOGIN`);
				await this.#terminate(role);
			}
			if (await this.#managedDatabase(role, me)) {
				await this.#admin.unsafe(`ALTER DATABASE ${id(role)} ALLOW_CONNECTIONS false`);
			}
		});
	}

	async drop(role: string): Promise<void> {
		await this.disable(role);
		await this.#refusing(async () => {
			let me = await this.#me();
			if (await this.#managedDatabase(role, me)) {
				await this.#admin.unsafe(`DROP DATABASE IF EXISTS ${id(role)} WITH (FORCE)`);
			}
			if (await this.#managedRole(role)) {
				await this.#admin.unsafe(`DROP ROLE IF EXISTS ${id(role)}`);
			}
		});
	}

	async provisionRepository(database: string): Promise<void> {
		await this.#refusing(async () => {
			// One Chopin process at a time makes a repository's database, under a lock held by a
			// session of its own: CREATE DATABASE can't run in a transaction.
			let lock = new SQL({
				url: this.#base.href,
				...(this.#password ? { password: this.#password } : {}),
				max: 1,
				connectionTimeout: 10,
			});
			try {
				await lock`SELECT pg_advisory_lock(hashtextextended(${`${DATABASE_LOCK}${database}`}, 0))`;
				await this.#raced(() => this.#provisionRepository(database));
			} finally {
				// Its lock goes with its session.
				await lock.close().catch(() => {});
			}
		});
	}

	async #provisionRepository(database: string): Promise<void> {
		let me = await this.#me();
		let [existing] = await this.#admin<{ marked: boolean; login: boolean; superuser: boolean }[]>`
			SELECT coalesce(shobj_description(oid, 'pg_authid') IN ${
			this.#admin(REPOSITORY_MARKS)
		}, false)
				AS marked, rolcanlogin AS login, rolsuper AS superuser
			FROM pg_roles WHERE rolname = ${database}
		`;
		if (!existing) {
			await this.#admin.begin(async transaction => {
				await transaction.unsafe(
					`CREATE ROLE ${id(database)} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE `
						+ "NOREPLICATION NOBYPASSRLS NOINHERIT",
				);
				await transaction.unsafe(
					`COMMENT ON ROLE ${id(database)} IS ${quotedLiteral(CREATING_REPOSITORY_MARK)}`,
				);
			});
		} else if (!existing.marked || existing.login || existing.superuser) {
			throw new MachineStoreRefusal(
				`the existing role ${database} wasn't made by Chopin for a repository, so Chopin won't use it`,
			);
		}
		if (!me.superuser) {
			await this.#admin.unsafe(`GRANT ${id(database)} TO CURRENT_USER`).catch(() => {});
		}
		let found = await this.#repositoryDatabase(database);
		if (!found) {
			await this.#admin.unsafe(
				`COMMENT ON ROLE ${id(database)} IS ${quotedLiteral(CREATING_REPOSITORY_MARK)}`,
			);
			await this.#admin.unsafe(`CREATE DATABASE ${id(database)} ALLOW_CONNECTIONS false`);
			found = { owner: me.name, marked: false, creating: true };
		}
		if (found.owner !== me.name) {
			throw new MachineStoreRefusal(
				`the database ${database} belongs to ${found.owner}, not to ${me.name}, so Chopin won't use it`,
			);
		}
		if (!found.marked && !found.creating) {
			throw new MachineStoreRefusal(
				`the existing database ${database} wasn't made by Chopin, so Chopin won't use it`,
			);
		}
		if (!found.marked) {
			await this.#admin.unsafe(
				`COMMENT ON DATABASE ${id(database)} IS ${quotedLiteral(REPOSITORY_MARK)}`,
			);
		}
		await this.#admin.unsafe(
			`COMMENT ON ROLE ${id(database)} IS ${quotedLiteral(REPOSITORY_MARK)}`,
		);
		await this.#admin.unsafe(`REVOKE ALL ON DATABASE ${id(database)} FROM PUBLIC`);
		let grantees = await this.#admin<{ grantee: string }[]>`
			SELECT DISTINCT pg_get_userbyid(a.grantee) AS grantee
			FROM pg_database d, aclexplode(d.datacl) a
			WHERE d.datname = ${database} AND a.grantee <> 0 AND a.grantee <> d.datdba
		`;
		for (let { grantee } of grantees) {
			if (databaseOfLogin(grantee) !== database) {
				await this.#admin.unsafe(`REVOKE ALL ON DATABASE ${id(database)} FROM ${id(grantee)}`);
			}
		}
		await this.#admin.unsafe(`ALTER DATABASE ${id(database)} ALLOW_CONNECTIONS true`);
		let inside = new SQL({
			url: this.#urlOf(database),
			...(this.#password ? { password: this.#password } : {}),
			max: 1,
			connectionTimeout: 10,
		});
		try {
			await inside.unsafe("REVOKE ALL ON SCHEMA public FROM PUBLIC");
			await inside.unsafe(
				`CREATE SCHEMA IF NOT EXISTS ${id(ATOMIC_SCHEMA)} AUTHORIZATION ${id(database)}`,
			);
			let [schema] = await inside<{ owner: string }[]>`
				SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = ${ATOMIC_SCHEMA}
			`;
			if (schema?.owner !== database) {
				throw new MachineStoreRefusal(
					`the schema ${ATOMIC_SCHEMA} in ${database} belongs to ${schema?.owner ?? "nobody"}`,
				);
			}
			await this.#searchExtension(inside, database);
		} finally {
			await inside.close();
		}
	}

	async ensureLogin(
		database: string,
		login: string,
		password: string,
		validUntil: Date,
	): Promise<void> {
		if (databaseOfLogin(login) !== database) {
			throw new MachineStoreRefusal(`${login} is no login of the database ${database}`);
		}
		await this.#refusing(() =>
			this.#raced(() => this.#ensureLogin(database, login, password, validUntil))
		);
	}

	async #ensureLogin(
		database: string,
		login: string,
		password: string,
		validUntil: Date,
	): Promise<void> {
		// Under the login's lock, as a drop is: a drop half done when this comes is undone, its role
		// let in again, and the drop's last step leaves a role it finds let in alone.
		let made = await this.#admin.begin(async transaction => {
			let kept = await this.#lockedLogin(transaction, login);
			if (kept) {
				if (!kept.marked) {
					throw new MachineStoreRefusal(
						`the existing role ${login} wasn't made by Chopin for a launch, so Chopin won't use it`,
					);
				}
				if (kept.ending) throw new MachineStoreRefusal("this launch's database login is ending");
				let until = kept.until && kept.until > validUntil ? kept.until : validUntil;
				// Its password too, which the launch could have changed acting as itself.
				await transaction.unsafe(
					`ALTER ROLE ${id(login)} LOGIN PASSWORD ${quotedLiteral(scramVerifier(password))} `
						+ `VALID UNTIL ${quotedLiteral(until.toISOString())}`,
				);
				return false;
			}
			await transaction.unsafe(
				`CREATE ROLE ${id(login)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION `
					+ `NOBYPASSRLS NOINHERIT PASSWORD ${quotedLiteral(scramVerifier(password))} `
					+ `VALID UNTIL ${quotedLiteral(validUntil.toISOString())}`,
			);
			await transaction.unsafe(
				`COMMENT ON ROLE ${id(login)} IS ${quotedLiteral(REPOSITORY_LOGIN_MARK)}`,
			);
			await transaction.unsafe(`GRANT ${id(database)} TO ${id(login)}`);
			await transaction.unsafe(`ALTER ROLE ${id(login)} SET role = ${quotedLiteral(database)}`);
			await this.#lockDatabase(transaction, database);
			await transaction.unsafe(`GRANT CONNECT ON DATABASE ${id(database)} TO ${id(login)}`);
			return true;
		});
		if (!made) return;
		try {
			let [who] = await this.#connectAs(login, password, database);
			if (who?.name !== database) {
				throw new MachineStoreRefusal(`a login as ${login} acted as ${who?.name}, not ${database}`);
			}
			let elsewhere = await this.#reachableBeside(login, database);
			for (let name of elsewhere) {
				await this.#admin.unsafe(`REVOKE CONNECT ON DATABASE ${id(name)} FROM PUBLIC`);
			}
			elsewhere = await this.#reachableBeside(login, database);
			if (elsewhere.length) {
				throw new MachineStoreRefusal(
					`a launch's login could reach the ${databasesNamed(elsewhere)}; revoke CONNECT on `
						+ `${elsewhere.length > 1 ? "them" : "it"} from PUBLIC as its owner`,
				);
			}
		} catch (error) {
			await this.dropLogin(login).catch(() => {});
			if (error instanceof MachineStoreRefusal) throw error;
			throw new MachineStoreRefusal(
				`a launch couldn't connect to its repository's database: ${this.#reason(error)}`,
			);
		}
	}

	async dropLogin(login: string, options: { lapsed?: boolean } = {}): Promise<void> {
		await this.#refusing(async () => {
			let lapsed = options.lapsed === true;
			// Shut first, so no session starts while the open ones are closed. A drop for good marks it
			// ending, so no ask lets it in again; one for its deadline alone leaves it to an ask.
			let shut = await this.#admin.begin(async transaction => {
				let kept = await this.#lockedLogin(transaction, login);
				if (!kept?.marked) return false;
				if (lapsed && (!kept.lapsed || kept.ending)) return false;
				await transaction.unsafe(`ALTER ROLE ${id(login)} NOLOGIN`);
				if (!lapsed) {
					await transaction.unsafe(
						`COMMENT ON ROLE ${id(login)} IS ${quotedLiteral(LOGIN_ENDING_MARK)}`,
					);
				}
				return true;
			});
			if (!shut) return;
			let database = databaseOfLogin(login);
			let revoke = database && await this.#repositoryDatabase(database);
			for (let attempt = 0;; attempt++) {
				await this.#terminate(login);
				// What it owns, or was granted, anywhere: a launch acting as itself, or another launch of a
				// repository it shares nothing with, can leave either, and either keeps a role.
				await this.#dropOwned(login);
				try {
					await this.#admin.begin(async transaction => {
						let kept = await this.#lockedLogin(transaction, login);
						// Let in again meanwhile by a launch asking for it: it stays.
						if (!kept?.marked || lapsed && kept.login && !kept.ending) return;
						if (revoke) {
							await this.#lockDatabase(transaction, database!);
							await transaction.unsafe(`REVOKE ALL ON DATABASE ${id(database!)} FROM ${id(login)}`);
						}
						await transaction.unsafe(`DROP ROLE ${id(login)}`);
					});
					return;
				} catch (error) {
					// Something it owns came between: once more.
					if (serverCode(error) !== "2BP01" || attempt >= 2) throw error;
				}
			}
		});
	}

	/**
	 * Drops what a launch's login owns, and every privilege granted to it, in each database that
	 * keeps either: only repositories' databases Chopin made, else it refuses.
	 */
	async #dropOwned(login: string) {
		let places = await this.#admin<{ name: string; marked: boolean }[]>`
			SELECT DISTINCT d.datname AS name,
				coalesce(shobj_description(d.oid, 'pg_database') = ${REPOSITORY_MARK}, false) AS marked
			FROM pg_shdepend s JOIN pg_database d ON d.oid = s.dbid
			WHERE s.refclassid = 'pg_authid'::regclass
				AND s.refobjid = (SELECT oid FROM pg_roles WHERE rolname = ${login})
		`;
		if (!places.length) return;
		let me = await this.#me();
		if (!me.superuser) {
			await this.#admin.unsafe(`GRANT ${id(login)} TO CURRENT_USER`).catch(() => {});
		}
		for (let place of places) {
			if (!place.marked) {
				throw new MachineStoreRefusal(
					`the login ${login} owns or was granted something in the database ${place.name}, which `
						+ "Chopin didn't make, so Chopin won't drop it",
				);
			}
			let inside = new SQL({
				url: this.#urlOf(place.name),
				...(this.#password ? { password: this.#password } : {}),
				max: 1,
				connectionTimeout: 10,
			});
			try {
				await inside.unsafe(`DROP OWNED BY ${id(login)}`);
			} finally {
				await inside.close().catch(() => {});
			}
		}
	}

	/**
	 * Takes the lock of a repository's database to the end of `transaction`, after the login's own,
	 * whose privileges on it change in that transaction.
	 */
	async #lockDatabase(transaction: SQL, database: string) {
		await transaction`SELECT pg_advisory_xact_lock(hashtextextended(${`${DATABASE_LOCK}${database}`}, 0))`;
	}

	/**
	 * A launch's login as the server has it, read under a lock of its own held to the end of
	 * `transaction`, which every change to the login takes, whichever Chopin process makes it.
	 */
	async #lockedLogin(transaction: SQL, login: string) {
		await transaction`SELECT pg_advisory_xact_lock(hashtextextended(${`${LOGIN_LOCK}${login}`}, 0))`;
		let [kept] = await transaction<
			{ marked: boolean; ending: boolean; login: boolean; until: Date | null; lapsed: boolean }[]
		>`
			SELECT coalesce(shobj_description(oid, 'pg_authid') IN ${transaction(LOGIN_MARKS)}, false)
					AS marked,
				coalesce(shobj_description(oid, 'pg_authid') = ${LOGIN_ENDING_MARK}, false) AS ending,
				rolcanlogin AS login, rolvaliduntil AS until,
				coalesce(rolvaliduntil <= now(), false) AS lapsed
			FROM pg_roles WHERE rolname = ${login}
		`;
		return kept && { ...kept, until: kept.until && new Date(kept.until) };
	}

	repositoryLogins(): Promise<{ login: string; lapsed: boolean; ending: boolean }[]> {
		return this.#refusing(async () =>
			await this.#admin<{ login: string; lapsed: boolean; ending: boolean }[]>`
				SELECT rolname AS login, coalesce(rolvaliduntil <= now(), false) AS lapsed,
					coalesce(shobj_description(oid, 'pg_authid') = ${LOGIN_ENDING_MARK}, false) AS ending
				FROM pg_roles
				WHERE coalesce(shobj_description(oid, 'pg_authid') IN ${this.#admin(LOGIN_MARKS)}, false)
				ORDER BY rolname
			`
		);
	}

	/** The databases but its own a launch's login could connect to, as `#reachable` reads them. */
	async #reachableBeside(login: string, database: string) {
		return (await this.#reachable(login)).filter(name => name !== database);
	}

	async #repositoryDatabase(database: string) {
		let [found] = await this.#admin<{ owner: string; marked: boolean; creating: boolean }[]>`
			SELECT pg_get_userbyid(d.datdba) AS owner,
				coalesce(shobj_description(d.oid, 'pg_database') = ${REPOSITORY_MARK}, false) AS marked,
				coalesce((
					SELECT shobj_description(r.oid, 'pg_authid') = ${CREATING_REPOSITORY_MARK}
					FROM pg_roles r WHERE r.rolname = d.datname
				), false) AS creating
			FROM pg_database d WHERE d.datname = ${database}
		`;
		return found;
	}

	/**
	 * The extension Atomic's session search indexes with, which its own role can't add, in a schema
	 * the administrator alone can write, as its script runs with elevated rights.
	 */
	async #searchExtension(inside: SQL, role: string) {
		await inside.unsafe(`CREATE SCHEMA IF NOT EXISTS ${id(EXTENSION_SCHEMA)}`);
		let [extensions] = await inside<{ ours: boolean }[]>`
			SELECT nspowner = (SELECT oid FROM pg_roles WHERE rolname = current_user) AND NOT EXISTS (
				SELECT 1 FROM aclexplode(nspacl) a WHERE a.privilege_type = 'CREATE' AND a.grantee <> nspowner
			) AS ours
			FROM pg_namespace WHERE nspname = ${EXTENSION_SCHEMA}
		`;
		if (!extensions?.ours) return;
		await inside.unsafe(`GRANT USAGE ON SCHEMA ${id(EXTENSION_SCHEMA)} TO ${id(role)}`);
		await inside.unsafe(`CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA ${id(EXTENSION_SCHEMA)}`)
			.catch(
				error => {
					console.warn(
						`chopin: Atomic's session search in ${role} runs without its index, as pg_trgm can't be `
							+ "added -",
						this.#reason(error),
					);
				},
			);
	}

	async close(): Promise<void> {
		await this.#admin.close();
	}

	async #me(): Promise<Me> {
		let [me] = await this.#admin<Me[]>`
			SELECT current_user AS name, rolsuper AS superuser, current_database() AS database
			FROM pg_roles WHERE rolname = current_user
		`;
		if (!me) throw new MachineStoreRefusal("the administrator role can't read its own attributes");
		return me;
	}

	async #managedRole(role: string) {
		let rows = await this.#admin`
			SELECT 1 FROM pg_roles
			WHERE rolname = ${role} AND shobj_description(oid, 'pg_authid') IN ${this.#admin(ROLE_MARKS)}
		`;
		return rows.length > 0;
	}

	async #databaseOf(role: string) {
		let [found] = await this.#admin<
			{ owner: string; open: boolean; marked: boolean; creating: boolean }[]
		>`
			SELECT pg_get_userbyid(d.datdba) AS owner, d.datallowconn AS open,
				coalesce(shobj_description(d.oid, 'pg_database') = ${MANAGED_DATABASE_MARK}, false) AS marked,
				coalesce((
					SELECT shobj_description(r.oid, 'pg_authid') = ${CREATING_DATABASE_MARK}
					FROM pg_roles r WHERE r.rolname = d.datname
				), false) AS creating
			FROM pg_database d WHERE d.datname = ${role}
		`;
		return found;
	}

	async #managedDatabase(database: string, me: Me) {
		let found = await this.#databaseOf(database);
		return !!found && found.owner === me.name && (found.marked || found.creating);
	}

	async #database(role: string, me: Me) {
		let found = await this.#databaseOf(role);
		if (!found) {
			await this.#admin.unsafe(
				`COMMENT ON ROLE ${id(role)} IS ${quotedLiteral(CREATING_DATABASE_MARK)}`,
			);
			await this.#admin.unsafe(`CREATE DATABASE ${id(role)} ALLOW_CONNECTIONS false`);
			found = { owner: me.name, open: false, marked: false, creating: true };
		}
		if (found.owner !== me.name) {
			throw new MachineStoreRefusal(
				`the database ${role} belongs to ${found.owner}, not to ${me.name}, so Chopin won't use it`,
			);
		}
		if (!found.marked && !found.creating) {
			throw new MachineStoreRefusal(
				`the existing database ${role} wasn't made by Chopin, so Chopin won't use it`,
			);
		}
		if (found.open) await this.#admin.unsafe(`ALTER DATABASE ${id(role)} ALLOW_CONNECTIONS false`);
		if (!found.marked) {
			await this.#admin.unsafe(
				`COMMENT ON DATABASE ${id(role)} IS ${quotedLiteral(MANAGED_DATABASE_MARK)}`,
			);
		}
		if (found.creating) {
			await this.#admin.unsafe(
				`COMMENT ON ROLE ${id(role)} IS ${quotedLiteral(MANAGED_ROLE_MARK)}`,
			);
		}
		await this.#admin.unsafe(`REVOKE ALL ON DATABASE ${id(role)} FROM PUBLIC`);
		let grantees = await this.#admin<{ grantee: string }[]>`
			SELECT DISTINCT pg_get_userbyid(a.grantee) AS grantee
			FROM pg_database d, aclexplode(d.datacl) a
			WHERE d.datname = ${role} AND a.grantee <> 0 AND a.grantee <> d.datdba
		`;
		for (let { grantee } of grantees) {
			if (grantee !== role) {
				await this.#admin.unsafe(`REVOKE ALL ON DATABASE ${id(role)} FROM ${id(grantee)}`);
			}
		}
		await this.#admin.unsafe(`REVOKE ALL ON DATABASE ${id(role)} FROM ${id(role)}`);
		await this.#admin.unsafe(`GRANT CONNECT ON DATABASE ${id(role)} TO ${id(role)}`);
		await this.#checkDatabase(role, me);
		await this.#admin.unsafe(`ALTER DATABASE ${id(role)} ALLOW_CONNECTIONS true`);
		let inside = new SQL({
			url: this.#urlOf(role),
			...(this.#password ? { password: this.#password } : {}),
			max: 1,
			connectionTimeout: 10,
		});
		try {
			await inside.unsafe("REVOKE ALL ON SCHEMA public FROM PUBLIC");
			await inside.unsafe(
				`CREATE SCHEMA IF NOT EXISTS ${id(ATOMIC_SCHEMA)} AUTHORIZATION ${id(role)}`,
			);
			let [schema] = await inside<{ owner: string }[]>`
				SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = ${ATOMIC_SCHEMA}
			`;
			if (schema?.owner !== role) {
				throw new MachineStoreRefusal(
					`the schema ${ATOMIC_SCHEMA} in ${role} belongs to ${schema?.owner ?? "nobody"}`,
				);
			}
			await this.#searchExtension(inside, role);
		} finally {
			await inside.close();
		}
	}

	async #checkDatabase(role: string, me: Me) {
		let [found] = await this.#admin<
			{ owner: string; marked: boolean; others: number; widened: number }[]
		>`
			SELECT pg_get_userbyid(d.datdba) AS owner,
				coalesce(shobj_description(d.oid, 'pg_database') = ${MANAGED_DATABASE_MARK}, false) AS marked,
				(SELECT count(*)::int FROM aclexplode(d.datacl) a
					WHERE a.grantee <> d.datdba AND a.grantee <> (SELECT oid FROM pg_roles WHERE rolname = ${role})
				) AS others,
				(SELECT count(*)::int FROM aclexplode(d.datacl) a
					WHERE a.grantee = (SELECT oid FROM pg_roles WHERE rolname = ${role})
						AND (a.privilege_type <> 'CONNECT' OR a.is_grantable)
				) AS widened
			FROM pg_database d WHERE d.datname = ${role}
		`;
		if (!found) throw new MachineStoreRefusal(`the database ${role} doesn't exist`);
		if (found.owner !== me.name) {
			throw new MachineStoreRefusal(
				`the database ${role} belongs to ${found.owner}, not to ${me.name}, so Chopin won't use it`,
			);
		}
		if (!found.marked) {
			throw new MachineStoreRefusal(
				`the existing database ${role} wasn't made by Chopin, so Chopin won't use it`,
			);
		}
		if (found.others > 0) {
			throw new MachineStoreRefusal(`other roles have privileges on the database ${role}`);
		}
		if (found.widened > 0) {
			throw new MachineStoreRefusal(
				`the role ${role} has more than CONNECT on its database, or may grant it to others`,
			);
		}
	}

	/**
	 * Revoke `CONNECT` from `PUBLIC` on every other database the role could connect to, and refuse
	 * the login while any still lets it: a `REVOKE` by an administrator that may not grant `CONNECT`
	 * there (it doesn't own the database) only warns and leaves it.
	 */
	async #closeOthers(role: string, me: Me) {
		for (let name of await this.#reachable(role)) {
			await this.#admin.unsafe(`REVOKE CONNECT ON DATABASE ${id(name)} FROM PUBLIC`);
		}
		let open = await this.#reachable(role);
		if (open.length) {
			let they = open.length > 1 ? "them" : "it";
			throw new MachineStoreRefusal(
				`${me.name} can't revoke CONNECT from PUBLIC on the ${
					databasesNamed(open)
				}, so a machine could connect `
					+ `there; ${open.length > 1 ? "their owners" : "its owner"} must revoke it, or name `
					+ `${they} in MACHINE_STORE_OPEN_DATABASES if the service keeps ${they} open to every role`,
			);
		}
	}

	/** Refuse an open database that is a machine's or the administrator's own. */
	async #checkOpen(role: string, me: Me) {
		if (!this.#open.size) return;
		let wrong = await this.#admin<{ name: string }[]>`
			SELECT datname AS name FROM pg_database
			WHERE datname IN ${this.#admin([...this.#open])} AND (
				datname IN ${this.#admin([role, me.database])}
				OR coalesce(shobj_description(oid, 'pg_database') IN ${this.#admin(ROLE_MARKS)}, false)
			)
			ORDER BY datname
		`;
		if (wrong.length) {
			throw new MachineStoreRefusal(
				`MACHINE_STORE_OPEN_DATABASES names ${wrong.map(row => row.name).join(" and ")}, `
					+ "a machine's or the administrator's own database, which machines must not share",
			);
		}
	}

	/**
	 * The connectable databases, other than its own and those the service keeps open to every role,
	 * the role has `CONNECT` on.
	 */
	async #reachable(role: string) {
		let rows = await this.#admin<{ name: string }[]>`
			SELECT datname AS name FROM pg_database
			WHERE datallowconn AND datname <> ${role} AND has_database_privilege(
				(SELECT oid FROM pg_roles WHERE rolname = ${role}), oid, 'CONNECT'
			)
			ORDER BY datname
		`;
		return rows.map(row => row.name).filter(name => !this.#open.has(name));
	}

	async #checkRole(role: string) {
		let [found] = await this.#admin<
			{
				superuser: boolean;
				createRole: boolean;
				createDatabase: boolean;
				replication: boolean;
				bypassRls: boolean;
				marked: boolean;
				memberships: number;
				members: number;
				owned: number;
				granted: number;
			}[]
		>`
			SELECT r.rolsuper AS superuser, r.rolcreaterole AS "createRole", r.rolcreatedb AS "createDatabase",
				r.rolreplication AS replication, r.rolbypassrls AS "bypassRls",
				coalesce(shobj_description(r.oid, 'pg_authid') IN ${
			this.#admin(ROLE_MARKS)
		}, false) AS marked,
				(SELECT count(*)::int FROM pg_auth_members m WHERE m.member = r.oid) AS memberships,
				(SELECT count(*)::int FROM pg_auth_members m
					WHERE m.roleid = r.oid AND m.member <> (SELECT oid FROM pg_roles WHERE rolname = current_user)
				) AS members,
				(SELECT count(*)::int FROM pg_database d WHERE d.datdba = r.oid) AS owned,
				(SELECT count(*)::int FROM pg_database d, aclexplode(d.datacl) a
					WHERE a.grantee = r.oid AND d.datname <> r.rolname) AS granted
			FROM pg_roles r WHERE r.rolname = ${role}
		`;
		if (!found) throw new MachineStoreRefusal(`the role ${role} doesn't exist`);
		let problems = [
			found.superuser && "is a superuser",
			found.createRole && "can create roles",
			found.createDatabase && "can create databases",
			found.replication && "can replicate",
			found.bypassRls && "bypasses row security",
			!found.marked && "wasn't made by Chopin",
			found.memberships > 0 && "is a member of another role",
			found.members > 0 && "has other roles as members",
			found.owned > 0 && "owns a database",
			found.granted > 0 && "has privileges on another database",
		].filter(Boolean);
		if (problems.length) {
			throw new MachineStoreRefusal(
				`the existing role ${role} ${problems.join(", ")}, so Chopin won't use it`,
			);
		}
	}

	async #checkConnections(role: string, password: string, me: Me) {
		try {
			let [who] = await this.#connectAs(role, password, role);
			if (who?.name !== role) {
				throw new MachineStoreRefusal(`a login as ${role} became ${who?.name}`);
			}
		} catch (error) {
			await this.#admin.unsafe(`ALTER ROLE ${id(role)} NOLOGIN`).catch(() => {});
			if (error instanceof MachineStoreRefusal) throw error;
			throw new MachineStoreRefusal(
				`the machine couldn't connect to its own database: ${this.#reason(error)}`,
			);
		}
		// Every connectable database but the machines' and the repositories' own, which the
		// administrator owns and closed itself: probing those would cost a connection each.
		let others = await this.#admin<{ name: string }[]>`
			SELECT datname AS name FROM pg_database
			WHERE datallowconn AND datname <> ${role} AND NOT (
				datdba = (SELECT oid FROM pg_roles WHERE rolname = current_user)
				AND coalesce(
					shobj_description(oid, 'pg_database') IN ${
			this.#admin([MANAGED_DATABASE_MARK, REPOSITORY_MARK])
		},
					false
				)
			)
			ORDER BY datname
		`;
		let probed = new Set([...this.#unreachable, me.database, ...others.map(other => other.name)]);
		for (let name of this.#open) probed.delete(name);
		for (let database of probed) {
			let reached = await this.#connectAs(role, password, database).then(() => true, () => false);
			if (reached) {
				await this.#admin.unsafe(`ALTER ROLE ${id(role)} NOLOGIN`).catch(() => {});
				throw new MachineStoreRefusal(
					`a machine could still connect to the database ${database}; revoke CONNECT on it `
						+ "from PUBLIC as its owner",
				);
			}
		}
	}

	async #connectAs(role: string, password: string, database: string) {
		let sql = new SQL({
			url: this.#urlOf(database),
			username: role,
			password,
			max: 1,
			connectionTimeout: 10,
		});
		try {
			return await sql<{ name: string }[]>`SELECT current_user AS name`;
		} finally {
			await sql.close().catch(() => {});
		}
	}

	async #terminate(role: string) {
		await this.#admin`
			SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = ${role}
		`.catch(() => {});
	}

	/**
	 * Runs `action` again once when another Chopin process made the same role, database or schema
	 * meanwhile, as two can around a restart: the second run finds it made and checks it.
	 */
	async #raced<T>(action: () => Promise<T>): Promise<T> {
		try {
			return await action();
		} catch (error) {
			if (!["42710", "42P04", "23505"].includes(serverCode(error) ?? "")) throw error;
			return await action();
		}
	}

	async #refusing<T>(action: () => Promise<T>): Promise<T> {
		try {
			return await action();
		} catch (error) {
			if (error instanceof MachineStoreRefusal) throw error;
			throw new MachineStoreRefusal(this.#reason(error));
		}
	}

	#reason(error: unknown): string {
		let code = serverCode(error);
		let message = (error as ServerError | undefined)?.message;
		if (code) {
			return shortened(
				`the database server at ${this.#where} refused (${code})${
					typeof message === "string" ? `: ${message}` : ""
				}`,
			);
		}
		let kind = (error as ServerError | undefined)?.code;
		return `Chopin couldn't reach the database server at ${this.#where}${
			typeof kind === "string" && /^[A-Z_]+$/.test(kind) ? ` (${kind})` : ""
		}`;
	}
}
