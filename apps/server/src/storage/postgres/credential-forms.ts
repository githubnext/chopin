import { conflict } from "../errors";

import type { SQL, TransactionSQL } from "bun";
import type { Lease } from "../model";
import type {
	CensusCount,
	CredentialCensus,
	CredentialForm,
	CredentialFormStore,
	CustodyIntent,
	CustodyRecord,
	LegacyClaim,
	MovableColumn,
	SealedColumn,
	SealedValue,
	UntaggedConnection,
} from "../port";

/** The keys of the advisory locks migration 115's triggers take: each form's, and admission's. */
const FORM_LOCK = 2_043_237_440;
const ADMISSION_LOCK = 2_043_237_441;
/** Taken by each step an operator makes (`retire`, `fence`, `unretire`), so no two interleave. */
const STEPS_LOCK = 2_043_237_442;
/** How many row keys a census names for each column. */
const NAMED_ROWS = 20;

/** Each column that holds a sealed credential: its table, and its rows' key as SQL. */
const COLUMNS: Record<SealedColumn, { table: string; key: string; column: string }> = {
	"web_sessions.credential_ciphertext": {
		table: "web_sessions",
		key: "id",
		column: "credential_ciphertext",
	},
	"web_sessions.held_ciphertext": { table: "web_sessions", key: "id", column: "held_ciphertext" },
	"revocations_owed.ciphertext": {
		table: "revocations_owed",
		key: "session_id",
		column: "ciphertext",
	},
	"repository_logins.ciphertext": {
		table: "repository_logins",
		key: "role_name",
		column: "ciphertext",
	},
	"ai_credentials.ciphertext": {
		table: "ai_credentials",
		key: "user_id || E'\\n' || provider",
		column: "ciphertext",
	},
	"ai_credentials.tokens": {
		table: "ai_credentials",
		key: "user_id || E'\\n' || provider",
		column: "tokens",
	},
	"machines.credential_ciphertext": {
		table: "machines",
		key: "id",
		column: "credential_ciphertext",
	},
	"machine_databases.ciphertext": {
		table: "machine_databases",
		key: "machine_id",
		column: "ciphertext",
	},
	"machine_databases.candidate_ciphertext": {
		table: "machine_databases",
		key: "machine_id",
		column: "candidate_ciphertext",
	},
};

type CustodyRow = {
	attempt: string;
	kind: CustodyRecord["kind"];
	table: CustodyRecord["table"];
	row: string;
	form: string;
	createdAt: Date | string;
	unknownAt: Date | string | null;
	process: string;
	running: boolean;
};

type LegacyRow = {
	sessionId: string;
	claim: Uint8Array;
	recordedAt: Date | string;
	applicationName: string;
};

type ConnectionRow = {
	pid: number;
	applicationName: string;
	client: string | null;
	connectedAt: Date | string | null;
	lastQueryAt: Date | string | null;
};

/**
 * SQL that is true while `custody`'s process may still act: it has a connection open to this
 * database, or still holds the writer lease it held as it wrote the record, by the database's clock.
 * A process that loses its lease exits within seconds, so one whose connections dropped for a while
 * still counts as running until its lease runs out.
 */
const RUNNING = `(EXISTS (
	SELECT 1 FROM pg_stat_activity connection
	WHERE connection.datname = current_database()
		AND (connection.application_name = custody.process
			OR starts_with(connection.application_name, custody.process || ' '))
) OR EXISTS (
	SELECT 1 FROM storage_leases lease
	WHERE lease.name = custody.lease_name AND lease.fencing = custody.lease_fencing
		AND lease.expires_at > clock_timestamp()
))`;

const CUSTODY = `attempt::text AS attempt, kind, target_table AS "table", target_row AS "row", form,
	created_at AS "createdAt", unknown_at AS "unknownAt", process, ${RUNNING} AS running`;

function custody(row: CustodyRow): CustodyRecord {
	return {
		attempt: row.attempt,
		kind: row.kind,
		table: row.table,
		row: row.row,
		form: row.form,
		createdAt: new Date(row.createdAt),
		...(row.unknownAt ? { unknownAt: new Date(row.unknownAt) } : {}),
		...(row.process ? { process: row.process } : {}),
		running: row.running,
	};
}

function legacy(row: LegacyRow): LegacyClaim {
	return {
		sessionId: row.sessionId,
		claim: new Uint8Array(row.claim),
		recordedAt: new Date(row.recordedAt),
		applicationName: row.applicationName,
	};
}

