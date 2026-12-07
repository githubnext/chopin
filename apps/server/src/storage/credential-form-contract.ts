import { describe, expect, test } from "bun:test";

import { contractId as id, openedStorage, testLease } from "./contract-support";
import { CredentialFormFenced } from "./errors";
import { machine, owner } from "./machine-contract";
import { repositoryLoginName, repositoryStoreName } from "../machine-store/names";

import type { StorageFactory } from "./contract-support";
import type { AiCredentialRecord, SessionCredentials, StoredRepositoryLogin } from "./model";
import type { CustodyIntent, StorageAdapter } from "./port";

const NOW = new Date("2026-01-03T03:00:00.000Z");
const LATER = new Date("2026-01-03T03:10:00.000Z");

/** A Key Vault key version of this test's own, so no other test's rows are under it. */
function version(): string {
	return `https://chopin-test.vault.azure.net/keys/credentials/${
		crypto.randomUUID().replaceAll("-", "")
	}`;
}

/** Bytes in the format a value sealed under Key Vault `keyId` has, as far as its form goes. */
function underVault(keyId: string, length = 96): Uint8Array {
	let name = new TextEncoder().encode(keyId);
	let value = new Uint8Array(Math.max(length, 3 + name.length + 32));
	value[0] = 2;
	value[1] = name.length >> 8;
	value[2] = name.length & 0xff;
	value.set(name, 3);
	value.set(
		crypto.getRandomValues(new Uint8Array(value.length - 3 - name.length)),
		3 + name.length,
	);
	return value;
}

/** Bytes in the format a value sealed with SESSION_ENCRYPTION_KEY has. */
function local(length = 64): Uint8Array {
	let value = crypto.getRandomValues(new Uint8Array(length));
	value[0] = 1;
	return value;
}

function credentials(ciphertext: Uint8Array, revision = 1): SessionCredentials {
	return { secretHash: new Uint8Array(32).fill(1), ciphertext, revision };
}

async function person(storage: StorageAdapter): Promise<string> {
	let userId = id("user");
	await storage.users.put({ id: userId, login: userId, avatarUrl: "", now: NOW });
	return userId;
}

async function login(storage: StorageAdapter, userId: string, ciphertext: Uint8Array) {
	let sessionId = id("session");
	await storage.sessions.create({
		id: sessionId,
		userId,
		createdAt: NOW,
		expiresAt: new Date(NOW.getTime() + 24 * 60 * 60_000),
		credentials: credentials(ciphertext),
	});
	return sessionId;
}

function intent(row: string, form: string, kind: CustodyIntent["kind"] = "login-renewal") {
	return {
		attempt: crypto.randomUUID(),
		kind,
		table: "web_sessions" as const,
		row,
		form,
	};
}

/** Retires and fences `form`, for a test: undone by `unretire` once it ends. */
async function fenced(storage: StorageAdapter, form: string): Promise<Date> {
	await storage.credentialForms.retire(form);
	let answer = await storage.credentialForms.fence(form);
	if (!("fencedAt" in answer)) throw new Error(`${form} wasn't fenced`);
	return answer.fencedAt;
}

async function refused(write: Promise<unknown>): Promise<unknown> {
	try {
		await write;
	} catch (err) {
		return err;
	}
	return undefined;
}

async function attempts(storage: StorageAdapter): Promise<string[]> {
	return (await storage.credentialForms.custody()).map(record => record.attempt);
}

/**
 * Retiring a credential form (migration 115): writes of values sealed under a fenced form are
 * refused by storage, whatever store makes them; values already stored never are; and custody
 * records stand until their own attempt settles them. Each test fences forms of its own and gives
 * them up after, as a retirement is the database's, and the PostgreSQL run is given a database
 * of its own.
 */
