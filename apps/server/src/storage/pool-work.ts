import { createHash } from "node:crypto";

/**
 * One instance of work whose row names a pool machine, as an operator's inventory names it: a
 * Planner credential (`credential:DOCUMENT:PREFIX`), an AI launch (`launch:LAUNCH:PROVIDER:PREFIX`),
 * an investigation claimed there (`investigation:ID@TIME`), a Planner link hold
 * (`hold:DOCUMENT:GENERATION:FENCING`), a build placed there (`build:DOCUMENT:BUILD`), or its runner
 * lease (`lease:DOCUMENT@TIME`); PREFIX is `digestPrefix`, TIME `inventoryTime`. `active`: revoking
 * the machine ends it, as it is still under way; a finished investigation or build is only listed.
 */
export type PoolWorkRow = { id: string; active: boolean };

/**
 * What storage records of a pool machine's work: every instance (`work`) and those a revoke ends
 * (`ended`), each sorted, and the hash an operator's conditional revoke names (`workHash`): the
 * SHA-256, in hex, of `JSON.stringify(work)`.
 */
export type PoolWork = { work: string[]; ended: string[]; workHash: string };

/**
 * How a conditional revoke of a pool machine went: revoked, with the work it checked and ended;
 * refused, with the work as it is now, as it isn't what the operator expected; or none to revoke.
 */
export type PoolWorkRevoke =
	| ({ revoked: true } & PoolWork)
	| ({ revoked: false; reason: "work-changed" } & PoolWork)
	| { revoked: false; reason: "not-found" };

export function poolWorkOf(rows: readonly PoolWorkRow[]): PoolWork {
	let work = rows.map(row => row.id).toSorted();
	let ended = rows.filter(row => row.active).map(row => row.id).toSorted();
	return { work, ended, workHash: createHash("sha256").update(JSON.stringify(work)).digest("hex") };
}

/**
 * A time as an inventory names it: UTC with six fractional digits and no zone, as PostgreSQL's
 * `to_char(t AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')` writes it; `-` for none.
 */
export function inventoryTime(at: Date | undefined): string {
	return at ? at.toISOString().replace(/\.(\d{3})Z$/, ".$1000") : "-";
}

/** The first 16 hex digits of the SHA-256 of a digest's bytes, which names it in an inventory. */
export function digestPrefix(digest: Uint8Array): string {
	return createHash("sha256").update(digest).digest("hex").slice(0, 16);
}