function connection(row: ConnectionRow): UntaggedConnection {
	return {
		pid: Number(row.pid),
		applicationName: row.applicationName,
		...(row.client ? { client: row.client } : {}),
		...(row.connectedAt ? { connectedAt: new Date(row.connectedAt) } : {}),
		...(row.lastQueryAt ? { lastQueryAt: new Date(row.lastQueryAt) } : {}),
	};
}

/**
 * Writes `intent`'s custody record, with the writer lease its attempt holds, in the transaction or
 * pool `sql` is: refused by the database (CF001) where its form is fenced.
 */
export async function intended(sql: SQL, intent: CustodyIntent | undefined): Promise<void> {
	if (!intent) return;
	await sql`
		INSERT INTO credential_custody (
			attempt, kind, target_table, target_row, form, lease_name, lease_fencing
		)
		VALUES (
			${intent.attempt}::uuid, ${intent.kind}, ${intent.table}, ${intent.row}, ${intent.form},
			${intent.lease?.name ?? null}, ${intent.lease?.fencing ?? null}
		)
	`;
}

/** SQL that is true where `value`, a form, is one `form` covers (`coveredBy`). */
function covering(value: string): string {
	return `(${value} = $1 OR ($1 = 'kv:*' AND ${value} LIKE 'kv:%'))`;
}

export class PostgresCredentialFormStore implements CredentialFormStore {
	constructor(
		private sql: SQL,
		private run: <T>(action: string, execute: () => Promise<T>) => Promise<T>,
		private assertLease: (transaction: TransactionSQL, lease: Lease) => Promise<void>,
	) {}

	intend(intent: CustodyIntent) {
		return this.run("record what an attempt asks a provider for", () => intended(this.sql, intent));
	}

	standing(attempt: string) {
		return this.run("read whether an attempt's custody record stands", async () => {
			let rows = await this.sql`SELECT 1 FROM credential_custody WHERE attempt = ${attempt}::uuid`;
			return rows.length > 0;
		});
	}

	settle(attempt: string) {
		return this.run("settle what an attempt asked a provider for", async () => {
			let rows = await this.sql`
				DELETE FROM credential_custody WHERE attempt = ${attempt}::uuid RETURNING attempt
			`;
			return rows.length > 0;
		});
	}

	unknown(attempt: string) {
		return this.run("record that an attempt's outcome is unknown", async () => {
			// Waits on its row for a write under way that removes it: once that commits, there's none.
			let rows = await this.sql`
				UPDATE credential_custody SET unknown_at = COALESCE(unknown_at, clock_timestamp())
				WHERE attempt = ${attempt}::uuid
				RETURNING attempt
			`;
			return rows.length > 0;
		});
	}

	custody() {
		return this.run("read custody records", async () => {
			let rows = await this.sql<CustodyRow[]>`
				SELECT ${this.sql.unsafe(CUSTODY)} FROM credential_custody custody
				ORDER BY created_at, attempt
			`;
			return rows.map(custody);
		});
	}

	retire(form: CredentialForm) {
		return this.run("begin retiring a credential form", () =>
			this.sql.begin(async transaction => {
				await transaction`SELECT pg_advisory_xact_lock(${STEPS_LOCK}, 0)`;
				// Once every claim under way has committed or failed: each holds this lock shared.
				await transaction`SELECT pg_advisory_xact_lock(${ADMISSION_LOCK}, 0)`;
				await transaction`
					INSERT INTO credential_retirements (form, started_at) VALUES (${form}, clock_timestamp())
					ON CONFLICT (form) DO NOTHING
				`;
				let [row] = await transaction<{ startedAt: Date | string }[]>`
					SELECT started_at AS "startedAt" FROM credential_retirements WHERE form = ${form}
				`;
				return new Date(row!.startedAt);
			}));
	}

