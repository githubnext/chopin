import { describe, expect, it } from "bun:test";

import { MemoryStorage } from "../storage/memory/adapter";
import { JobExecutionError } from "./registry";
import { jobPayer, workerCredential } from "./worker-payer";

import type { Chat as Wire } from "@chopin/protocol";
import type { AuthenticatedSession } from "../auth/session";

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
	it("runs a job that names whoever caused it on their accounts, whoever edited the document", async () => {
		let { store, record, job } = await storage();
		await record(1, 1, "U_ana");
		expect(await jobPayer(job("document-summary", { revision: 1, payerId: "U_bo" }), store))
			.toEqual({ userId: "U_bo", handle: "bo" });
		expect(
			await jobPayer(
				job("version-summary", { generatorVersion: 1, versions: [], payerId: "U_cy" }),
				store,
			),
		)
			.toEqual({ userId: "U_cy", handle: "cy" });
	});

	it("writes a description that names nobody on the accounts of the latest person who edited the document by its revision", async () => {
		let { store, record, job } = await storage();
		await record(1, 1, "U_ana");
		await record(2, 2, "U_cy");
		await record(3, 3);
		await record(4, 4, "U_bo");
		expect(await jobPayer(job("document-summary", { revision: 3 }), store))
			.toEqual({ userId: "U_cy", handle: "cy" });
	});

	it("names nobody for a description of a document no person ever edited", async () => {
		let { store, record, job } = await storage();
		await record(1, 1);
		expect(await jobPayer(job("document-summary", { revision: 1 }), store)).toBeUndefined();
	});

	it("writes History's summaries that name nobody on the accounts of the newest person summarised", async () => {
		let { store, record, job } = await storage();
		let first = await record(1, 1, "U_ana");
		let second = await record(2, 5, "U_cy");
		let chopins = await record(3, 9);
		let versions = [first!, second!, chopins!].map(({ id, sourceHash }) => ({ id, sourceHash }));
		expect(await jobPayer(job("version-summary", { generatorVersion: 1, versions }), store))
			.toEqual({ userId: "U_cy", handle: "cy" });
	});

	it("names nobody for work of a kind nobody asks for", async () => {
		let { store, job } = await storage();
		expect(await jobPayer(job("research-brief", { offerId: "offer" }), store)).toBeUndefined();
	});
});

describe("whose GitHub sign-in a worker's GitHub calls run on", () => {
	let binding = {
		token: "ghu_owner",
		ownerSessionId: "owner-session",
		ownerGeneration: 1,
		credentialRevision: 1,
		expiresAt: new Date(NOW.getTime() + 60_000),
		signal: new AbortController().signal,
		revalidate: async () => true,
	};
	function sessions(signedIn: Record<string, string>) {
		let live = new Set(Object.keys(signedIn).map(userId => `session-${userId}`));
		return {
			live,
			sessions: {
				forUser: async (userId: string) =>
					signedIn[userId]
						? ({
							session: { id: `session-${userId}` },
							access: { token: signedIn[userId] },
						}) as unknown as AuthenticatedSession
						: undefined,
				isLive: (id: string) => live.has(id),
			},
		};
	}
	let bo = { userId: "U_bo", handle: "bo" };

	it("runs them on the payer's own sign-in where work runs on whoever caused it, and stops once they sign out", async () => {
		let { live, sessions: signed } = sessions({ U_bo: "ghu_bo" });
		let credential = await workerCredential(binding, bo, true, signed);
		expect(credential.token).toBe("ghu_bo");
		expect(await credential.authorize()).toBe(true);
		live.clear();
		expect(await credential.authorize()).toBe(false);
	});

	it("gives a payer who isn't signed in no token, never the Planner owner's", async () => {
		let credential = await workerCredential(binding, bo, true, sessions({}).sessions);
		expect(credential.token).toBeUndefined();
		expect(credential.payer).toEqual(bo);
	});

	it("runs them on the Planner owner's where work doesn't run on whoever caused it", async () => {
		let credential = await workerCredential(
			binding,
			bo,
			false,
			sessions({ U_bo: "ghu_bo" }).sessions,
		);
		expect(credential.token).toBe("ghu_owner");
	});
});

describe("the model a worker runs, from its payer's own accounts", () => {
	let binding = {
		token: "ghu_owner",
		ownerSessionId: "owner-session",
		ownerGeneration: 1,
		credentialRevision: 1,
		expiresAt: new Date(NOW.getTime() + 60_000),
		signal: new AbortController().signal,
		revalidate: async () => true,
	};
	let sessions = { forUser: async () => undefined, isLive: () => false };
	let bo = { userId: "U_bo", handle: "bo" };
	let opus = { id: "github-copilot/claude-opus-5.5", name: "Claude Opus 5.5" };
	let sol = { id: "github-copilot/gpt-6.1-sol", name: "GPT-6.1 Sol" };

	it("is the operator's where their accounts offer it, else their default, else their first", async () => {
		let named = async (own: Parameters<typeof workerCredential>[4]) =>
			(await workerCredential(binding, bo, true, sessions, own)).model!;
		expect((await named({ own: { models: [opus, sol] } }))(opus.id)).toBe(opus.id);
		expect((await named({ own: { models: [opus, sol], default: { model: sol.id } } }))(""))
			.toBe(sol.id);
		expect((await named({ own: { models: [sol], default: { model: sol.id } } }))(opus.id))
			.toBe(sol.id);
		expect((await named({ own: { models: [sol, opus] } }))("github-copilot/unlisted")).toBe(sol.id);
	});

	it("fails the work cleanly where their models can't be listed", async () => {
		let unread = await workerCredential(binding, bo, true, sessions, { own: undefined });
		expect(() => unread.model!("")).toThrow(JobExecutionError);
		expect(() => unread.model!("")).toThrow("models-unread");
		expect((await workerCredential(binding, bo, true, sessions)).model).toBeUndefined();
	});

	it("goes as it is under the Copilot SDK where their Copilot's list can't be read for a moment, as a Chat turn's does", async () => {
		let blip = await workerCredential(binding, bo, true, sessions, {
			own: undefined,
			copilot: true,
		});
		expect(blip.model!(opus.id)).toBe(opus.id);
		expect(blip.model!("")).toBe("");
		// Where it is read, it names one their Copilot offers.
		let read = await workerCredential(binding, bo, true, sessions, {
			own: { models: [sol], default: { model: sol.id } },
			copilot: true,
		});
		expect(read.model!(opus.id)).toBe(sol.id);
	});

	it("is, for the machine's own person, the operator's only where their catalog offers it, else their default, and none where it can't be read", async () => {
		let named = async (own: Wire.ModelCatalog | undefined) =>
			(await workerCredential(binding, bo, true, sessions, { own, linkOwn: true })).model!;
		// An operator model on a provider they don't hold is never sent: their own default runs.
		expect((await named({ models: [sol], default: { model: sol.id } }))(opus.id)).toBe(sol.id);
		expect((await named({ models: [opus, sol], default: { model: sol.id } }))(opus.id))
			.toBe(opus.id);
		// Their client runs its own default for a turn that names none.
		expect((await named(undefined))(opus.id)).toBe("");
	});
});
