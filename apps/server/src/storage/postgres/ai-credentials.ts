import type { SQL, TransactionSQL } from "bun";
import type { AiCutoffs } from "../ai-cutoffs";
import type { AiCredentialRecord, AiPlaceholder, Lease } from "../model";
import type { AiCredentialStore, AiPlaceholderStore } from "../port";

type Run = <T>(action: string, execute: () => Promise<T>) => Promise<T>;
/** Throws unless `lease` is held, in the transaction a cutoff is written in. */
type Fence = (transaction: TransactionSQL, lease: Lease) => Promise<void>;

type CredentialRow = {
	userId: string;
	provider: AiCredentialRecord["provider"];
	kind: AiCredentialRecord["kind"];
	ciphertext: Uint8Array | null;
	tokens: Uint8Array | null;
	suffix: string | null;
	updatedAt: Date | string;
	lastUsedAt: Date | string | null;
	rejectedAt: Date | string | null;
	account: string | null;
	accountMac: Uint8Array | null;
	tokensBound: boolean;
	lineage: number | string;
};

type PlaceholderRow = {
	digest: Uint8Array;
	launchId: string;
	launchDigest: Uint8Array;
	userId: string;
	provider: AiPlaceholder["provider"];
	machineId: string | null;
	machineTokenHash: Uint8Array | null;
	channelId: string | null;
	generation: number | null;
	owner: string | null;
	account: string | null;
	expiresAt: Date | string;
	createdAt: Date | string | null;
	signOutGeneration: number | string | null;
};

const CREDENTIAL_COLUMNS = `user_id AS "userId", provider, kind, ciphertext, tokens, suffix,
	updated_at AS "updatedAt", last_used_at AS "lastUsedAt", rejected_at AS "rejectedAt", account,
	account_mac AS "accountMac", tokens_bound AS "tokensBound", lineage`;
const PLACEHOLDER_COLUMNS = `digest, launch_id AS "launchId",
	launch_digest AS "launchDigest", user_id AS "userId", provider,
	machine_id AS "machineId", machine_token_hash AS "machineTokenHash", channel_id AS "channelId",
	archive_generation AS "generation",
	owner, account, expires_at AS "expiresAt", created_at AS "createdAt",
	sign_out_generation AS "signOutGeneration"`;
const PROVIDER_ORDER = `CASE provider WHEN 'github-copilot' THEN 0 WHEN 'openai' THEN 1
	WHEN 'anthropic' THEN 2 WHEN 'chatgpt' THEN 3 ELSE 4 END`;

function credential(row: CredentialRow): AiCredentialRecord {
	return {
		userId: row.userId,
		provider: row.provider,
		kind: row.kind,
		...(row.ciphertext ? { ciphertext: new Uint8Array(row.ciphertext) } : {}),
		...(row.tokens ? { tokens: new Uint8Array(row.tokens) } : {}),
		...(row.suffix ? { suffix: row.suffix } : {}),
		updatedAt: new Date(row.updatedAt),
		...(row.lastUsedAt ? { lastUsedAt: new Date(row.lastUsedAt) } : {}),
		...(row.rejectedAt ? { rejectedAt: new Date(row.rejectedAt) } : {}),
		...(row.account !== null ? { account: row.account } : {}),
		...(row.accountMac ? { accountMac: new Uint8Array(row.accountMac) } : {}),
		tokensBound: row.tokensBound,
		lineage: Number(row.lineage),
	};
}

/**
 * Still the connection `record` was read as, for its use: connected at the same time, with the same
 * sealed secret, or with the lineage it was read with, which a move that sealed it again keeps.
 */
function sameConnection(sql: SQL, record: AiCredentialRecord) {
	return record.lineage === undefined
		? sql`updated_at = ${record.updatedAt}
			AND ciphertext IS NOT DISTINCT FROM ${record.ciphertext ?? null}`
		: sql`updated_at = ${record.updatedAt}
			AND (ciphertext IS NOT DISTINCT FROM ${record.ciphertext ?? null}
				OR lineage = ${record.lineage})`;
}

/**
 * Still the very values `record` was read with, a move since aside: its lineage, which every other
 * write of the sealed secret or tokens changes. A record read without one compares its bytes.
 */
function sameValues(sql: SQL, record: AiCredentialRecord) {
	return record.lineage === undefined
		? sql`updated_at = ${record.updatedAt}
			AND ciphertext IS NOT DISTINCT FROM ${record.ciphertext ?? null}
			AND tokens IS NOT DISTINCT FROM ${record.tokens ?? null}`
		: sql`updated_at = ${record.updatedAt} AND lineage = ${record.lineage}`;
}

