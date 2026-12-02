import { describe, expect, it } from "bun:test";

import { MemoryStorage } from "../storage/memory/adapter";
import { jobPayer } from "./worker-payer";

const NOW = new Date("2026-12-01T12:00:00.000Z");

async function storage() {
	let store = new MemoryStorage();
	for (let [id, login] of [["U_ana", "ana"], ["U_bo", "bo"], ["U_cy", "cy"]]) {
		await store.users.put({ id: id!, login: login!, avatarUrl: "", now: NOW });
	}
	let channel = await store.channels.create({
		id: crypto.randomUUID(),
		repositoryId: "R_app",
		repositoryOwner: "octo",
		repositoryName: "app",
		title: "Plan",
		createdBy: "U_ana",
		now: NOW,
	});
	let record = (revision: number, minutes: number, authorId?: string) =>
		store.versions.record({
			channelId: channel.id,
			...(authorId ? { authorId } : {}),
			revision,
			source: `# Plan ${revision}\n`,
			sourceHash: `hash-${revision}`,
			now: new Date(NOW.getTime() + minutes * 60_000),
			idleMs: 1,
		});
	let job = (type: string, input: unknown, id = "job-1") =>
		({ id, channelId: channel.id, type, input }) as Parameters<typeof jobPayer>[0];
	return { store, record, job };
}

describe("whose AI accounts a background job runs on", () => {
	it("writes a description on the accounts of whoever caused the revision it describes", async () => {
		let { store, record, job } = await storage();
		await record(1, 1, "U_ana");
		let payer = await jobPayer(job("document-summary", { revision: 2 }), {
			storage: store,
			causeOf: (_doc, revision) => revision === 2 ? "U_bo" : undefined,
			askerOf: () => undefined,
		});
		expect(payer).toEqual({ userId: "U_bo", handle: "bo" });
	});

	it("after a restart, writes it on the accounts of the latest person who edited the document by then", async () => {
		let { store, record, job } = await storage();
		await record(1, 1, "U_ana");
		await record(2, 2, "U_cy");
		await record(3, 3);
		await record(4, 4, "U_bo");
		let unheard = { causeOf: () => undefined, askerOf: () => undefined };
		expect(await jobPayer(job("document-summary", { revision: 3 }), { storage: store, ...unheard }))
			.toEqual({ userId: "U_cy", handle: "cy" });
	});

	it("names nobody for a description of a document no person ever edited", async () => {
		let { store, record, job } = await storage();
		await record(1, 1);
		let unheard = { causeOf: () => undefined, askerOf: () => undefined };
		expect(await jobPayer(job("document-summary", { revision: 1 }), { storage: store, ...unheard }))
			.toBeUndefined();
	});

	it("writes History's summaries on the accounts of whoever opened History, or after a restart of the newest person summarised", async () => {
		let { store, record, job } = await storage();
		let first = await record(1, 1, "U_ana");
		let second = await record(2, 5, "U_cy");
		let chopins = await record(3, 9);
		let versions = [first!, second!, chopins!].map(({ id, sourceHash }) => ({ id, sourceHash }));
		let asked = await jobPayer(job("version-summary", { generatorVersion: 1, versions }), {
			storage: store,
			causeOf: () => undefined,
			askerOf: id => id === "job-1" ? "U_bo" : undefined,
		});
		expect(asked).toEqual({ userId: "U_bo", handle: "bo" });
		let restarted = await jobPayer(job("version-summary", { generatorVersion: 1, versions }), {
			storage: store,
			causeOf: () => undefined,
			askerOf: () => undefined,
		});
		expect(restarted).toEqual({ userId: "U_cy", handle: "cy" });
	});

	it("names nobody for work of a kind nobody asks for", async () => {
		let { store, job } = await storage();
		expect(
			await jobPayer(job("research-brief", { offerId: "offer" }), {
				storage: store,
				causeOf: () => "U_ana",
				askerOf: () => "U_ana",
			}),
		).toBeUndefined();
	});
});
