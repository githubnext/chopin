import { afterEach, expect, test } from "bun:test";

import * as Chat from "../chat/service";
import { notAttachedRefusal } from "../harness/remote/attachments";
import { handler, TOOLS } from "../mcp";
import { rooted } from "../testing/rooted";
import { MemoryMcpInvocationStore } from "../storage/memory/mcp-invocations";
import {
	IdempotentInvocations,
	invocationFingerprint,
	invokeRouted,
	MAX_SYSTEM_TURNS_PER_HOUR,
	SystemTurns,
} from "./invoke";
import { PendingSystemInstructions } from "./system-instructions";
import { testLease } from "../storage/contract-support";

let cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (let cleanup of cleanups.splice(0)) await cleanup();
});

import type { InvokePlanner, InvokePlannerInput } from "../mcp";
import type { Lease } from "../storage/model";
import type { InvocationRoute, KeyedInvocation } from "./invoke";

type Rooted = Awaited<ReturnType<typeof rooted>>;

function endpoint(invoke?: InvokePlanner<string>) {
	return handler({
		caller: () => "octocat",
		documents: { list: async () => [], read: async () => undefined },
		invoke,
	});
}

async function call(mcp: ReturnType<typeof endpoint>, method: string, params?: unknown) {
	let response = await mcp(
		new Request("http://localhost/mcp", {
			method: "POST",
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
		}),
	);
	return response.json();
}

test("invoke_planner is available only with its capability and returns the document URL", async () => {
	let input = {
		id: "/documents/octo-org/score/release",
		instruction: "  Plan this.\n",
		checkout: "/tmp/score",
	};
	let document = {
		id: "document-id",
		title: "Release",
		url: "http://localhost/documents/octo-org/score/release",
	};
	let received: Array<{ caller: string; input: InvokePlannerInput }> = [];
	let mcp = endpoint({
		async invoke(caller, input) {
			received.push({ caller, input });
			return { kind: "invoked", document };
		},
	});
	let tool = TOOLS.find(tool => tool.name === "invoke_planner");
	expect(tool).toBeDefined();
	expect((await call(endpoint(), "tools/list")).result.tools).not.toContainEqual(tool);
	expect(
		(await call(endpoint(), "tools/call", { name: "invoke_planner", arguments: input })).error.code,
	).toBe(-32601);
	expect((await call(mcp, "tools/list")).result.tools).toContainEqual(tool);
	expect((await call(mcp, "initialize", {})).result.instructions).toContain("invoke_planner:");
	let result = await call(mcp, "tools/call", { name: "invoke_planner", arguments: input });
	expect(result.result.structuredContent).toEqual(document);
	expect(received).toEqual([{ caller: "octocat", input }]);
});

test("tools/list declares invoke_planner's optional idempotencyKey, so a client can tell retries replay", async () => {
	let mcp = endpoint({
		async invoke() {
			return { kind: "invoked", document: { id: "id", title: "Document", url: "/document" } };
		},
	});
	let listed = (await call(mcp, "tools/list")).result.tools.find(
		(tool: { name: string }) => tool.name === "invoke_planner",
	);
	expect(listed.inputSchema.properties.idempotencyKey).toMatchObject({
		type: "string",
		minLength: 1,
		maxLength: 128,
	});
	expect(listed.inputSchema.required).not.toContain("idempotencyKey");
});

