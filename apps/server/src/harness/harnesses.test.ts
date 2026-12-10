import { afterEach, expect, it, setSystemTime } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	creditLimit,
	harnesses,
	harnessFor,
	plannerCatalog,
	plannerCommands,
	plannerOffered,
	plannerOfferIncoming,
	plannerOfferKnown,
	plannerRanWithoutOffer,
	plannerSteers,
	registerCredential,
	shutdownHarnesses,
} from "./harnesses";
import { attachLink } from "./remote/registry";

import type { RuntimeClient } from "./copilot-sdk/runtime";
import type { AgentLink } from "./remote/link";

afterEach(shutdownHarnesses);

it("keeps the AI credit limit a session was registered with as its worker asked, below Copilot's minimum too", () => {
	let small = registerCredential("small-worker", () => "token", 4);
	let unlimited = registerCredential("unlimited-worker", () => "token");
	try {
		// Raised to Copilot's minimum only where the Copilot SDK opens its session: never here.
		expect(creditLimit("small-worker")).toEqual({ maxAiCredits: 4 });
		expect(creditLimit("unlimited-worker")).toBeUndefined();
	} finally {
		small();
		unlimited();
	}
	expect(creditLimit("small-worker")).toBeUndefined();
});

it("selects the tested Copilot SDK, Atomic, and remote harnesses", () => {
	expect(Object.keys(harnesses)).toEqual(["copilot-sdk", "atomic", "remote"]);
	expect(harnessFor({ harness: "copilot-sdk" }).harnessId).toBe("copilot-sdk");
	expect(() => harnessFor({ harness: "not-installed" })).toThrow("Unknown harness: not-installed");
});

it("takes a message while a turn runs on Atomic, and on a remote client only if it offered steer-turn", () => {
	expect(plannerSteers("doc")).toBe(false);
	harnessFor({ harness: "atomic", harnessAuth: "ai-gateway", host: "127.0.0.1" });
	expect(plannerSteers("doc")).toBe(true);
	shutdownHarnesses();
});

it("refuses a message while a turn runs on the Copilot SDK, which names no way to take one", () => {
	harnessFor({ harness: "copilot-sdk" });
	expect(plannerSteers("doc")).toBe(false);
});

it("takes a message for a remote Planner only while its attached client offered steer-turn", () => {
	harnessFor({ harness: "remote" });
	expect(plannerSteers("doc")).toBe(false);
	let release = attachLink("doc", { steers: false } as unknown as AgentLink);
	expect(plannerSteers("doc")).toBe(false);
	release();
	release = attachLink("doc", { steers: true } as unknown as AgentLink);
	expect(plannerSteers("doc")).toBe(true);
	expect(plannerSteers("another")).toBe(false);
	release();
});

it("refuses host-login fallback on public binds but accepts it on loopback", () => {
	for (let host of ["0.0.0.0", "::", "192.168.1.2", "localhost.example"]) {
		expect(() => harnessFor({ harness: "copilot-sdk", harnessAuth: "auto", host }))
			.toThrow("requires a loopback SERVER_HOST");
	}
	for (let host of ["127.0.0.1", "127.42.0.1", "localhost", "::1", "[::1]"]) {
		expect(harnessFor({ harness: "copilot-sdk", harnessAuth: "auto", host }).harnessId)
			.toBe("copilot-sdk");
	}
	expect(harnessFor({ harness: "copilot-sdk", harnessAuth: "direct", host: "0.0.0.0" }).harnessId)
		.toBe("copilot-sdk");
	expect(() => harnessFor({ harness: "unknown", harnessAuth: "auto", host: "127.0.0.1" }))
		.toThrow("Unknown harness: unknown");
});

it("refuses pi, which is no longer a harness", () => {
	expect(() => harnessFor({ harness: "pi", harnessAuth: "ai-gateway", host: "127.0.0.1" }))
		.toThrow("Unknown harness: pi");
});

it("requires an explicit, Atomic-supported auth mode and refuses direct or unknown modes", () => {
	expect(() => harnessFor({ harness: "atomic", host: "127.0.0.1" }))
		.toThrow("HARNESS_AUTH is required for harness atomic");
	for (let harnessAuth of ["direct", "openai", "custom", "bogus"]) {
		expect(() => harnessFor({ harness: "atomic", harnessAuth, host: "127.0.0.1" }))
			.toThrow(`HARNESS_AUTH ${harnessAuth} is not a supported atomic authentication mode`);
	}
	expect(harnessFor({ harness: "atomic", harnessAuth: "auto", host: "::1" }).harnessId)
		.toBe("atomic");
});

