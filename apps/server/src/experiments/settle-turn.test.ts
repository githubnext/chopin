import { expect, test } from "bun:test";

import * as Rooms from "../rooms";
import { startSettle } from "./settle-turn";

import type { ServerInstructionDeps } from "../chat/server-instruction";
import type * as Chat from "../chat/service";
import type * as Service from "../plan/service";
import type { Socket } from "../wire";

const REPOSITORY = { id: "R_1", owner: "acme", name: "app", defaultBranch: "main" };

/** A settling turn as main.ts starts one, over real Rooms and fake Planner plumbing. */
function harness(
	options: { agent?: boolean; owner?: boolean; child?: boolean; attached?: boolean } = {},
) {
	let channelId = crypto.randomUUID();
	let opened: Rooms.Room[] = [];
	let turns: { sessionId: string | undefined; repository: unknown; handle: string }[] = [];
	let deps: ServerInstructionDeps = {
		agent: options.agent ?? true,
		unavailable: () => false,
		owner: async () => options.owner ? { repository: REPOSITORY, release: () => {} } : undefined,
		transition: (_id, action) => action(),
		open: async room => {
			opened.push(room);
			return room.plan ??= {} as Service.Plan;
		},
		conversation: (_room, sessionId, repository) => {
			let chat = { waiting: [] as unknown[], running: undefined as Promise<void> | undefined };
			return { chat, sessionId, repository } as unknown as Chat.Room;
		},
		instruct: (context, instruction) => {
			let { sessionId, repository } = context as unknown as {
				sessionId?: string;
				repository: unknown;
			};
			turns.push({ sessionId, repository, handle: instruction.handle });
			context.chat.running = Promise.resolve();
		},
		evict: () => {},
	};
	let attachment = { attached: options.attached ?? false };
	let settle = () =>
		startSettle(
			{
				instruction: deps,
				channel: async () => options.child ? { parentChannelId: "parent" } : {},
				attached: options.attached === undefined ? undefined : async () => attachment.attached,
			},
			channelId,
			() => ({ handle: "maggie", text: "Review the evidence", said: "Reviewing" }),
		);
	let cleanup = () => {
		let room = Rooms.get(channelId);
		if (room) Rooms.forget(room);
	};
	return { channelId, opened, turns, settle, cleanup, attachment, deps };
}

function socket(
	channelId: string,
	principalId: string,
	state: { canEdit?: boolean; closed?: boolean } = {},
): Socket {
	return {
		data: {
			room: channelId,
			client: crypto.randomUUID(),
			handle: "requester",
			principalId,
			sessionId: "S_requester",
			canEdit: state.canEdit ?? true,
			closed: state.closed ?? false,
			repositoryId: REPOSITORY.id,
			repositoryOwner: REPOSITORY.owner,
			repositoryName: REPOSITORY.name,
			repositoryDefaultBranch: REPOSITORY.defaultBranch,
		},
	} as unknown as Socket;
}

test("no socket ever claims the Planner for a settling turn: the requester's, a viewer's, a closed one or another person's", async () => {
	for (
		let state of [
			{ principalId: "U_requester" },
			{ principalId: "U_requester", canEdit: false },
			{ principalId: "U_requester", closed: true },
			{ principalId: "U_other" },
		]
	) {
		let context = harness();
		try {
			let room = Rooms.join(socket(context.channelId, state.principalId, state));
			room.plan = {} as Service.Plan;
			expect(await context.settle()).toBe(false);
			expect(context.turns).toEqual([]);
		} finally {
			context.cleanup();
		}
	}
});

test("an existing owner takes it in a reopened room", async () => {
	let context = harness({ owner: true });
	try {
		expect(Rooms.get(context.channelId)).toBeUndefined();
		expect(await context.settle()).toBe(true);
		expect(context.opened.map(room => room.id)).toEqual([context.channelId]);
		expect(context.turns).toEqual([
			{ sessionId: undefined, repository: REPOSITORY, handle: "maggie" },
		]);
	} finally {
		context.cleanup();
	}
});

test("without an owner, nothing is claimed and the turn stays pending", async () => {
	let context = harness();
	try {
		// Someone else's socket never claims for the requester.
		Rooms.join(socket(context.channelId, "U_other")).plan = {} as Service.Plan;
		expect(await context.settle()).toBe(false);
		expect(context.turns).toEqual([]);
		expect(context.opened).toEqual([]);
	} finally {
		context.cleanup();
	}
});

test("with the agent off, no turn starts and it stays pending", async () => {
	let context = harness({ agent: false, owner: true });
	try {
		expect(await context.settle()).toBe(false);
		expect(context.turns).toEqual([]);
	} finally {
		context.cleanup();
	}
});

test("under the remote harness it waits for an attached Planner", async () => {
	let context = harness({ owner: true, attached: false });
	try {
		expect(await context.settle()).toBe(false);
		expect(context.turns).toEqual([]);
		expect(context.opened).toEqual([]);
		context.attachment.attached = true;
		expect(await context.settle()).toBe(true);
		expect(context.turns).toEqual([
			{ sessionId: undefined, repository: REPOSITORY, handle: "maggie" },
		]);
	} finally {
		context.cleanup();
	}
});

test("a child document's turn is dropped rather than retried forever", async () => {
	let context = harness({ owner: true, child: true });
	try {
		expect(await context.settle()).toBe("drop");
		expect(context.turns).toEqual([]);
	} finally {
		context.cleanup();
	}
});
