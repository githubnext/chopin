/**
 * Whether a Chopin login is still signed in, for work kept on that very login: open here, ended,
 * or not open in this process yet although storage keeps it signed in, as after a restart whose
 * Key Vault couldn't open it, which is neither.
 */
import { expect, test } from "bun:test";

import { MemoryStorage } from "../storage/memory/adapter";
import { Sessions } from "./session";

async function signedIn() {
	let storage = new MemoryStorage();
	await storage.users.put({ id: "U_ana", login: "ana", avatarUrl: "", now: new Date() });
	let sessions = new Sessions(storage, false);
	let login = await sessions.issue("U_ana", {
		accessToken: "browser-token",
		accessExpiresIn: 28_800,
		refreshToken: "refresh-token",
		refreshExpiresIn: 86_400,
	});
	return { storage, sessions, login };
}

test("a login open here stands; a process that hasn't opened it can't tell; once it signs out, neither says it stands", async () => {
	let { storage, sessions, login } = await signedIn();
	expect(await sessions.standing(login.id)).toBe(true);
	// The next process, whose Key Vault couldn't open that stored login yet.
	let next = new Sessions(storage, false);
	expect(await next.standing(login.id)).toBeUndefined();
	await sessions.signOutEverywhere("U_ana");
	expect(await sessions.standing(login.id)).toBe(false);
	expect(await next.standing(login.id)).toBe(false);
	expect(await next.standing("never-issued")).toBe(false);
});
