import { SQL } from "bun";
import { afterAll, describe, expect, test } from "bun:test";

import { contractId as id } from "./contract-support";
import { EXIT, parseCredentialsArgs, runCredentials } from "./credentials";
import { MemoryStorage } from "./memory/adapter";
import { fenceTagged, PostgresStorage } from "./postgres/adapter";

import type { StorageAdapter } from "./port";

const NOW = new Date("2026-01-03T03:00:00.000Z");

/** A Key Vault key version of this test's own, as a form: no other test's rows are under it. */
function version(): string {
	return `kv:https://chopin-test.vault.azure.net/keys/credentials/${
		crypto.randomUUID().replaceAll("-", "")
	}`;
}

/** Bytes in the format a value sealed under Key Vault `form` has, as far as its form goes. */
function underVault(form: string): Uint8Array {
	let name = new TextEncoder().encode(form.slice(3));
	let value = new Uint8Array(3 + name.length + 64);
	value[0] = 2;
	value[1] = name.length >> 8;
	value[2] = name.length & 0xff;
	value.set(name, 3);
	return value;
}

/** Bytes in the format a value sealed with SESSION_ENCRYPTION_KEY has. */
function local(): Uint8Array {
	let value = crypto.getRandomValues(new Uint8Array(64));
	value[0] = 1;
	return value;
}

async function login(storage: StorageAdapter, ciphertext = local()): Promise<string> {
	let userId = id("user");
	await storage.users.put({ id: userId, login: userId, avatarUrl: "", now: NOW });
	let sessionId = id("session");
	await storage.sessions.create({
		id: sessionId,
		userId,
		createdAt: NOW,
		expiresAt: new Date(NOW.getTime() + 24 * 60 * 60_000),
		credentials: { secretHash: new Uint8Array(32).fill(1), ciphertext, revision: 1 },
	});
	return sessionId;
}

/** `bun run credentials <args>` on `storage`: its exit status and what it printed. */
async function credentials(storage: StorageAdapter, ...args: string[]) {
	let lines: string[] = [];
	let status = await runCredentials(
		parseCredentialsArgs(args),
		storage.credentialForms,
		line => lines.push(line),
	);
	return { status, lines, text: lines.join("\n") };
}