test("invoke_planner validates strict arguments and counts instruction bytes without rewriting text", async () => {
	let received: InvokePlannerInput[] = [];
	let mcp = endpoint({
		async invoke(_caller, input) {
			received.push(input);
			return { kind: "invoked", document: { id: input.id, title: "Document", url: "/document" } };
		},
	});
	let valid = { id: "document-id", instruction: "go" };
	for (
		let args of [
			{},
			{ ...valid, id: " " },
			{ ...valid, instruction: " \n\t" },
			{ ...valid, instruction: "a".repeat(65_537) },
			{ ...valid, instruction: "é".repeat(32_769) },
			{ ...valid, instruction: 3 },
			{ ...valid, checkout: "relative/path" },
			{ ...valid, checkout: null },
			{ ...valid, checkout: "" },
			{ ...valid, extra: true },
			{ ...valid, as: "member" },
			{ ...valid, as: true },
			{ ...valid, idempotencyKey: "" },
			{ ...valid, idempotencyKey: " \t" },
			{ ...valid, idempotencyKey: "k".repeat(129) },
			{ ...valid, idempotencyKey: 7 },
			{ ...valid, idempotencyKey: null },
		]
	) {
		let result = await call(mcp, "tools/call", { name: "invoke_planner", arguments: args });
		expect(result.error.code).toBe(-32602);
	}
	expect(received).toEqual([]);
	let exact = { ...valid, instruction: "é".repeat(32_768) };
	expect(
		(await call(mcp, "tools/call", { name: "invoke_planner", arguments: exact })).result.isError,
	).toBeUndefined();
	expect(received).toEqual([exact]);
	let system = { ...valid, as: "system" };
	expect(
		(await call(mcp, "tools/call", { name: "invoke_planner", arguments: system })).result.isError,
	).toBeUndefined();
	expect(received).toEqual([exact, system]);
	let keyed = { ...valid, idempotencyKey: "é".repeat(128) };
	expect(
		(await call(mcp, "tools/call", { name: "invoke_planner", arguments: keyed })).result.isError,
	).toBeUndefined();
	expect(received).toEqual([exact, system, keyed]);
});

test("invoke_planner exposes each refusal as an object code", async () => {
	for (
		let code of [
			"document-unavailable",
			"repository-forbidden",
			"document-archived",
			"planner-not-attached",
			"planner-owner-unavailable",
			"checkout-unverified",
			"planner-unavailable",
			"planner-busy",
			"system-turn-forbidden",
			"system-turn-limited",
			"idempotency-conflict",
		] as const
	) {
		let mcp = endpoint({ invoke: async () => ({ kind: "refused", code }) });
		let result = await call(mcp, "tools/call", {
			name: "invoke_planner",
			arguments: { id: "document-id", instruction: "go" },
		});
		expect(result.result).toMatchObject({ isError: true, structuredContent: { code } });
	}
});

test("invoke_planner carries a refusal's message beside its code", async () => {
	let message = "No machine for this session yet, so this message wasn't sent.";
	let mcp = endpoint({
		invoke: async () => ({ kind: "refused", code: "planner-not-attached", message }),
	});
	let result = await call(mcp, "tools/call", {
		name: "invoke_planner",
		arguments: { id: "document-id", instruction: "go" },
	});
	expect(result.result).toMatchObject({
		isError: true,
		structuredContent: { code: "planner-not-attached", message },
	});
	expect(JSON.parse(result.result.content[0].text)).toEqual({
		code: "planner-not-attached",
		message,
	});
});

/** A root and child, with `invokePlanner` routed as `main.ts` routes it. */
async function routed(options: {
	plannerAccount?: string;
	now?: () => number;
	systemInstructions?: (fixture: Rooted) => InvocationRoute["systemInstructions"];
} = {}) {
	let fixture = await rooted({ root: "# Root\n\nRoot prose.\n", child: "# Child\n\nFinding.\n" });
	cleanups.push(fixture.close);
	let opened: string[] = [];
	let released = 0;
	let route = {
		channels: fixture.storage.channels,
		deleting: () => false,
		transition: <T>(_id: string, action: () => Promise<T>) => action(),
		open: async (rootId: string) => {
			opened.push(rootId);
			if (rootId !== fixture.root.channel.id) throw new Error(`unexpected room ${rootId}`);
			return { context: fixture.root.context, release: () => released++ };
		},
		plannerAccount: () => options.plannerAccount,
		systemTurns: new SystemTurns(options.now),
		systemInstructions: options.systemInstructions?.(fixture),
	};
	let invoke = async (
		channelId: string,
		repositoryId = fixture.repository.id,
		as: {
			user?: { id: string; login: string };
			system?: boolean;
			instruction?: string;
			orchestrated?: Chat.Orchestrated;
			keyed?: KeyedInvocation;
		} = {},
	) => {
		let channel = (await fixture.storage.channels.get(channelId))!;
		let user = as.user ?? fixture.user;
		return invokeRouted(route, {
			channel,
			repository: {
				...fixture.repository,
				id: repositoryId,
				permissions: { push: true, pull: true, admin: false },
			},
			user: { id: user.id, login: user.login, avatarUrl: "" },
			instruction: as.instruction ?? "Summarize the open findings.",
			...(as.system ? { system: true } : {}),
			...(as.orchestrated ? { orchestrated: as.orchestrated } : {}),
			...(as.keyed ? { keyed: as.keyed } : {}),
		} as never);
	};
	return { ...fixture, invoke, opened, released: () => released };
}

