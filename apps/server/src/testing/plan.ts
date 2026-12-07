import { createHash } from "node:crypto";
import {
	$createParagraphNode,
	$createTextNode,
	$getRoot,
	$isParagraphNode,
	$nodesOfType,
} from "lexical";
import * as Y from "yjs";
import { CalloutNode, ulid } from "@chopin/dialect";
import * as Question from "@chopin/question";

import * as Room from "../plan/room";
import * as Service from "../plan/service";
import { MemoryStorage } from "../storage/memory/adapter";

import type { Server } from "bun";
import type { Definition } from "@chopin/question";
import type { JsonValue } from "../storage/model";
import type { SocketData } from "../wire";

export type SeedState = {
	graph?: import("../tasks/graphs").Graph;
	builds?: import("@chopin/protocol/implementation").BuildRequest[];
	lifecycle?: import("../tasks/lifecycle").Lifecycle;
	/** The run an agent claimed for the latest build. */
	execution?: import("../tasks/graphs").Run;
	revision?: number;
	/** The plan's draft or ready mark, as the sidecar keeps it. */
	planState?: import("../tasks/plan-state").PlanState;
	questions?: unknown[];
	openQuestions?: unknown[];
	threads?: unknown[];
	transcript?: unknown[];
	parent?: string;
	/** Seed the sidecar marker of a decision's page. */
	questionPage?: { recordId: string };
};

export function storedQuestion(definition: Definition): number[] {
	return [...Question.create(definition).toBinary()];
}

export async function storedDocument(source: string) {
	let document = await Room.create(source);
	try {
		return {
			epoch: document.epoch,
			source: Room.project(document),
			update: Y.encodeStateAsUpdate(document.doc),
		};
	} finally {
		document.doc.destroy();
	}
}

/** Reproduce the direct-text shape written by the original callout client. */
export async function storedLegacyCallout(source: string) {
	let document = await Room.create(source);
	try {
		document.editor.update(
			() => {
				for (let callout of $nodesOfType(CalloutNode)) {
					for (let child of callout.getChildren()) {
						if (!$isParagraphNode(child)) continue;
						for (let inline of child.getChildren()) child.insertBefore(inline);
						child.remove();
					}
				}
			},
			{ discrete: true },
		);
		await Room.settle();
		return {
			epoch: document.epoch,
			source: Room.project(document),
			update: Y.encodeStateAsUpdate(document.doc),
		};
	} finally {
		document.doc.destroy();
	}
}

/**
 * A paragraph that reads `kept`, written with a letter before each of its letters that someone else
 * then deleted: what is left is a separate item for each letter, as text typed a letter at a time
 * in scattered places is. It is written after 2,200,000 letters since deleted, so each item's clock
 * takes 4 bytes, as in a long-edited document.
 */
export async function storedScattered(kept: string) {
	let document = await Room.create();
	try {
		let { doc, editor } = document;
		let write = async (edit: () => void) => {
			editor.update(edit, { discrete: true });
			await Room.settle();
		};
		let paragraph = (text: string) =>
			$getRoot().append($createParagraphNode().append($createTextNode(text)));
		await write(() => paragraph("y".repeat(2_200_000)));
		await write(() => $getRoot().getLastChild()!.remove());
		let since = Y.getState(doc.store, doc.clientID);
		await write(() => paragraph([...kept].map(letter => `-${letter}`).join("")));
		let run = Y.decodeUpdate(Y.encodeStateAsUpdate(doc)).structs.find(struct =>
			struct.id.client === doc.clientID && struct.id.clock >= since
			&& struct.length === kept.length * 2
		)!;
		// An update of deletions alone, as Yjs writes one: no structs, then one client's ranges.
		let out = [0, 1];
		let uint = (n: number) => {
			for (; n > 0x7f; n = Math.floor(n / 0x80)) out.push(0x80 | (n & 0x7f));
			out.push(n);
		};
		uint(doc.clientID);
		uint(kept.length);
		for (let i = 0; i < kept.length; i++) {
			uint(run.id.clock + 2 * i);
			uint(1);
		}
		Y.applyUpdate(doc, Uint8Array.from(out), "someone else");
		await Room.settle();
		return {
			epoch: document.epoch,
			source: Room.project(document),
			update: Y.encodeStateAsUpdate(doc),
		};
	} finally {
		document.doc.destroy();
	}
}

/**
 * A document with one comment accepted under the earlier lifecycle.
 *
 * Nothing creates accepted threads any more, but storage still holds them, so
 * the `<Decision>` projection and its sidecar record are seeded together. The
 * passage's positions belong to a document the seeded one is not, as after a
 * restart, so the server recovers it from the quote.
 */
export async function storedAcceptedComment(
	source: string,
	quote: string,
	note: { by: string; text: string },
	block = 0,
) {
	let document = await Room.create(source);
	try {
		let passage = Room.passageAt(document, [block], quote, 0, quote.length);
		let id = ulid();
		let at = new Date("2026-08-13T12:00:00.000Z");
		Room.insertDecision(document, {
			id,
			quote,
			by: note.by,
			at: at.toISOString(),
			notes: [note],
		});
		await Room.settle();
		return {
			id,
			source: Room.project(document),
			thread: {
				id,
				status: "accepted",
				passage,
				notes: [{ id: ulid(), handle: note.by, text: note.text, ts: at.getTime() / 1_000 }],
				quote,
				resolver: note.by,
				at: at.getTime() / 1_000,
			},
		};
	} finally {
		document.doc.destroy();
	}
}

/**
 * A resolved comment whose Planner turn wrote the blocks at `result`, as stored.
 *
 * The notes alternate between the member and Chopin, starting with the member.
 */