export function credentialFormContract(name: string, factory: StorageFactory) {
	describe(`${name} credential forms`, () => {
		test("a value sealed under a fenced form is refused, by every store that writes one, and nothing changes", async () => {
			let storage = await openedStorage(factory);
			let form = version();
			let other = version();
			try {
				let lease = await testLease(storage);
				let userId = await person(storage);
				let kept = await login(storage, userId, underVault(other));
				await fenced(storage, `kv:${form}`);
				// A new login, a renewal, and a grant kept to revoke, each sealed under the fenced form.
				expect(await refused(login(storage, userId, underVault(form)))).toBeInstanceOf(
					CredentialFormFenced,
				);
				expect(
					await refused(storage.sessions.rotate(kept, 1, credentials(underVault(form), 2))),
				).toBeInstanceOf(CredentialFormFenced);
				expect((await storage.sessions.get(kept, LATER))?.credentials?.revision).toBe(1);
				// Sealed under another form, the same writes go through.
				expect(await storage.sessions.rotate(kept, 1, credentials(underVault(other), 2))).toBe(
					true,
				);
				expect(await storage.sessions.rotate(kept, 2, credentials(local(), 3))).toBe(true);
				let ended = await login(storage, userId, local());
				let claim = new Uint8Array(40).fill(3);
				expect(await storage.sessions.present(ended, 1, claim, undefined, NOW)).toBe(true);
				expect(await storage.sessions.delete(ended)).toBe(true);
				expect(
					await refused(
						storage.revocationsOwed.restage(ended, claim, credentials(underVault(form), 2)),
					),
				).toBeInstanceOf(CredentialFormFenced);
				expect(await storage.revocationsOwed.restage(ended, claim, credentials(local(), 2))).toBe(
					true,
				);

				let machineId = id("machine");
				await storage.machines.create(machine(await owner(storage), { id: machineId }));
				let database = repositoryStoreName("repository-1");
				let repositoryLogin: StoredRepositoryLogin = {
					role: repositoryLoginName(database),
					database,
					repositoryId: "repository-1",
					machineId,
					slot: { kind: "planner", documentId: id("document") },
					key: id("slot"),
					ciphertext: underVault(form),
					revision: 1,
					state: "live",
					expiresAt: LATER,
					createdAt: NOW,
				};
				expect(await refused(storage.repositoryLogins.claim(lease, repositoryLogin)))
					.toBeInstanceOf(CredentialFormFenced);
				expect(await storage.repositoryLogins.get(repositoryLogin.role)).toBeUndefined();
				let stored = await storage.repositoryLogins.claim(lease, {
					...repositoryLogin,
					ciphertext: local(),
				});
				// A change of its deadline or state keeps the sealed password storage keeps.
				expect(
					await storage.repositoryLogins.put(lease, {
						...stored,
						ciphertext: underVault(form),
						revision: 2,
					}, 1),
				).toBe(true);
				expect((await storage.repositoryLogins.get(stored.role))?.ciphertext).toEqual(
					stored.ciphertext,
				);

				// A machine's database login: no release seals a new one, but the column is fenced too,
				// and a write that keeps the value it read goes through.
				let machineLogin = {
					machineId,
					role: `m_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`,
					revision: 1,
					ciphertext: underVault(form),
					state: "ready" as const,
					updatedAt: NOW,
				};
				expect(await refused(storage.machineDatabases.claim(machineLogin))).toBeInstanceOf(
					CredentialFormFenced,
				);
				let keptLogin = await storage.machineDatabases.claim({
					...machineLogin,
					ciphertext: local(),
				});
				expect(
					await storage.machineDatabases.put({
						...keptLogin,
						state: "disabled",
						disabledAt: LATER,
					}),
				).toBe(true);

				let signIn: AiCredentialRecord = {
					userId,
					provider: "claude",
					kind: "subscription",
					ciphertext: local(48),
					updatedAt: NOW,
				};
				expect(
					await refused(
						storage.aiCredentials.put(lease, { ...signIn, ciphertext: underVault(form) }),
					),
				)
					.toBeInstanceOf(CredentialFormFenced);
				expect(await storage.aiCredentials.get(userId, "claude")).toBeUndefined();
				expect(await storage.aiCredentials.signedIn(lease, signIn, undefined)).toBe(true);
				expect(await refused(storage.aiCredentials.refreshed(lease, signIn, underVault(form))))
					.toBeInstanceOf(CredentialFormFenced);
				expect((await storage.aiCredentials.get(userId, "claude"))?.tokens).toBeUndefined();
				expect(
					await refused(
						storage.aiCredentials.signedIn(
							lease,
							{ ...signIn, ciphertext: underVault(form), updatedAt: LATER },
							signIn,
						),
					),
				).toBeInstanceOf(CredentialFormFenced);
				expect((await storage.aiCredentials.get(userId, "claude"))?.updatedAt).toEqual(NOW);
			} finally {
				await storage.credentialForms.unretire(`kv:${form}`);
				await storage.close();
			}
		});

		test("a value already stored under a fenced form is never refused: copied into what is owed as its login ends, and counted", async () => {
			let storage = await openedStorage(factory);
			let form = version();
			try {
				let userId = await person(storage);
				let ended = await login(storage, userId, underVault(form));
				let fencedAt = await fenced(storage, `kv:${form}`);
				expect(await storage.sessions.delete(ended)).toBe(true);
				let census = await storage.credentialForms.census(`kv:${form}`);
				expect(census.fencedAt).toEqual(fencedAt);
				expect(census.sealed).toEqual([{
					column: "revocations_owed.ciphertext",
					count: 1,
					rows: [ended],
				}]);
				expect(census.inUse).toContainEqual({ form: `kv:${form}`, count: 1 });
			} finally {
				await storage.credentialForms.unretire(`kv:${form}`);
				await storage.close();
			}
		});

		test("kv:* fences every Key Vault form, listed anywhere or not, and leaves local sealing alone", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await person(storage);
				let sessionId = await login(storage, userId, local());
				await fenced(storage, "kv:*");
				expect(
					await refused(
						storage.sessions.rotate(sessionId, 1, credentials(underVault(version()), 2)),
					),
				).toBeInstanceOf(CredentialFormFenced);
				expect(
					await refused(
						storage.credentialForms.intend({
							...intent(sessionId, `kv:${version()}`),
						}),
					),
				).toBeInstanceOf(CredentialFormFenced);
				expect(await storage.sessions.rotate(sessionId, 1, credentials(local(), 2))).toBe(true);
			} finally {
				await storage.credentialForms.unretire("kv:*");
				await storage.close();
			}
		});

		test("a form is fenced only once its retirement began, and retiring or fencing it again changes nothing", async () => {
			let storage = await openedStorage(factory);
			let form = `kv:${version()}`;
			try {
				expect(await refused(storage.credentialForms.fence(form))).toBeInstanceOf(Error);
				expect((await storage.credentialForms.census(form)).retiringSince).toBeUndefined();
				let since = await storage.credentialForms.retire(form);
				expect(await storage.credentialForms.retire(form)).toEqual(since);
				let first = await storage.credentialForms.fence(form);
				expect(await storage.credentialForms.fence(form)).toEqual(first);
				let census = await storage.credentialForms.census(form);
				expect(census.retiringSince).toEqual(since);
				expect(census.fencedAt).toEqual((first as { fencedAt: Date }).fencedAt);
				expect([census.form, census.sealed, census.custody]).toEqual([form, [], []]);
				// Given up: its values are written again.
				await storage.credentialForms.unretire(form);
				let userId = await person(storage);
				await login(storage, userId, underVault(form.slice(3)));
				expect((await storage.credentialForms.census(form)).fencedAt).toBeUndefined();
			} finally {
				await storage.credentialForms.unretire(form);
				await storage.close();
			}
		});

		test("a renewal's claim records its custody in the same write, and claims nothing where its form is fenced", async () => {
			let storage = await openedStorage(factory);
			let form = `kv:${version()}`;
			try {
				let userId = await person(storage);
				let sessionId = await login(storage, userId, local());
				let first = intent(sessionId, form);
				let claim = new Uint8Array(40).fill(4);
				expect(await storage.sessions.present(sessionId, 1, claim, undefined, NOW, first)).toBe(
					true,
				);
				expect(await attempts(storage)).toContain(first.attempt);
				let census = await storage.credentialForms.census(form);
				expect(census.custody).toEqual([
					expect.objectContaining({ ...first, createdAt: expect.any(Date) }),
				]);
				// Claimed already: no second claim, and no record of it.
				let second = intent(sessionId, form);
				expect(await storage.sessions.present(sessionId, 1, claim, undefined, NOW, second)).toBe(
					false,
				);
				expect(await attempts(storage)).not.toContain(second.attempt);
				// Stored by a write of another attempt, under its own record: the first stands.
				await storage.credentialForms.intend(second);
				expect(
					await storage.sessions.rotate(
						sessionId,
						1,
						credentials(local(), 2),
						undefined,
						undefined,
						second.attempt,
					),
				).toBe(true);
				expect(await attempts(storage)).toContain(first.attempt);

				let fencedForm = `kv:${version()}`;
				await fenced(storage, fencedForm);
				let refusedIntent = intent(sessionId, fencedForm);
				expect(
					await refused(
						storage.sessions.present(
							sessionId,
							2,
							new Uint8Array(40).fill(5),
							undefined,
							NOW,
							refusedIntent,
						),
					),
				).toBeInstanceOf(CredentialFormFenced);
				expect(await attempts(storage)).not.toContain(refusedIntent.attempt);
				// Nothing was claimed: another attempt claims the same revision.
				let third = intent(sessionId, form);
				let thirdClaim = new Uint8Array(40).fill(6);
				expect(await storage.sessions.present(sessionId, 2, thirdClaim, undefined, NOW, third))
					.toBe(true);
				// Its own store settles it, in the same write.
				expect(
					await storage.sessions.rotate(
						sessionId,
						2,
						credentials(local(), 3),
						undefined,
						undefined,
						third.attempt,
					),
				).toBe(true);
				expect(await attempts(storage)).not.toContain(third.attempt);
				await storage.credentialForms.unretire(fencedForm);
				// Its process still runs, so it may yet store what it got: an operator can't acknowledge it.
				expect(await storage.credentialForms.acknowledge(first.attempt)).toBe("running");
				expect(await attempts(storage)).toContain(first.attempt);
				// Once its attempt knows its outcome is unknown, they can.
				await storage.credentialForms.unknown(first.attempt);
				expect(await storage.credentialForms.acknowledge(first.attempt)).toBe("acknowledged");
				expect(await storage.credentialForms.acknowledge(first.attempt)).toBe("none");
			} finally {
				await storage.close();
			}
		});

		test("an attempt that asked nothing, kept what it got where it is owed, or whose revocation is done, settles its own record alone", async () => {
			let storage = await openedStorage(factory);
			let form = `kv:${version()}`;
			try {
				let lease = await testLease(storage);
				let userId = await person(storage);
				let renewed = await login(storage, userId, local());
				let asked = intent(renewed, form);
				let claim = new Uint8Array(40).fill(7);
				expect(await storage.sessions.present(renewed, 1, claim, undefined, NOW, asked)).toBe(true);
				await storage.sessions.unpresent(renewed, claim, asked.attempt);
				expect(await attempts(storage)).not.toContain(asked.attempt);

				let ended = await login(storage, userId, local());
				expect(await storage.sessions.delete(ended)).toBe(true);
				let revoking = intent(ended, form, "login-revocation");
				let owedClaim = new Uint8Array(40).fill(8);
				expect(await storage.revocationsOwed.present(ended, 1, owedClaim, lease, NOW, revoking))
					.toBe(true);
				let other = intent(ended, form, "login-revocation");
				await storage.credentialForms.intend(other);
				expect(
					await storage.revocationsOwed.restage(
						ended,
						owedClaim,
						credentials(local(), 2),
						revoking.attempt,
					),
				)
					.toBe(true);
				expect(await attempts(storage)).not.toContain(revoking.attempt);
				expect(await attempts(storage)).toContain(other.attempt);
				expect(await storage.revocationsOwed.done(ended, { revision: 2 }, lease, other.attempt))
					.toBe(true);
				expect(await attempts(storage)).not.toContain(other.attempt);

				let ai = await person(storage);
				let signIn: AiCredentialRecord = {
					userId: ai,
					provider: "chatgpt",
					kind: "subscription",
					ciphertext: local(48),
					updatedAt: NOW,
				};
				let signing = {
					...intent(`${ai}\nchatgpt`, "local", "ai-sign-in"),
					table: "ai_credentials" as const,
				};
				await storage.credentialForms.intend(signing);
				expect(await storage.aiCredentials.signedIn(lease, signIn, undefined, signing.attempt))
					.toBe(true);
				let renewing = {
					...intent(`${ai}\nchatgpt`, "local", "ai-renewal"),
					table: "ai_credentials" as const,
				};
				await storage.credentialForms.intend(renewing);
				// Lost to a write since: the record stands.
				expect(
					await storage.aiCredentials.refreshed(
						lease,
						{ ...signIn, updatedAt: LATER },
						local(48),
						renewing.attempt,
					),
				).toBe(false);
				expect(await attempts(storage)).toContain(renewing.attempt);
				expect(await storage.aiCredentials.refreshed(lease, signIn, local(48), renewing.attempt))
					.toBe(true);
				expect(await attempts(storage)).not.toContain(signing.attempt);
				expect(await attempts(storage)).not.toContain(renewing.attempt);

				let lost = intent(renewed, form);
				await storage.credentialForms.intend(lost);
				await storage.credentialForms.unknown(lost.attempt);
				let [record] = (await storage.credentialForms.census(form)).custody;
				expect(record?.attempt).toBe(lost.attempt);
				expect(record?.unknownAt).toBeInstanceOf(Date);
				expect(await storage.credentialForms.settle(lost.attempt)).toBe(true);
			} finally {
				await storage.close();
			}
		});

		test("a renewal stores what it got only while its record stands unmarked, and marking a record unknown says whether it stood", async () => {
			let storage = await openedStorage(factory);
			let form = `kv:${version()}`;
			try {
				let userId = await person(storage);
				let renewed = await login(storage, userId, local());
				let held = intent(renewed, form);
				let claim = new Uint8Array(40).fill(9);
				expect(await storage.sessions.present(renewed, 1, claim, undefined, NOW, held)).toBe(true);
				let store = () =>
					storage.sessions.rotate(
						renewed,
						1,
						credentials(local(), 2),
						undefined,
						undefined,
						held.attempt,
					);
				// Let go of, as its process hands over: what it got is no longer stored.
				expect(await storage.credentialForms.unknown(held.attempt)).toBe(true);
				expect(await store()).toBe(false);
				expect((await storage.sessions.get(renewed, NOW))?.credentials?.revision).toBe(1);
				expect(await attempts(storage)).toContain(held.attempt);
				// Gone, as GitHub confirmed its revocation: still nothing is stored.
				expect(await storage.credentialForms.settle(held.attempt)).toBe(true);
				expect(await storage.credentialForms.unknown(held.attempt)).toBe(false);
				expect(await store()).toBe(false);
				expect((await storage.sessions.get(renewed, NOW))?.credentials?.revision).toBe(1);

				// Nor is it kept where an ended login's revocation is owed.
				let lease = await testLease(storage);
				let ended = await login(storage, userId, local());
				expect(await storage.sessions.delete(ended)).toBe(true);
				let revoking = intent(ended, form, "login-revocation");
				let owedClaim = new Uint8Array(40).fill(10);
				expect(await storage.revocationsOwed.present(ended, 1, owedClaim, lease, NOW, revoking))
					.toBe(true);
				let keep = () =>
					storage.revocationsOwed.restage(
						ended,
						owedClaim,
						credentials(local(), 2),
						revoking.attempt,
					);
				expect(await storage.credentialForms.unknown(revoking.attempt)).toBe(true);
				expect(await keep()).toBe(false);
				expect(await storage.credentialForms.settle(revoking.attempt)).toBe(true);
				expect(await keep()).toBe(false);
				// Nothing changed: the claim still stands, for an attempt whose record does to keep what it got.
				let other = intent(ended, form, "login-revocation");
				await storage.credentialForms.intend(other);
				expect(
					await storage.revocationsOwed.restage(
						ended,
						owedClaim,
						credentials(local(), 2),
						other.attempt,
					),
				).toBe(true);
			} finally {
				await storage.close();
			}
		});

		test("the move job reads only values under a form being retired, and a move writes one column only while it holds the very bytes read, as the writer", async () => {
			let storage = await openedStorage(factory);
			let form = version();
			let target = version();
			try {
				let lease = await testLease(storage);
				let userId = await person(storage);
				let live = await login(storage, userId, underVault(form));
				let claimed = await login(storage, userId, underVault(form));
				let claim = new Uint8Array(40).fill(5);
				expect(await storage.sessions.present(claimed, 1, claim, lease, NOW)).toBe(true);
				let ended = await login(storage, userId, underVault(form));
				expect(await storage.sessions.delete(ended)).toBe(true);
				await login(storage, userId, local());
				let machineId = id("machine");
				await storage.machines.create(machine(await owner(storage), { id: machineId }));
				let database = repositoryStoreName(id("repository"));
				let repository = await storage.repositoryLogins.claim(lease, {
					role: repositoryLoginName(database),
					database,
					repositoryId: id("repository"),
					machineId,
					slot: { kind: "planner", documentId: id("document") },
					key: id("slot"),
					ciphertext: underVault(form),
					revision: 1,
					state: "live",
					expiresAt: LATER,
					createdAt: NOW,
				});
				// Nothing is read until the form's retirement begins.
				let unmoved = (column: Parameters<StorageAdapter["credentialForms"]["unmoved"]>[0]) =>
					storage.credentialForms.unmoved(column, [`kv:${form}`], undefined, 100);
				expect(await storage.credentialForms.retiring()).not.toContain(`kv:${form}`);
				await storage.credentialForms.retire(`kv:${form}`);
				expect(await storage.credentialForms.retiring()).toContain(`kv:${form}`);
				let logins = await unmoved("web_sessions.credential_ciphertext");
				expect(logins.map(value => value.key)).toEqual([live, claimed].toSorted());
				let [owed] = await unmoved("revocations_owed.ciphertext");
				expect(owed?.key).toBe(ended);
				let [kept] = await unmoved("repository_logins.ciphertext");
				expect(kept?.key).toBe(repository.role);
				// One page after another, by key.
				let [first] = await storage.credentialForms.unmoved(
					"web_sessions.credential_ciphertext",
					[`kv:${form}`],
					undefined,
					1,
				);
				let [second] = await storage.credentialForms.unmoved(
					"web_sessions.credential_ciphertext",
					[`kv:${form}`],
					first!.key,
					1,
				);
				expect([first!.key, second!.key]).toEqual([live, claimed].toSorted());
				// A move writes its column alone: the claim and the revision stay as they were.
				let moved = (value: typeof logins[number]) =>
					value as typeof value & { column: "web_sessions.credential_ciphertext" };
				let claimedValue = logins.find(value => value.key === claimed)!;
				let next = underVault(target);
				expect(await storage.credentialForms.move(moved(claimedValue), next, lease)).toBe(true);
				let stored = await storage.sessions.get(claimed, LATER);
				expect(stored?.credentials?.ciphertext).toEqual(next);
				expect(stored?.credentials?.revision).toBe(1);
				expect(stored?.presented).toEqual(claim);
				// Bytes changed since they were read: nothing is written.
				let liveValue = logins.find(value => value.key === live)!;
				expect(await storage.sessions.rotate(live, 1, credentials(underVault(form), 2))).toBe(true);
				expect(await storage.credentialForms.move(moved(liveValue), underVault(target), lease))
					.toBe(false);
				expect((await storage.sessions.get(live, LATER))?.credentials?.revision).toBe(2);
				// What is owed, and a repository's login, move the same way.
				expect(
					await storage.credentialForms.move(
						{ ...owed!, column: "revocations_owed.ciphertext" },
						underVault(target),
						lease,
					),
				).toBe(true);
				expect(
					await storage.credentialForms.move(
						{ ...kept!, column: "repository_logins.ciphertext" },
						underVault(target),
						lease,
					),
				).toBe(true);
				expect((await storage.repositoryLogins.get(repository.role))?.revision).toBe(1);
				expect((await unmoved("revocations_owed.ciphertext")).length).toBe(0);
				expect((await unmoved("repository_logins.ciphertext")).length).toBe(0);
				// A move to a fenced form is refused.
				await fenced(storage, `kv:${target}`);
				let rotated = (await unmoved("web_sessions.credential_ciphertext"))[0]!;
				expect(
					await refused(
						storage.credentialForms.move(moved(rotated), underVault(target), lease),
					),
				).toBeInstanceOf(CredentialFormFenced);
			} finally {
				await storage.credentialForms.unretire(`kv:${form}`);
				await storage.credentialForms.unretire(`kv:${target}`);
				await storage.close();
			}
		});
	});
}