it("refuses Atomic's host-login auto mode on a non-loopback bind but accepts ai-gateway", () => {
	for (let host of ["0.0.0.0", "::", "192.168.1.2", "localhost.example"]) {
		expect(() => harnessFor({ harness: "atomic", harnessAuth: "auto", host }))
			.toThrow("HARNESS_AUTH for atomic on a non-loopback SERVER_HOST must be ai-gateway");
	}
	expect(harnessFor({ harness: "atomic", harnessAuth: "ai-gateway", host: "0.0.0.0" }).harnessId)
		.toBe("atomic");
});

it("accepts the remote harness on any bind without HARNESS_AUTH, and refuses one", () => {
	for (let host of ["0.0.0.0", "::", "192.168.1.2", "127.0.0.1"]) {
		expect(harnessFor({ harness: "remote", host }).harnessId).toBe("remote");
		expect(() => harnessFor({ harness: "remote", harnessAuth: "ai-gateway", host }))
			.toThrow("HARNESS_AUTH does not apply to HARNESS=remote");
	}
	expect(() => harnessFor({ harness: "remote", harnessExtensions: [tmpdir()] }))
		.toThrow("HARNESS_EXTENSIONS requires HARNESS=atomic, not remote");
});

it("accepts only existing absolute extension paths, and only for the atomic harness", () => {
	let atomic = { harness: "atomic", harnessAuth: "auto", host: "127.0.0.1" };
	expect(() => harnessFor({ ...atomic, harnessExtensions: ["relative/package"] }))
		.toThrow("HARNESS_EXTENSIONS path relative/package must be absolute");
	let missing = join(tmpdir(), `chopin-missing-${crypto.randomUUID()}`);
	expect(() => harnessFor({ ...atomic, harnessExtensions: [missing] }))
		.toThrow(`HARNESS_EXTENSIONS path ${missing} does not exist`);
	expect(() => harnessFor({ harness: "copilot-sdk", harnessExtensions: [tmpdir()] }))
		.toThrow("HARNESS_EXTENSIONS requires HARNESS=atomic, not copilot-sdk");
	expect(harnessFor({ ...atomic, harnessExtensions: [tmpdir()] }).harnessId).toBe("atomic");
});

it("registers credentials per session without reuse or rewriting", () => {
	let token = "session-token";
	let release = registerCredential("session-id", () => token);
	expect(() => registerCredential("session-id", () => "other")).toThrow("already registered");
	try {
		token = "rotated-token";
	} finally {
		release();
	}
	let again = registerCredential("session-id", () => token);
	again();
});

it("offers no choice of model where the harness cannot honor one", async () => {
	// A Copilot SDK Planner with no owner to list models for, no harness chosen yet, and an unknown
	// one offer nothing.
	harnessFor({ harness: "copilot-sdk" });
	expect(await plannerCatalog("copilot-sdk", "channel", "gpt-5")).toBeUndefined();
	expect(await plannerCatalog("not-installed", "channel", undefined)).toBeUndefined();
	await shutdownHarnesses();
	expect(await plannerCatalog("atomic", "channel", "stub/model")).toBeUndefined();
});

it("offers a Copilot SDK Planner the models of the document's Planner owner, from when it has one", async () => {
	let real = harnesses["copilot-sdk"];
	let asked: string[] = [];
	let listed = [{ id: "gpt-5", name: "GPT-5" }];
	let client: RuntimeClient = {
		async start() {},
		async stop() {
			return [];
		},
		async forceStop() {},
		async createSession() {
			throw new Error("no session is opened to list models");
		},
		async deleteSession() {},
		rpc: {
			models: {
				async list({ gitHubToken }) {
					asked.push(gitHubToken!);
					return { models: listed };
				},
			},
		},
	};
	harnesses["copilot-sdk"] = settings =>
		real({ ...settings, connect: () => ({ client, cleanup() {} }) });
	let token: string | undefined;
	let changes = 0;
	let owner = { token: async () => token, changed: () => changes++ };
	try {
		harnessFor({ harness: "copilot-sdk" });
		// Nobody owns the document's Planner yet: nothing to list, and nothing is asked.
		expect(await plannerCatalog("copilot-sdk", "doc", "gpt-5", owner)).toBeUndefined();
		expect(asked).toEqual([]);
		// Its first turn claims it: the owner's models, and the room is told of them.
		token = "ghu_owner";
		let catalog = {
			models: [{ id: "gpt-5", name: "GPT-5", inputTypes: ["text"] }],
			default: { model: "gpt-5" },
		};
		expect(await plannerCatalog("copilot-sdk", "doc", "gpt-5", owner)).toEqual(catalog);
		expect(asked).toEqual(["ghu_owner"]);
		expect(changes).toBe(1);
		// Held a minute for the document: the owner is not looked up again, and the room not told.
		token = "ghu_next";
		expect(await plannerCatalog("copilot-sdk", "doc", "gpt-5", owner)).toEqual(catalog);
		expect(asked).toEqual(["ghu_owner"]);
		expect(changes).toBe(1);
		// Read again after it: the same list says nothing new; a changed one tells the room.
		setSystemTime(new Date(Date.now() + 61_000));
		expect(await plannerCatalog("copilot-sdk", "doc", "gpt-5", owner)).toEqual(catalog);
		expect(asked).toEqual(["ghu_owner", "ghu_next"]);
		expect(changes).toBe(1);
		listed = [...listed, { id: "gpt-5-mini", name: "GPT-5 mini" }];
		setSystemTime(new Date(Date.now() + 122_000));
		expect((await plannerCatalog("copilot-sdk", "doc", "gpt-5", owner))?.models).toHaveLength(2);
		expect(changes).toBe(2);
	} finally {
		setSystemTime();
		harnesses["copilot-sdk"] = real;
	}
});