const RIVAL = { id: "U_rival", login: "rival" };
const FOLLOW_UP = "A workflow run finished. Update the document from its results.";

test("a system invocation starts a Planner turn with its instruction behind a system notice", async () => {
	let { invoke, root, turns } = await routed();
	let system = { system: true, instruction: FOLLOW_UP };
	expect(await invoke(root.channel.id, undefined, system)).toBeUndefined();
	await turns.started();
	expect(turns.prompts.at(-1)).toContain(FOLLOW_UP);
	expect(root.plan.chat.entries).toEqual([
		expect.objectContaining({
			author: { kind: "system" },
			text: "Automatic follow-up requested by @ana.",
		}),
	]);
	expect(root.plan.chat.entries.some(entry => entry.text.includes(FOLLOW_UP))).toBe(false);
});

test("a system invocation for a sleeping Planner is saved without asking for a machine", async () => {
	let saved: string[] = [];
	let { invoke, root, released } = await routed({
		systemInstructions: () => ({
			seen: async () => false,
			waiting: async () => false,
			keep: async value => {
				saved.push(value.instruction.text);
				return "kept";
			},
		}),
	});
	let starts = 0;
	root.context.plannerStarting = async () => {
		starts++;
	};
	root.context.plannerNotAttached = async () =>
		notAttachedRefusal("https://chopin.test/doc", "owner/repository", true);
	expect(await invoke(root.channel.id, undefined, { system: true, instruction: FOLLOW_UP }))
		.toBeUndefined();
	expect(saved).toEqual([FOLLOW_UP]);
	expect(starts).toBe(0);
	expect(root.plan.chat.entries).toEqual([]);
	expect(released()).toBe(1);
});

test("a waiting automatic instruction that expires before its turn starts does not run", async () => {
	let { root, turns, user } = await routed();
	let time = root.context.auth.clock().getTime();
	root.context.auth.clock = () => new Date(time);
	let persist = root.context.persist;
	root.context.persist = async () => {
		await persist();
		time += 1_000;
	};
	let result = await Chat.invoke(
		root.context,
		user,
		FOLLOW_UP,
		undefined,
		undefined,
		undefined,
		"Automatic follow-up",
		{ entryId: "waiting-instruction", expiresAt: time + 1_000 },
	);
	expect(result).toBe("planner-unavailable");
	expect(turns.prompts).toEqual([]);
	expect(root.plan.chat.busy).toBe(false);
});

test("an unkeyed automatic instruction like one still waiting starts nothing until that one has run", async () => {
	let delivered: string[] = [];
	let queue: PendingSystemInstructions | undefined;
	let { invoke, root, turns } = await routed({
		systemInstructions: fixture =>
			queue = new PendingSystemInstructions({
				store: fixture.storage.systemInstructions,
				lease: () => fixture.lease,
				now: () => new Date(),
				available: async () => true,
				deliver: async row => {
					delivered.push(row.instruction.text);
					return "done";
				},
			}),
	});
	let system = { system: true, instruction: FOLLOW_UP };
	root.context.plannerNotAttached = async () =>
		notAttachedRefusal("https://chopin.test/doc", "owner/repository", true);
	expect(await invoke(root.channel.id, undefined, system)).toBeUndefined();
	delete root.context.plannerNotAttached;
	expect(await invoke(root.channel.id, undefined, system)).toBeUndefined();
	expect(turns.prompts).toEqual([]);
	expect(root.plan.chat.entries).toEqual([]);

	await queue!.requested(root.channel.id, new Date(Date.now() + 1_000));
	expect(delivered).toEqual([FOLLOW_UP]);
	expect(await invoke(root.channel.id, undefined, system)).toBeUndefined();
	await turns.started();
	expect(turns.prompts.at(-1)).toContain(FOLLOW_UP);
});

