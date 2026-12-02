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
 * the Machines page says so before the machine connects. Chopin answers `{ reported: true }`.
 */
export type MachineStoreReport = { problem: string };

export type MachineStoreStatus =
	| { state: "ready" }
	| { state: "pending" }
	| { state: "failed"; reason: string };

export const MACHINE_STORE_REASON_LIMIT = 300;

export function passwordlessStoreUrl(value: unknown): value is string {
	if (typeof value !== "string" || !URL.canParse(value)) return false;
	let url = new URL(value);
	return (url.protocol === "postgresql:" || url.protocol === "postgres:") && !url.password
		&& !!url.username && url.pathname.length > 1 && !url.searchParams.has("password");
}
