import { describe, expect, it } from "bun:test";

import { ulid } from "@chopin/dialect";
import { $createTextNode, $getRoot, $isParagraphNode } from "lexical";
import * as Y from "yjs";

import * as Edit from "./edit";
import * as Room from "./room";
import * as Service from "./service";
import { appendEntries, snapshotSeq, takeOut } from "../chat/chronology";
import * as Chat from "../chat/service";
import {
	ChannelArchived,
	ChannelEpochChanged,
	ChannelMissing,
	StorageError,
	WriterLeaseLost,
} from "../storage/errors";
import { MemoryStorage } from "../storage/memory/adapter";

import type { Server } from "bun";
import type { Chat as ChatWire, Plan as Wire, Request } from "@chopin/protocol";
import type { Socket, SocketData } from "../wire";

async function hosted() {
	let now = new Date("2026-08-13T12:00:00.000Z");
	let storage = new MemoryStorage();
	await storage.users.put({ id: "U_octocat", login: "octocat", avatarUrl: "", now });
	let channel = await storage.channels.create({
		id: crypto.randomUUID(),
		repositoryId: "R_score",
		repositoryOwner: "octo-org",
		repositoryName: "score",
		title: "Release",
		createdBy: "U_octocat",
		now,
	});
	let lease = await storage.leases.acquire("writer", "test", 60_000);
	if (!lease) throw new Error("could not acquire test lease");
	let frames: Array<Record<string, unknown>> = [];
	let server = {
		publish(_topic: string, value: string) {
			frames.push(JSON.parse(value) as Record<string, unknown>);
		},
	} as unknown as Server<SocketData>;
	let backend: Service.Backend = {
		storage,
		lease: () => lease,
		fatal: err => {
			throw err;
		},
	};
	return { storage, channel, lease, frames, server, backend, now };
}

