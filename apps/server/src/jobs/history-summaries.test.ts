import { expect, it } from "bun:test";

import { HistorySummaries } from "./history-summaries";
import { JobRegistry } from "./registry";
import { JobService } from "./service";
import { versionSummaryDefinition } from "./version-summary";
import { MemoryStorage } from "../storage/memory/adapter";

import type { Payer } from "../ai/payer";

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
	/** The document's sessions without a summary, as a request reads them when it arrives. */
	let sessions = { current: [] as { id: string; sourceHash: string }[] };
	let read = async () => sessions.current;
	/** A viewer opens History on `versions`, the document's sessions now. */
	let ask = async (versions: { id: string; sourceHash: string }[], by: Payer) => {
		sessions.current = versions;
		return await summaries.ask(channelId, await summaries.arrive(channelId, read), by, read);
	};
	return { storage, channelId, lease, summaries, sessions, read, ask };
}

it("writes History's summaries on the accounts of whoever asked first, and a viewer with no account waits for those already on their way", async () => {
	let { storage, channelId, ask } = await history(new Map([["U_cy", "no-ai-account"]]));
	let versions = [{ id: "v1", sourceHash: "h1" }];
	let ana = { userId: "U_ana", handle: "ana" };
	let cy = { userId: "U_cy", handle: "cy" };
	// Cy has no AI account, and nobody has asked yet: they're told to add one.
	expect(await ask(versions, cy)).toBe(
		"no-ai-account",
	);
	expect((await storage.jobs.list(channelId, 10))!.jobs).toEqual([]);
	expect(await ask(versions, ana)).toBe(
		"pending",
	);
	// Ana's are on their way, so cy waits for them too, and pays for nothing.
	expect(await ask(versions, cy)).toBe(
		"pending",
	);
	let queued = (await storage.jobs.list(channelId, 10))!.jobs;
	expect(queued).toHaveLength(1);
	expect((await storage.jobs.get(channelId, queued[0]!.id))!.job.input).toMatchObject({
		payerId: "U_ana",
	});
	// Other sessions are another request: cy, with no account, is told so.
	expect(await ask([{ id: "v2", sourceHash: "h2" }], cy)).toBe("no-ai-account");
	await storage.close();
});

it("tells a viewer whose sign-in reaches no Copilot, under the Copilot SDK, that summaries are unavailable, and queues nothing on them", async () => {
	let { storage, channelId, ask } = await history(new Map([["U_cy", "unavailable"]]));
	let versions = [{ id: "v1", sourceHash: "h1" }];
	expect(await ask(versions, { userId: "U_cy", handle: "cy" })).toBe("unavailable");
	expect((await storage.jobs.list(channelId, 10))!.jobs).toEqual([]);
	await storage.close();
});

it("asks again for summaries whose job failed once a while has passed since, longer each time, and never while one is on its way", async () => {
	let now = new Date("2026-12-10T12:00:00Z");
	let { storage, channelId, lease, ask } = await history(new Map(), () => now);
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
	expect(await ask(versions, ana)).toBe(
		"pending",
	);
	await fail();
	// Just after it failed: nothing more is asked of anyone's account yet.
	minutes(1);
	expect(await ask(versions, ana)).toBe(
		"unavailable",
	);
	expect(await queued()).toHaveLength(1);
	// Ten minutes after: asked again, once, however often History is opened meanwhile.
	minutes(9);
	expect(await ask(versions, ana)).toBe(
		"pending",
	);
	expect(await ask(versions, ana)).toBe(
		"pending",
	);
	expect((await queued()).filter(job => job.state === "pending")).toHaveLength(1);
	expect(await queued()).toHaveLength(2);
	// A second failure waits twice as long.
	await fail();
	minutes(10);
	expect(await ask(versions, ana)).toBe(
		"unavailable",
	);
	expect(await queued()).toHaveLength(2);
	minutes(10);
	expect(await ask(versions, ana)).toBe(
		"pending",
	);
	expect(await queued()).toHaveLength(3);
	await storage.close();
});

