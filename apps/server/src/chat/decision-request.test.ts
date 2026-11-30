/**
 * A turn that hands a person's saved Decision answer to the Planner is that person's request, as a
 * turn their Chat message starts is: it may create documents, and work with the ones this document
 * created, for them alone, while the turn runs and their answer stands. A turn no person asked
 * for, a background job's and one that was stopped are refused.
 */
import { expect, test } from "bun:test";

import * as Chat from "./service";
import { harness, installJobCleanup, JOB, until } from "./job.test-fixtures";
import { createNewDocument } from "../agent/new-documents";
import { documentTools } from "../agent/tools";

import type { AuthenticatedSession } from "../auth/session";
import type { NewDocumentDeps, NewDocumentRequest } from "../agent/new-documents";
import type { OrchestrateRequest } from "../agent/orchestrate";

installJobCleanup();

const DRAFT = {
	idempotencyKey: "settings-page",
	title: "Settings page",
	brief: {
		goal: "Add the settings page.",
		constraints: [],
		settledDecisions: [],
		openQuestions: [],
		repositoryFindings: [],
	},
	document: "# Settings page\n",
};

const REFUSED = {
	create_document: {
		ok: false,
		reason: "member-request-required",
		message:
			"Only a turn a person asked for in Chat or by answering a Decision can create documents.",
	},
	orchestrate: {
		ok: false,
		reason: "member-request-required",
		message: "Only a turn a person asked for in Chat or by answering a Decision can work with "
			+ "created documents.",
	},
};

/** A room whose Planner records who it creates and orchestrates for, as `main.ts` would act. */
function room() {
	let h = harness();
	// As `serverInstruction` opens it: a turn nobody typed claims no Planner owner, and runs under
	// the one the document has.
	h.context.claimantSessionId = undefined;
	Object.assign(h.context.auth.storage.channels, {
		readAgent: async () => ({
			agent: { ownerSessionId: "session", generation: 1, summary: "", transcriptCursor: 0 },
		}),
	});
	let creators: unknown[] = [];
	h.context.createDocument = async (request: Omit<NewDocumentRequest, "sourceId">) => {
		creators.push(request.creator);
		await request.announce({ id: "doc-2", title: "Settings page", path: "/d/settings-page" });
		return {
			ok: true,
			document: { id: "doc-2", title: "Settings page", url: "https://chopin.test/d" },
			next: "done",
		};
	};
	h.context.orchestrate = async (request: Omit<OrchestrateRequest, "sourceId">) => {
		creators.push(request.creator);
		return { ok: true, operation: "list", documents: [] };
	};
	return { ...h, creators };
}

/** The Planner's tool as its model calls it in the room's running turn. */
async function call(context: Chat.Room, name: "create_document" | "orchestrate", input: unknown) {
	let text = await documentTools[name].execute!(input as never, {
		context: { room: Chat.documentRoom(context) },
		toolCallId: "call",
		messages: [],
	} as never);
	return JSON.parse(String(text)) as unknown;
}

function saver(handle: string, stands = () => true): Chat.Requester {
	return { userId: `U_${handle}`, handle, claimantSessionId: `session-${handle}`, stands };
}

/** Starts the turn that hands a saved answer to the Planner, as `answerInstruction` has it. */
async function answered(h: ReturnType<typeof room>, requester?: Chat.Requester) {
	let started = h.prompts.length;
	await Chat.instruct(
		h.context,
		"chopin",
		"A decision you asked people in Decisions has a saved answer. Act on it now.",
		'@ana answered "Split the app?"',
		{ notice: crypto.randomUUID(), ...(requester ? { requester } : {}) },
	);
	await until(() => h.prompts.length > started);
}

async function finish(h: ReturnType<typeof room>) {
	h.emit("session.idle");
	await until(() => !h.chat.busy);
}

test("a turn a person's Decision save started creates documents and works with created ones as that person", async () => {
	let h = room();
	await answered(h, saver("ana"));

	expect(await call(h.context, "create_document", DRAFT)).toMatchObject({ ok: true });
	expect(await call(h.context, "orchestrate", { operation: "list" })).toMatchObject({ ok: true });

	let ana = { userId: "U_ana", handle: "ana", claimantSessionId: "session-ana" };
	expect(h.creators).toEqual([ana, ana]);
	expect(h.chat.entries.at(-1)).toMatchObject({
		author: { kind: "system" },
		text: "chopin created Settings page for @ana.",
	});
	await finish(h);
});

test("a turn handing over an answer no person saved here is refused, as one nobody asked for is", async () => {
	let h = room();
	// An agent's answer, through `/mcp` or another document's `orchestrate`, or one after a restart.
	await answered(h);

	expect(await call(h.context, "create_document", DRAFT)).toEqual(REFUSED.create_document);
	expect(await call(h.context, "orchestrate", { operation: "list" })).toEqual(REFUSED.orchestrate);
	expect(h.creators).toEqual([]);
	await finish(h);
});

test("once the saved answer is reopened or saved again, the turn is no longer that person's", async () => {
	let h = room();
	let stands = true;
	await answered(h, saver("ana", () => stands));
	stands = false;

	expect(await call(h.context, "create_document", DRAFT)).toEqual(REFUSED.create_document);
	expect(h.creators).toEqual([]);
	await finish(h);
});

test("a stopped turn, and the turn after it, no longer act for the person who saved", async () => {
	let h = room();
	await answered(h, saver("ana"));
	h.chat.turnController!.abort();

	expect(await call(h.context, "orchestrate", { operation: "list" })).toEqual(REFUSED.orchestrate);
	await until(() => !h.chat.busy);

	await answered(h);
	expect(await call(h.context, "create_document", DRAFT)).toEqual(REFUSED.create_document);
	expect(h.creators).toEqual([]);
	await finish(h);
});

test("a background job's turn is refused, whatever started it", async () => {
	let h = room();
	let job = Chat.job(h.context, JOB, "job prompt", "session");
	await until(() => h.prompts.length === 1);

	expect(await call(h.context, "create_document", DRAFT)).toEqual(REFUSED.create_document);
	expect(await call(h.context, "orchestrate", { operation: "list" })).toEqual(REFUSED.orchestrate);
	expect(h.creators).toEqual([]);
	h.emit("session.idle");
	await job;
});

test("the saver's own access is checked when the tool runs, never the Planner owner's", async () => {
	let h = room();
	let asked: Array<[string, string | undefined]> = [];
	let source = {
		id: "room",
		repositoryId: "repo",
		repositoryOwner: "owner",
		repositoryName: "repo",
	};
	let deps = {
		channel: async () => source,
		deleting: () => false,
		login: async (userId: string, sessionId?: string) => {
			asked.push([userId, sessionId]);
			return {
				user: { id: userId, login: userId.slice(2), avatarUrl: "" },
			} as AuthenticatedSession;
		},
		// The owner could push; the person who saved can only read.
		repository: async (login: AuthenticatedSession) => ({
			id: "repo",
			permissions: { pull: true, push: login.user.id === "U_owner", admin: false },
		}),
	} as unknown as NewDocumentDeps;
	h.context.createDocument = request => createNewDocument(deps, { ...request, sourceId: "room" });
	await answered(h, saver("lee"));

	expect(await call(h.context, "create_document", DRAFT)).toMatchObject({
		ok: false,
		reason: "repository-forbidden",
	});
	expect(asked).toEqual([["U_lee", "session-lee"]]);
	await finish(h);
});
