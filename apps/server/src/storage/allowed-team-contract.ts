import { describe, expect, test } from "bun:test";

import { openedStorage, testLease } from "./contract-support";
import { StorageError } from "./errors";

import type { StorageFactory } from "./contract-support";
import type { AllowedTeamRecord } from "./model";

const AT = new Date("2026-01-03T03:04:05.000Z");
const LATER = new Date("2026-01-03T03:34:05.000Z");

/** An entry no other test binds. */
function entry(): string {
	return `octo-org/team-${crypto.randomUUID()}`;
}

export function allowedTeamContract(name: string, factory: StorageFactory) {
	describe(`${name} allowed teams`, () => {
		test("binds an entry to the first team it names and keeps it until it is forgotten", async () => {
			let storage = await openedStorage(factory);
			try {
				let lease = await testLease(storage);
				let core = entry();
				let first: AllowedTeamRecord = {
					entry: core,
					organizationId: 1001,
					teamId: 2_147_483_648,
					boundAt: AT,
				};
				expect(await storage.allowedTeams.bind(lease, first)).toEqual(first);
				let squatted = { ...first, teamId: 2099, boundAt: LATER };
				expect(await storage.allowedTeams.bind(lease, squatted)).toEqual(first);
				expect(await storage.allowedTeams.list()).toContainEqual(first);

				await storage.allowedTeams.forget(lease, core);
				expect((await storage.allowedTeams.list()).map(team => team.entry)).not.toContain(core);
				expect(await storage.allowedTeams.bind(lease, squatted)).toEqual(squatted);
			} finally {
				await storage.close();
			}
		});

		test("refuses a writer that lost the lease", async () => {
			let storage = await openedStorage(factory);
			try {
				let lease = await testLease(storage);
				let kept: AllowedTeamRecord = {
					entry: entry(),
					organizationId: 1001,
					teamId: 2001,
					boundAt: AT,
				};
				await storage.allowedTeams.bind(lease, kept);
				await storage.leases.release(lease);
				for (
					let write of [
						() => storage.allowedTeams.bind(lease, { ...kept, entry: entry() }),
						() => storage.allowedTeams.forget(lease, kept.entry),
					]
				) {
					let error = await write().then(() => undefined, err => err);
					expect(error).toBeInstanceOf(StorageError);
				}
				expect(await storage.allowedTeams.list()).toContainEqual(kept);
			} finally {
				await storage.close();
			}
		});
	});
}