/** Invokes a waiting automatic instruction as the queue does, hearing whether its prompt went out. */
function waitingInstruction(
	context: Chat.Room,
	user: { id: string; login: string },
	begin: () => Promise<boolean> = async () => true,
) {
	let sent = Promise.withResolvers<Chat.Sent>();
	let invoked = Chat.invoke(
		context,
		user,
		FOLLOW_UP,
		undefined,
		undefined,
		undefined,
		"Automatic follow-up requested by @ana.",
		{ entryId: "waiting-instruction", sending: { begin, outcome: sent.resolve } },
	);
	return { invoked, sent: sent.promise };
}

test("a waiting automatic instruction is recorded as sending before its prompt goes out", async () => {
	let { root, turns, user } = await routed();
	let prompts: number[] = [];
	let { invoked, sent } = waitingInstruction(root.context, user, async () => {
		prompts.push(turns.prompts.length);
		return true;
	});
	expect(await invoked).toBeUndefined();
	expect(await sent).toBe("sent");
	expect(prompts).toEqual([0]);
	expect(turns.prompts.at(-1)).toContain(FOLLOW_UP);
});

test("a waiting automatic instruction whose session can't open is unsent, and runs later under the same notice", async () => {
	let { root, turns, user } = await routed();
	let open = root.context.openPlannerSession;
	root.context.openPlannerSession = async () => {
		throw new Error("The machine's connection dropped.");
	};
	let first = waitingInstruction(root.context, user);
	expect(await first.invoked).toBeUndefined();
	expect(await first.sent).toBe("unsent");
	await root.plan.chat.running;
	expect(turns.prompts).toEqual([]);

	root.context.openPlannerSession = open;
	let second = waitingInstruction(root.context, user);
	expect(await second.invoked).toBeUndefined();
	expect(await second.sent).toBe("sent");
	expect(turns.prompts.at(-1)).toContain(FOLLOW_UP);
	expect(root.plan.chat.entries.filter(entry => entry.id === "waiting-instruction")).toHaveLength(
		1,
	);
});

test("a waiting automatic instruction that can't be recorded as sending never reaches the Planner", async () => {
	let { root, turns, user } = await routed();
	let { invoked, sent } = waitingInstruction(root.context, user, async () => false);
	expect(await invoked).toBeUndefined();
	expect(await sent).toBe("unsent");
	await root.plan.chat.running;
	expect(turns.prompts).toEqual([]);
	expect(root.plan.chat.busy).toBe(false);
	expect(root.plan.chat.entries.map(entry => entry.id)).toEqual(["waiting-instruction"]);
});

test("a waiting automatic instruction stopped before its prompt goes out says so", async () => {
	let { root, turns, user } = await routed();
	let { invoked, sent } = waitingInstruction(root.context, user, async () => {
		root.plan.chat.turnController?.abort();
		return true;
	});
	expect(await invoked).toBeUndefined();
	expect(await sent).toBe("stopped");
	await root.plan.chat.running;
	expect(turns.prompts).toEqual([]);
});

/** A remote Planner holds the document: its owner is claimed, and it is attached. */
async function attachRemotePlanner(context: Chat.Room) {
	await Chat.resolveOwner(
		context.auth,
		context.repository,
		context.room,
		context.claimantSessionId,
	);
	context.plannerNotAttached = async () => undefined;
}