export async function storedResolvedComment(
	source: string,
	quote: string,
	{ block = 0, notes, resolver, result }: {
		block?: number;
		notes: string[];
		resolver: string;
		result: number[];
	},
) {
	let document = await Room.create(source);
	try {
		let passage = Room.passageAt(document, [block], quote, 0, quote.length);
		let hashes = Room.digests(document);
		let at = new Date("2026-08-13T12:00:00.000Z").getTime() / 1_000;
		let id = ulid();
		return {
			id,
			thread: {
				id,
				status: "resolved",
				passage,
				// A leading "@chopin " addresses the Planner the way the wire does: through `to`.
				notes: notes.map((text, index) => {
					let ts = at + index * 60;
					if (index % 2 === 1) return { id: ulid(), author: "planner", text, ts };
					let addressed = text.startsWith("@chopin ");
					return {
						id: ulid(),
						author: "member",
						handle: resolver,
						text: addressed ? text.slice("@chopin ".length) : text,
						ts,
						...(addressed ? { to: "planner" } : {}),
					};
				}),
				quote,
				resolver,
				at: at + notes.length * 60,
				result: {
					anchors: result.map(index => Room.anchorAt(document, index, hashes[index]!)),
					pending: false,
				},
			},
		};
	} finally {
		document.doc.destroy();
	}
}

/** Store `source` as a channel's first checkpoint, with an otherwise empty sidecar. */
export async function checkpointSource(
	storage: MemoryStorage,
	lease: NonNullable<Awaited<ReturnType<MemoryStorage["leases"]["acquire"]>>>,
	channelId: string,
	source: string,
	state: SeedState = {},
	now = new Date(),
): Promise<void> {
	let sidecar = {
		version: 1,
		revision: state.revision ?? 0,
		documentSeq: 0,
		questions: state.questions ?? [],
		openQuestions: state.openQuestions ?? [],
		threads: state.threads ?? [],
		transcript: state.transcript ?? [],
		...(state.questionPage ? { questionPage: state.questionPage } : {}),
		...(state.graph ? { graph: state.graph } : {}),
		...(state.builds ? { builds: state.builds } : {}),
		...(state.lifecycle ? { lifecycle: state.lifecycle } : {}),
	} as JsonValue;
	let document = await Room.create(source);
	let canonical = Room.project(document);
	await storage.collaboration.checkpoint({
		channelId,
		lease,
		expectedRevision: 0,
		generation: crypto.randomUUID(),
		revision: 0,
		throughSequence: 0,
		epoch: document.epoch,
		source: canonical,
		sourceHash: `sha256:${createHash("sha256").update(canonical).digest("hex")}`,
		document: Y.encodeStateAsUpdate(document.doc),
		sidecar,
		createdAt: now,
	});
	document.doc.destroy();
}

/** Open another document in the same repository and storage as `context`. */
export async function openSiblingPlan(
	context: Awaited<ReturnType<typeof openPlan>>,
	source = "",
	state: SeedState = {},
) {
	let channel = await context.storage.channels.create({
		repositoryId: "R_test",
		repositoryOwner: "owner",
		repositoryName: "repository",
		createdBy: "U_test",
		now: context.now,
		id: crypto.randomUUID(),
		title: `Sibling ${crypto.randomUUID()}`,
	});
	await checkpointSource(context.storage, context.lease, channel.id, source, state, context.now);
	return Service.open(channel.id, context.backend, context.server);
}

export async function openPlan(source = "", state: SeedState = {}) {
	let now = new Date("2026-08-13T12:00:00.000Z");
	let storage = new MemoryStorage();
	await storage.users.put({ id: "U_test", login: "test", avatarUrl: "", now });
	let fields = {
		repositoryId: "R_test",
		repositoryOwner: "owner",
		repositoryName: "repository",
		createdBy: "U_test",
		now,
	};
	let parentChannelId = state.parent === undefined
		? undefined
		: (await storage.channels.create({ ...fields, id: crypto.randomUUID(), title: state.parent }))
			.id;
	let channel = await storage.channels.create({
		...fields,
		id: crypto.randomUUID(),
		title: "Test plan",
		...(parentChannelId ? { parentChannelId } : {}),
	});
	let lease = await storage.leases.acquire("writer", crypto.randomUUID(), 60_000);
	if (!lease) throw new Error("could not acquire test lease");
	await checkpointSource(storage, lease, channel.id, source, state, now);
	let broadcasts: Array<Record<string, unknown>> = [];
	let broken: string | undefined;
	let server = {
		publish(_topic: string, data: string) {
			let frame = JSON.parse(data) as Record<string, unknown>;
			if (frame.kind === broken) throw new Error("nobody is listening");
			broadcasts.push(frame);
		},
	} as unknown as Server<SocketData>;
	let backend: Service.Backend = {
		storage,
		lease: () => lease,
		fatal: err => {
			throw err;
		},
	};
	let plan = await Service.open(channel.id, backend, server);
	return {
		backend,
		broadcasts,
		channel,
		lease,
		now,
		plan,
		server,
		storage,
		breakRelay(kind: string) {
			broken = kind;
		},
	};
}

/** An open comment thread on block `index` of `plan`, marking the block's first word. */
export function seedOpenThread(plan: Service.Plan, index = 1): string {
	let source = Room.project(plan.document).split("\n\n")[index] ?? "";
	let quote = source.split(/\s+/)[0] ?? "";
	let passage = Room.passageAt(plan.document, [index], quote, 0, quote.length);
	let id = ulid();
	plan.threads.set(id, {
		id,
		status: "open",
		passage,
		notes: [{ id: ulid(), author: "member", handle: "ana", text: "Tighten this.", ts: 1 }],
	});
	return id;
}