	fence(form: CredentialForm) {
		return this.run("fence a credential form", () =>
			this.sql.begin(async transaction => {
				// No retirement is given up while this fences its form.
				await transaction`SELECT pg_advisory_xact_lock(${STEPS_LOCK}, 0)`;
				let fenced = async () => {
					let [row] = await transaction<{ fencedAt: Date | string }[]>`
						SELECT fenced_at AS "fencedAt" FROM credential_forms WHERE form = ${form}
					`;
					return row ? { fencedAt: new Date(row.fencedAt) } : undefined;
				};
				let before = await fenced();
				if (before) return before;
				let [retiring] = await transaction`
					SELECT 1 FROM credential_retirements WHERE form = ${form}
				`;
				if (!retiring) throw conflict(`${form} is fenced only once its retirement has begun`);
				// Read after the retirement began, which refuses every later claim of an earlier release.
				let open = await transaction<LegacyRow[]>`
					SELECT session_id AS "sessionId", claim, recorded_at AS "recordedAt",
						application_name AS "applicationName"
					FROM credential_legacy_claims ORDER BY recorded_at, session_id
				`;
				if (open.length > 0) return { legacyClaims: open.map(legacy) };
				// Once every write under way of a value sealed under it has committed or failed: each holds
				// this lock shared, and `kv:*`'s too where it is a Key Vault form.
				await transaction`SELECT pg_advisory_xact_lock(${FORM_LOCK}, hashtext(${form}))`;
				await transaction`
					INSERT INTO credential_forms (form, fenced_at) VALUES (${form}, clock_timestamp())
					ON CONFLICT (form) DO NOTHING
				`;
				return (await fenced())!;
			}));
	}

	census(form: CredentialForm) {
		return this.run(
			"count what is sealed under a credential form",
			() =>
				this.sql.begin("isolation level repeatable read read only", async transaction => {
					let [retiring] = await transaction<{ at: Date | string }[]>`
					SELECT started_at AS at FROM credential_retirements WHERE form = ${form}
				`;
					let [fenced] = await transaction<{ at: Date | string }[]>`
					SELECT fenced_at AS at FROM credential_forms WHERE form = ${form}
				`;
					let sealed: CensusCount[] = [];
					let unknown: CensusCount[] = [];
					for (let [name, { table, key, column }] of Object.entries(COLUMNS)) {
						let counted = async (where: string, ...values: string[]) => {
							let [row] = await transaction.unsafe(
								`SELECT count(*)::integer AS count,
								(array_agg(${key} ORDER BY ${key}))[1:${NAMED_ROWS}] AS rows
							FROM ${table} WHERE ${column} IS NOT NULL AND ${where}`,
								values,
							) as { count: number; rows: string[] | null }[];
							return { column: name as SealedColumn, count: row!.count, rows: row!.rows ?? [] };
						};
						let under = await counted(covering(`credential_form(${column})`), form);
						if (under.count > 0) sealed.push(under);
						let none = await counted(`credential_form(${column}) = 'unknown'`);
						if (none.count > 0) unknown.push(none);
					}
					let used = new Map<CredentialForm, number>();
					for (let { table, column } of Object.values(COLUMNS)) {
						let rows = await transaction.unsafe(
							`SELECT credential_form(${column}) AS form, count(*)::integer AS count
						FROM ${table} WHERE ${column} IS NOT NULL GROUP BY 1`,
						) as { form: string; count: number }[];
						for (let row of rows) used.set(row.form, (used.get(row.form) ?? 0) + row.count);
					}
					let records = await transaction.unsafe(
						`SELECT ${CUSTODY} FROM credential_custody custody WHERE ${covering("form")}
					ORDER BY created_at, attempt`,
						[form],
					) as CustodyRow[];
					let claims = await transaction<LegacyRow[]>`
					SELECT session_id AS "sessionId", claim, recorded_at AS "recordedAt",
						application_name AS "applicationName"
					FROM credential_legacy_claims ORDER BY recorded_at, session_id
				`;
					let census: CredentialCensus = {
						form,
						...(retiring ? { retiringSince: new Date(retiring.at) } : {}),
						...(fenced ? { fencedAt: new Date(fenced.at) } : {}),
						sealed,
						unknown,
						inUse: [...used].map(([value, count]) => ({ form: value, count }))
							.toSorted((a, b) => b.count - a.count || (a.form < b.form ? -1 : 1)),
						custody: records.map(custody),
						legacyClaims: claims.map(legacy),
						untagged: await this.#untagged(transaction),
					};
					return census;
				}),
		);
	}

