import { describe, expect, it } from "bun:test";

import { $createTextNode, $getRoot, $isParagraphNode } from "lexical";
import * as Y from "yjs";

import * as Room from "./room";
import * as Service from "./service";
import { StorageUnreachable, unavailable } from "../storage/errors";
import { MemoryStorage } from "../storage/memory/adapter";

import type { Server } from "bun";
import type { Plan as Wire, Request } from "@chopin/protocol";
import type { CommitChannel, CommitResult } from "../storage/model";
import type { Socket, SocketData } from "../wire";

type Commit = (input: CommitChannel) => Promise<CommitResult>;

/**
 * A failed commit answers after a moment, as a database does, so the test is waiting on the save
 * when it fails.
 */
async function later(): Promise<void> {
	await Bun.sleep(5);
}

/** A database that dropped the connection: what a failover looks like from the server. */
function dropped(): StorageUnreachable {
	return new StorageUnreachable(
		"cannot commit channel",
		"failed to connect",
		Object.assign(new Error("Failed to connect"), { code: "ERR_POSTGRES_CONNECTION_REFUSED" }),
	);
}

async function opened(writer: () => boolean = () => true, titles = false) {
	let now = new Date("2026-12-06T09:26:54.000Z");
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
	let server = { publish() {} } as unknown as Server<SocketData>;
	let fatal: unknown[] = [];
	let backend: Service.Backend = {
		storage,
		lease: () => lease,
		writer,
		fatal: err => fatal.push(err),
		...(titles ? { documentTitles: true } : {}),
	};
	let plan = await Service.open(channel.id, backend, server);
	let original = storage.collaboration.commit;
	let commits = 0;
	/** Each commit from now on goes through `next`, which decides how the database answers. */
	let answer = (
		next: (input: CommitChannel, commit: Commit, call: number) => Promise<CommitResult>,
	) => {
		(storage.collaboration as { commit: Commit }).commit = input =>
			next(input, original, ++commits);
	};
	let frames: Array<Record<string, unknown>> = [];
	let ws = {
		data: { room: channel.id, handle: "octocat", client: "client", canEdit: true },
		send(value: string) {
			frames.push(JSON.parse(value) as Record<string, unknown>);
		},
		publish() {},
		close() {},
	} as unknown as Socket;
	/** A person types `text` at the end of the first paragraph, as their browser sends it. */
	let type = async (text: string, rid: string) => {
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
			paragraph.append($createTextNode(text));
		}, { discrete: true });
		await Room.settle();
		let update = Y.encodeStateAsUpdate(peer.doc, before);
		peer.doc.destroy();
		let message: Request<Wire.Submit> = {
			kind: "plan:update",
			ts: 0,
			rid,
			id: `update-${rid}`,
			epoch: plan.document.epoch,
			update: Buffer.from(update).toString("base64"),
		};
		await send(message);
		return message;
	};
	/** The browser sends `message`, and the save it causes ends. */
	let send = async (message: Request<Wire.Submit>) => {
		let flushing = plan.flushing;
		Service.submit(plan, ws, message);
		while (plan.flushing === flushing) await Bun.sleep(1);
		await plan.flushing.catch(() => {});
	};
	let acked = (rid: string) => frames.some(frame => frame.kind === "plan:ack" && frame.rid === rid);
	let stored = async () => (await storage.collaboration.load(channel.id, now))!;
	return { plan, answer, commits: () => commits, type, send, acked, stored, fatal };
}

