import { describe, expect, it } from "bun:test";

import { githubSignIn } from "../../ai/routes";
import { payerWork, plannerWork, Sessions } from "../../auth/session";
import { MemoryStorage } from "../../storage/memory/adapter";
import { plannerWorkRunning, restTurn } from "./turn-rests";

import type { HostedAuth } from "../../auth/routes";
import type { LoginRest, RestTurn } from "../../storage/model";

const ORIGIN = "https://chopin.test";
const DOCUMENT = "D_turns";
/** The Planner session's turn running, and the AI launch its session holds. */
const START = { session: "S_planner", turn: "T_1" };
const SESSION_LAUNCH = { channelId: DOCUMENT, owner: "session:S_planner" };

async function people(
	running?: (rest: LoginRest) => boolean,
	launchCurrent?: (rest: LoginRest, launchId: string) => boolean,
) {
	let storage = new MemoryStorage();
	let now = new Date("2026-08-13T12:00:00.000Z");
	let clock = () => now;
	for (let login of ["owner", "payer"]) {
		await storage.users.put({ id: `U_${login}`, login, avatarUrl: "", now });
	}
	let sessions = new Sessions(storage, true, clock, {
		persistence: { key: new Uint8Array(32).fill(7), origin: ORIGIN, clientId: "test-app" },
		...(running ? { workRunning: running } : {}),
		...(launchCurrent ? { launchCurrent } : {}),
	});
	let signIn = async (login: string) => {
		let issued = await sessions.issue(`U_${login}`, {
			accessToken: `ghu_${login}`,
			accessExpiresIn: 28_800,
			refreshToken: `ghr_${login}`,
			refreshExpiresIn: 15_897_600,
		});
		let cookie = issued.cookie.split(";", 1)[0]!;
		return { ...issued, request: new Request(`${ORIGIN}/`, { headers: { cookie } }) };
	};
	let owner = await signIn("owner");
	let payer = await signIn("payer");
	return {
		storage,
		sessions,
		owner,
		payer,
	};
}

