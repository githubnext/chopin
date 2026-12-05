import * as Presence from "../plan/presence";
import type { ChatQueueRow } from "../storage/model";
import * as Chat from "./service";
import { jobStream } from "./job-stream.test-fixtures";

function rowKey(channelId: string, thread: string, entryId: string): string {
	return JSON.stringify([channelId, thread, entryId]);
}

/** The rows a Chat's waiting messages keep (`ChatQueueStore`), shared by a harness and its restarts. */
export function queueRows() {
	let rows = new Map<string, ChatQueueRow>();
	let key = rowKey;
	return {
		rows,
		put: async (_lease: unknown, row: ChatQueueRow) =>
			void rows.set(key(row.channelId, row.thread, row.entryId), row),
		delete: async (_lease: unknown, channelId: string, thread: string, entryId: string) =>
			void rows.delete(key(channelId, thread, entryId)),
		list: async (channelId: string) =>
			[...rows.values()].filter(row => row.channelId === channelId),
		channels: async () => [...new Set([...rows.values()].map(row => row.channelId))],
	};
}

/**
 * A Chat with a stand-in for its room, and `close`, which closes the Chat, then its plan's presence,
 * in the order a document's close does. Each harness is added to `open`, for the caller to close.
 */
export function harness(agent = true, open: Array<{ close(): Promise<void> }>, line = queueRows()) {
	let chat = Chat.create();
	let presence = Presence.create();
	let stream = jobStream();
	let frames: Array<Record<string, unknown>> = [];
	let brokenFrame: string | undefined;
	let ownerAvailable = true;
	let expiresAt = new Date(Date.now() + 60 * 60 * 1000);
	let owner = {
		access: { token: "gho_test", revision: 1, expiresAt },
		session: { expiresAt },
		user: { id: "U_owner", login: "owner" },
	};
	let repository = { id: "repo", owner: "owner", name: "repo", defaultBranch: "main" };
	let context = {
		chat,
		plan: { chat, records: new Map(), presence },
		server: {
			publish(_topic: string, body: string) {
				let frame = JSON.parse(body) as Record<string, unknown>;
				if (frame.kind === brokenFrame) throw new Error("socket broadcast failed");
				frames.push(frame);
			},
		},
		room: "room",
		config: { agent },
		claimantSessionId: "session",
		repository,
		persist: async () => {},
		// This harness's session takes a message while its turn runs, anyone's: its turns don't run on
		// the accounts of whoever caused them.
		steers: () => true,
		perPerson: () => false,
		activeOwner: async () => ({
			ownerSessionId: "session",
			ownerGeneration: 1,
			credentialRevision: 1,
			repository,
			signal: new AbortController().signal,
			revalidate: async () => true,
			release() {},
		}),
		openPlannerSession: async () => ({ ok: true, value: stream.session() }),
		auth: {
			storage: {
				channels: {
					claimAgentOwner: async () => ({
						ownerSessionId: ownerAvailable ? "session" : undefined,
						generation: 1,
						summary: "",
						transcriptCursor: 0,
					}),
					updateAgentContext: async () => {},
				},
				chatQueue: line,
			},
			sessions: {
				resolve: async () => owner,
				// Each member who sends here is signed in, as a browser's sender always is: a Copilot SDK
				// turn runs on their own GitHub token.
				forUser: async (userId: string) => ({
					...owner,
					user: { id: userId, login: userId.replace(/^U_/, "") },
					access: { ...owner.access, token: `gho_${userId}` },
				}),
				use: async () => ({
					authenticated: owner,
					value: { ...repository, permissions: { push: true, admin: false } },
				}),
			},
		},
	} as unknown as Chat.Room;
	let made = {
		chat,
		context,
		frames,
		line,
		...stream,
		breakFrame: (kind: string) => brokenFrame = kind,
		setOwnerAvailable: (value: boolean) => ownerAvailable = value,
		async close() {
			try {
				await Chat.close(chat);
			} finally {
				Presence.destroy(presence);
			}
		},
	};
	open.push(made);
	return made;
}