function placeholder(row: PlaceholderRow): AiPlaceholder {
	return {
		digest: new Uint8Array(row.digest),
		launchId: row.launchId,
		launchDigest: new Uint8Array(row.launchDigest),
		userId: row.userId,
		provider: row.provider,
		...(row.machineId ? { machineId: row.machineId } : {}),
		...(row.machineTokenHash ? { machineTokenHash: new Uint8Array(row.machineTokenHash) } : {}),
		...(row.channelId ? { channelId: row.channelId } : {}),
		...(row.generation !== null ? { generation: row.generation } : {}),
		...(row.owner !== null ? { owner: row.owner } : {}),
		...(row.account !== null ? { account: row.account } : {}),
		expiresAt: new Date(row.expiresAt),
		...(row.createdAt !== null ? { createdAt: new Date(row.createdAt) } : {}),
		...(row.signOutGeneration !== null
			? { signOutGeneration: Number(row.signOutGeneration) }
			: {}),
	};
}

export class PostgresAiCredentialStore implements AiCredentialStore {
	constructor(
		private sql: SQL,
		private run: Run,
		private fence: Fence,
		private cutoffs: AiCutoffs,
	) {}
	put(lease: Lease, record: AiCredentialRecord) {
		return this.#cut(
			record.userId,
			this.run("save an AI credential", () =>
				this.sql.begin(async transaction => {
					await this.fence(transaction, lease);
					await transaction`
				INSERT INTO ai_credentials (
					user_id, provider, kind, ciphertext, tokens, suffix, updated_at, last_used_at,
					rejected_at, account, account_mac, tokens_bound
				)
				VALUES (
					${record.userId}, ${record.provider}, ${record.kind}, ${record.ciphertext ?? null},
					${record.tokens ?? null}, ${record.suffix ?? null}, ${record.updatedAt},
					${record.lastUsedAt ?? null}, ${record.rejectedAt ?? null}, ${record.account ?? null},
					${record.accountMac ?? null}, ${record.tokensBound ?? false}
				)
				ON CONFLICT (user_id, provider) DO UPDATE SET
					kind = EXCLUDED.kind,
					ciphertext = EXCLUDED.ciphertext,
					tokens = EXCLUDED.tokens,
					suffix = EXCLUDED.suffix,
					updated_at = EXCLUDED.updated_at,
					last_used_at = EXCLUDED.last_used_at,
					rejected_at = EXCLUDED.rejected_at,
					account = EXCLUDED.account,
					account_mac = EXCLUDED.account_mac,
					tokens_bound = EXCLUDED.tokens_bound
			`;
				})),
		);
	}
	get(userId: string, provider: AiCredentialRecord["provider"]) {
		return this.run("read an AI credential", async () => {
			let [row] = await this.sql<CredentialRow[]>`
				SELECT ${this.sql.unsafe(CREDENTIAL_COLUMNS)} FROM ai_credentials
				WHERE user_id = ${userId} AND provider = ${provider}
			`;
			return row && credential(row);
		});
	}
	list(userId: string) {
		return this.run("list AI credentials", async () => {
			let rows = await this.sql<CredentialRow[]>`
				SELECT ${this.sql.unsafe(CREDENTIAL_COLUMNS)} FROM ai_credentials
				WHERE user_id = ${userId} ORDER BY ${this.sql.unsafe(PROVIDER_ORDER)}
			`;
			return rows.map(credential);
		});
	}
	delete(lease: Lease, userId: string, provider: AiCredentialRecord["provider"]) {
		return this.#cut(
			userId,
			this.run("remove an AI credential", () =>
				this.sql.begin(async transaction => {
					await this.fence(transaction, lease);
					let removed = await transaction<{ provider: string }[]>`
				DELETE FROM ai_credentials WHERE user_id = ${userId} AND provider = ${provider}
				RETURNING provider
			`;
					return removed.length > 0;
				})),
		);
	}
	used(record: AiCredentialRecord, at: Date) {
		return this.run("record an AI credential's use", async () => {
			await this.sql`
				UPDATE ai_credentials SET last_used_at = ${at}
				WHERE user_id = ${record.userId} AND provider = ${record.provider}
					AND ${sameConnection(this.sql, record)}
					AND (last_used_at IS NULL OR last_used_at < ${at})
			`;
		});
	}
	async rejected(record: AiCredentialRecord, at: Date) {
		let marked = await this.run("record that an AI credential was refused", async () => {
			let rows = await this.sql<{ provider: string }[]>`
				UPDATE ai_credentials SET rejected_at = ${at}
				WHERE user_id = ${record.userId} AND provider = ${record.provider}
					AND ${sameValues(this.sql, record)}
					AND rejected_at IS NULL
				RETURNING provider
			`;
			return rows.length > 0;
		});
		// Counted once it committed, so a launch reading the key meanwhile reads it again.
		if (marked) this.cutoffs.cut(record.userId);
		return marked;
	}
	refreshed(
		lease: Lease,
		record: AiCredentialRecord,
		tokens: Uint8Array,
		attempt?: string,
		rebind?: (current: AiCredentialRecord) => Uint8Array | undefined,
	) {
		return this.run(
			"save an AI sign-in's refreshed tokens",
			() =>
				this.sql.begin(async transaction => {
					await this.fence(transaction, lease);
					// Under the row's lock, so its binding is made again over the row as it is when stored.
					let [current] = await transaction<CredentialRow[]>`
						SELECT ${transaction.unsafe(CREDENTIAL_COLUMNS)} FROM ai_credentials
						WHERE user_id = ${record.userId} AND provider = ${record.provider}
							AND ${sameValues(transaction, record)}
						FOR UPDATE
					`;
					if (!current) return false;
					let mac = rebind?.(credential(current)) ?? null;
					let rows = await transaction<{ provider: string }[]>`
					UPDATE ai_credentials
					SET tokens = ${tokens}, account_mac = COALESCE(${mac}::bytea, account_mac)
					WHERE user_id = ${record.userId} AND provider = ${record.provider}
					RETURNING provider
				`;
					if (rows.length === 0) return false;
					if (attempt) {
						await transaction`DELETE FROM credential_custody WHERE attempt = ${attempt}::uuid`;
					}
					return true;
				}),
		);
	}
	signedIn(
		lease: Lease,
		record: AiCredentialRecord,
		replaced: AiCredentialRecord | undefined,
		attempt?: string,
		replacing?: (current: AiCredentialRecord) => boolean,
	) {
		return this.#cut(
			record.userId,
			this.run("save an AI sign-in", () =>
				this.sql.begin(async transaction => {
					await this.fence(transaction, lease);
					if (replaced) {
						// Under the row's lock: still the connection the sign-in began from, as `replacing`
						// decides of the row as it is, or by its sealed secret's bytes where none is given.
						let [current] = await transaction<CredentialRow[]>`
							SELECT ${transaction.unsafe(CREDENTIAL_COLUMNS)} FROM ai_credentials
							WHERE user_id = ${record.userId} AND provider = ${record.provider}
								AND updated_at = ${replaced.updatedAt}
							FOR UPDATE
						`;
						let row = current && credential(current);
						if (
							!row
							|| !(replacing
								? replacing(row)
								: sameBytes(row.ciphertext, replaced.ciphertext))
						) return false;
					}
					let rows = replaced
						? await transaction<{ provider: string }[]>`
						UPDATE ai_credentials SET
							kind = ${record.kind},
							ciphertext = ${record.ciphertext ?? null},
							tokens = ${record.tokens ?? null},
							suffix = ${record.suffix ?? null},
							updated_at = ${record.updatedAt},
							last_used_at = ${record.lastUsedAt ?? null},
							rejected_at = ${record.rejectedAt ?? null},
							account = ${record.account ?? null},
							account_mac = ${record.accountMac ?? null},
							tokens_bound = ${record.tokensBound ?? false}
						WHERE user_id = ${record.userId} AND provider = ${record.provider}
						RETURNING provider
					`
						: await transaction<{ provider: string }[]>`
						INSERT INTO ai_credentials (
							user_id, provider, kind, ciphertext, tokens, suffix, updated_at, last_used_at,
							rejected_at, account, account_mac, tokens_bound
						)
						VALUES (
							${record.userId}, ${record.provider}, ${record.kind}, ${record.ciphertext ?? null},
							${record.tokens ?? null}, ${record.suffix ?? null}, ${record.updatedAt},
							${record.lastUsedAt ?? null}, ${record.rejectedAt ?? null}, ${record.account ?? null},
							${record.accountMac ?? null}, ${record.tokensBound ?? false}
						)
						ON CONFLICT (user_id, provider) DO NOTHING
						RETURNING provider
					`;
					if (rows.length === 0) return false;
					if (attempt) {
						await transaction`DELETE FROM credential_custody WHERE attempt = ${attempt}::uuid`;
					}
					return true;
				})),
		);
	}
	moved(
		lease: Lease,
		read: AiCredentialRecord,
		next: {
			ciphertext?: Uint8Array;
			tokens?: Uint8Array;
			account: string;
			accountMac: Uint8Array;
			tokensBound: boolean;
		},
	) {
		return this.run(
			"move an AI credential to another form",
			() =>
				this.sql.begin(async transaction => {
					await this.fence(transaction, lease);
					// A move keeps the row's lineage, so a renewal of what it moved still stores.
					await transaction`SELECT set_config('chopin.move', 'on', true)`;
					let rows = await transaction<{ provider: string }[]>`
					UPDATE ai_credentials
					SET ciphertext = ${next.ciphertext ?? null}, tokens = ${next.tokens ?? null},
						account = ${next.account}, account_mac = ${next.accountMac},
						tokens_bound = ${next.tokensBound}
					WHERE user_id = ${read.userId} AND provider = ${read.provider}
						AND updated_at = ${read.updatedAt}
						AND ciphertext IS NOT DISTINCT FROM ${read.ciphertext ?? null}
						AND tokens IS NOT DISTINCT FROM ${read.tokens ?? null}
						AND account IS NOT DISTINCT FROM ${read.account ?? null}
						AND account_mac IS NOT DISTINCT FROM ${read.accountMac ?? null}
					RETURNING provider
				`;
					return rows.length > 0;
				}),
		);
	}
	version(userId: string) {
		return this.cutoffs.person(userId);
	}
	/** Counts `write` for its person once it settles, committed or not, before its caller hears. */
	#cut<T>(userId: string, write: Promise<T>): Promise<T> {
		return write.finally(() => this.cutoffs.cut(userId));
	}
}

