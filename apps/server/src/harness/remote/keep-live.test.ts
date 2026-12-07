import { afterEach, describe, expect, it } from "bun:test";

import { linkAuth } from "../../testing/agent-link";
import { holdsMachineMay } from "../../testing/machine-may";
import { PlannerAttachments } from "./attachments";

import type { PlannerHeldSession, PlannerLinkHold } from "../../storage/model";
import type { AttachGrant } from "./attachments";
import type { AgentLink } from "./link";

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (let cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

/** A link as a document's holds see it: what it keeps is what the test sets in `sessions`. */
function fakeLink(sessions: PlannerHeldSession[] = []) {
	let link = {
		resumable: true,
		attached: true,
		ended: false,
		settling: false,
		waiting: false,
		busy: false,
		ranTurn: false,
		unsaved: false,
		sessions,
		snapshot: () => link.sessions,
		shutdown() {},
		terminate() {},
		revoke() {},
		close() {},
		holds: () => false,
		runs: () => false,
		rejoinInputs() {},
		freezeAi() {},
	};
	return link;
}

type FakeLink = ReturnType<typeof fakeLink>;

async function until(check: () => Promise<boolean>, ms = 2_000) {
	for (let deadline = Date.now() + ms; Date.now() < deadline; await Bun.sleep(5)) {
		if (await check()) return;
	}
	throw new Error("the condition did not hold in time");
}

let equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** A session of a link whose turn is armed as it started (`turn-reattach`). */
function armedSession(id: string): PlannerHeldSession {
	return {
		id,
		waiting: [],
		owed: [],
		stops: [],
		turn: {
			id: `${id}-turn`,
			after: 0,
			withinMs: 120_000,
			decided: [],
			rerun: [],
			hostIds: [],
			own: [],
			ownCalls: [],
			armed: true,
		},
	};
}

/** A session of a link that waits on a question it asked, with no turn running. */
function askingSession(id: string): PlannerHeldSession {
	return { id, waiting: [`${id}-ask`], owed: [], stops: [] };
}

/**
 * A document's holds over the database, as this process keeps them, with each write of a row seen
 * as it starts and, while `gated` gives one, held until the test lets it go.
 */
async function holds() {
	let linked = await linkAuth();
	let { auth, storage, channel } = linked;
	let lease = (await storage.leases.acquire("chopin:writer", "keep", 60_000))!;
	let writes: Array<{ kind: "put" | "delete"; sessions?: string[] }> = [];
	let gated: (() => Promise<void> | undefined) | undefined;
	let attachments = new PlannerAttachments(auth, 60_000, {
		machineMay: holdsMachineMay(auth.storage),
		store: {
			put: async (hold: PlannerLinkHold) => {
				let entry = { kind: "put" as const, sessions: hold.sessions.map(session => session.id) };
				writes.push(entry);
				await gated?.();
				await storage.plannerHolds.put(lease, hold);
			},
			delete: async (id: string) => {
				writes.push({ kind: "delete" });
				await gated?.();
				await storage.plannerHolds.delete(lease, id);
			},
		},
	});
	cleanups.push(() => attachments.close());
	let attach = async (link: FakeLink) => {
		let grant = await attachments.attach(
			{
				channelId: channel.id,
				repository: { id: "R_score", owner: "octo-org", name: "score" },
				user: { id: "U_member", login: "member" },
			},
			link as unknown as AgentLink,
		);
		expect(grant.ok).toBe(true);
		return grant as AttachGrant & { keep: () => Promise<boolean> };
	};
	let row = async () =>
		(await storage.plannerHolds.get(channel.id))?.sessions.map(session => session.id);
	return {
		...linked,
		attachments,
		attach,
		row,
		writes,
		/** Holds each row write started from now until the promise it returns resolves. */
		gate(next: () => Promise<void> | undefined) {
			gated = next;
		},
	};
}

describe("the row a document's live link keeps its armed turns in", () => {
	it("holds only the sessions whose turn is armed, not one that waits on a question", async () => {
		let h = await holds();
		let link = fakeLink([askingSession("asking"), armedSession("armed")]);
		let grant = await h.attach(link);
		expect(await grant.keep()).toBe(true);
		expect(await h.row()).toEqual(["armed"]);
	});

	it("is written by no link once the process froze its holds for a restart", async () => {
		let h = await holds();
		let link = fakeLink([armedSession("armed")]);
		let grant = await h.attach(link);
		h.attachments.freeze(10_000);
		let before = h.writes.length;
		expect(await grant.keep()).toBe(false);
		expect(h.writes.length).toBe(before);
		expect(await h.row()).toBeUndefined();
	});

	it("is not written again for a hold that ended, by a link of that hold that still holds an armed turn", async () => {
		let h = await holds();
		let link = fakeLink([armedSession("armed")]);
		let grant = await h.attach(link);
		expect(await grant.keep()).toBe(true);
		expect(await h.row()).toEqual(["armed"]);
		// The document is archived: its hold ends, and its row goes.
		await h.attachments.documentEnded(h.channel.id);
		expect(await h.row()).toBeUndefined();
		expect(await grant.keep()).toBe(false);
		expect(await h.row()).toBeUndefined();
	});

	it("keeps the armed turn of the link that backs the hold now, when a link it replaced asks late", async () => {
		let h = await holds();
		let earlier = fakeLink([armedSession("earlier")]);
		let first = await h.attach(earlier);
		expect(await first.keep()).toBe(true);
		// Its client goes, and comes back on a new link, which arms a turn.
		earlier.sessions = [];
		first.detach();
		let later = fakeLink([armedSession("later")]);
		let second = await h.attach(later);
		expect(await second.keep()).toBe(true);
		expect(await h.row()).toEqual(["later"]);
		// The earlier link, whose turn ended, asks for the row late: it is the later link's.
		expect(await first.keep()).toBe(true);
		expect(await h.row()).toEqual(["later"]);
	});

	it("keeps what a dropped link kept, beside a turn armed on the link that replaced it, once that turn ends", async () => {
		let h = await holds();
		let dropped = fakeLink([askingSession("asking")]);
		let first = await h.attach(dropped);
		// Its link drops with a question open: the hold keeps it for its client, in the row.
		first.detach(true);
		await until(async () => equal(await h.row(), ["asking"]));
		let live = fakeLink([armedSession("armed")]);
		let second = await h.attach(live);
		expect(await second.keep()).toBe(true);
		expect(await h.row()).toEqual(["armed"]);
		// The live link's turn ends: the row holds what the dropped link kept again.
		live.sessions = [];
		expect(await second.keep()).toBe(true);
		await until(async () => equal(await h.row(), ["asking"]));
	});

	it("is written in the order its writes were asked for, with three in flight", async () => {
		let h = await holds();
		let link = fakeLink([armedSession("armed")]);
		let grant = await h.attach(link);
		let gates: Array<PromiseWithResolvers<void>> = [];
		let entered: Array<PromiseWithResolvers<void>> = [];
		h.gate(() => {
			let gate = Promise.withResolvers<void>();
			gates.push(gate);
			entered.at(gates.length - 1)?.resolve();
			return gate.promise;
		});
		for (let at = 0; at < 4; at++) entered.push(Promise.withResolvers<void>());
		// Armed, then its turn ends, then armed again: the second and third wait behind the first.
		let firstKept = grant.keep();
		link.sessions = [];
		let secondKept = grant.keep();
		link.sessions = [armedSession("again")];
		let thirdKept = grant.keep();
		await entered[0]!.promise;
		gates[0]!.resolve();
		await firstKept;
		// The second is being written as the turn armed again ends, which asks for a fourth write.
		await entered[1]!.promise;
		link.sessions = [];
		let fourthKept = grant.keep();
		gates[1]!.resolve();
		await secondKept;
		await entered[2]!.promise;
		gates[2]!.resolve();
		await thirdKept;
		await entered[3]!.promise;
		gates[3]!.resolve();
		await fourthKept;
		expect(h.writes.map(write => write.kind)).toEqual(["put", "delete", "put", "delete"]);
		expect(await h.row()).toBeUndefined();
	});
});