test("an automatic follow-up that reaches a server on its way out runs once on the next, with no request first", async () => {
	let delivered: string[] = [];
	let queue: PendingSystemInstructions | undefined;
	let { invoke, released, root, turns } = await routed({
		systemInstructions: fixture =>
			queue = new PendingSystemInstructions({
				store: fixture.storage.systemInstructions,
				lease: () => fixture.lease,
				now: () => new Date(),
				available: async () => true,
				deliver: async row => {
					delivered.push(row.instruction.text);
					return "done";
				},
			}),
	});
	await attachRemotePlanner(root.context);
	Chat.holdStarts();
	cleanups.push(async () => Chat.holdStarts(false));
	let system = { system: true, instruction: FOLLOW_UP };
	expect(await invoke(root.channel.id, undefined, system)).toBeUndefined();
	// It started nothing here, and the same follow-up sent again adds nothing.
	expect(await invoke(root.channel.id, undefined, system)).toBeUndefined();
	expect(turns.prompts).toEqual([]);
	expect(root.plan.chat.entries).toEqual([]);
	expect(released()).toBe(2);

	// The next server delivers it as soon as its Planner can take it, without a person asking.
	await queue!.resume(root.channel.id);
	await queue!.resume(root.channel.id);
	expect(delivered).toEqual([FOLLOW_UP]);
});

test("a keyed automatic follow-up whose acceptance a hand-over lost runs once: the retry after the next server delivered it starts nothing", async () => {
	let delivered: string[] = [];
	let queue: PendingSystemInstructions | undefined;
	let { invoke, root, turns, user } = await routed({
		systemInstructions: fixture =>
			queue = new PendingSystemInstructions({
				store: fixture.storage.systemInstructions,
				lease: () => fixture.lease,
				now: () => new Date(),
				available: async () => true,
				deliver: async row => {
					delivered.push(row.instruction.text);
					return "done";
				},
			}),
	});
	await attachRemotePlanner(root.context);
	let store = new MemoryMcpInvocationStore({ channelExists: () => true, assertLease() {} });
	let scope = { userId: user.id, channelId: root.channel.id, key: "workflow-run-17" };
	let result = {
		document: { id: root.channel.id, title: "Root", url: "https://chopin.test/root" },
	};
	// Each call is a server process of its own, sharing the stored keys.
	let call = () =>
		new IdempotentInvocations(store, () => ({}) as Lease, () => new Date()).run(
			scope,
			invocationFingerprint({ instruction: FOLLOW_UP, as: "system" }, root.channel.id),
			result,
			async keyed => {
				let code = await invoke(root.channel.id, undefined, {
					system: true,
					instruction: FOLLOW_UP,
					keyed,
				});
				return code ? { kind: "refused", code } : { kind: "invoked", document: result.document };
			},
		);
	Chat.holdStarts();
	cleanups.push(async () => Chat.holdStarts(false));
	// Its answer never reaches the caller.
	expect(await call()).toMatchObject({ kind: "invoked" });
	Chat.holdStarts(false);
	await queue!.resume(root.channel.id);
	expect(delivered).toEqual([FOLLOW_UP]);

	// The caller asks the next server again under the same key.
	expect(await call()).toMatchObject({ kind: "invoked" });
	await queue!.resume(root.channel.id);
	expect(delivered).toEqual([FOLLOW_UP]);
	expect(turns.prompts).toEqual([]);
});

test("an automatic follow-up whose turn was taken before the server began stopping, its notice still being saved, starts: the Chat counts as running throughout", async () => {
	let { invoke, root, turns } = await routed();
	await attachRemotePlanner(root.context);
	let saving = Promise.withResolvers<void>();
	let persist = root.context.persist;
	root.context.persist = async (...args) => {
		await saving.promise;
		return persist(...args);
	};
	let invoking = invoke(root.channel.id, undefined, { system: true, instruction: FOLLOW_UP });
	while (!root.plan.chat.busy) await Bun.sleep(1);
	Chat.holdStarts();
	cleanups.push(async () => Chat.holdStarts(false));
	// A stopping server waits for a running turn before its cut, and this one is running.
	expect(root.plan.chat.busy).toBe(true);
	root.context.persist = persist;
	saving.resolve();
	expect(await invoking).toBeUndefined();
	await turns.started();
	expect(turns.prompts.at(-1)).toContain(FOLLOW_UP);
	await turns.finish();
	await root.plan.chat.running;
});