/** The operator's procedure, on storage `open` makes: what every adapter does alike. */
function procedure(name: string, open: () => Promise<StorageAdapter>) {
	describe(`retiring a credential form with bun run credentials, ${name}`, () => {
		test("a form nothing is sealed under is certified at once, with a warning that it isn't in use", async () => {
			let storage = await open();
			let form = version();
			try {
				let retired = await credentials(storage, "retire", form);
				expect(retired.status).toBe(EXIT.done);
				expect(retired.lines[0]).toStartWith(
					`Warning: nothing is sealed under ${form}; check it against the forms in use.`,
				);
				expect(retired.lines.at(-1)).toBe(
					`Certified: no stored credential is sealed under ${form}, and none can be. You can now disable that key version.`,
				);
				// Run again, the retirement and its fence are as they were, and the census certifies it.
				expect((await credentials(storage, "retire", form)).status).toBe(EXIT.done);
				expect((await credentials(storage, "census", form)).status).toBe(EXIT.done);
			} finally {
				await storage.credentialForms.unretire(form);
				await storage.close();
			}
		});

		test("a value still sealed under the form keeps it from being certified until it moves off it", async () => {
			let storage = await open();
			let form = version();
			try {
				let sessionId = await login(storage, underVault(form));
				let retired = await credentials(storage, "retire", form);
				expect(retired.status).toBe(EXIT.blocked);
				expect(retired.text).not.toContain("Warning");
				expect(retired.text).toContain(
					`1 value in web_sessions.credential_ciphertext (rows: web_sessions ${sessionId}) still sealed under ${form}: run the census again once they're moved.`,
				);
				// Sealed again under SESSION_ENCRYPTION_KEY, as a renewal would: nothing is left.
				expect(
					await storage.sessions.rotate(sessionId, 1, {
						secretHash: new Uint8Array(32).fill(1),
						ciphertext: local(),
						revision: 2,
					}),
				).toBe(true);
				expect((await credentials(storage, "census", form)).status).toBe(EXIT.done);
			} finally {
				await storage.credentialForms.unretire(form);
				await storage.close();
			}
		});

		test("a custody record keeps the form from being certified until its attempt settles it", async () => {
			let storage = await open();
			let form = version();
			let attempt = crypto.randomUUID();
			try {
				let sessionId = await login(storage);
				await storage.credentialForms.intend({
					attempt,
					kind: "login-renewal",
					table: "web_sessions",
					row: sessionId,
					form,
				});
				let retired = await credentials(storage, "retire", form);
				expect(retired.status).toBe(EXIT.blocked);
				expect(retired.text).toContain(
					`Custody record ${attempt}: a renewal of a sign-in, web_sessions ${sessionId}, under ${form}, since `,
				);
				expect(retired.text).toContain("It is waiting for Key Vault or still under way in ");
				expect(retired.text).toContain(": wait for it to finish, then run the census again.");
				// Not the operator's to drop while its process may yet store what it got, even on their word.
				expect((await credentials(storage, "acknowledge", attempt)).status).toBe(EXIT.blocked);
				expect((await credentials(storage, "acknowledge", attempt, "--stopped")).status).toBe(
					EXIT.blocked,
				);
				expect((await credentials(storage, "census", form)).status).toBe(EXIT.blocked);
				expect(await storage.credentialForms.settle(attempt)).toBe(true);
				expect((await credentials(storage, "census", form)).status).toBe(EXIT.done);
			} finally {
				await storage.credentialForms.unretire(form);
				await storage.close();
			}
		});

		test("a custody record whose outcome is unknown stays until an operator acknowledges it", async () => {
			let storage = await open();
			let form = version();
			let attempt = crypto.randomUUID();
			try {
				let sessionId = await login(storage);
				await storage.credentialForms.intend({
					attempt,
					kind: "login-renewal",
					table: "web_sessions",
					row: sessionId,
					form,
				});
				await storage.credentialForms.unknown(attempt);
				let census = await credentials(storage, "retire", form);
				expect(census.status).toBe(EXIT.blocked);
				expect(census.text).toContain(
					`: run \`bun run credentials acknowledge ${attempt}\`; that sign-in may need a new sign-in.`,
				);
				let acknowledged = await credentials(storage, "acknowledge", attempt);
				expect(acknowledged.status).toBe(EXIT.done);
				expect((await credentials(storage, "census", form)).status).toBe(EXIT.done);
				// Acknowledged once: nothing is left to acknowledge.
				expect((await credentials(storage, "acknowledge", attempt)).status).toBe(EXIT.notFound);
			} finally {
				await storage.credentialForms.unretire(form);
				await storage.close();
			}
		});

		test("giving a retirement up lifts its fence, and a census then certifies nothing", async () => {
			let storage = await open();
			let form = version();
			try {
				expect((await credentials(storage, "retire", form)).status).toBe(EXIT.done);
				expect((await credentials(storage, "unretire", form)).status).toBe(EXIT.done);
				let census = await credentials(storage, "census", form);
				expect(census.status).toBe(EXIT.blocked);
				expect(census.text).toContain(
					`Not fenced: run \`bun run credentials retire ${form}\`. A census before the fence certifies nothing.`,
				);
			} finally {
				await storage.close();
			}
		});
	});
}

procedure("in memory", async () => new MemoryStorage());

let url = process.env.TEST_DATABASE_URL;

/**
 * A database of this file's own: a retirement is the whole database's, and refuses an earlier
 * release's claims, so none is ever made in the database other tests share.
 */
