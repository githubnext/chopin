import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readdir, realpath, rm, stat, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openPlannerSession } from "./session";
import { fullPlanner } from "./atomic/full";
import { forgetWorkspaces, rememberCheckout, stateDirectory } from "./atomic/workspace";
import { plannerInstructions } from "../agent/planner";
import {
	BACKGROUND_TOOL_NAMES,
	PLANNER_TOOL_NAMES,
	REACTION_TOOL_NAMES,
	THREAD_NOTE_TOOL_NAME,
} from "./tool-names";
import { remotePlanner } from "./remote/registry";
import { hostInputRoom, laterTimers } from "../testing/decisions";

import type { ActiveOwnerBinding } from "../agent/active-owner";
import type { PlannerSessionDependencies } from "./session";

function fixture() {
	let owner: ActiveOwnerBinding = {
		channelId: "channel",
		token: "test-token",
		repository: { id: "R_test", owner: "owner", name: "repo", defaultBranch: "main" },
		ownerSessionId: "owner-session",
		ownerGeneration: 1,
		credentialRevision: 1,
		expiresAt: new Date(Date.now() + 60_000),
		signal: new AbortController().signal,
		currentToken: () => "test-token",
		revalidate: async () => true,
		release() {},
	};
	let channel = {
		room: { id: "channel", plan: {}, server: {} } as never,
		repository: owner.repository,
		instructions: "Read this repository",
	};
	let destroyed = { sandbox: 0, session: 0, unregistered: 0 };
	let deps: PlannerSessionDependencies = {
		githubTools: async () => ({ ok: true, value: {} }),
		createSandbox: async () =>
			({
				defaultWorkingDirectory: "/tmp",
				destroy: async () => {
					destroyed.sandbox++;
				},
			}) as never,
		registerCredential: (_id, resolve) => {
			expect(resolve()).toBe("test-token");
			return () => {
				destroyed.unregistered++;
			};
		},
		agent: {
			createSession: async () => ({
				destroy: async () => {
					destroyed.session++;
				},
			}),
		} as never,
	};
	return { owner, channel, deps, destroyed };
}