test("an automatic follow-up that reaches a server on its way out while a turn runs is refused as busy, as it is anywhere", async () => {
	let kept: string[] = [];
	let { invoke, root, turns, user } = await routed({
		systemInstructions: () => ({
			seen: async () => false,
			waiting: async () => false,
			keep: async value => {
				kept.push(value.instruction.text);
				return "kept";
			},
		}),
	});
	await attachRemotePlanner(root.context);
	expect(await Chat.invoke(root.context, user, "First")).toBeUndefined();
	await turns.started(1);
	Chat.holdStarts();
	cleanups.push(async () => Chat.holdStarts(false));
	expect(await invoke(root.channel.id, undefined, { system: true, instruction: FOLLOW_UP }))
		.toBe("planner-busy");
	expect(kept).toEqual([]);
	await turns.finish();
	await root.plan.chat.running;
});

test("an automatic follow-up that reaches a server on its way out with a message waiting in line is refused as busy, as it is anywhere, and nothing is kept", async () => {
	let kept: string[] = [];
	let { invoke, root, turns, user } = await routed({
		systemInstructions: () => ({
			seen: async () => false,
			waiting: async () => false,
			keep: async value => {
				kept.push(value.instruction.text);
				return "kept";
			},
		}),
	});
	await attachRemotePlanner(root.context);
	expect(await Chat.invoke(root.context, user, "First")).toBeUndefined();
	await turns.started(1);
	expect(await invoke(root.channel.id)).toBeUndefined();
	Chat.holdStarts();
	cleanups.push(async () => Chat.holdStarts(false));
	await turns.finish();
	await root.plan.chat.running;
	// No turn runs, but a member's message waits in line, which no process starts a follow-up ahead of.
	expect(root.plan.chat.busy).toBe(false);
	expect(root.plan.chat.queue.map(item => item.text)).toEqual(["Summarize the open findings."]);
	expect(await invoke(root.channel.id, undefined, { system: true, instruction: FOLLOW_UP }))
		.toBe("planner-busy");
	expect(kept).toEqual([]);
});

test("an automatic follow-up that reaches a server on its way out whose Chat has closed is refused, and nothing is kept", async () => {
	let kept: string[] = [];
	let { invoke, root, turns } = await routed({
		systemInstructions: () => ({
			seen: async () => false,
			waiting: async () => false,
			keep: async value => {
				kept.push(value.instruction.text);
				return "kept";
			},
		}),
	});
	await attachRemotePlanner(root.context);
	Chat.holdStarts();
	cleanups.push(async () => Chat.holdStarts(false));
	await Chat.close(root.plan.chat);
	expect(await invoke(root.channel.id, undefined, { system: true, instruction: FOLLOW_UP }))
		.toBe("planner-unavailable");
	expect(kept).toEqual([]);
	expect(turns.prompts).toEqual([]);
});

test("an automatic follow-up that reaches a server on its way out with nowhere to keep it is refused, and lets the room go", async () => {
	let { invoke, released, root, turns } = await routed();
	await attachRemotePlanner(root.context);
	Chat.holdStarts();
	cleanups.push(async () => Chat.holdStarts(false));
	expect(await invoke(root.channel.id, undefined, { system: true, instruction: FOLLOW_UP }))
		.toBe("planner-unavailable");
	expect(released()).toBe(1);
	expect(turns.prompts).toEqual([]);
	expect(root.plan.chat.entries).toEqual([]);
});

test("an automatic follow-up that reaches a server on its way out is kept only when a remote Planner would take it", async () => {
	let kept: string[] = [];
	let { invoke, root, turns } = await routed({
		systemInstructions: () => ({
			seen: async () => false,
			waiting: async () => false,
			keep: async value => {
				kept.push(value.instruction.text);
				return "kept";
			},
		}),
	});
	// The Planner runs in this server (no remote Planner to deliver to later): refused as before.
	Chat.holdStarts();
	cleanups.push(async () => Chat.holdStarts(false));
	expect(await invoke(root.channel.id, undefined, { system: true, instruction: FOLLOW_UP }))
		.toBe("planner-unavailable");
	expect(kept).toEqual([]);
	expect(turns.prompts).toEqual([]);
});