let own: Promise<string> | undefined;
function database(): Promise<string> {
	own ??= (async () => {
		let admin = new SQL(url!);
		let name = `credentials_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
		await admin.unsafe(`CREATE DATABASE ${name}`);
		await admin.close();
		let address = new URL(url!);
		address.pathname = `/${name}`;
		return address.toString();
	})();
	return own;
}

afterAll(async () => {
	if (!own) return;
	let name = new URL(await own).pathname.slice(1);
	let admin = new SQL(url!);
	await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
	await admin.close();
});

/** PostgreSQL storage of this file's database, migrated. */
async function postgres(): Promise<PostgresStorage> {
	let storage = new PostgresStorage(await database());
	await storage.migrate();
	return storage;
}

if (url) {
	procedure("on PostgreSQL", postgres);

	describe("retiring a credential form with bun run credentials, beside an earlier release", () => {
		test("an earlier release's open claim keeps retire from fencing; acknowledge-legacy resolves it once its process is gone", async () => {
			let storage = await postgres();
			let form = version();
			let earlier = new SQL(await database(), { max: 1 });
			try {
				let sessionId = await login(storage);
				// An earlier release, whose connection isn't tagged, claims the sign-in's refresh token.
				await earlier`
					UPDATE web_sessions SET presented = ${new Uint8Array(40).fill(7)},
						presented_at = clock_timestamp()
					WHERE id = ${sessionId} AND presented IS NULL
				`;
				await earlier.close();
				let retired = await credentials(storage, "retire", form);
				expect(retired.status).toBe(EXIT.blocked);
				expect(retired.text).toContain(
					"Not fenced yet: 1 claim by earlier releases is still open:",
				);
				expect(retired.text).toContain(
					`- Claim ${
						"07".repeat(40)
					} by an earlier release (application_name "") on sign-in ${sessionId}, since `,
				);
				expect(retired.text).toContain(
					`run \`bun run credentials acknowledge-legacy ${sessionId}\`.`,
				);
				let acknowledged = await credentials(storage, "acknowledge-legacy", sessionId);
				expect(acknowledged).toMatchObject({
					status: EXIT.done,
					lines: [`Acknowledged 1 claim by earlier releases on sign-in ${sessionId}.`],
				});
				expect((await credentials(storage, "acknowledge-legacy", sessionId)).status).toBe(
					EXIT.notFound,
				);
				expect((await credentials(storage, "retire", form)).status).toBe(EXIT.done);
			} finally {
				await earlier.close().catch(() => {});
				await storage.credentialForms.unretire(form);
				await storage.close();
			}
		});

		test("a custody record whose process has no connection open and no writer lease is acknowledged only once the operator confirms it stopped", async () => {
			let storage = await postgres();
			let form = version();
			let attempt = crypto.randomUUID();
			// Another process of this release, as its connections name it.
			let writer = new SQL(await database(), {
				max: 1,
				connection: fenceTagged("chopin fence-v1 4242.0badcafe"),
			});
			try {
				let sessionId = await login(storage);
				// It records the attempt, then ends before it settles it.
				await writer`
					INSERT INTO credential_custody (attempt, kind, target_table, target_row, form)
					VALUES (${attempt}::uuid, 'login-renewal', 'web_sessions', ${sessionId}, ${form})
				`;
				let live = await credentials(storage, "acknowledge", attempt, "--stopped");
				expect(live).toMatchObject({
					status: EXIT.blocked,
					lines: [
						`Not acknowledged: ${attempt} may still be under way in process "chopin fence-v1 4242.0badcafe", which has a connection open or still holds its writer lease. Wait for it to finish, or stop that process, then run the census again.`,
					],
				});
				await writer.close();
				let census = await credentials(storage, "retire", form);
				expect(census.status).toBe(EXIT.blocked);
				expect(census.text).toContain(
					`Process "chopin fence-v1 4242.0badcafe" has no connection open and its writer lease has ended, which doesn't show it stopped: it may yet store what it got. Once you've confirmed it has stopped and can't start again, run \`bun run credentials acknowledge ${attempt} --stopped\`; that sign-in may need a new sign-in.`,
				);
				// Without the operator's word that it stopped, it stays.
				let unsure = await credentials(storage, "acknowledge", attempt);
				expect(unsure.status).toBe(EXIT.blocked);
				expect(unsure.text).toContain(
					`run \`bun run credentials acknowledge ${attempt} --stopped\``,
				);
				expect((await credentials(storage, "acknowledge", attempt, "--stopped")).status).toBe(
					EXIT.done,
				);
				expect((await credentials(storage, "census", form)).status).toBe(EXIT.done);
			} finally {
				await writer.close().catch(() => {});
				await storage.credentialForms.unretire(form);
				await storage.close();
			}
		});

		test("acknowledge-legacy all resolves nothing while an earlier release is connected, naming the connection, and everything once none is", async () => {
			let storage = await postgres();
			let form = version();
			let earlier = new SQL(await database(), { max: 1 });
			try {
				let sessionId = await login(storage);
				await earlier`
					UPDATE web_sessions SET presented = ${new Uint8Array(40).fill(8)},
						presented_at = clock_timestamp()
					WHERE id = ${sessionId} AND presented IS NULL
				`;
				let [{ pid }] = await earlier<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
				let busy = await credentials(storage, "acknowledge-legacy", "all");
				expect(busy.status).toBe(EXIT.blocked);
				expect(busy.text).toContain(
					`Stop that process, or if it's gone end the connection with \`SELECT pg_terminate_backend(${pid})\`.`,
				);
				// While it is connected, the census lists it too, and certifies nothing.
				expect((await credentials(storage, "census", form)).text).toContain(
					`Connection pid ${pid} `,
				);
				await earlier.close();
				let quiet = await credentials(storage, "acknowledge-legacy", "all");
				expect(quiet.status).toBe(EXIT.done);
				expect(quiet.lines[0]).toStartWith("Resolved ");
				expect((await credentials(storage, "retire", form)).status).toBe(EXIT.done);
			} finally {
				await earlier.close().catch(() => {});
				await storage.credentialForms.unretire(form);
				await storage.close();
			}
		});
	});
}