describe("openPlannerSession", () => {
	it("gives a Planner turn's session a way to steer its running turn, and a background job's none", async () => {
		let { owner, channel, deps } = fixture();
		let steered: string[] = [];
		deps.agent = {
			createSession: async () => ({
				destroy: async () => {},
				experimental_steerTurn: async (text: string) => {
					steered.push(text);
				},
			}),
		} as never;
		let planner = await openPlannerSession(owner, channel, deps);
		if (!planner.ok) throw new Error("the Planner session did not open");
		await planner.value.steer!("@bo: Also say what it costs.");
		expect(steered).toEqual(["@bo: Also say what it costs."]);
		await planner.value.destroy();

		channel.room = {
			id: "channel",
			plan: { chat: { job: { kind: "heading" } } },
			server: {},
		} as never;
		deps.headingAgent = deps.agent;
		let job = await openPlannerSession(owner, channel, deps);
		if (!job.ok) throw new Error("the job session did not open");
		expect(job.value.steer).toBeUndefined();
		await job.value.destroy();
	});

	it("registers a remote Planner for its document, with Decisions on the client", async () => {
		let { owner, channel, deps } = fixture();
		let room = await hostInputRoom();
		let sessionId = "";
		let instructions = "";
		deps.agent = {
			createSession: async (options: { sessionId: string }) => {
				sessionId = options.sessionId;
				return { destroy: async () => {} };
			},
			stream: async (call: { options: { instructions: string } }) => {
				instructions = call.options.instructions;
			},
		} as never;
		let opened = await openPlannerSession(owner, {
			...channel,
			room: room.room,
			harness: "remote",
			instructions: workspace => plannerInstructions("owner/repo", "BOOTSTRAP", workspace),
		}, deps);
		if (!opened.ok) throw new Error("Planner unavailable");
		let session = opened.value;
		let registered = remotePlanner(sessionId)!;
		try {
			expect(registered).toMatchObject({ channelId: room.room.id, isolated: false, kind: "chat" });
			await session.stream("prompt", new AbortController().signal);
			expect(instructions).toContain("You run in a member's own session on their machine");
			expect(instructions).toContain("BOOTSTRAP");

			let clock = laterTimers();
			let asked: Promise<unknown>;
			try {
				asked = registered.humanInput!(() => {}).confirm("Ship?", "Now.", room.options);
				let [card] = await room.cards(1);
				await clock.pass(31 * 60 * 1_000);
				expect(room.plan.records.get(card!.id)?.status).toBe("open");
				expect(session.inputs?.open()).toBe(1);
				room.controller.abort();
				expect(await asked).toBe(false);
				expect(room.plan.records.get(card!.id)?.status).toBe("cancelled");
				expect(session.inputs?.open()).toBe(0);
			} finally {
				clock.restore();
			}

			registered.activeTools = ["read_plan", "bash"];
			expect(session.activeTools).toEqual(["read_plan", "bash"]);
		} finally {
			await session.destroy();
			await room.close();
		}
		expect(remotePlanner(sessionId)).toBeUndefined();
	});

	it("keeps a remote background job isolated, without Decisions", async () => {
		let { owner, channel, deps } = fixture();
		let sessionId = "";
		let instructions = "";
		deps.headingAgent = {
			createSession: async (options: { sessionId: string }) => {
				sessionId = options.sessionId;
				return { destroy: async () => {} };
			},
			stream: async (call: { options: { instructions: string } }) => {
				instructions = call.options.instructions;
			},
		} as never;
		deps.agent = undefined;
		let opened = await openPlannerSession(owner, {
			...channel,
			room: { id: "channel", plan: { chat: { job: { kind: "heading" } } }, server: {} } as never,
			harness: "remote",
			instructions: workspace => plannerInstructions("owner/repo", undefined, workspace),
		}, deps);
		if (!opened.ok) throw new Error("Planner unavailable");
		expect(remotePlanner(sessionId)).toMatchObject({
			channelId: "channel",
			isolated: true,
			kind: "job:heading",
		});
		expect(remotePlanner(sessionId)!.humanInput).toBeUndefined();
		expect(opened.value.inputs).toBeUndefined();
		expect(opened.value.activeTools).toEqual(BACKGROUND_TOOL_NAMES.heading);
		await opened.value.stream("prompt", new AbortController().signal);
		expect(instructions).toContain("You have no shell");
		await opened.value.destroy();
		expect(remotePlanner(sessionId)).toBeUndefined();
	});

	it("opens a reader's answer on the reaction agent, with no tools and no Planner instructions", async () => {
		let { owner, channel, deps } = fixture();
		let reactionOpened = false;
		let instructions = "";
		deps.agent = undefined;
		deps.reactionAgent = {
			createSession: async () => {
				reactionOpened = true;
				return { destroy: async () => {} };
			},
			stream: async (call: { options: { instructions: string } }) => {
				instructions = call.options.instructions;
			},
		} as never;
		let opened = await openPlannerSession(owner, {
			...channel,
			reader: true,
			instructions: "Answer the reaction",
		}, deps);
		if (!opened.ok) throw new Error("Planner unavailable");
		expect(reactionOpened).toBe(true);
		expect(opened.value.activeTools).toEqual(REACTION_TOOL_NAMES);
		expect(opened.value.activeTools).toEqual([]);
		await opened.value.stream("prompt", new AbortController().signal);
		expect(instructions).toBe("Answer the reaction");
		await opened.value.destroy();
	});

	it("keeps a reader's answer out of the full Atomic session, with no workspace and no run control", async () => {
		let { owner, channel, deps } = fixture();
		let room = await hostInputRoom();
		let sessionId = "";
		deps.agent = undefined;
		deps.reactionAgent = {
			createSession: async (options: { sessionId: string }) => {
				sessionId = options.sessionId;
				return { destroy: async () => {} };
			},
			stream: async () => {},
		} as never;
		let opened = await openPlannerSession(owner, {
			...channel,
			room: room.room,
			harness: "atomic",
			reader: true,
			instructions: "Answer the reaction",
		}, deps);
		if (!opened.ok) throw new Error("Planner unavailable");
		try {
			expect(fullPlanner(sessionId)).toBeUndefined();
			expect(opened.value.inputs).toBeUndefined();
			expect(opened.value.activeTools).toEqual([]);
		} finally {
			await opened.value.destroy();
			await room.close();
		}
	});

	it("says a thread's remote session is a thread's", async () => {
		let { owner, channel, deps } = fixture();
		let sessionId = "";
		deps.agent = {
			createSession: async (options: { sessionId: string }) => {
				sessionId = options.sessionId;
				return { destroy: async () => {} };
			},
			stream: async () => {},
		} as never;
		let opened = await openPlannerSession(owner, {
			...channel,
			room: { id: "channel", plan: {}, server: {} } as never,
			harness: "remote",
			thread: true,
			instructions: "Plan it",
		}, deps);
		if (!opened.ok) throw new Error("Planner unavailable");
		expect(remotePlanner(sessionId)).toMatchObject({ isolated: false, kind: "thread" });
		await opened.value.destroy();
	});

	it("keeps a remote reader's answer isolated, so its client can offer no tool of its own", async () => {
		let { owner, channel, deps } = fixture();
		let sessionId = "";
		deps.agent = undefined;
		deps.reactionAgent = {
			createSession: async (options: { sessionId: string }) => {
				sessionId = options.sessionId;
				return { destroy: async () => {} };
			},
			stream: async () => {},
		} as never;
		let opened = await openPlannerSession(owner, {
			...channel,
			room: { id: "channel", plan: {}, server: {} } as never,
			harness: "remote",
			reader: true,
			instructions: "Answer the reaction",
		}, deps);
		if (!opened.ok) throw new Error("Planner unavailable");
		expect(remotePlanner(sessionId)).toMatchObject({
			channelId: "channel",
			isolated: true,
			kind: "reaction",
		});
		expect(remotePlanner(sessionId)!.humanInput).toBeUndefined();
		expect(opened.value.inputs).toBeUndefined();
		expect(opened.value.rebind).toBeUndefined();
		expect(opened.value.activeTools).toEqual([]);
		await opened.value.destroy();
		expect(remotePlanner(sessionId)).toBeUndefined();
	});

	it("keeps the credential host-side and destroys the session and sandbox once", async () => {
		let { owner, channel, deps, destroyed } = fixture();
		let opened = await openPlannerSession(owner, channel, deps);
		expect(opened.ok).toBe(true);
		if (!opened.ok) return;
		await opened.value.destroy();
		await opened.value.destroy();
		expect(destroyed).toEqual({ sandbox: 1, session: 1, unregistered: 1 });
	});

	it("gives a Copilot SDK session's model each turn's payer's token, never the Planner owner's", async () => {
		let { owner, channel, deps } = fixture();
		let registered: (() => string | undefined) | undefined;
		deps.registerCredential = (_id, resolve) => {
			registered = resolve;
			return () => {};
		};
		let payer = "gho_ana";
		let opened = await openPlannerSession(owner, { ...channel, payerToken: () => payer }, deps);
		if (!opened.ok) throw new Error("the Planner session did not open");
		expect(registered?.()).toBe("gho_ana");
		// The next turn is another person's: the same session runs it on their token.
		payer = "gho_bo";
		expect(registered?.()).toBe("gho_bo");
		await opened.value.destroy();
	});

	it("returns Unavailable for an invalid owner without allocating a sandbox", async () => {
		let { owner, channel, deps, destroyed } = fixture();
		owner.revalidate = async () => false;
		let result = await openPlannerSession(owner, channel, deps);
		expect(result).toMatchObject({ ok: false, error: { kind: "Unavailable" } });
		expect(destroyed.sandbox).toBe(0);
	});

	it("opens a document session while GitHub discovery is unresolved", async () => {
		let { owner, channel, deps } = fixture();
		let discovery = Promise.withResolvers<
			Awaited<ReturnType<NonNullable<typeof deps.githubTools>>>
		>();
		let invoked = Promise.withResolvers<void>();
		deps.githubTools = () => {
			invoked.resolve();
			return discovery.promise;
		};
		let pending = openPlannerSession(owner, channel, deps);
		let first = await Promise.race([
			pending.then(() => "opened" as const),
			invoked.promise.then(() => "discovery invoked" as const),
		]);
		discovery.resolve({ ok: true, value: {} });
		let opened = await pending;
		if (opened.ok) await opened.value.destroy();
		expect(opened.ok).toBe(true);
		expect(first).toBe("opened");
	});

	for (
		let [message, kind] of [
			["capability unsupported", "HarnessCapabilityUnsupported"],
			["harness shutting down", "ShuttingDown"],
		] as const
	) {
		it(`destroys the sandbox on ${kind}`, async () => {
			let { owner, channel, deps, destroyed } = fixture();
			deps.agent = {
				createSession: async () => {
					throw new Error(message);
				},
			} as never;
			let result = await openPlannerSession(owner, channel, deps);
			expect(result).toMatchObject({ ok: false, error: { kind } });
			expect(destroyed).toEqual({ sandbox: 1, session: 0, unregistered: 1 });
		});
	}

	it("times out an unresponsive harness and destroys its sandbox", async () => {
		let { owner, channel, deps, destroyed } = fixture();
		deps.timeoutMs = 1;
		deps.agent = { createSession: () => new Promise(() => {}) } as never;
		let result = await openPlannerSession(owner, channel, deps);
		expect(result).toMatchObject({ ok: false, error: { kind: "Timeout" } });
		expect(destroyed).toEqual({ sandbox: 1, session: 0, unregistered: 1 });
	});

	it("delegates live owner, githubTools, revalidate, and session signal across mid-turn rebinds", async () => {
		let { owner, channel, deps } = fixture();
		let rev1Controller = new AbortController();
		let rev1Token: string | undefined = "token-1";
		owner = {
			...owner,
			token: "token-1",
			credentialRevision: 1,
			signal: rev1Controller.signal,
			currentToken: () => (rev1Controller.signal.aborted ? undefined : rev1Token),
			revalidate: async () => !rev1Controller.signal.aborted && rev1Token !== undefined,
		};
		let capturedCredential: (() => string | undefined) | undefined;
		let capturedOptions: {
			owner: ActiveOwnerBinding;
			githubTools: Record<string, { execute?: Function }>;
		} | undefined;
		let loadedRevisions: number[] = [];
		deps.registerCredential = (_id, resolve) => {
			capturedCredential = resolve;
			return () => {};
		};
		deps.githubTools = async binding => {
			loadedRevisions.push(binding.credentialRevision);
			return {
				ok: true,
				value: {
					list_pull_requests: {
						execute: async () => ({ rev: binding.credentialRevision, token: binding.token }),
					},
					pull_request_read: {
						execute: async () => ({}),
					},
				} as never,
			};
		};
		deps.agent = {
			createSession: async () => ({ destroy: async () => {} }),
			stream: async (call: { options: typeof capturedOptions }) => {
				capturedOptions = call.options;
				return { fullStream: (async function*() {})() };
			},
		} as never;

		let opened = await openPlannerSession(owner, {
			...channel,
			harness: "remote",
		}, deps);
		if (!opened.ok) throw new Error("Planner unavailable");
		try {
			await opened.value.stream("work", new AbortController().signal);
			expect(capturedOptions).toBeDefined();
			let liveOwner = capturedOptions!.owner;
			let ghTools = capturedOptions!.githubTools;

			expect(liveOwner.currentToken()).toBe("token-1");
			expect(liveOwner.signal.aborted).toBe(false);
			expect(capturedCredential?.()).toBe("token-1");

			// Start an in-flight rebind and abort rev 1 as credential-rotated.
			let rebindGate = Promise.withResolvers<void>();
			opened.value.rebinding!(rebindGate.promise);
			rev1Controller.abort(new Error("credential-rotated"));
			await Bun.sleep(0);
			// The session-level owner signal must stay non-aborted while rebind is in flight.
			expect(liveOwner.signal.aborted).toBe(false);

			// Both revalidate() and lazyGithubTools wait for the rebind to finish.
			let revalidating = liveOwner.revalidate();
			let prCall = ghTools.list_pull_requests!.execute!(
				{},
				{ toolCallId: "pr-1", messages: [], context: { repository: owner.repository } },
			);
			await Bun.sleep(0);
			expect(loadedRevisions).toEqual([]);

			let rev2Controller = new AbortController();
			let rev2: ActiveOwnerBinding = {
				...owner,
				token: "token-2",
				credentialRevision: 2,
				signal: rev2Controller.signal,
				currentToken: () => (rev2Controller.signal.aborted ? undefined : "token-2"),
				revalidate: async () => !rev2Controller.signal.aborted,
			};
			opened.value.rebind!(rev2);
			rebindGate.resolve();

			expect(await revalidating).toBe(true);
			expect(await prCall).toEqual({ rev: 2, token: "token-2" });
			expect(liveOwner.credentialRevision).toBe(2);
			expect(liveOwner.currentToken()).toBe("token-2");
			expect(capturedCredential?.()).toBe("token-2");
			expect(loadedRevisions).toEqual([2]);

			// Full session revocation aborts liveOwner.signal synchronously.
			rev2Controller.abort(new Error("session-revoked"));
			expect(liveOwner.signal.aborted).toBe(true);
		} finally {
			await opened.value.destroy();
		}
	});
});