test("a system invocation while a turn runs is refused, not held, and gives the allowance back", async () => {
	let { invoke, released, root, turns, user } = await routed();
	expect(await Chat.invoke(root.context, user, "First")).toBeUndefined();
	await turns.started(1);
	let notices = root.plan.chat.entries.length;
	expect(await invoke(root.channel.id, undefined, { system: true, instruction: FOLLOW_UP }))
		.toBe("planner-busy");
	// It needs a turn of its own: nothing waits for it, and nothing says it was asked.
	expect(root.plan.chat.waiting).toEqual([]);
	expect(root.plan.chat.entries).toHaveLength(notices);
	expect(released()).toBe(1);

	await turns.finish();
	await root.plan.chat.running;
	expect(await invoke(root.channel.id, undefined, { system: true, instruction: FOLLOW_UP }))
		.toBeUndefined();
	await turns.started(2);
	expect(turns.prompts[1]).toContain(FOLLOW_UP);
	await turns.finish();
	await root.plan.chat.running;
	expect(released()).toBe(2);
});

test("only the document's creator or the account holding its Planner may start a system turn", async () => {
	let refused = await routed();
	let system = { user: RIVAL, system: true, instruction: FOLLOW_UP };
	expect(await refused.invoke(refused.root.channel.id, undefined, system))
		.toBe("system-turn-forbidden");
	expect(await refused.invoke(refused.child.channel.id, undefined, system))
		.toBe("system-turn-forbidden");
	expect(refused.root.plan.chat.entries).toEqual([]);
	expect(refused.opened).toEqual([]);

	let holder = await routed({ plannerAccount: RIVAL.id });
	expect(await holder.invoke(holder.root.channel.id, undefined, system)).toBeUndefined();
	await holder.turns.started();
	expect(holder.root.plan.chat.entries.at(-1)).toMatchObject({
		author: { kind: "system" },
		text: "Automatic follow-up requested by @rival.",
	});
});

test("system turns are limited per document per hour", async () => {
	let now = 0;
	let { invoke, root, turns } = await routed({ now: () => now });
	let system = { system: true, instruction: FOLLOW_UP };
	for (let i = 0; i < MAX_SYSTEM_TURNS_PER_HOUR; i++) {
		expect(await invoke(root.channel.id, undefined, system)).toBeUndefined();
		// Each needs a turn of its own, so the one before has ended.
		turns.finishAll();
		await root.plan.chat.running;
	}
	let notices = root.plan.chat.entries.length;
	expect(await invoke(root.channel.id, undefined, system)).toBe("system-turn-limited");
	expect(root.plan.chat.entries).toHaveLength(notices);
	// An ordinary instruction is not counted against the limit.
	expect(await invoke(root.channel.id)).toBeUndefined();

	now += 60 * 60_000;
	turns.finishAll();
	await root.plan.chat.running;
	expect(await invoke(root.channel.id, undefined, system)).toBeUndefined();
});

test("invoke_planner on a child posts to the root's Chat with the child as focus", async () => {
	let { child, invoke, opened, root, turns } = await routed();
	expect(await invoke(child.channel.id)).toBeUndefined();
	await turns.started();
	expect(opened).toEqual([root.channel.id]);
	expect(root.plan.chat.entries.at(-1)).toMatchObject({
		author: { kind: "member", handle: "ana" },
		text: "Summarize the open findings.",
	});
	expect(child.plan.chat.entries).toEqual([]);
	expect(child.plan.chat.busy).toBe(false);
	expect(turns.prompts.at(-1)).toContain(`child id ${child.channel.id}`);
});

test("invoke_planner on a root runs on its own Chat without a focus", async () => {
	let { invoke, root, turns } = await routed();
	expect(await invoke(root.channel.id)).toBeUndefined();
	await turns.started();
	expect(turns.prompts.at(-1)).not.toContain("child id");
});

