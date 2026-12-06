import { createHash } from "node:crypto";

/**
 * One instance of work whose row names a pool machine, as an operator's inventory names it: a
 * Planner credential (`credential:DOCUMENT:PREFIX`), an AI launch (`launch:LAUNCH:PROVIDER:PREFIX`),
 * an investigation claimed there (`investigation:ID@TIME`), a Planner link hold
 * (`hold:DOCUMENT:GENERATION:FENCING:SESSIONS`), a build placed there (`build:DOCUMENT:BUILD`), or its
 * runner lease (`lease:DOCUMENT@TIME`); PREFIX is `digestPrefix`, TIME `inventoryTime`, SESSIONS
 * `sessionsPrefix` of the hold's sessions, so a hold whose sessions change is another instance.
 * `active`: revoking the machine ends it, as it is still under way; a finished investigation or
 * build is only listed.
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

/**
 * The first 16 hex digits of the SHA-256 of a hold's sessions as PostgreSQL writes them as text from
 * jsonb (`jsonbText`): `substr(encode(sha256(convert_to(sessions::text, 'UTF8')), 'hex'), 1, 16)`.
 */
export function sessionsPrefix(sessions: unknown): string {
	return createHash("sha256").update(jsonbText(sessions), "utf8").digest("hex").slice(0, 16);
}

/**
 * A JSON value as PostgreSQL writes a jsonb value as text: an object's keys shortest first, then by
 * their UTF-8 bytes, and `, ` and `: ` between items; a field that is undefined left out, as
 * `JSON.stringify` leaves it out of what is stored.
 */
export function jsonbText(value: unknown): string {
	if (
		value !== null && typeof value === "object"
		&& typeof (value as { toJSON?: unknown }).toJSON === "function"
	) {
		return jsonbText((value as { toJSON: () => unknown }).toJSON());
	}
	if (Array.isArray(value)) {
		return `[${value.map(item => item === undefined ? "null" : jsonbText(item)).join(", ")}]`;
	}
	if (value !== null && typeof value === "object") {
		let entries = Object.entries(value).filter(([, item]) => item !== undefined).map((
			[key, item],
		) => [Buffer.from(key, "utf8"), key, item] as const);
		entries.sort(([a], [b]) => a.length - b.length || Buffer.compare(a, b));
		return `{${
			entries.map(([, key, item]) => `${JSON.stringify(key)}: ${jsonbText(item)}`).join(", ")
		}}`;
	}
	if (typeof value === "number" && Number.isFinite(value)) return plainNumber(value);
	return JSON.stringify(value);
}

/**
 * A number as PostgreSQL's numeric writes the one `JSON.stringify` wrote: without an exponent, so
 * `1e-7` reads `0.0000001` and `1e+21` reads `1000000000000000000000`.
 */
function plainNumber(value: number): string {
	let written = JSON.stringify(value);
	let match = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(written);
	if (!match) return written;
	let [, sign, lead, rest = "", power] = match;
	let digits = lead! + rest;
	// Where the decimal point falls in `digits`.
	let point = 1 + Number(power);
	if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`;
	if (point >= digits.length) return `${sign}${digits}${"0".repeat(point - digits.length)}`;
	return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

/** The first 16 hex digits of the SHA-256 of a digest's bytes, which names it in an inventory. */
export function digestPrefix(digest: Uint8Array): string {
	return createHash("sha256").update(digest).digest("hex").slice(0, 16);
}
