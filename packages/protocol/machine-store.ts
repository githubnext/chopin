export const MACHINE_STORE_ADAPTER = "@bastani/atomic-storage-postgres";

export type MachineStoreLogin = { url: string; password: string };

/**
 * One launch's login to its repository's database (a Planner's, a run's or a spare Planner's), for
 * its Atomic sessions: `login` names it to ask again or end it, and `expiresAt` (epoch ms on
 * Chopin's clock) is when it stops letting a new connection in unless asked for again, `validMs`
 * after Chopin answered, which a machine whose clock differs schedules its next ask by. Asking again
 * gets the same one.
 */
export type RepositoryStoreLogin = MachineStoreLogin & {
	login: string;
	expiresAt: number;
	validMs?: number;
};

/**
 * Why a machine couldn't set up the login it was handed, posted to the route that hands it out, so
 * Chopin knows why before the machine connects. Chopin answers `{ reported: true }`.
 */
export type MachineStoreReport = { problem: string };

export type MachineStoreStatus =
	| { state: "ready" }
	| { state: "pending" }
	| { state: "failed"; reason: string };

export const MACHINE_STORE_REASON_LIMIT = 300;

/**
 * The user and database Chopin's answer to a pool machine names (`MachineStores.serverOnly`), which
 * nothing logs in as or to: a pool machine has no login of its own, and reads only the server's host
 * and port from it. chopin 0.0.67 takes no answer that names neither; remove this once no pool image
 * runs it. Chopin's own roles and databases are named `m_…` and `r_…`, and its administrator's
 * can't be this (`machineStoreConfig`).
 */
export const POOL_STORE_BRIDGE = "pool-store-bridge";

/**
 * Whether `value` names a database server as Chopin names one for a pool machine's launches
 * (`MachineStores.serverOnly`): PostgreSQL, with no password. A user or database it names is never
 * logged in as or to (`POOL_STORE_BRIDGE`).
 */
export function storeServerUrl(value: unknown): value is string {
	if (typeof value !== "string" || !URL.canParse(value)) return false;
	let url = new URL(value);
	return (url.protocol === "postgresql:" || url.protocol === "postgres:") && !url.password
		&& !url.searchParams.has("password");
}

export function passwordlessStoreUrl(value: unknown): value is string {
	if (typeof value !== "string" || !URL.canParse(value)) return false;
	let url = new URL(value);
	return (url.protocol === "postgresql:" || url.protocol === "postgres:") && !url.password
		&& !!url.username && url.pathname.length > 1 && !url.searchParams.has("password");
}

/** What a machine takes of Chopin's answer naming its database server: the server alone. */
export type MachineStoreAnswer = { url: string };

/**
 * How a connector reads Chopin's answer at `/api/connector/machine-store`: the database server its
 * launches' logins name, with no password. Undefined for any other answer. Chopin's tests read its
 * own answer with this too, so the two can't part.
 */
export function machineStoreAnswer(value: unknown): MachineStoreAnswer | undefined {
	let url = (value as { url?: unknown } | null | undefined)?.url;
	return storeServerUrl(url) ? { url } : undefined;
}

/**
 * How a connector reads Chopin's answer at `/api/connector/repository-store`: a launch's own login,
 * whose URL names it and holds no password, with the password beside it and when it stops letting
 * a new connection in. Undefined for any other answer. Chopin's tests read its own answers with this
 * too, so the two can't part.
 */
export function repositoryStoreAnswer(value: unknown): RepositoryStoreLogin | undefined {
	let { url, password, login, expiresAt, validMs } = (value ?? {}) as Record<string, unknown>;
	if (
		!passwordlessStoreUrl(url) || typeof password !== "string" || !password
		|| typeof login !== "string" || new URL(url).username !== login
		|| typeof expiresAt !== "number"
	) {
		return undefined;
	}
	return { url, password, login, expiresAt, ...typeof validMs === "number" ? { validMs } : {} };
}