test("invoke_planner on a child that no longer belongs to its root fails closed", async () => {
	let { child, invoke, opened, released, root, storage } = await routed();
	await storage.channels.archive({
		id: root.channel.id,
		now: new Date(),
		lease: await testLease(storage),
	});
	expect(await invoke(child.channel.id)).toBe("document-archived");
	await storage.channels.restore({ id: root.channel.id, now: new Date() });
	// The caller's located repository is not the root's: ChildDocuments refuses it.
	expect(await invoke(child.channel.id, "R_other")).toBe("document-unavailable");
	expect(root.plan.chat.entries).toEqual([]);
	expect(child.plan.chat.entries).toEqual([]);
	expect(released()).toBe(opened.length);
});

test("an orchestrated instruction routed to a root stops the turn another document's instruction started there, starts next, and lets the room go only once its own turn ends", async () => {
	let { invoke, released, root, turns } = await routed();
	let placements: Chat.Placed[] = [];
	let from = (title: string) => ({
		source: `doc:${title}`,
		from: title,
		interrupt: (placed: Chat.Placed) => void placements.push(placed),
	});
	let first = { instruction: "First", orchestrated: from("Launch plan") };
	expect(await invoke(root.channel.id, undefined, first)).toBeUndefined();
	await turns.started(1);
	let second = { instruction: "Second", orchestrated: from("Whole app") };
	expect(await invoke(root.channel.id, undefined, second)).toBeUndefined();
	expect(placements).toMatchObject([
		{ kind: "next", interrupted: false },
		{ kind: "next", interrupted: true },
	]);
	expect(root.plan.chat.entries.map(entry => entry.text)).toEqual([
		"First",
		"Second",
		"@ana's instruction from Whole app stopped the turn.",
	]);

	await turns.finish();
	await turns.started(2);
	expect(turns.prompts[1]).toContain("Second");
	expect(turns.steered).toEqual([]);
	expect(released()).toBe(0);
	await turns.finish();
	await root.plan.chat.running;
	expect(released()).toBe(2);
});

test("a child instruction while a root turn runs waits in line when the harness takes no message mid-run, starts its own turn with the child as focus, and holds the room until that turn ends", async () => {
	let { child, invoke, released, root, turns, user } = await routed();
	expect(await Chat.invoke(root.context, user, "First")).toBeUndefined();
	await turns.started(1);
	expect(await invoke(child.channel.id)).toBeUndefined();
	expect(root.plan.chat.waiting).toEqual([]);
	expect(root.plan.chat.queue.map(item => [item.text, item.focus?.channelId])).toEqual([
		["Summarize the open findings.", child.channel.id],
	]);
	expect(root.plan.chat.entries.map(entry => entry.text)).toEqual([
		"First",
		"Summarize the open findings.",
	]);
	expect(released()).toBe(0);

	await turns.finish();
	await turns.started(2);
	expect(turns.prompts[1]).toContain(`child id ${child.channel.id}`);
	expect(turns.prompts[1]).toContain("Summarize the open findings.");
	await turns.finish();
	await root.plan.chat.running;
	expect(turns.prompts).toHaveLength(2);
	expect(released()).toBe(1);
});

test("a child instruction while a root turn runs is given to it, with the child as focus, when its harness takes input mid-run", async () => {
	let { child, invoke, released, root, turns, user } = await routed();
	root.context.steers = () => true;
	expect(await Chat.invoke(root.context, user, "First")).toBeUndefined();
	await turns.started(1);
	expect(await invoke(child.channel.id)).toBeUndefined();
	for (let deadline = Date.now() + 2_000; released() < 1 && Date.now() < deadline;) {
		await Bun.sleep(5);
	}
	expect(turns.steered).toHaveLength(1);
	expect(turns.steered[0]).toContain(`child id ${child.channel.id}`);
	expect(turns.steered[0]).toContain("Summarize the open findings.");
	expect(root.plan.chat.entries.map(entry => entry.text)).toEqual([
		"First",
		"Summarize the open findings.",
	]);
	expect(root.plan.chat.waiting).toEqual([]);
	// Given to the turn that was running: no turn of its own, and the root is let go.
	expect(released()).toBe(1);

	await turns.finish();
	await root.plan.chat.running;
	expect(turns.prompts).toHaveLength(1);
});