describe("Planner workspaces", () => {
	let roots: string[] = [];
	let previousState = process.env.XDG_STATE_HOME;
	beforeEach(async () => {
		let state = await mkdtemp(join(tmpdir(), "chopin-planner-state-"));
		roots.push(state);
		process.env.XDG_STATE_HOME = state;
	});
	afterEach(async () => {
		forgetWorkspaces();
		if (previousState === undefined) delete process.env.XDG_STATE_HOME;
		else process.env.XDG_STATE_HOME = previousState;
		for (let root of roots.splice(0)) await rm(root, { recursive: true, force: true });
	});

	async function checkout(origin: string): Promise<string> {
		let root = await mkdtemp(join(tmpdir(), "chopin-planner-checkout-"));
		roots.push(root);
		for (let args of [["init", "--quiet"], ["remote", "add", "origin", origin]]) {
			expect(
				await Bun.spawn(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" }).exited,
			).toBe(0);
		}
		return realpath(root);
	}

	/** Open and stream one Planner session, observing what the harness would see. */
	async function open(channelId: string, harness?: string) {
		let { owner, channel, deps } = fixture();
		let sessionId = "";
		let instructions = "";
		let registered: ReturnType<typeof fullPlanner>;
		deps.agent = {
			createSession: async (options: { sessionId: string }) => {
				sessionId = options.sessionId;
				return { destroy: async () => {} };
			},
			stream: async (call: { options: { instructions: string } }) => {
				instructions = call.options.instructions;
				registered = fullPlanner(sessionId);
			},
		} as never;
		let opened = await openPlannerSession(owner, {
			...channel,
			room: { id: channelId, plan: {}, server: {} } as never,
			harness,
			instructions: workspace => plannerInstructions("owner/repo", "BOOTSTRAP", workspace),
		}, deps);
		if (!opened.ok) throw new Error("Planner unavailable");
		await opened.value.stream("prompt", new AbortController().signal);
		await opened.value.destroy();
		expect(fullPlanner(sessionId)).toBeUndefined();
		expect(instructions).toContain("BOOTSTRAP");
		return { registered: registered!, instructions };
	}

	it("offers tell_chat_planner only to a thread's full Atomic Planner session", async () => {
		let opened: string[] = [];
		let tools: Array<readonly string[] | undefined> = [];
		let tellChat = async () => "Sent.";
		let cases = [
			{ harness: "atomic", tellChat },
			{ harness: "atomic" },
			{ harness: "copilot-sdk", tellChat },
			{ harness: "remote", tellChat },
		];
		let agent = (name: string) =>
			({
				createSession: async () => {
					opened.push(name);
					return { destroy: async () => {} };
				},
			}) as never;
		for (let given of cases) {
			let { owner, channel, deps } = fixture();
			let session = await openPlannerSession(owner, {
				...channel,
				...given,
				room: { id: "channel", plan: {}, server: {} } as never,
			}, {
				...deps,
				agent: agent("planner"),
				threadAgent: agent("thread"),
			});
			if (!session.ok) throw new Error("the Planner session did not open");
			tools.push(session.value.activeTools);
			await session.value.destroy();
		}
		expect(opened).toEqual(["thread", "planner", "planner", "planner"]);
		expect(tools).toEqual([
			[...PLANNER_TOOL_NAMES, THREAD_NOTE_TOOL_NAME],
			PLANNER_TOOL_NAMES,
			PLANNER_TOOL_NAMES,
			PLANNER_TOOL_NAMES,
		]);
	});

	it("reuses a channel's remembered checkout for every later atomic session while it verifies", async () => {
		let path = await checkout("workgit:owner/repo.git");
		rememberCheckout("channel", path);
		for (let attempt of [1, 2]) {
			let { registered, instructions } = await open("channel", "atomic");
			expect({ attempt, cwd: registered?.cwd }).toEqual({ attempt, cwd: path });
			expect(registered?.humanInput.questionnaire).toBeFunction();
			expect(instructions).toContain(`${path}, is a local checkout of owner/repo`);
			expect(instructions).toContain("a withdrawn question is not an answer or approval");
			expect(instructions).toContain("never tell them to use `/tasks`");
			expect(instructions).not.toContain("workflow run");
			expect(instructions).toContain("cannot edit files, run commands or reach other\nsessions");
			expect(instructions).not.toContain("intercom");
			expect(instructions).not.toContain("You have no shell");
		}
		let git = Bun.spawn(["git", "-C", path, "remote", "set-url", "origin", "workgit:other/repo"], {
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(await git.exited).toBe(0);
		let fallback = await open("channel", "atomic");
		expect(fallback.registered?.cwd).not.toBe(path);
		expect(await readdir(fallback.registered!.cwd)).toEqual([]);
		expect(fallback.instructions).toContain("scratch directory Chopin keeps");
	});

	it("keeps an atomic Planner's question open past half an hour until a member answers it", async () => {
		let { owner, channel, deps } = fixture();
		let room = await hostInputRoom();
		let sessionId = "";
		let registered: ReturnType<typeof fullPlanner>;
		deps.agent = {
			createSession: async (options: { sessionId: string }) => {
				sessionId = options.sessionId;
				return { destroy: async () => {} };
			},
			stream: async () => {
				registered = fullPlanner(sessionId);
			},
		} as never;
		let opened = await openPlannerSession(owner, {
			...channel,
			room: room.room,
			harness: "atomic",
			instructions: workspace => plannerInstructions("owner/repo", "BOOTSTRAP", workspace),
		}, deps);
		if (!opened.ok) throw new Error("Planner unavailable");
		let clock = laterTimers();
		try {
			await opened.value.stream("prompt", new AbortController().signal);
			let asked = registered!.humanInput.confirm("Ship?", "Now.", room.options);
			let [card] = await room.cards(1);
			await clock.pass(31 * 60 * 1_000);
			expect(room.plan.records.get(card!.id)?.status).toBe("open");
			expect(opened.value.inputs?.open()).toBe(1);
			await room.answer(card!.id, [0]);
			expect(await asked).toBe(true);
			expect(opened.value.inputs?.open()).toBe(0);
		} finally {
			clock.restore();
			await opened.value.destroy();
			await room.close();
		}
	});

	it("gives each atomic channel without a checkout its own private directory that outlives shutdown", async () => {
		let first = await open("first", "atomic");
		let again = await open("first", "atomic");
		let second = await open("second", "atomic");
		expect(again.registered?.cwd).toBe(first.registered!.cwd);
		expect(second.registered?.cwd).not.toBe(first.registered!.cwd);
		for (
			let [name, { registered, instructions }] of [["first", first], ["second", second]] as const
		) {
			let cwd = registered!.cwd;
			if (process.platform === "linux") expect(cwd).toBe(join(stateDirectory(), "planner", name));
			expect((await stat(cwd)).mode & 0o777).toBe(0o700);
			expect(await readdir(cwd)).toEqual([]);
			expect(registered?.humanInput.questionnaire).toBeFunction();
			expect(instructions).toContain(`${cwd}, is a scratch directory Chopin keeps`);
			expect(instructions).toContain("holds no repository files");
			expect(instructions).toContain("`read_repository_file`");
			expect(instructions).toContain("a withdrawn question is not an answer or approval");
			expect(instructions).toContain("never tell them to use `/tasks`");
			expect(instructions).not.toContain("workflow run");
			expect(instructions).not.toContain("intercom");
		}
		forgetWorkspaces();
		expect((await stat(first.registered!.cwd)).isDirectory()).toBe(true);
		expect((await open("first", "atomic")).registered?.cwd).toBe(first.registered!.cwd);
	});

	it("refuses a symlink planted where a channel's directory belongs", async () => {
		if (process.platform !== "linux") return;
		let target = await mkdtemp(join(tmpdir(), "chopin-planner-target-"));
		roots.push(target);
		await mkdir(join(stateDirectory(), "planner"), { recursive: true });
		await symlink(target, join(stateDirectory(), "planner", "planted"));
		await expect(open("planted", "atomic")).rejects.toThrow();
	});

	it("keeps copilot-sdk Planner sessions isolated, whatever the channel remembers", async () => {
		rememberCheckout("channel", await checkout("workgit:owner/repo.git"));
		for (let harness of ["copilot-sdk", undefined]) {
			let { registered, instructions } = await open("channel", harness);
			expect(registered).toBeUndefined();
			expect(instructions).toContain("You have no shell");
			expect(instructions).not.toContain("a withdrawn question is not an answer or approval");
			expect(instructions).not.toContain("/workflow connect");
			expect(instructions).not.toContain("intercom");
		}
	});
});

it("member Planner sessions include the child tools and background jobs never do", () => {
	for (let name of ["list_children", "read_child", "edit_child", "anchor_child"]) {
		expect(PLANNER_TOOL_NAMES).toContain(name);
		for (let names of Object.values(BACKGROUND_TOOL_NAMES)) expect(names).not.toContain(name);
	}
});