export class PostgresAiPlaceholderStore implements AiPlaceholderStore {
	constructor(
		private sql: SQL,
		private run: Run,
		private fence: Fence,
		private counted: AiCutoffs,
	) {}
	put(placeholders: AiPlaceholder[]) {
		return this.run("save AI placeholders", () =>
			this.sql.begin(async transaction => {
				// Shared, so an archive waits for this to commit and then deletes what it stored, or
				// commits first and this reads the document archived.
				for (let channelId of new Set(placeholders.map(value => value.channelId))) {
					if (channelId === undefined) continue;
					let [open] = await transaction<{ generation: number; archived: boolean }[]>`
						SELECT archive_generation AS generation, archived_at IS NOT NULL AS archived
						FROM channels WHERE id = ${channelId}
						FOR SHARE
					`;
					// A missing document is refused by its reference, below.
					if (!open) continue;
					if (
						open.archived
						|| placeholders.some(value =>
							value.channelId === channelId && value.generation !== open.generation
						)
					) return false;
				}
				// Shared too, so replacing the machine's token, or revoking it, waits for this to
				// commit, or commits first and this reads it replaced.
				for (let value of placeholders) {
					if (!value.machineId || !value.machineTokenHash) continue;
					let [held] = await transaction<{ id: string }[]>`
						SELECT id FROM machines
						WHERE id = ${value.machineId} AND token_hash = ${value.machineTokenHash}
							AND revoked_at IS NULL
						FOR SHARE
					`;
					if (!held) return false;
				}
				for (let value of placeholders) {
					await transaction`
						INSERT INTO ai_placeholders (
							digest, launch_id, launch_digest, user_id, provider, machine_id, machine_token_hash,
							channel_id, archive_generation, owner, account, expires_at, created_at,
							sign_out_generation
						)
						VALUES (
							${value.digest}, ${value.launchId}, ${value.launchDigest}, ${value.userId},
							${value.provider},
							${value.machineId ?? null}, ${value.machineTokenHash ?? null},
							${value.channelId ?? null},
							${value.channelId === undefined ? null : value.generation ?? null},
							${value.owner ?? null}, ${value.account ?? null}, ${value.expiresAt},
							-- Handed out no later than the database's clock says, which signing the person out
							-- everywhere is stamped on (signedOutSince), whatever this process's clock says.
							CASE WHEN ${value.createdAt ?? null}::timestamptz IS NULL THEN NULL
								ELSE LEAST(${value.createdAt ?? null}::timestamptz, clock_timestamp()) END,
							${value.signOutGeneration ?? null}::bigint
						)
					`;
				}
				return true;
			}));
	}
	generation(channelId: string) {
		return this.run("read a document's archive generation", async () => {
			let [open] = await this.sql<{ generation: number }[]>`
				SELECT archive_generation AS generation FROM channels
				WHERE id = ${channelId} AND archived_at IS NULL
			`;
			return open?.generation;
		});
	}
	find(digest: Uint8Array, now: Date) {
		return this.run("read an AI placeholder", async () => {
			let [row] = await this.sql<PlaceholderRow[]>`
				SELECT ${this.sql.unsafe(PLACEHOLDER_COLUMNS)} FROM ai_placeholders
				WHERE digest = ${digest} AND expires_at > ${now}
			`;
			return row && placeholder(row);
		});
	}
	findLaunch(launchDigest: Uint8Array, now: Date) {
		return this.run("read an AI launch", async () => {
			let [row] = await this.sql<PlaceholderRow[]>`
				SELECT ${this.sql.unsafe(PLACEHOLDER_COLUMNS)} FROM ai_placeholders
				WHERE launch_digest = ${launchDigest} AND expires_at > ${now}
				LIMIT 1
			`;
			return row && placeholder(row);
		});
	}
	owned(now: Date) {
		return this.run("list owned AI launches", async () => {
			let rows = await this.sql<
				{ launchId: string; owner: string; channelId: string | null; machineId: string | null }[]
			>`
				SELECT DISTINCT ON (launch_id) launch_id AS "launchId", owner, channel_id AS "channelId",
					machine_id AS "machineId"
				FROM ai_placeholders
				WHERE owner IS NOT NULL AND expires_at > ${now}
				ORDER BY launch_id
			`;
			return rows.map(row => ({
				launchId: row.launchId,
				owner: row.owner,
				...(row.channelId ? { channelId: row.channelId } : {}),
				...(row.machineId ? { machineId: row.machineId } : {}),
			}));
		});
	}
	deleteLaunch(lease: Lease, launchId: string) {
		return this.run("end a launch's AI placeholders", () =>
			this.sql.begin(async transaction => {
				await this.fence(transaction, lease);
				let removed = await transaction<{ launchId: string }[]>`
				DELETE FROM ai_placeholders WHERE launch_id = ${launchId}
				RETURNING launch_id AS "launchId"
			`;
				return removed.length;
			})).finally(() => this.counted.cut());
	}
	deleteHeldLaunch(lease: Lease, launchDigest: Uint8Array, machineId: string) {
		return this.run(
			"end a held launch's AI placeholders",
			() =>
				this.sql.begin(async transaction => {
					await this.fence(transaction, lease);
					let removed = await transaction<{ launchId: string }[]>`
				DELETE FROM ai_placeholders
				WHERE launch_digest = ${launchDigest} AND machine_id = ${machineId}
				RETURNING launch_id AS "launchId"
			`;
					return removed.length;
				}),
		).finally(() => this.counted.cut());
	}
	deleteForMachine(lease: Lease, machineId: string) {
		return this.run("end a machine's AI placeholders", () =>
			this.sql.begin(async transaction => {
				await this.fence(transaction, lease);
				let removed = await transaction<{ launchId: string }[]>`
				DELETE FROM ai_placeholders WHERE machine_id = ${machineId}
				RETURNING launch_id AS "launchId"
			`;
				return removed.length;
			})).finally(() => this.counted.cut());
	}
	deleteReplaced(lease: Lease, machineId: string, tokenHash: Uint8Array) {
		return this.run(
			"end a machine's AI placeholders of a replaced token",
			() =>
				this.sql.begin(async transaction => {
					await this.fence(transaction, lease);
					let removed = await transaction<{ launchId: string }[]>`
				DELETE FROM ai_placeholders
				WHERE machine_id = ${machineId} AND machine_token_hash IS DISTINCT FROM ${tokenHash}
				RETURNING launch_id AS "launchId"
			`;
					return removed.length;
				}),
		).finally(() => this.counted.cut());
	}
	deleteExpired(now: Date) {
		return this.run("remove expired AI placeholders", async () => {
			let removed = await this.sql<{ launchId: string }[]>`
				DELETE FROM ai_placeholders WHERE expires_at <= ${now}
				RETURNING launch_id AS "launchId"
			`;
			return removed.length;
		});
	}
	cutoffs() {
		return this.counted.all();
	}
}

function sameBytes(left: Uint8Array | undefined, right: Uint8Array | undefined): boolean {
	return left && right ? Buffer.from(left).equals(right) : !left && !right;
}
