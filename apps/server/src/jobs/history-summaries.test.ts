import { expect, it } from "bun:test";

import { HistorySummaries } from "./history-summaries";
import { JobRegistry } from "./registry";
import { JobService } from "./service";
import { versionSummaryDefinition } from "./version-summary";
import { MemoryStorage } from "../storage/memory/adapter";

async function history(unpaid: Set<string>) {
	let storage = new MemoryStorage();
	let channelId = crypto.randomUUID();
	await storage.users.put({ id: "U_ana", login: "ana", avatarUrl: "", now: new Date() });
	await storage.channels.create({
		id: channelId,
		repositoryId: crypto.randomUUID(),
		repositoryOwner: "octo",
		repositoryName: "app",
		title: "Plan",
		createdBy: "U_ana",
		now: new Date(),
	});
	let lease = (await storage.leases.acquire("chopin:writer", crypto.randomUUID(), 60_000))!;
	let jobs = new JobService({
		storage,
		registry: new JobRegistry([
			versionSummaryDefinition({
				config: { agent: true, historyModel: "small" },
				versions: {
					get: async () => undefined,
					previous: async () => undefined,
					summarize: async () => true,
				},
			}),
		]),
		lease: () => lease,
	});
	let summaries = new HistorySummaries({
		jobs,
		perPerson: () => true,
		unpaid: async userId => unpaid.has(userId),
		wake: () => {},
	});
	return { storage, channelId, summaries };
}

it("writes History's summaries on the accounts of whoever asked first, and a viewer with no account waits for those already on their way", async () => {
	let { storage, channelId, summaries } = await history(new Set(["U_cy"]));
	let versions = [{ id: "v1", sourceHash: "h1" }];
	let ana = { userId: "U_ana", handle: "ana" };
	let cy = { userId: "U_cy", handle: "cy" };
	// Cy has no AI account, and nobody has asked yet: they're told to add one.
	expect(await summaries.ask(channelId, versions, cy)).toBe("no-ai-account");
	expect((await storage.jobs.list(channelId, 10))!.jobs).toEqual([]);
	expect(await summaries.ask(channelId, versions, ana)).toBe("pending");
	// Ana's are on their way, so cy waits for them too, and pays for nothing.
	expect(await summaries.ask(channelId, versions, cy)).toBe("pending");
	let queued = (await storage.jobs.list(channelId, 10))!.jobs;
	expect(queued).toHaveLength(1);
	expect((await storage.jobs.get(channelId, queued[0]!.id))!.job.input).toMatchObject({
		payerId: "U_ana",
	});
	// Other sessions are another request: cy, with no account, is told so.
	expect(await summaries.ask(channelId, [{ id: "v2", sourceHash: "h2" }], cy)).toBe(
		"no-ai-account",
	);
	await storage.close();
});
