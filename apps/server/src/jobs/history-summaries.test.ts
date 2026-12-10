import { expect, it } from "bun:test";

import { HistorySummaries } from "./history-summaries";
import { JobRegistry } from "./registry";
import { JobService } from "./service";
import { versionSummaryDefinition } from "./version-summary";
import { MemoryStorage } from "../storage/memory/adapter";

async function history(
	unpaid:
		| Map<string, "no-ai-account" | "unavailable">
		| ((userId: string) => Promise<"no-ai-account" | "unavailable" | undefined>),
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
		unpaid: typeof unpaid === "function" ? unpaid : async userId => unpaid.get(userId),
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
	expect(await summaries.ask(channelId, versions, cy, await summaries.arrived(channelId))).toBe(
		"no-ai-account",
	);
	expect((await storage.jobs.list(channelId, 10))!.jobs).toEqual([]);
	expect(await summaries.ask(channelId, versions, ana, await summaries.arrived(channelId))).toBe(
		"pending",
	);
	// Ana's are on their way, so cy waits for them too, and pays for nothing.
	expect(await summaries.ask(channelId, versions, cy, await summaries.arrived(channelId))).toBe(
		"pending",
	);
	let queued = (await storage.jobs.list(channelId, 10))!.jobs;
	expect(queued).toHaveLength(1);
	expect((await storage.jobs.get(channelId, queued[0]!.id))!.job.input).toMatchObject({
		payerId: "U_ana",
	});
	// Other sessions are another request: cy, with no account, is told so.
	expect(
		await summaries.ask(
			channelId,
			[{ id: "v2", sourceHash: "h2" }],
			cy,
			await summaries.arrived(channelId),
		),
	).toBe(
		"no-ai-account",
	);
	await storage.close();
});

it("tells a viewer whose sign-in reaches no Copilot, under the Copilot SDK, that summaries are unavailable, and queues nothing on them", async () => {
	let { storage, channelId, summaries } = await history(new Map([["U_cy", "unavailable"]]));
	let versions = [{ id: "v1", sourceHash: "h1" }];
	expect(
		await summaries.ask(
			channelId,
			versions,
			{ userId: "U_cy", handle: "cy" },
			await summaries.arrived(channelId),
		),
	).toBe(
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
	expect(await summaries.ask(channelId, versions, ana, await summaries.arrived(channelId))).toBe(
		"pending",
	);
	await fail();
	// Just after it failed: nothing more is asked of anyone's account yet.
	minutes(1);
	expect(await summaries.ask(channelId, versions, ana, await summaries.arrived(channelId))).toBe(
		"unavailable",
	);
	expect(await queued()).toHaveLength(1);
	// Ten minutes after: asked again, once, however often History is opened meanwhile.
	minutes(9);
	expect(await summaries.ask(channelId, versions, ana, await summaries.arrived(channelId))).toBe(
		"pending",
	);
	expect(await summaries.ask(channelId, versions, ana, await summaries.arrived(channelId))).toBe(
		"pending",
	);
	expect((await queued()).filter(job => job.state === "pending")).toHaveLength(1);
	expect(await queued()).toHaveLength(2);
	// A second failure waits twice as long.
	await fail();
	minutes(10);
	expect(await summaries.ask(channelId, versions, ana, await summaries.arrived(channelId))).toBe(
		"unavailable",
	);
	expect(await queued()).toHaveLength(2);
	minutes(10);
	expect(await summaries.ask(channelId, versions, ana, await summaries.arrived(channelId))).toBe(
		"pending",
	);
	expect(await queued()).toHaveLength(3);
	await storage.close();
});

it("never lets a retry for sessions a newer request has since asked about supersede that request's job", async () => {
	let now = new Date("2026-12-10T12:00:00Z");
	// The older viewer's check of their account is held until the newer request's job is queued.
	let held: PromiseWithResolvers<void> | undefined;
	let { storage, channelId, lease, summaries } = await history(async () => {
		await held?.promise;
		return undefined;
	}, () => now);
	let ana = { userId: "U_ana", handle: "ana" };
	let older = [{ id: "v1", sourceHash: "h1" }];
	let newer = [{ id: "v2", sourceHash: "h2" }, { id: "v1", sourceHash: "h1" }];
	expect(await summaries.ask(channelId, older, ana, await summaries.arrived(channelId))).toBe(
		"pending",
	);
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
	now = new Date(now.getTime() + 11 * 60_000);
	held = Promise.withResolvers<void>();
	let late = summaries.ask(channelId, older, ana, await summaries.arrived(channelId));
	// A newer session is asked about meanwhile: its job is History's latest.
	let gate = held;
	held = undefined;
	expect(await summaries.ask(channelId, newer, ana, await summaries.arrived(channelId))).toBe(
		"pending",
	);
	gate.resolve();
	// The older request, let go only now, queues nothing over it.
	expect(await late).toBe("unavailable");
	let jobs = (await storage.jobs.list(channelId, 10))!.jobs;
	expect(jobs.map(job => job.state).sort()).toEqual(["failed", "pending"]);
	expect(await summaries.ask(channelId, newer, ana, await summaries.arrived(channelId))).toBe(
		"pending",
	);
	await storage.close();
});

it("never lets a request that arrived before a newer one's job was queued, asking for the first time, supersede that job", async () => {
	// The older viewer's check of their account is held until the newer request's job is queued.
	let held: PromiseWithResolvers<void> | undefined;
	let { storage, channelId, summaries } = await history(async () => {
		await held?.promise;
		return undefined;
	});
	let ana = { userId: "U_ana", handle: "ana" };
	let older = [{ id: "v1", sourceHash: "h1" }];
	let newer = [{ id: "v2", sourceHash: "h2" }, { id: "v1", sourceHash: "h1" }];
	// The older request arrives, reads its sessions, and waits on its viewer's account.
	let olderArrived = await summaries.arrived(channelId);
	held = Promise.withResolvers<void>();
	let late = summaries.ask(channelId, older, ana, olderArrived);
	let gate = held;
	held = undefined;
	// A newer request arrives after it and queues its job first.
	expect(await summaries.ask(channelId, newer, ana, await summaries.arrived(channelId))).toBe(
		"pending",
	);
	gate.resolve();
	// The older one, let go only now, queues nothing over it.
	expect(await late).toBe("unavailable");
	let jobs = (await storage.jobs.list(channelId, 10))!.jobs;
	expect(jobs.map(job => job.state)).toEqual(["pending"]);
	expect(await summaries.ask(channelId, newer, ana, await summaries.arrived(channelId))).toBe(
		"pending",
	);
	await storage.close();
});