it("offers a remote Planner only what the client attached to the document reported", async () => {
	let reported: { models?: { available: Array<{ id: string; name: string }> } } | undefined;
	let link = {
		get catalog() {
			return reported;
		},
	} as unknown as AgentLink;
	// Nothing is attached, or a client from before the catalog is: no picker.
	expect(await plannerCatalog("remote", "doc-a", undefined)).toBeUndefined();
	let detach = attachLink("doc-a", link);
	expect(await plannerCatalog("remote", "doc-a", undefined)).toBeUndefined();
	reported = { models: { available: [{ id: "acme/large", name: "Large" }] } };
	expect(await plannerCatalog("remote", "doc-a", undefined)).toEqual({
		models: [{ id: "acme/large", name: "Large" }],
	});
	// Another document's client is not this document's.
	expect(await plannerCatalog("remote", "doc-b", undefined)).toBeUndefined();
	detach();
	expect(await plannerCatalog("remote", "doc-a", undefined)).toBeUndefined();
});

it("offers a remote Planner's commands only from the client attached to that document, and none once it leaves", async () => {
	let repository = { owner: "acme", name: "plans" };
	let reportedByA: { commands?: Array<{ name: string; kind: string; description?: string }> } = {
		commands: [
			{ name: "skill:notes", kind: "skill", description: "Take notes" },
			{ name: "review", kind: "prompt" },
			{ name: "review", kind: "prompt" },
		],
	};
	// What each client last reported: its commands are its own, whatever accounts its models were of.
	let machineA = {
		get catalog() {
			return undefined;
		},
		get lastReport() {
			return reportedByA;
		},
	} as unknown as AgentLink;
	let machineB = {
		get lastReport() {
			return { models: { available: [] } };
		},
	} as unknown as AgentLink;
	expect(await plannerCommands("remote", "doc-a", repository)).toBeUndefined();
	let detachA = attachLink("doc-a", machineA);
	// Exactly as the client reported them, a repeated entry included.
	expect(await plannerCommands("remote", "doc-a", repository)).toEqual([
		{ name: "skill:notes", kind: "skill", description: "Take notes" },
		{ name: "review", kind: "prompt" },
		{ name: "review", kind: "prompt" },
	]);
	// Another document's machine is not this document's.
	expect(await plannerCommands("remote", "doc-b", repository)).toBeUndefined();
	detachA();
	expect(await plannerCommands("remote", "doc-a", repository)).toBeUndefined();
	// A different machine takes the document over: it never inherits the first one's commands.
	let detachB = attachLink("doc-a", machineB);
	expect(await plannerCommands("remote", "doc-a", repository)).toBeUndefined();
	detachB();
	// An older client reports no commands at all.
	let older = attachLink("doc-a", { lastReport: undefined } as unknown as AgentLink);
	expect(await plannerCommands("remote", "doc-a", repository)).toBeUndefined();
	older();
	// A harness that reports none offers none.
	harnessFor({ harness: "copilot-sdk" });
	expect(await plannerCommands("copilot-sdk", "doc-a", repository)).toBeUndefined();
	await shutdownHarnesses();
});

it("knows what a remote Planner offers only from an attached client that has reported, or never will", () => {
	let pending = true;
	let link = {
		get catalogPending() {
			return pending;
		},
	} as unknown as AgentLink;
	// Nobody is attached, or the client has yet to say: nothing can be said of a saved choice.
	expect(plannerOfferKnown("remote", "doc-a")).toBe(false);
	let detach = attachLink("doc-a", link);
	expect(plannerOfferKnown("remote", "doc-a")).toBe(false);
	pending = false;
	expect(plannerOfferKnown("remote", "doc-a")).toBe(true);
	// Another document's client is not this document's.
	expect(plannerOfferKnown("remote", "doc-b")).toBe(false);
	detach();
	expect(plannerOfferKnown("remote", "doc-a")).toBe(false);
	// Every other harness knows what it offers, which may be nothing.
	for (let harness of ["copilot-sdk", "atomic", "not-installed"]) {
		expect(plannerOfferKnown(harness, "doc-a")).toBe(true);
	}
});