describe("hosted plan persistence", () => {
	it("does not acknowledge a client update before its durable commit", async () => {
		let context = await hosted();
		let targets: Service.DocumentTarget[] = [];
		context.backend.onDocumentPersisted = target => targets.push(target);
		let plan = await Service.open(context.channel.id, context.backend, context.server);
		let peer = await Room.restore(
			plan.document.epoch,
			Y.encodeStateAsUpdate(plan.document.doc),
			Service.source(plan),
			[],
		);
		let before = Y.encodeStateVector(peer.doc);
		peer.editor.update(() => {
			let paragraph = $getRoot().getFirstChild();
			if (!$isParagraphNode(paragraph)) throw new Error("seed paragraph is missing");
			paragraph.append($createTextNode(" Durable first."));
		}, { discrete: true });
		await Room.settle();
		let update = Y.encodeStateAsUpdate(peer.doc, before);
		let frames: Array<Record<string, unknown>> = [];
		let ws = {
			data: { room: context.channel.id, handle: "octocat", client: "client", canEdit: true },
			send(value: string) {
				frames.push(JSON.parse(value) as Record<string, unknown>);
			},
			publish(_topic: string, value: string) {
				frames.push(JSON.parse(value) as Record<string, unknown>);
			},
			close() {},
		} as unknown as Socket;
		let release: (() => void) | undefined;
		let blocked = new Promise<void>(resolve => {
			release = resolve;
		});
		let original = context.storage.collaboration.commit;
		(context.storage.collaboration as { commit: typeof original }).commit = async input => {
			await blocked;
			return original(input);
		};
		let message: Request<Wire.Submit> = {
			kind: "plan:update",
			ts: 0,
			rid: "request-1",
			id: "update-1",
			epoch: plan.document.epoch,
			update: Buffer.from(update).toString("base64"),
		};

		Service.submit(plan, ws, message);
		await Bun.sleep(20);
		expect(frames.some(frame => frame.kind === "plan:ack")).toBe(false);
		release!();
		await plan.flushing;
		expect(frames.some(frame => frame.kind === "plan:ack")).toBe(true);
		expect((await context.storage.collaboration.load(context.channel.id, context.now))!.updates)
			.toHaveLength(1);
		expect(targets).toEqual([{
			channelId: context.channel.id,
			revision: 1,
			source: Service.source(plan),
			sourceHash: Service.sourceHash(Service.source(plan)),
			cause: null,
		}]);
		Service.submit(plan, ws, { ...message, rid: "request-2", id: "update-2" });
		await Bun.sleep(10);
		await plan.flushing;
		expect(plan.revision).toBe(1);
		expect(targets).toHaveLength(1);
		peer.doc.destroy();
		await Service.close(plan);
	});

	it("checkpoints a new channel and restores server-authored updates in the same epoch", async () => {
		let context = await hosted();
		let plan = await Service.open(context.channel.id, context.backend, context.server);
		let initial = await context.storage.collaboration.load(context.channel.id, context.now);
		expect(initial!.snapshot).toBeDefined();
		expect(initial!.latestSequence).toBe(0);

		let mutation = Room.insertDecision(plan.document, {
			id: ulid(),
			quote: "Ship it",
			by: "octocat",
			at: "2026-08-13T12:00:00.000Z",
			notes: [{ by: "octocat", text: "Ready for release" }],
		});
		expect(mutation).toBeDefined();
		await Service.publish(plan, context.server, context.channel.id, mutation!);
		let epoch = plan.document.epoch;
		let source = Service.source(plan);
		expect(source).toContain("<Decision");
		let journal = await context.storage.collaboration.load(context.channel.id, context.now);
		expect(journal!.updates).toHaveLength(1);
		expect(journal!.latestSequence).toBe(1);

		await Service.close(plan);
		let checkpoint = await context.storage.collaboration.load(context.channel.id, context.now);
		expect(checkpoint!.updates).toEqual([]);
		expect(checkpoint!.snapshot!.throughSequence).toBe(1);

		let restored = await Service.open(context.channel.id, context.backend, context.server);
		expect(restored.document.epoch).toBe(epoch);
		expect(Service.source(restored)).toBe(source);
		await Service.close(restored);
	});

	it("says who caused a revision Chopin wrote: the person whose Planner turn wrote it, and nobody outside a turn", async () => {
		let context = await hosted();
		let targets: Service.DocumentTarget[] = [];
		context.backend.onDocumentPersisted = target => targets.push(target);
		let plan = await Service.open(context.channel.id, context.backend, context.server);
		// As a Planner session's tools write, through the room it was given.
		let room = Chat.documentRoom({
			chat: plan.chat,
			plan,
			room: plan.id,
			server: context.server,
			persist: () => {},
		} as unknown as Chat.Room);
		let write = async (text: string) => {
			let outcome = Edit.replace(plan, plan.revision, `# Plan\n\n${text}\n`);
			if (!outcome.ok || !outcome.mutation) throw new Error("the edit failed");
			await room.publish(outcome.mutation);
		};
		plan.chat.busy = true;
		plan.chat.payer = { userId: "U_bo", handle: "bo" };
		await write("Written in bo's turn.");
		plan.chat.busy = false;
		plan.chat.payer = undefined;
		await write("Written by nobody's turn.");
		expect(targets.map(target => [target.author, target.cause])).toEqual([
			[undefined, "U_bo"],
			[undefined, null],
		]);
		await Service.close(plan);
	});

	it("credits a revision a thread's turn wrote to that turn's payer, while another person's turn runs in Chat", async () => {
		let context = await hosted();
		let targets: Service.DocumentTarget[] = [];
		context.backend.onDocumentPersisted = target => targets.push(target);
		let plan = await Service.open(context.channel.id, context.backend, context.server);
		plan.chat.busy = true;
		plan.chat.payer = { userId: "U_ana", handle: "ana" };
		let thread = { ...plan.chat, busy: true, payer: { userId: "U_bo", handle: "bo" } };
		let room = Chat.documentRoom({
			chat: thread,
			plan,
			room: plan.id,
			server: context.server,
			persist: () => {},
		} as unknown as Chat.Room);
		let outcome = Edit.replace(plan, plan.revision, "# Plan\n\nWritten in bo's thread turn.\n");
		if (!outcome.ok || !outcome.mutation) throw new Error("the edit failed");
		await room.publish(outcome.mutation);
		plan.chat.busy = false;
		plan.chat.payer = undefined;
		expect(targets.map(target => [target.author, target.cause])).toEqual([[undefined, "U_bo"]]);
		await Service.close(plan);
	});

	it("credits a rewrite made as nobody to nobody, though another person's turn runs meanwhile", async () => {
		let context = await hosted();
		let targets: Service.DocumentTarget[] = [];
		context.backend.onDocumentPersisted = target => targets.push(target);
		let plan = await Service.open(context.channel.id, context.backend, context.server);
		plan.chat.busy = true;
		plan.chat.payer = { userId: "U_ana", handle: "ana" };
		let record = (source: string, revision: number) => ({
			idempotencyKey: `key-${revision}`,
			fingerprint: `print-${revision}`,
			fromRevision: revision - 1,
			client: { name: "test", version: "1" },
			document: { source, revision, title: "Plan", url: "/plan" },
		});
		expect((await Service.rewrite(plan, "# Plan\n\nBy nobody.\n", record as never, null)).ok)
			.toBe(true);
		expect((await Service.rewrite(plan, "# Plan\n\nBy bo.\n", record as never, "U_bo")).ok)
			.toBe(true);
		plan.chat.busy = false;
		plan.chat.payer = undefined;
		expect(targets.map(target => [target.author, target.cause])).toEqual([
			[undefined, null],
			["U_bo", "U_bo"],
		]);
		await Service.close(plan);
	});

	it("credits a revision Chopin wrote while turns of two people run, one in Chat and one in a thread, to nobody rather than either", async () => {
		let context = await hosted();
		let targets: Service.DocumentTarget[] = [];
		context.backend.onDocumentPersisted = target => targets.push(target);
		let plan = await Service.open(context.channel.id, context.backend, context.server);
		plan.chat.busy = true;
		plan.chat.payer = { userId: "U_ana", handle: "ana" };
		let thread = { ...plan.chat, busy: true, payer: { userId: "U_bo", handle: "bo" } };
		plan.chat.childChats = new Map([["thread", thread as typeof plan.chat]]);
		let outcome = Edit.replace(plan, plan.revision, "# Plan\n\nWritten by one of them.\n");
		if (!outcome.ok || !outcome.mutation) throw new Error("the edit failed");
		// Published as no Chat's room would: nothing says whose turn wrote it.
		await Service.publish(plan, context.server, plan.id, outcome.mutation);
		plan.chat.busy = false;
		plan.chat.payer = undefined;
		plan.chat.childChats = undefined;
		expect(targets.map(target => target.cause)).toEqual([null]);
		await Service.close(plan);
	});

	it("credits what a turn's tool writes to that turn's person, though it commits after the next person's turn began", async () => {
		let context = await hosted();
		let targets: Service.DocumentTarget[] = [];
		context.backend.onDocumentPersisted = target => targets.push(target);
		let plan = await Service.open(context.channel.id, context.backend, context.server);
		let room = Chat.documentRoom({
			chat: plan.chat,
			plan,
			room: plan.id,
			server: context.server,
			persist: () => {},
		} as unknown as Chat.Room);
		plan.chat.busy = true;
		plan.chat.payer = { userId: "U_bo", handle: "bo" };
		// Bo's turn starts, and its tools write through the room it was given then.
		let bos = room.turn!();
		// Bo's turn is stopped, and Ana's starts before Bo's tool commits.
		plan.chat.payer = { userId: "U_ana", handle: "ana" };
		let outcome = Edit.replace(plan, plan.revision, "# Plan\n\nWritten by Bo's tool.\n");
		if (!outcome.ok || !outcome.mutation) throw new Error("the edit failed");
		await bos.publish(outcome.mutation);
		expect(bos.cause?.()).toBe("U_bo");
		plan.chat.busy = false;
		plan.chat.payer = undefined;
		expect(targets.map(target => target.cause)).toEqual(["U_bo"]);
		await Service.close(plan);
	});

	it("restores sidecar-only transcript changes", async () => {
		let context = await hosted();
		let targets: Service.DocumentTarget[] = [];
		context.backend.onDocumentPersisted = target => targets.push(target);
		let plan = await Service.open(context.channel.id, context.backend, context.server);
		plan.chat.entries.push({
			id: ulid(),
			author: { kind: "member", handle: "octocat" },
			text: "Keep this conversation",
			ts: 1,
		});
		await Service.persist(plan);
		expect(targets).toEqual([]);
		await Service.close(plan);

		let restored = await Service.open(context.channel.id, context.backend, context.server);
		expect(restored.chat.entries.map(entry => entry.text)).toEqual(["Keep this conversation"]);
		await Service.close(restored);
	});

	it("keeps Chat's sequence past every history sent, across a restart whose clock is behind", async () => {
		let realNow = Date.now;
		try {
			let clock = 1_000;
			Date.now = () => clock;
			let context = await hosted();
			let plan = await Service.open(context.channel.id, context.backend, context.server);
			let old: ChatWire.Entry = { id: ulid(), author: { kind: "agent" }, text: "old", ts: 1 };
			let failed: ChatWire.Entry = { id: ulid(), author: { kind: "agent" }, text: "failed", ts: 1 };
			appendEntries(plan.chat, old);
			clock = 2_000;
			appendEntries(plan.chat, failed);
			takeOut(plan.chat, [failed.id]);
			await Service.persist(plan);
			let seen = snapshotSeq(plan.chat);
			await Service.close(plan);

			clock = 1_500;
			let restored = await Service.open(context.channel.id, context.backend, context.server);
			expect(snapshotSeq(restored.chat)).toBe(seen);
			let added: ChatWire.Entry = { id: ulid(), author: { kind: "agent" }, text: "new", ts: 1 };
			appendEntries(restored.chat, added);
			expect(added.seq).toBeGreaterThan(seen);
			await Service.close(restored);
		} finally {
			Date.now = realNow;
		}
	});

	it("restores a failed tool's structured error with its transcript entry", async () => {
		let context = await hosted();
		let plan = await Service.open(context.channel.id, context.backend, context.server);
		let activity: ChatWire.Activity = {
			id: "tool-1",
			name: "read_plan",
			status: "failed",
			error: { code: "no-repository-credential", kind: "NoRepositoryCredential" },
			result: "No credential can read octo-org/score.",
			took: 12,
		};
		plan.chat.entries.push({
			id: ulid(),
			author: { kind: "agent" },
			text: "",
			ts: 1,
			tools: [activity],
		});
		await Service.persist(plan);
		await Service.close(plan);

		let restored = await Service.open(context.channel.id, context.backend, context.server);
		expect(restored.chat.entries[0]?.tools).toEqual([activity]);
		await Service.close(restored);
	});

	it("restores a turn's images with their message, and refuses images on a person's message", async () => {
		let context = await hosted();
		let plan = await Service.open(context.channel.id, context.backend, context.server);
		let images: ChatWire.Image[] = [
			{
				src: `/images/${"a".repeat(64)}.png`,
				alt: "Ground floor",
				caption: "",
				width: 800,
				height: 600,
				generated: true,
			},
			{ src: `/images/${"b".repeat(64)}.webp`, width: 3, height: 4 },
		];
		plan.chat.entries.push({ id: ulid(), author: { kind: "agent" }, text: "", ts: 1, images });
		await Service.persist(plan);
		await Service.close(plan);

		let restored = await Service.open(context.channel.id, context.backend, context.server);
		expect(restored.chat.entries[0]?.images).toEqual(images);
		restored.chat.entries.push({
			id: ulid(),
			author: { kind: "member", handle: "octocat" },
			text: "Mine",
			ts: 2,
			images,
		});
		await Service.persist(restored);
		await Service.close(restored);
		await expect(Service.open(context.channel.id, context.backend, context.server)).rejects
			.toThrow("hosted channel has an invalid transcript image");
	});

	it("restores the images a turn could not show with their message, and refuses a malformed one", async () => {
		let context = await hosted();
		let plan = await Service.open(context.channel.id, context.backend, context.server);
		let refusedImages: ChatWire.ImageRefusal[] = [
			{ before: 0, reason: "Image couldn't be shown: its data isn't valid base64." },
			{ before: 1, reason: "Image couldn't be shown: its data isn't valid base64." },
		];
		let images: ChatWire.Image[] = [{
			src: `/images/${"a".repeat(64)}.png`,
			width: 800,
			height: 600,
			generated: true,
		}];
		plan.chat.entries.push({
			id: ulid(),
			author: { kind: "agent" },
			text: "",
			ts: 1,
			images,
			refusedImages,
		});
		await Service.persist(plan);
		await Service.close(plan);

		let restored = await Service.open(context.channel.id, context.backend, context.server);
		expect(restored.chat.entries[0]?.refusedImages).toEqual(refusedImages);
		restored.chat.entries[0]!.refusedImages = [{ before: 3, reason: 7 as never }];
		await Service.persist(restored);
		await Service.close(restored);
		await expect(Service.open(context.channel.id, context.backend, context.server)).rejects
			.toThrow("hosted channel has an invalid transcript image");
	});

	it("restores the sentence for an image that was too large with its message, and refuses one that only starts like it", async () => {
		let context = await hosted();
		let plan = await Service.open(context.channel.id, context.backend, context.server);
		let refusedImages: ChatWire.ImageRefusal[] = [
			{ before: 0, reason: "Image too large to show (30 MB, limit 10 MB)" },
			{ before: 0, reason: "Image couldn't be shown: its data isn't valid base64." },
		];
		plan.chat.entries.push({
			id: ulid(),
			author: { kind: "agent" },
			text: "",
			ts: 1,
			refusedImages,
		});
		await Service.persist(plan);
		await Service.close(plan);

		let restored = await Service.open(context.channel.id, context.backend, context.server);
		expect(restored.chat.entries[0]?.refusedImages).toEqual(refusedImages);
		restored.chat.entries[0]!.refusedImages = [{ before: 0, reason: "Image too large to show" }];
		await Service.persist(restored);
		await Service.close(restored);
		await expect(Service.open(context.channel.id, context.backend, context.server)).rejects
			.toThrow("hosted channel has an invalid transcript image");
	});

	it("opens a document an earlier release saved with run cards, and saves it without them", async () => {
		let context = await hosted();
		let plan = await Service.open(context.channel.id, context.backend, context.server);
		let epoch = plan.document.epoch;
		await Service.close(plan);
		let card = {
			id: "run-1",
			name: "plan-review",
			status: "running",
			started: 100,
			updated: 160,
			stages: [{ id: "run-1:draft", name: "draft-1", status: "running", started: 100 }],
			waiting: 0,
		};
		await context.storage.collaboration.commit({
			channelId: context.channel.id,
			lease: context.lease,
			expectedRevision: 0,
			operationId: "earlier-release-runs",
			epoch,
			sidecar: {
				version: 1,
				revision: 0,
				documentSeq: 0,
				questions: [],
				openQuestions: [],
				threads: [],
				transcript: [],
				workflowRuns: [card],
			},
			events: [],
			now: context.now,
		});

		let restored = await Service.open(context.channel.id, context.backend, context.server);
		expect(Object.hasOwn(restored.chat, "runs")).toBe(false);
		appendEntries(restored.chat, { id: ulid(), author: { kind: "agent" }, text: "Saved.", ts: 1 });
		await Service.persist(restored);
		await Service.close(restored);
		let stored = (await context.storage.collaboration.load(context.channel.id, context.now))!;
		expect(Object.hasOwn(stored.sidecar as object, "workflowRuns")).toBe(false);
	});

	it("restores typed chat references with their observed target state", async () => {
		let context = await hosted();
		let plan = await Service.open(context.channel.id, context.backend, context.server);
		let reference = {
			id: ulid(),
			kind: "document" as const,
			start: 0,
			end: 8,
			label: "#Release",
			href: "/documents/octo-org/score/release-notes",
			repositoryId: "R_score",
			observedRevision: 4,
			channelId: crypto.randomUUID(),
			observedSourceHash: Service.sourceHash("Observed source.\n"),
		};
		plan.chat.entries.push({
			id: ulid(),
			author: { kind: "member", handle: "octocat" },
			text: "#Release",
			ts: 1,
			references: [reference],
		});
		await Service.persist(plan);
		await Service.close(plan);

		let restored = await Service.open(context.channel.id, context.backend, context.server);
		expect(restored.chat.entries[0]?.references).toEqual([reference]);
		await Service.close(restored);
	});

	it("replays a persisted room send request without duplicating its member entry", async () => {
		let context = await hosted();
		let plan = await Service.open(context.channel.id, context.backend, context.server);
		let replies: Array<Record<string, unknown>> = [];
		let ws = {
			data: { handle: "octocat", principalId: "U_octocat" },
			send(value: string) {
				replies.push(JSON.parse(value) as Record<string, unknown>);
			},
		} as unknown as Socket;
		let room = (current: Service.Plan): Chat.Room => ({
			chat: current.chat,
			plan: current,
			server: context.server,
			room: context.channel.id,
			config: {} as Chat.Room["config"],
			auth: {} as Chat.Room["auth"],
			claimantSessionId: "session",
			repository: {
				id: "R_score",
				owner: "octo-org",
				name: "score",
				defaultBranch: "main",
			},
			persist: () => Service.persist(current),
		});
		let requestId = crypto.randomUUID();
		let message: Request<ChatWire.Send> = {
			kind: "chat:send",
			ts: 0,
			rid: "first",
			requestId,
			text: "Persist exactly once",
			to: "room",
		};
		await Chat.send(room(plan), ws, message);
		await Service.close(plan);

		let restored = await Service.open(context.channel.id, context.backend, context.server);
		await Chat.send(room(restored), ws, { ...message, rid: "retry" });
		expect(restored.chat.entries.filter(entry => entry.id === requestId)).toHaveLength(1);
		expect(replies.filter(frame => frame.kind === "chat:send")).toEqual([
			expect.objectContaining({ rid: "first", id: requestId }),
			expect.objectContaining({ rid: "retry", id: requestId }),
		]);
		await Service.close(restored);
	});

	it("refuses malformed state instead of replacing it with an empty sidecar", async () => {
		let context = await hosted();
		let plan = await Service.open(context.channel.id, context.backend, context.server);
		let epoch = plan.document.epoch;
		await Service.close(plan);
		await context.storage.collaboration.commit({
			channelId: context.channel.id,
			lease: context.lease,
			expectedRevision: 0,
			operationId: "damage-sidecar",
			epoch,
			sidecar: null,
			events: [],
			now: context.now,
		});

		await expect(Service.open(context.channel.id, context.backend, context.server))
			.rejects.toThrow("invalid sidecar");
	});

	it("never invokes backend.fatal on per-document ChannelArchived or ChannelMissing, while still escalating lease loss and revision conflicts", async () => {
		let context = await hosted();
		let fatalErrors: unknown[] = [];
		context.backend.fatal = err => fatalErrors.push(err);
		let plan = await Service.open(context.channel.id, context.backend, context.server);

		// Archiving the channel turns a subsequent non-allowArchived commit into ChannelArchived with zero fatal calls.
		await context.storage.channels.archive({
			id: context.channel.id,
			now: context.now,
			lease: context.lease,
		});
		let archivedErr: unknown;
		try {
			await Chat.noticeOnce(
				{ chat: plan.chat, plan, server: context.server, room: context.channel.id },
				"archived-notice",
				"Must not step down",
			);
		} catch (err) {
			archivedErr = err;
		}
		expect(archivedErr).toBeInstanceOf(ChannelArchived);
		expect(fatalErrors).toEqual([]);
		expect(Service.discarded(plan)).toBe(true);
		expect(plan.chat.entries.find(entry => entry.id === "archived-notice")).toBeUndefined();
		await Service.close(plan);

		// Deleting a channel turns commit + close into ChannelMissing with zero fatal calls and clean resource teardown.
		let deleted = await context.storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Deleted",
			createdBy: "U_octocat",
			now: context.now,
		});
		let deletedPlan = await Service.open(deleted.id, context.backend, context.server);
		await context.storage.channels.delete({ id: deleted.id, lease: context.lease });
		await expect(
			Chat.noticeOnce(
				{ chat: deletedPlan.chat, plan: deletedPlan, server: context.server, room: deleted.id },
				"deleted-notice",
				"Must not step down",
			),
		).rejects.toBeInstanceOf(ChannelMissing);
		expect(fatalErrors).toEqual([]);
		expect(Service.discarded(deletedPlan)).toBe(true);
		await Service.close(deletedPlan);
		expect(fatalErrors).toEqual([]);
		await expect(Service.open(deleted.id, context.backend, context.server))
			.rejects.toBeInstanceOf(ChannelMissing);

		// A fresh channel hitting a real revision mismatch or WriterLeaseLost MUST still invoke backend.fatal.
		let other = await context.storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Healthy",
			createdBy: "U_octocat",
			now: context.now,
		});
		let otherPlan = await Service.open(other.id, context.backend, context.server);
		await context.storage.collaboration.commit({
			channelId: other.id,
			lease: context.lease,
			expectedRevision: otherPlan.persistence.revision,
			operationId: "external-bump",
			epoch: otherPlan.document.epoch,
			sidecar: { external: true },
			openCards: [],
			events: [],
			now: context.now,
		});
		await expect(
			Chat.noticeOnce(
				{ chat: otherPlan.chat, plan: otherPlan, server: context.server, room: other.id },
				"diverged-notice",
				"Must step down",
			),
		).rejects.toBeInstanceOf(StorageError);
		expect(fatalErrors).toHaveLength(1);

		fatalErrors = [];
		await context.storage.leases.release(context.lease);
		await context.storage.leases.acquire("writer", "replacement", 60_000);
		await expect(
			Chat.noticeOnce(
				{ chat: otherPlan.chat, plan: otherPlan, server: context.server, room: other.id },
				"lost-lease-notice",
				"Must step down",
			),
		).rejects.toBeInstanceOf(WriterLeaseLost);
		expect(fatalErrors).toHaveLength(1);
	});

	it("discards live state on ChannelArchived so refused edits and browser batches are never retained, checkpointed, or reopened", async () => {
		let context = await hosted();
		let fatalErrors: unknown[] = [];
		let discardedIds: string[] = [];
		context.backend.fatal = err => fatalErrors.push(err);
		context.backend.onDiscard = id => discardedIds.push(id);

		// 1. Live Edit.replace + Service.publish refusal against an archived channel.
		let plan = await Service.open(context.channel.id, context.backend, context.server);
		let seed = Edit.replace(plan, plan.revision, "# Release\n\nOriginal.\n");
		if (!seed.ok || !seed.mutation) throw new Error("expected seed mutation");
		await Service.publish(plan, context.server, context.channel.id, seed.mutation);
		await Service.settle(plan);
		let original = Service.source(plan);
		let seqBefore = plan.document.seq;
		let revBefore = plan.revision;

		await context.storage.channels.archive({
			id: context.channel.id,
			now: context.now,
			lease: context.lease,
		});

		let edited = Edit.replace(plan, plan.revision, "# Release\n\nUNSAVED ARCHIVED CHANGE\n");
		if (!edited.ok || !edited.mutation) throw new Error("expected archived edit mutation");
		await expect(Service.publish(plan, context.server, context.channel.id, edited.mutation))
			.rejects.toBeInstanceOf(ChannelArchived);

		expect(fatalErrors).toEqual([]);
		expect(discardedIds).toEqual([context.channel.id]);
		expect(Service.discarded(plan)).toBe(true);
		expect(plan.document.seq).toBe(seqBefore);
		expect(plan.revision).toBe(revBefore);
		expect(Service.source(plan)).toBe(original);

		// Unrelated sidecar maintenance + close/checkpoint must never persist the refused text.
		plan.chat.initiativePaused = true;
		await expect(Service.persist(plan)).rejects.toBeInstanceOf(ChannelArchived);
		await expect(Service.persistExclusive(plan, true)).rejects.toBeInstanceOf(ChannelArchived);
		await Service.close(plan);

		let storedAfter = (await context.storage.collaboration.load(context.channel.id, context.now))!;
		expect(storedAfter.channel.archivedAt).toBeInstanceOf(Date);
		expect(storedAfter.channel.revision).toBe(revBefore);
		expect(storedAfter.snapshot?.source).toBe(original);

		let reopened = await Service.open(context.channel.id, context.backend, context.server);
		try {
			expect(Service.source(reopened)).toBe(original);
			expect(Service.source(reopened)).not.toContain("UNSAVED ARCHIVED CHANGE");
		} finally {
			await Service.close(reopened);
		}
		expect(fatalErrors).toEqual([]);

		// 2. Live browser batch (Service.submit + Service.drain) against an archived channel.
		let browserChannel = await context.storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Browser",
			createdBy: "U_octocat",
			now: context.now,
		});
		let browserPlan = await Service.open(browserChannel.id, context.backend, context.server);
		let browserOriginal = Service.source(browserPlan);
		let peer = await Room.restore(
			browserPlan.document.epoch,
			Y.encodeStateAsUpdate(browserPlan.document.doc),
			browserOriginal,
			[],
		);
		try {
			let beforeVec = Y.encodeStateVector(peer.doc);
			peer.editor.update(() => {
				let paragraph = $getRoot().getFirstChild();
				if (!$isParagraphNode(paragraph)) throw new Error("seed paragraph is missing");
				paragraph.append($createTextNode(" REFUSED BROWSER EDIT"));
			}, { discrete: true });
			await Room.settle();
			let update = Y.encodeStateAsUpdate(peer.doc, beforeVec);

			await context.storage.channels.archive({
				id: browserChannel.id,
				now: context.now,
				lease: context.lease,
			});

			let clientFrames: Array<Record<string, unknown>> = [];
			let ws = {
				data: { room: browserChannel.id, handle: "octocat", client: "c1", canEdit: true },
				send(value: string) {
					clientFrames.push(JSON.parse(value) as Record<string, unknown>);
				},
				publish() {},
				close() {},
			} as unknown as Socket;
			Service.submit(browserPlan, ws, {
				kind: "plan:update",
				ts: 0,
				rid: "req-archived-1",
				id: "upd-archived-1",
				epoch: browserPlan.document.epoch,
				update: Buffer.from(update).toString("base64"),
			});
			await Service.drain(browserPlan);

			expect(fatalErrors).toEqual([]);
			expect(discardedIds).toContain(browserChannel.id);
			expect(Service.discarded(browserPlan)).toBe(true);
			expect(Service.source(browserPlan)).toBe(browserOriginal);
			expect(clientFrames).toContainEqual(
				expect.objectContaining({
					kind: "session:error",
					rid: "req-archived-1",
					message: "document is archived",
				}),
			);

			browserPlan.chat.initiativePaused = true;
			await Service.close(browserPlan);
			let reopenedBrowser = await Service.open(browserChannel.id, context.backend, context.server);
			try {
				expect(Service.source(reopenedBrowser)).toBe(browserOriginal);
				expect(Service.source(reopenedBrowser)).not.toContain("REFUSED BROWSER EDIT");
			} finally {
				await Service.close(reopenedBrowser);
			}
			expect(fatalErrors).toEqual([]);
		} finally {
			peer.doc.destroy();
		}
	});

	it("discards the room without unhandled rejections or fatal calls when a timed checkpoint hits a deleted channel", async () => {
		let context = await hosted();
		let fatalErrors: unknown[] = [];
		let discarded: Array<[string, string]> = [];
		let unhandled: unknown[] = [];
		let onUnhandled = (reason: unknown) => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);
		context.backend.fatal = err => fatalErrors.push(err);
		context.backend.onDiscard = (id, reason) =>
			discarded.push([id, reason instanceof ChannelMissing ? "missing" : "archived"]);
		let plan = await Service.open(context.channel.id, context.backend, context.server);
		try {
			// A journal commit arms scheduleCheckpoint's timer (CHECKPOINT_IDLE_MS).
			let seed = Edit.replace(plan, plan.revision, "# Release\n\nUncheckpointed.\n");
			if (!seed.ok || !seed.mutation) throw new Error("expected seed mutation");
			await Service.publish(plan, context.server, context.channel.id, seed.mutation);

			// Delete the channel before the timed checkpoint fires.
			await context.storage.channels.delete({ id: context.channel.id, lease: context.lease });
			await Bun.sleep(Service.CHECKPOINT_IDLE_MS + 300);

			expect(unhandled).toEqual([]);
			expect(fatalErrors).toEqual([]);
			expect(Service.discarded(plan)).toBe(true);
			expect(discarded).toEqual([[context.channel.id, "missing"]]);
		} finally {
			await Service.close(plan);
			process.off("unhandledRejection", onUnhandled);
		}
		expect(unhandled).toEqual([]);
		expect(fatalErrors).toEqual([]);
	});

	it("scopes refusedSockets on discard to committing senders while leaving queued edits from other editors unreset", async () => {
		let context = await hosted();
		let fatalErrors: unknown[] = [];
		let discards: Array<{ id: string; refused: Set<Socket> }> = [];
		context.backend.fatal = err => fatalErrors.push(err);
		context.backend.onDiscard = (id, _reason, refused) => {
			discards.push({ id, refused: new Set(refused ?? []) });
		};

		let makeSocket = (client: string) => {
			let frames: Array<Record<string, unknown>> = [];
			let ws = {
				data: { room: context.channel.id, handle: "octocat", client, canEdit: true },
				send(value: string) {
					frames.push(JSON.parse(value) as Record<string, unknown>);
				},
				publish() {},
				close() {},
			} as unknown as Socket;
			return { ws, frames };
		};

		// Case A: Sidecar-only archived refusal while a peer has an edit queued in plan.queue
		//         (not yet sent to storage) -> refusedSockets is empty and peer gets no session:error.
		let planA = await Service.open(context.channel.id, context.backend, context.server);
		let peerDocA = await Room.restore(
			planA.document.epoch,
			Y.encodeStateAsUpdate(planA.document.doc),
			Service.source(planA),
			[],
		);
		let queuedUpdateA: Uint8Array;
		try {
			let beforeVec = Y.encodeStateVector(peerDocA.doc);
			peerDocA.editor.update(() => {
				let paragraph = $getRoot().getFirstChild();
				if (!$isParagraphNode(paragraph)) throw new Error("seed paragraph missing");
				paragraph.append($createTextNode(" PEER QUEUED A"));
			}, { discrete: true });
			await Room.settle();
			queuedUpdateA = Y.encodeStateAsUpdate(peerDocA.doc, beforeVec);
		} finally {
			peerDocA.doc.destroy();
		}

		await context.storage.channels.archive({
			id: context.channel.id,
			now: context.now,
			lease: context.lease,
		});
		let peerA = makeSocket("peer-a");
		// Queue peer's update without letting it hit storage yet, then run a sidecar-only refusal.
		Service.submit(planA, peerA.ws, {
			kind: "plan:update",
			ts: 0,
			rid: "peer-a-req",
			id: "peer-a-upd",
			epoch: planA.document.epoch,
			update: Buffer.from(queuedUpdateA).toString("base64"),
		});
		await expect(
			Chat.noticeOnce(
				{ chat: planA.chat, plan: planA, server: context.server, room: context.channel.id },
				"sidecar-refusal",
				"Archived notice",
			),
		).rejects.toBeInstanceOf(ChannelArchived);
		expect(fatalErrors).toEqual([]);
		expect(discards).toHaveLength(1);
		expect(discards[0]!.refused.size).toBe(0);
		expect(peerA.frames).toEqual([]);
		await Service.close(planA);

		// Case B: Sender's batch is committing to storage when a second editor queues an edit in
		//         plan.queue -> only the committing sender is in refusedSockets and gets session:error.
		let channelB = await context.storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Two Editors",
			createdBy: "U_octocat",
			now: context.now,
		});
		let planB = await Service.open(channelB.id, context.backend, context.server);
		let makeDelta = async (text: string) => {
			let d = await Room.restore(
				planB.document.epoch,
				Y.encodeStateAsUpdate(planB.document.doc),
				Service.source(planB),
				[],
			);
			try {
				let beforeVec = Y.encodeStateVector(d.doc);
				d.editor.update(() => {
					let paragraph = $getRoot().getFirstChild();
					if (!$isParagraphNode(paragraph)) throw new Error("seed paragraph missing");
					paragraph.append($createTextNode(text));
				}, { discrete: true });
				await Room.settle();
				return Y.encodeStateAsUpdate(d.doc, beforeVec);
			} finally {
				d.doc.destroy();
			}
		};
		let senderDelta = await makeDelta(" SENDER REFUSED");
		let peerDelta = await makeDelta(" PEER QUEUED B");

		let origCommit = context.storage.collaboration.commit.bind(context.storage.collaboration);
		let commitStarted = Promise.withResolvers<void>();
		let releaseCommit = Promise.withResolvers<void>();
		let gateOnce = true;
		(context.storage.collaboration as { commit: typeof origCommit }).commit = async input => {
			if (gateOnce && input.channelId === channelB.id) {
				gateOnce = false;
				commitStarted.resolve();
				await releaseCommit.promise;
			}
			return origCommit(input);
		};

		let senderB = makeSocket("sender-b");
		let peerB = makeSocket("peer-b");
		Service.submit(planB, senderB.ws, {
			kind: "plan:update",
			ts: 0,
			rid: "sender-b-req",
			id: "sender-b-upd",
			epoch: planB.document.epoch,
			update: Buffer.from(senderDelta).toString("base64"),
		});
		let draining = Service.drain(planB);
		await commitStarted.promise;

		// While senderB's batch is in storage, peerB queues an edit and the channel archives.
		Service.submit(planB, peerB.ws, {
			kind: "plan:update",
			ts: 0,
			rid: "peer-b-req",
			id: "peer-b-upd",
			epoch: planB.document.epoch,
			update: Buffer.from(peerDelta).toString("base64"),
		});
		await context.storage.channels.archive({
			id: channelB.id,
			now: context.now,
			lease: context.lease,
		});
		releaseCommit.resolve();
		await draining;

		expect(fatalErrors).toEqual([]);
		expect(discards).toHaveLength(2);
		expect(discards[1]!.id).toBe(channelB.id);
		expect(discards[1]!.refused.has(senderB.ws)).toBe(true);
		expect(discards[1]!.refused.has(peerB.ws)).toBe(false);
		expect(senderB.frames).toContainEqual(
			expect.objectContaining({
				kind: "session:error",
				rid: "sender-b-req",
				message: "document is archived",
			}),
		);
		expect(peerB.frames).toEqual([]);
		await Service.close(planB);
	});

	it("fences stale checkpoints and old-epoch commits across atomic archive and restore epoch rotation", async () => {
		let context = await hosted();
		let fatalErrors: unknown[] = [];
		let discarded: Array<[string, string]> = [];
		context.backend.fatal = err => fatalErrors.push(err);
		context.backend.onDiscard = (id, reason) =>
			discarded.push([
				id,
				reason instanceof ChannelMissing
					? "missing"
					: reason instanceof ChannelEpochChanged
					? "epoch"
					: "archived",
			]);

		let plan = await Service.open(context.channel.id, context.backend, context.server);
		let first = Edit.replace(plan, plan.revision, "# Release\n\nOriginal.\n");
		if (!first.ok || !first.mutation) throw new Error("expected first mutation");
		await Service.publish(plan, context.server, context.channel.id, first.mutation);
		await Service.settle(plan);
		let epochBefore = plan.document.epoch;

		let second = Edit.replace(plan, plan.revision, "# Release\n\nSecond.\n");
		if (!second.ok || !second.mutation) throw new Error("expected second mutation");
		await Service.publish(plan, context.server, context.channel.id, second.mutation);

		// Gate the stale old-epoch checkpoint in flight across archive + restore rotation.
		let origCheckpoint = context.storage.collaboration.checkpoint.bind(
			context.storage.collaboration,
		);
		let entered = Promise.withResolvers<void>();
		let release = Promise.withResolvers<void>();
		let gatedOnce = true;
		(context.storage.collaboration as { checkpoint: typeof origCheckpoint }).checkpoint =
			async input => {
				if (gatedOnce && input.channelId === context.channel.id) {
					gatedOnce = false;
					entered.resolve();
					await release.promise;
				}
				return origCheckpoint(input);
			};

		let settling = Service.settle(plan);
		await entered.promise;

		let archived = await context.storage.channels.archive({
			id: context.channel.id,
			now: context.now,
			lease: context.lease,
		});
		expect(archived.changed).toBe(true);
		expect(archived.epoch).toBeDefined();
		expect(archived.epoch).not.toBe(epochBefore);

		let restored = await context.storage.channels.restore({
			id: context.channel.id,
			now: new Date(context.now.getTime() + 1_000),
		});
		expect(restored.changed).toBe(true);
		if (!restored.epoch) throw new Error("expected rotated epoch on restore");
		expect(restored.epoch).not.toBe(epochBefore);
		expect(restored.epoch).not.toBe(archived.epoch);

		// Release the held stale checkpoint: storage must reject it and keep the rotated epoch.
		release.resolve();
		await expect(settling).rejects.toBeInstanceOf(ChannelEpochChanged);
		expect(fatalErrors).toEqual([]);
		expect(Service.discarded(plan)).toBe(true);
		expect(discarded).toContainEqual([context.channel.id, "epoch"]);
		await Service.close(plan);

		let afterHeld = (await context.storage.collaboration.load(context.channel.id, context.now))!;
		expect(afterHeld.snapshot?.epoch).toBe(restored.epoch);
		expect((await Service.readStored(afterHeld)).source).toBe("# Release\n\nSecond.\n");

		// A stale old-epoch plan attempting a document update after archive + restore is fenced.
		let stalePlan = await Service.open(context.channel.id, context.backend, context.server);
		expect(stalePlan.document.epoch).toBe(restored.epoch);
		let archived2 = await context.storage.channels.archive({
			id: context.channel.id,
			now: new Date(context.now.getTime() + 2_000),
			lease: context.lease,
		});
		let restored2 = await context.storage.channels.restore({
			id: context.channel.id,
			now: new Date(context.now.getTime() + 3_000),
		});
		expect(restored2.epoch).not.toBe(archived2.epoch);
		expect(restored2.epoch).not.toBe(restored.epoch);

		let staleEdit = Edit.replace(stalePlan, stalePlan.revision, "# Release\n\nREFUSED STALE\n");
		if (!staleEdit.ok || !staleEdit.mutation) throw new Error("expected stale edit mutation");
		await expect(
			Service.publish(stalePlan, context.server, context.channel.id, staleEdit.mutation),
		).rejects.toBeInstanceOf(ChannelEpochChanged);
		expect(fatalErrors).toEqual([]);
		expect(Service.discarded(stalePlan)).toBe(true);
		await Service.close(stalePlan);

		let afterStale = (await context.storage.collaboration.load(context.channel.id, context.now))!;
		expect(afterStale.snapshot?.epoch).toBe(restored2.epoch);
		expect((await Service.readStored(afterStale)).source).toBe("# Release\n\nSecond.\n");
		expect(fatalErrors).toEqual([]);
	});

	it("drops old-epoch queued edits across a delayed restore reply and keeps stale-epoch-plus-newer-revision document-local", async () => {
		let context = await hosted();
		let fatalErrors: unknown[] = [];
		context.backend.fatal = err => fatalErrors.push(err);

		// 1. Delayed restore reply: storage commits restore (new epoch, writable) before adoptEpoch
		//    runs, and a client queues an old-epoch update during that exact gap.
		let plan = await Service.open(context.channel.id, context.backend, context.server);
		let seed = Edit.replace(plan, plan.revision, "# Release\n\nOriginal.\n");
		if (!seed.ok || !seed.mutation) throw new Error("expected seed mutation");
		await Service.publish(plan, context.server, context.channel.id, seed.mutation);
		await Service.settle(plan);

		let archived = await context.storage.channels.archive({
			id: context.channel.id,
			now: context.now,
			lease: context.lease,
		});
		if (!archived.epoch) throw new Error("expected archived epoch");
		Service.adoptEpoch(plan, archived.epoch);
		let archivedEpoch = plan.document.epoch;

		let peer = await Room.restore(
			archivedEpoch,
			Y.encodeStateAsUpdate(plan.document.doc),
			Service.source(plan),
			[],
		);
		let staleUpdate: Uint8Array;
		try {
			let beforeVec = Y.encodeStateVector(peer.doc);
			peer.editor.update(() => {
				let last = $getRoot().getLastChild();
				if (!$isParagraphNode(last)) throw new Error("expected body paragraph");
				last.append($createTextNode(" STALE DURING RESTORE REPLY"));
			}, { discrete: true });
			await Room.settle();
			staleUpdate = Y.encodeStateAsUpdate(peer.doc, beforeVec);
		} finally {
			peer.doc.destroy();
		}

		let restoreCommitted = Promise.withResolvers<void>();
		let releaseReply = Promise.withResolvers<void>();
		let restoring = Service.exclusive(plan, async () => {
			let restored = await context.storage.channels.restore({
				id: context.channel.id,
				now: new Date(context.now.getTime() + 1_000),
			});
			restoreCommitted.resolve();
			await releaseReply.promise;
			if (restored.changed && restored.epoch) Service.adoptEpoch(plan, restored.epoch);
			return restored;
		});
		await restoreCommitted.promise;

		// Storage is already writable under the new epoch, while the live plan still holds archivedEpoch.
		let wsFrames: Array<Record<string, unknown>> = [];
		let ws = {
			data: { room: context.channel.id, handle: "octocat", client: "c-gap", canEdit: true },
			send(value: string) {
				wsFrames.push(JSON.parse(value) as Record<string, unknown>);
			},
			publish() {},
			close() {},
		} as unknown as Socket;
		Service.submit(plan, ws, {
			kind: "plan:update",
			ts: 0,
			rid: "gap-req-1",
			id: "gap-upd-1",
			epoch: archivedEpoch,
			update: Buffer.from(staleUpdate).toString("base64"),
		});
		// Let GROUP_MS debounce fire while restore's reply is still delayed.
		await Bun.sleep(20);
		releaseReply.resolve();
		let restored = await restoring;
		await Service.drain(plan);

		expect(wsFrames.some(frame => frame.kind === "plan:ack")).toBe(false);
		expect(context.frames).toContainEqual(
			expect.objectContaining({
				kind: "plan:reset",
				epoch: restored.epoch,
				reason: "rebuilt",
			}),
		);
		expect(Service.source(plan)).toBe("# Release\n\nOriginal.\n");
		expect(Service.source(plan)).not.toContain("STALE DURING RESTORE REPLY");
		await Service.close(plan);

		let storedAfterGap = (await context.storage.collaboration.load(
			context.channel.id,
			context.now,
		))!;
		expect(storedAfterGap.snapshot?.epoch).toBe(restored.epoch);
		expect((await Service.readStored(storedAfterGap)).source).toBe("# Release\n\nOriginal.\n");
		expect(fatalErrors).toEqual([]);

		// 2. Stale old epoch PLUS a newer revision stays document-local (ChannelEpochChanged, zero fatals)
		//    for both update commits and checkpoints.
		let staleUpdatePlan = await Service.open(context.channel.id, context.backend, context.server);
		let staleCheckpointPlan = await Service.open(
			context.channel.id,
			context.backend,
			context.server,
		);
		// Dirty staleCheckpointPlan's checkpointed tracking so settle() actually calls checkpoint().
		staleCheckpointPlan.persistence.checkpointed = undefined;

		await context.storage.channels.archive({
			id: context.channel.id,
			now: new Date(context.now.getTime() + 2_000),
			lease: context.lease,
		});
		let restoredNext = await context.storage.channels.restore({
			id: context.channel.id,
			now: new Date(context.now.getTime() + 3_000),
		});
		let freshPlan = await Service.open(context.channel.id, context.backend, context.server);
		let advanced = Edit.replace(freshPlan, freshPlan.revision, "# Release\n\nAdvanced.\n");
		if (!advanced.ok || !advanced.mutation) throw new Error("expected advanced mutation");
		await Service.publish(freshPlan, context.server, context.channel.id, advanced.mutation);
		await Service.settle(freshPlan);
		await Service.close(freshPlan);

		let oldEdit = Edit.replace(
			staleUpdatePlan,
			staleUpdatePlan.revision,
			"# Release\n\nOLD EPOCH OLD REV\n",
		);
		if (!oldEdit.ok || !oldEdit.mutation) throw new Error("expected old edit mutation");
		await expect(
			Service.publish(staleUpdatePlan, context.server, context.channel.id, oldEdit.mutation),
		).rejects.toBeInstanceOf(ChannelEpochChanged);
		expect(fatalErrors).toEqual([]);
		expect(Service.discarded(staleUpdatePlan)).toBe(true);
		await Service.close(staleUpdatePlan);

		await expect(Service.settle(staleCheckpointPlan)).rejects.toBeInstanceOf(ChannelEpochChanged);
		expect(fatalErrors).toEqual([]);
		expect(Service.discarded(staleCheckpointPlan)).toBe(true);
		await Service.close(staleCheckpointPlan);

		let storedFinal = (await context.storage.collaboration.load(context.channel.id, context.now))!;
		expect(storedFinal.snapshot?.epoch).toBe(restoredNext.epoch);
		expect((await Service.readStored(storedFinal)).source).toBe("# Release\n\nAdvanced.\n");
		expect(fatalErrors).toEqual([]);

		// 3. Pre-checkpoint channel (update row exists, no snapshot row yet): archive + restore rotates
		//    the update's epoch and fences stale old-epoch commits and checkpoints.
		let preSnap = await context.storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "PreCheckpoint",
			createdBy: "U_octocat",
			now: context.now,
		});
		let preEpoch = ulid();
		await context.storage.collaboration.commit({
			channelId: preSnap.id,
			lease: context.lease,
			expectedRevision: 0,
			operationId: "pre-snap-1",
			epoch: preEpoch,
			update: new Uint8Array([1, 2, 3]),
			events: [],
			now: context.now,
		});
		await context.storage.channels.archive({
			id: preSnap.id,
			now: new Date(context.now.getTime() + 4_000),
			lease: context.lease,
		});
		let restoredPre = await context.storage.channels.restore({
			id: preSnap.id,
			now: new Date(context.now.getTime() + 5_000),
		});
		expect(restoredPre.epoch).toBeDefined();
		expect(restoredPre.epoch).not.toBe(preEpoch);
		await expect(
			context.storage.collaboration.commit({
				channelId: preSnap.id,
				lease: context.lease,
				expectedRevision: 1,
				operationId: "pre-snap-stale",
				epoch: preEpoch,
				update: new Uint8Array([4, 5, 6]),
				events: [],
				now: new Date(context.now.getTime() + 6_000),
			}),
		).rejects.toBeInstanceOf(ChannelEpochChanged);
		await expect(
			context.storage.collaboration.checkpoint({
				channelId: preSnap.id,
				lease: context.lease,
				expectedRevision: 1,
				generation: crypto.randomUUID(),
				revision: 1,
				throughSequence: 1,
				epoch: preEpoch,
				source: "",
				sourceHash: Service.sourceHash(""),
				document: new Uint8Array([1, 2, 3]),
				sidecar: {},
				createdAt: new Date(context.now.getTime() + 6_000),
			}),
		).rejects.toBeInstanceOf(ChannelEpochChanged);

		// 4. Idempotent no-op retry (changed: false) returns authoritative stored epoch on both
		//    snapshot-backed and pre-checkpoint channels, and post-commit reply loss reconciles
		//    the live room's epoch under Service.exclusive so the first fresh edit succeeds.
		let preRetryRestore = await context.storage.channels.restore({
			id: preSnap.id,
			now: new Date(context.now.getTime() + 6_500),
		});
		expect(preRetryRestore.changed).toBe(false);
		expect(preRetryRestore.epoch).toBe(restoredPre.epoch);

		let replyLossChannel = await context.storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "ReplyLoss",
			createdBy: "U_octocat",
			now: context.now,
		});
		let replyLossPlan = await Service.open(replyLossChannel.id, context.backend, context.server);
		let rlSeed = Edit.replace(replyLossPlan, replyLossPlan.revision, "# ReplyLoss\n\nStart.\n");
		if (!rlSeed.ok || !rlSeed.mutation) throw new Error("expected seed mutation");
		await Service.publish(replyLossPlan, context.server, replyLossChannel.id, rlSeed.mutation);
		await Service.settle(replyLossPlan);

		let rlArchived = await context.storage.channels.archive({
			id: replyLossChannel.id,
			now: context.now,
			lease: context.lease,
		});
		let rlArchiveRetry = await context.storage.channels.archive({
			id: replyLossChannel.id,
			now: new Date(context.now.getTime() + 6_800),
			lease: context.lease,
		});
		expect(rlArchiveRetry.changed).toBe(false);
		expect(rlArchiveRetry.epoch).toBe(rlArchived.epoch);
		await Service.syncEpoch(replyLossPlan, context.now, rlArchived.epoch);
		let epochBeforeRestore = replyLossPlan.document.epoch;

		// Simulate storage committing restore (rotating epoch) while the reply is lost before return.
		let origRestore = context.storage.channels.restore.bind(context.storage.channels);
		let dropOnce = true;
		(context.storage.channels as { restore: typeof origRestore }).restore = async input => {
			let result = await origRestore(input);
			if (dropOnce && input.id === replyLossChannel.id) {
				dropOnce = false;
				throw new Error("connection lost after commit");
			}
			return result;
		};
		await expect(
			Service.exclusive(replyLossPlan, async () => {
				try {
					let r = await context.storage.channels.restore({
						id: replyLossChannel.id,
						now: new Date(context.now.getTime() + 7_000),
					});
					await Service.syncEpoch(replyLossPlan, context.now, r.epoch);
					return r;
				} catch (err) {
					await Service.syncEpoch(replyLossPlan, context.now);
					throw err;
				}
			}),
		).rejects.toThrow("connection lost after commit");
		expect(replyLossPlan.document.epoch).not.toBe(epochBeforeRestore);

		// Also verify a no-op retry (changed: false) returns the authoritative stored epoch and
		// reconciles a lagging live room (as when the catch-path read also failed during an outage).
		let laggingPlan = await Service.open(replyLossChannel.id, context.backend, context.server);
		laggingPlan.document.epoch = epochBeforeRestore;
		laggingPlan.persistence.committedEpoch = epochBeforeRestore;
		let retryResult = await context.storage.channels.restore({
			id: replyLossChannel.id,
			now: new Date(context.now.getTime() + 8_000),
		});
		expect(retryResult.changed).toBe(false);
		expect(retryResult.epoch).toBe(replyLossPlan.document.epoch);
		await Service.syncEpoch(laggingPlan, context.now, retryResult.epoch);
		expect(laggingPlan.document.epoch).toBe(replyLossPlan.document.epoch);
		await Service.close(laggingPlan);

		// First genuinely fresh edit on the reconciled live room succeeds cleanly (zero discard/fatal).
		let freshAfterLoss = Edit.replace(
			replyLossPlan,
			replyLossPlan.revision,
			"# ReplyLoss\n\nFresh after lost reply.\n",
		);
		if (!freshAfterLoss.ok || !freshAfterLoss.mutation) {
			throw new Error("expected fresh mutation");
		}
		await Service.publish(
			replyLossPlan,
			context.server,
			replyLossChannel.id,
			freshAfterLoss.mutation,
		);
		expect(Service.discarded(replyLossPlan)).toBe(false);
		expect(Service.source(replyLossPlan)).toBe("# ReplyLoss\n\nFresh after lost reply.\n");
		await Service.close(replyLossPlan);
		expect(fatalErrors).toEqual([]);
	});
});