describe("a Planner turn's rests", () => {
	it("rests on the sign-in its Planner attached through, and its payer's own, so either's sign-out mid-turn keeps theirs for it", async () => {
		let { sessions, owner, payer } = await people();
		let attachments = {
			owner: () => ({ userId: "U_owner", login: "owner", ownerSessionId: owner.id }),
		};
		expect(
			await restTurn(attachments, sessions, ORIGIN, DOCUMENT, { ...START, payer: "U_payer" }),
		).toBeUndefined();
		await sessions.revoke(payer.request);
		await sessions.revoke(owner.request);
		expect(sessions.held(owner.id)).toBe(true);
		expect(sessions.held(payer.id)).toBe(true);
		// Their GitHub sign-ins still pay for the turn's model calls, through the launch its session
		// holds, and for no other launch of theirs.
		let token = githubSignIn({ sessions } as unknown as HostedAuth);
		expect(await token({ userId: "U_payer", ...SESSION_LAUNCH })).toBe("ghu_payer");
		expect(await token({ userId: "U_owner", ...SESSION_LAUNCH })).toBe("ghu_owner");
		expect(await token({ userId: "U_payer", ...SESSION_LAUNCH, channelId: "D_other" }))
			.toBeUndefined();
		expect(await token({ userId: "U_payer", channelId: DOCUMENT, owner: "session:S_job" }))
			.toBeUndefined();
		expect(await token({ userId: "U_payer", channelId: DOCUMENT, owner: "run:R_build" }))
			.toBeUndefined();
		expect(await token({ userId: "U_payer", channelId: DOCUMENT })).toBeUndefined();
		expect(await token({ userId: "U_payer" })).toBeUndefined();
		// And its next turn starts on neither.
		expect(
			await restTurn(attachments, sessions, ORIGIN, DOCUMENT, {
				...START,
				turn: "T_2",
				payer: "U_payer",
			}),
		).toBe(
			"@owner signed out of Chopin, so their Planner starts no new turn. "
				+ `They can sign in again at ${ORIGIN} to start new work.`,
		);
	});

	it("serves a payer's held sign-in to their launch only for the turn resting on it, never the session's next turn, a replaced launch of theirs still live", async () => {
		// The turn the session runs now, as its link says.
		let current = "T_1";
		let { sessions, owner, payer } = await people(rest => rest.turn.turn === current);
		let attachments = {
			owner: () => ({ userId: "U_owner", login: "owner", ownerSessionId: owner.id }),
		};
		await restTurn(attachments, sessions, ORIGIN, DOCUMENT, { ...START, payer: "U_payer" });
		await sessions.revoke(payer.request);
		expect(sessions.held(payer.id)).toBe(true);
		let token = githubSignIn({ sessions } as unknown as HostedAuth);
		// Every launch of the payer's for this session, the one replaced by a renewal too, names the
		// session alone: while the turn resting on the held sign-in runs, it is that turn's.
		expect(await token({ userId: "U_payer", ...SESSION_LAUNCH })).toBe("ghu_payer");
		// The session's next turn, the owner's: the payer's sign-in has nothing resting on it, and goes.
		current = "T_2";
		expect(await restTurn(attachments, sessions, ORIGIN, DOCUMENT, { ...START, turn: "T_2" }))
			.toBeUndefined();
		expect(sessions.held(payer.id)).toBe(false);
		expect(await token({ userId: "U_payer", ...SESSION_LAUNCH })).toBeUndefined();
	});

	it("serves a payer's held sign-in only to the AI launch its turn started with, or the one it was renewed to, never one an earlier turn of the same payer held", async () => {
		let current = { turn: "T_1", launch: "L_1" };
		let { sessions, owner, payer } = await people(
			rest => rest.turn.turn === current.turn,
			(_rest, launchId) => launchId === current.launch,
		);
		let attachments = {
			owner: () => ({ userId: "U_owner", login: "owner", ownerSessionId: owner.id }),
		};
		let start = (turn: string, launch: string) =>
			restTurn(attachments, sessions, ORIGIN, DOCUMENT, {
				...START,
				turn,
				payer: "U_payer",
				launch,
			});
		await start("T_1", "L_1");
		// The same payer's next turn, on a launch a renewal gave the session meanwhile; the first one
		// stays live a while after it was replaced.
		current = { turn: "T_2", launch: "L_2" };
		await start("T_2", "L_2");
		await sessions.revoke(payer.request);
		expect(sessions.held(payer.id)).toBe(true);
		let token = githubSignIn({ sessions } as unknown as HostedAuth);
		let asked = (launchId: string) => token({ userId: "U_payer", ...SESSION_LAUNCH, launchId });
		expect(await asked("L_2")).toBe("ghu_payer");
		expect(await asked("L_1")).toBeUndefined();
		// Renewed again during T_2: the session's launch now serves the turn, the replaced one too.
		current = { turn: "T_2", launch: "L_3" };
		expect(await asked("L_3")).toBe("ghu_payer");
		expect(await asked("L_2")).toBe("ghu_payer");
		expect(await asked("L_1")).toBeUndefined();
	});

	it("serves a held sign-in to nothing once the turn resting on it is no longer the one its session runs", async () => {
		let current = "T_1";
		let { sessions, owner } = await people(rest => rest.turn.turn === current);
		let attachments = {
			owner: () => ({ userId: "U_owner", login: "owner", ownerSessionId: owner.id }),
		};
		await restTurn(attachments, sessions, ORIGIN, DOCUMENT, START);
		await sessions.revoke(owner.request);
		let token = githubSignIn({ sessions } as unknown as HostedAuth);
		expect(await token({ userId: "U_owner", ...SESSION_LAUNCH })).toBe("ghu_owner");
		// The session moved on to a turn that couldn't rest anywhere: it isn't T_1's to use.
		current = "T_2";
		expect(await token({ userId: "U_owner", ...SESSION_LAUNCH })).toBeUndefined();
	});

	it("rests a machine's Planner's turn on whichever live sign-in its person has", async () => {
		let { sessions, owner } = await people();
		let attachments = {
			owner: () => ({
				userId: "U_owner",
				login: "owner",
				ownerSessionId: "delegated",
				machineId: "M_pool",
			}),
		};
		let second = await sessions.issue("U_owner", {
			accessToken: "ghu_owner_second",
			accessExpiresIn: 28_800,
			refreshToken: "ghr_owner_second",
			refreshExpiresIn: 15_897_600,
		});
		expect(await restTurn(attachments, sessions, ORIGIN, DOCUMENT, START)).toBeUndefined();
		// The newest of theirs: signing out of the older one leaves nothing resting on it.
		await sessions.revoke(owner.request);
		expect(sessions.held(owner.id)).toBe(false);
		expect((await sessions.forWork("U_owner", { document: DOCUMENT }))?.session.id)
			.toBe(second.id);
	});

	it("takes a rest's turn as running only while that very turn runs or isn't saved, and keeps any other work", () => {
		let running = new Set(["D_busy S_planner T_1"]);
		let key = (channelId: string, turn: RestTurn) => `${channelId} ${turn.session} ${turn.turn}`;
		let attachments = {
			working: (channelId: string, turn: RestTurn) => running.has(key(channelId, turn)),
		};
		let unsaved = (channelId: string, turn: RestTurn) =>
			key(channelId, turn) === "D_unsaved S_job T_7";
		let runs = (work: string, turn: RestTurn) =>
			plannerWorkRunning(attachments, unsaved, { work, restId: "R", turn });
		let first = { session: "S_planner", turn: "T_1" };
		expect(runs(plannerWork("D_busy"), first)).toBe(true);
		expect(runs(payerWork("D_busy"), first)).toBe(true);
		// The same session's next turn, or another session's, isn't the turn that rested.
		expect(runs(plannerWork("D_busy"), { ...first, turn: "T_2" })).toBe(false);
		expect(runs(plannerWork("D_busy"), { session: "S_job", turn: "T_1" })).toBe(false);
		expect(runs(plannerWork("D_unsaved"), { session: "S_job", turn: "T_7" })).toBe(true);
		expect(runs(plannerWork("D_idle"), first)).toBe(false);
		expect(runs("something-else", first)).toBe(true);
	});
});