	acknowledge(attempt: string, stopped = false) {
		return this.run("acknowledge an attempt's unknown outcome", async () => {
			// One write decides: a record whose process may still act may yet be settled by it.
			let [row] = await this.sql.unsafe(
				`WITH gone AS (
					DELETE FROM credential_custody custody
					WHERE attempt = $1::uuid AND (unknown_at IS NOT NULL OR ($2::boolean AND NOT ${RUNNING}))
					RETURNING attempt
				)
				SELECT EXISTS (SELECT 1 FROM gone) AS acknowledged,
					EXISTS (SELECT 1 FROM credential_custody WHERE attempt = $1::uuid) AS found,
					EXISTS (
						SELECT 1 FROM credential_custody custody WHERE attempt = $1::uuid AND ${RUNNING}
					) AS running`,
				[attempt, stopped],
			) as { acknowledged: boolean; found: boolean; running: boolean }[];
			if (row!.acknowledged) return "acknowledged" as const;
			if (!row!.found) return "none" as const;
			return row!.running ? "running" as const : "unconfirmed" as const;
		});
	}

	acknowledgeLegacy(sessionId: string) {
		return this.run("resolve an earlier release's claims", async () => {
			let rows = await this.sql`
				DELETE FROM credential_legacy_claims WHERE session_id = ${sessionId} RETURNING session_id
			`;
			return rows.length;
		});
	}

	quiesced() {
		return this.run("resolve earlier releases' claims", () =>
			this.sql.begin(async transaction => {
				let untagged = await this.#untagged(transaction);
				if (untagged.length > 0) return { untagged };
				let rows = await transaction`DELETE FROM credential_legacy_claims RETURNING session_id`;
				return { resolved: rows.length };
			}));
	}

	unretire(form: CredentialForm) {
		return this.run(
			"give up retiring a credential form",
			() =>
				this.sql.begin(async transaction => {
					await transaction`SELECT pg_advisory_xact_lock(${STEPS_LOCK}, 0)`;
					await transaction`DELETE FROM credential_forms WHERE form = ${form}`;
					await transaction`DELETE FROM credential_retirements WHERE form = ${form}`;
				}),
		);
	}

	/** Every other connection to this database, as this role, that isn't this release's. */
	retiring() {
		return this.run("read which credential forms are being retired", async () => {
			let rows = await this.sql<{ form: string }[]>`
				SELECT form FROM credential_retirements ORDER BY started_at, form
			`;
			return rows.map(row => row.form);
		});
	}

	unmoved(
		column: SealedColumn,
		forms: readonly CredentialForm[],
		after: string | undefined,
		limit: number,
	) {
		let { table, key, column: name } = COLUMNS[column];
		return this.run("read stored credentials to move", async () => {
			let rows = await this.sql.unsafe(
				`SELECT ${key} AS key, ${name} AS bytes FROM ${table}
				WHERE ${name} IS NOT NULL
					AND (credential_form(${name}) = ANY($1::text[])
						OR ('kv:*' = ANY($1::text[]) AND credential_form(${name}) LIKE 'kv:%'))
					AND ($2::text IS NULL OR ${key} > $2::text)
				ORDER BY ${key}
				LIMIT $3`,
				[[...forms], after ?? null, limit],
			) as { key: string; bytes: Uint8Array }[];
			return rows.map((row): SealedValue => ({
				column,
				key: row.key,
				bytes: new Uint8Array(row.bytes),
			}));
		});
	}

	move(value: SealedValue & { column: MovableColumn }, bytes: Uint8Array, lease?: Lease) {
		let { table, key, column } = COLUMNS[value.column];
		return this.run(
			"move a stored credential to another form",
			() =>
				this.sql.begin(async transaction => {
					if (lease) await this.assertLease(transaction, lease);
					// That column alone, and only while it holds the very bytes read: the trigger of migration
					// 115 refuses it where its new form is fenced, and `presented` is left as it is.
					let rows = await transaction.unsafe(
						`UPDATE ${table} SET ${column} = $1 WHERE ${key} = $2 AND ${column} = $3 RETURNING 1`,
						[bytes, value.key, value.bytes],
					);
					return rows.length > 0;
				}),
		);
	}

	async #untagged(sql: SQL): Promise<UntaggedConnection[]> {
		let rows = await sql<ConnectionRow[]>`
			SELECT pid, application_name AS "applicationName", client_addr::text AS client,
				backend_start AS "connectedAt", query_start AS "lastQueryAt"
			FROM pg_stat_activity
			WHERE datname = current_database() AND usename = current_user AND pid <> pg_backend_pid()
				AND backend_type = 'client backend' AND application_name NOT LIKE 'chopin fence-v1 %'
			ORDER BY backend_start, pid
		`;
		return rows.map(connection);
	}
}