describe("a save while the database can't be reached", () => {
	it("acknowledges an edit once the database takes it, after dropping its first two tries", async () => {
		let context = await opened();
		context.answer(async (input, commit, call) => {
			if (call <= 2) throw dropped();
			return commit(input);
		});

		await context.type(" Saved after the failover.", "r1");

		expect(context.fatal).toEqual([]);
		expect(context.commits()).toBe(3);
		expect(context.acked("r1")).toBe(true);
		let stored = await context.stored();
		expect(stored.updates).toHaveLength(1);
		expect(stored.channel.revision).toBe(1);
		expect(Service.source(context.plan)).toContain("Saved after the failover.");
		await Service.close(context.plan);
	});

	it("commits an edit once when its first commit landed but the answer was lost, and the next edit still saves", async () => {
		let context = await opened();
		context.answer(async (input, commit, call) => {
			if (call === 1) {
				// The database committed it; the connection dropped before the answer came back.
				await commit(input);
				throw dropped();
			}
			return commit(input);
		});

		await context.type(" First.", "r1");
		await context.type(" Second.", "r2");

		expect(context.fatal).toEqual([]);
		expect(context.acked("r1")).toBe(true);
		expect(context.acked("r2")).toBe(true);
		let stored = await context.stored();
		expect(stored.updates).toHaveLength(2);
		expect(stored.channel.revision).toBe(2);
		expect(context.plan.persistence.revision).toBe(2);
		await Service.close(context.plan);
	});

	it("finalizes an MCP rewrite's title receipt when its first commit landed but the answer was lost", async () => {
		let context = await opened(() => true, true);
		context.answer(async (input, commit, call) => {
			if (call === 1) {
				await commit(input);
				throw dropped();
			}
			let answered = await commit(input);
			if (!answered.repeated) return answered;
			// As PostgreSQL answers a repeat: its revision and sequence, and the title, but no sidecar.
			let { sidecar: _, ...repeat } = answered;
			return repeat;
		});

		let outcome = await Service.exclusive(
			context.plan,
			() =>
				Service.rewrite(context.plan, "# Renamed\n\nNew body.\n", (source, revision) => ({
					idempotencyKey: "rename",
					fingerprint: "rename",
					fromRevision: context.plan.revision,
					client: { name: "test", version: "1" },
					document: {
						source,
						revision,
						title: "Renamed",
						url: "/documents/octo-org/score/release",
					},
				})),
		);

		expect(outcome.ok).toBe(true);
		expect(context.fatal).toEqual([]);
		expect(context.commits()).toBe(2);
		expect(context.plan.mcpUpdates.at(-1)!.document).toMatchObject({
			title: "Renamed",
			url: "/documents/octo-org/score/renamed",
		});
		await Service.close(context.plan);
	});

	it("keeps the writer's revision when a save that ran again finds an older save of the same edit", async () => {
		let context = await opened();
		let first = await context.type(" First.", "r1");
		await context.type(" Second.", "r2");
		context.answer(async (input, commit, call) => {
			if (call === 1) {
				await later();
				throw dropped();
			}
			return commit(input);
		});

		// A browser that never saw the first answer sends the same edit again.
		await context.send({ ...first, rid: "r1-again" });
		await context.type(" Third.", "r3");

		expect(context.fatal).toEqual([]);
		expect(context.acked("r3")).toBe(true);
		let stored = await context.stored();
		expect(stored.channel.revision).toBe(context.plan.persistence.revision);
		expect(Service.source(context.plan)).toContain("First. Second. Third.");
		await Service.close(context.plan);
	});

	it("gives the save up, unacknowledged, once this process is no longer the writer", async () => {
		let writer = true;
		let context = await opened(() => writer);
		context.answer(async () => {
			await later();
			// The lease's own deadline passes while the database is still away.
			writer = false;
			throw dropped();
		});

		await context.type(" Never saved.", "r1");

		expect(context.commits()).toBe(1);
		expect(context.fatal).toHaveLength(1);
		expect(context.fatal[0]).toBeInstanceOf(StorageUnreachable);
		expect(context.acked("r1")).toBe(false);
		expect((await context.stored()).updates).toHaveLength(0);
	});

	it("doesn't try again when the writer's deadline passed during the pause", async () => {
		let asked = 0;
		let context = await opened(() => ++asked === 1);
		context.answer(async () => {
			await later();
			throw dropped();
		});

		await context.type(" Never saved.", "r1");

		expect(context.commits()).toBe(1);
		expect(asked).toBe(2);
		expect(context.fatal).toHaveLength(1);
		expect(context.acked("r1")).toBe(false);
	});

	it("doesn't try again when the process has no say in who writes", async () => {
		let context = await opened();
		context.plan.persistence.writer = undefined;
		context.answer(async () => {
			await later();
			throw dropped();
		});

		await context.type(" Never saved.", "r1");

		expect(context.commits()).toBe(1);
		expect(context.fatal).toHaveLength(1);
		expect(context.acked("r1")).toBe(false);
	});

	it("gives up at once on a storage failure that isn't a lost connection", async () => {
		let context = await opened();
		context.answer(async () => {
			await later();
			throw unavailable("cannot commit channel", new Error('relation "channels" does not exist'));
		});

		await context.type(" Never saved.", "r1");

		expect(context.commits()).toBe(1);
		expect(context.fatal).toHaveLength(1);
		expect(context.fatal[0]).not.toBeInstanceOf(StorageUnreachable);
		expect(context.acked("r1")).toBe(false);
	});
});
