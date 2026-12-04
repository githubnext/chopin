import { describe, expect, test } from "bun:test";

import { openedStorage } from "./contract-support";

import type { StorageFactory } from "./contract-support";

const AT = new Date("2026-01-03T03:04:05.000Z");
const LATER = new Date("2026-01-03T03:34:05.000Z");

export function githubRefusalContract(name: string, factory: StorageFactory) {
	describe(`${name} GitHub refusals`, () => {
		test("keeps when GitHub refused a person's authorization until it is cleared", async () => {
			let storage = await openedStorage(factory);
			try {
				let id = `U_${crypto.randomUUID()}`;
				await storage.users.put({ id, login: id, avatarUrl: "", now: AT });
				expect(await storage.githubRefusals.refusedAt(id)).toBeUndefined();
				await storage.githubRefusals.refuse(id, AT);
				await storage.githubRefusals.refuse(id, LATER);
				expect(await storage.githubRefusals.refusedAt(id)).toEqual(LATER);
				await storage.githubRefusals.clear(id);
				expect(await storage.githubRefusals.refusedAt(id)).toBeUndefined();
				await storage.githubRefusals.clear(id);

				let unknown = `U_${crypto.randomUUID()}`;
				await storage.githubRefusals.refuse(unknown, AT);
				expect(await storage.githubRefusals.refusedAt(unknown)).toBeUndefined();
			} finally {
				await storage.close();
			}
		});
	});
}