it("never lets a retry for sessions a newer request has since asked about supersede that request's job", async () => {
	let now = new Date("2026-12-10T12:00:00Z");
	// The older viewer's check of their account is held until the newer request's job is queued.
	let gate = Promise.withResolvers<void>();
	let { storage, channelId, lease, summaries, sessions, read, ask } = await history(
		async userId => {
			if (userId === "U_bo") await gate.promise;
			return undefined;
		},
		() => now,
	);
	let ana = { userId: "U_ana", handle: "ana" };
	let bo = { userId: "U_bo", handle: "bo" };
	let older = [{ id: "v1", sourceHash: "h1" }];
	let newer = [{ id: "v2", sourceHash: "h2" }, { id: "v1", sourceHash: "h1" }];
	expect(await ask(older, ana)).toBe("pending");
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
	// The older request arrives, and waits on its viewer's account.
	sessions.current = older;
	let olderRequest = await summaries.arrive(channelId, read);
	let late = summaries.ask(channelId, olderRequest, bo, read);
	// A newer session is asked about meanwhile: its job is History's latest.
	expect(await ask(newer, ana)).toBe("pending");
	gate.resolve();
	// The older request, let go only now, queues nothing over it: read again, its sessions are the
	// newer ones, whose job it then waits for.
	expect(await late).toBe("pending");
	let jobs = (await storage.jobs.list(channelId, 10))!.jobs;
	expect(jobs.map(job => job.state).sort()).toEqual(["failed", "pending"]);
	let pending = jobs.find(job => job.state === "pending")!;
	expect((await storage.jobs.get(channelId, pending.id))!.job.input).toMatchObject({
		versions: newer,
	});
	await storage.close();
});

it("never lets a request that arrived before a newer one's job was queued, asking for the first time, supersede that job", async () => {
	// The older viewer's check of their account is held until the newer request's job is queued.
	let gate = Promise.withResolvers<void>();
	let { storage, channelId, summaries, sessions, read, ask } = await history(async userId => {
		if (userId === "U_bo") await gate.promise;
		return undefined;
	});
	let ana = { userId: "U_ana", handle: "ana" };
	let bo = { userId: "U_bo", handle: "bo" };
	let older = [{ id: "v1", sourceHash: "h1" }];
	let newer = [{ id: "v2", sourceHash: "h2" }, { id: "v1", sourceHash: "h1" }];
	// The older request arrives, reads its sessions, and waits on its viewer's account.
	sessions.current = older;
	let olderRequest = await summaries.arrive(channelId, read);
	let late = summaries.ask(channelId, olderRequest, bo, read);
	// A newer request arrives after it and queues its job first.
	expect(await ask(newer, ana)).toBe("pending");
	gate.resolve();
	// The older one, let go only now, queues nothing over it, and waits for the newer job.
	expect(await late).toBe("pending");
	let jobs = (await storage.jobs.list(channelId, 10))!.jobs;
	expect(jobs.map(job => job.state)).toEqual(["pending"]);
	expect((await storage.jobs.get(channelId, jobs[0]!.id))!.job.input).toMatchObject({
		versions: newer,
	});
	await storage.close();
});

it("queues the newer of two requests that arrived at the same point, even when the older one queues its job first", async () => {
	let { storage, channelId, summaries, sessions, read } = await history(new Map());
	let ana = { userId: "U_ana", handle: "ana" };
	let older = [{ id: "v1", sourceHash: "h1" }];
	let newer = [{ id: "v2", sourceHash: "h2" }, { id: "v1", sourceHash: "h1" }];
	// Both arrive before either queues anything: the older reads its sessions, then an edit lands,
	// and the newer reads the newer sessions.
	sessions.current = older;
	let olderRequest = await summaries.arrive(channelId, read);
	sessions.current = newer;
	let newerRequest = await summaries.arrive(channelId, read);
	expect(newerRequest.arrived).toBe(olderRequest.arrived);
	// The older queues first; the newer is still queued, never dropped.
	expect(await summaries.ask(channelId, olderRequest, ana, read)).toBe("pending");
	expect(await summaries.ask(channelId, newerRequest, ana, read)).toBe("pending");
	let jobs = (await storage.jobs.list(channelId, 10))!.jobs;
	expect(jobs.map(job => job.state).sort()).toEqual(["pending", "superseded"]);
	let pending = jobs.find(job => job.state === "pending")!;
	expect((await storage.jobs.get(channelId, pending.id))!.job.input).toMatchObject({
		versions: newer,
	});
	await storage.close();
});
