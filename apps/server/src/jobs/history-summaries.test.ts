import { expect, it } from "bun:test";

import { HistorySummaries } from "./history-summaries";
import { JobRegistry } from "./registry";
import { JobService } from "./service";
import { versionSummaryDefinition } from "./version-summary";
import { MemoryStorage } from "../storage/memory/adapter";

async function history(
	unpaid: Map<string, "no-ai-account" | "unavailable">,
	now?: () => Date,
) {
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
		...(now ? { now } : {}),
	});
	let summaries = new HistorySummaries({
		jobs,
		perPerson: () => true,
		unpaid: async userId => unpaid.get(userId),
		wake: () => {},
		...(now ? { now } : {}),
	});
	return { storage, channelId, lease, summaries };
}

it("writes History's summaries on the accounts of whoever asked first, and a viewer with no account waits for those already on their way", async () => {
	let { storage, channelId, summaries } = await history(new Map([["U_cy", "no-ai-account"]]));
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

it("tells a viewer whose sign-in reaches no Copilot, under the Copilot SDK, that summaries are unavailable, and queues nothing on them", async () => {
	let { storage, channelId, summaries } = await history(new Map([["U_cy", "unavailable"]]));
	let versions = [{ id: "v1", sourceHash: "h1" }];
	expect(await summaries.ask(channelId, versions, { userId: "U_cy", handle: "cy" })).toBe(
		"unavailable",
	);
	expect((await storage.jobs.list(channelId, 10))!.jobs).toEqual([]);
	await storage.close();
});

it("asks again for summaries whose job failed once a while has passed since, longer each time, and never while one is on its way", async () => {
	let now = new Date("2026-12-10T12:00:00Z");
	let { storage, channelId, lease, summaries } = await history(new Map(), () => now);
	let versions = [{ id: "v1", sourceHash: "h1" }];
	let ana = { userId: "U_ana", handle: "ana" };
	let minutes = (count: number) => {
		now = new Date(now.getTime() + count * 60_000);
	};
	/** The job waiting to run, failed as one whose every attempt failed is. */
	let fail = async () => {
		let [claimed] = await storage.jobs.claim({
			channelId,
			claimOwner: "worker",
			count: 1,
			ttlMs: 30_000,
			now,
			lease,
		});
		await storage.jobs.fail({
			channelId,
			jobId: claimed!.id,
			claimOwner: "worker",
			claimGeneration: claimed!.claimGeneration,
			reason: "attempts-exhausted:attempt-error",
			now,
			lease,
		});
	};
	let queued = async () => (await storage.jobs.list(channelId, 10))!.jobs;
	expect(await summaries.ask(channelId, versions, ana)).toBe("pending");
	await fail();
	// Just after it failed: nothing more is asked of anyone's account yet.
	minutes(1);
	expect(await summaries.ask(channelId, versions, ana)).toBe("unavailable");
	expect(await queued()).toHaveLength(1);
	// Ten minutes after: asked again, once, however often History is opened meanwhile.
	minutes(9);
	expect(await summaries.ask(channelId, versions, ana)).toBe("pending");
	expect(await summaries.ask(channelId, versions, ana)).toBe("pending");
	expect((await queued()).filter(job => job.state === "pending")).toHaveLength(1);
	expect(await queued()).toHaveLength(2);
	// A second failure waits twice as long.
	await fail();
	minutes(10);
	expect(await summaries.ask(channelId, versions, ana)).toBe("unavailable");
	expect(await queued()).toHaveLength(2);
	minutes(10);
	expect(await summaries.ask(channelId, versions, ana)).toBe("pending");
	expect(await queued()).toHaveLength(3);
	await storage.close();
});