it("says a remote Planner's models are on their way only while a machine may be starting it or its client has yet to report them, never while it is held away", () => {
	let pending = true;
	let link = {
		get catalogPending() {
			return pending;
		},
	} as unknown as AgentLink;
	// Nobody holds it and nobody is attached: a machine may be starting it.
	expect(plannerOfferIncoming("remote", "doc-a", false)).toBe(true);
	// Held while its client is away (a deploy's hand-over window): what it offered was already told.
	expect(plannerOfferIncoming("remote", "doc-a", true)).toBe(false);
	let detach = attachLink("doc-a", link);
	// Attached, it is the client's word: on their way until it reports, then not.
	expect(plannerOfferIncoming("remote", "doc-a", true)).toBe(true);
	pending = false;
	expect(plannerOfferIncoming("remote", "doc-a", true)).toBe(false);
	expect(plannerOfferIncoming("remote", "doc-a", false)).toBe(false);
	detach();
	for (let harness of ["copilot-sdk", "atomic"]) {
		expect(plannerOfferIncoming(harness, "doc-a", false)).toBe(false);
	}
});

it("settles a remote Planner's wait for a catalog when a turn ran without it, for that document's client alone", () => {
	let pending = true;
	let link = {
		get catalogPending() {
			return pending;
		},
		settleWithoutCatalog() {
			pending = false;
		},
	} as unknown as AgentLink;
	// Nothing is attached: nothing to settle, and nothing becomes known.
	expect(plannerRanWithoutOffer("remote", "doc-a")).toBe(false);
	expect(plannerOfferKnown("remote", "doc-a")).toBe(false);
	let detach = attachLink("doc-a", link);
	expect(plannerRanWithoutOffer("remote", "doc-b")).toBe(false);
	expect(plannerOfferKnown("remote", "doc-a")).toBe(false);
	expect(plannerRanWithoutOffer("remote", "doc-a")).toBe(true);
	expect(plannerOfferKnown("remote", "doc-a")).toBe(true);
	// The client leaves: what it fell back on goes with it.
	detach();
	expect(plannerOfferKnown("remote", "doc-a")).toBe(false);
	// Every other harness knew what it offers all along, so there is nothing to settle.
	for (let harness of ["copilot-sdk", "atomic", "not-installed"]) {
		expect(plannerRanWithoutOffer(harness, "doc-a")).toBe(false);
	}
});

it("offers an Atomic Planner the models of its own runtime, once the harness is selected", async () => {
	harnessFor({ harness: "atomic", harnessAuth: "ai-gateway", host: "127.0.0.1" });
	let catalog = await plannerCatalog("atomic", "channel", undefined);
	expect(catalog).toBeDefined();
	// Gateway authentication offers only the gateway's models, and none has a default here.
	expect(catalog!.models.every(model => model.provider?.id === "vercel-ai-gateway")).toBe(true);
	expect(catalog!.default).toBeUndefined();
});

it("holds a turn until an attached remote client reports what it offers, and no longer than its bound", async () => {
	let pending = true;
	let reported = Promise.withResolvers<void>();
	let link = {
		get catalogPending() {
			return pending;
		},
		get offered() {
			return reported.promise;
		},
	} as unknown as AgentLink;
	// Nothing attached, and every other harness: nothing to wait for.
	await plannerOffered("remote", "doc-a", 60_000);
	for (let harness of ["copilot-sdk", "atomic"]) await plannerOffered(harness, "doc-a", 60_000);
	let detach = attachLink("doc-a", link);
	try {
		let done = false;
		let waiting = plannerOffered("remote", "doc-a", 60_000).then(() => done = true);
		await Bun.sleep(10);
		expect(done).toBe(false);
		pending = false;
		reported.resolve();
		await waiting;
		// A client that has yet to report and never does holds the turn only until the bound.
		pending = true;
		let silent = { catalogPending: true, offered: new Promise<void>(() => {}) };
		detach();
		detach = attachLink("doc-a", silent as unknown as AgentLink);
		let started = Date.now();
		await plannerOffered("remote", "doc-a", 30);
		expect(Date.now() - started).toBeGreaterThanOrEqual(25);
	} finally {
		detach();
	}
});
