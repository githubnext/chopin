import {
	BACKGROUND_TOOL_NAMES,
	PLANNER_TOOL_NAMES,
	REACTION_TOOL_NAMES,
	THREAD_NOTE_TOOL_NAME,
} from "./tool-names";
import { OwnerRecheckFailed } from "./turn-errors";
import { createJustBashNetworkSandboxSession } from "@ai-sdk/sandbox-just-bash";
import {
	decisionFollowupPlannerAgent,
	headingPlannerAgent,
	plannerAgent,
	prosePlannerAgent,
	reactionPlannerAgent,
	refinePlannerAgent,
	threadPlannerAgent,
} from "./agents";
import { githubTools, type GitHubToolsError, lazyGithubTools, type Result } from "./github-tools";
import { registerCredential } from "./harnesses";
import { type FullPlanner, registerFullPlanner } from "./atomic/full";
import { createHumanInput, PendingInputs } from "./atomic/human-input";
import { type PlannerWorkspace, plannerWorkspace } from "./atomic/workspace";
import { registerRemotePlanner, type RemotePlanner } from "./remote/registry";
import { promptWithAttachments } from "../chat/attachment-prompt";
import type { SentAttachment } from "../chat/attachment-prompt";
import type { TellChat } from "../chat/thread-notes";
import { startingTurn } from "./turn-level";

import type { HarnessAgent } from "@ai-sdk/harness/agent";
import type { ActiveOwnerBinding } from "../agent/active-owner";
import type { HostedRepository } from "../agent/repository";
import type { DocumentRoom } from "../agent/tools";
import type { RemoteWorkspace } from "../agent/planner";
import type { JsonValue, PlannerHeldTurn } from "../storage/model";
import type { Payer } from "../ai/payer";

export type OpenError =
	| GitHubToolsError
	| { kind: "HarnessCapabilityUnsupported"; cause: unknown }
	| { kind: "Timeout"; cause: unknown }
	| { kind: "ShuttingDown"; cause: unknown };

type Sandbox = Awaited<ReturnType<typeof createJustBashNetworkSandboxSession>>;

type PlannerAgent = typeof plannerAgent;

export type PlannerForkHooks = {
	atomicEntries?: unknown[];
	atomicLeafId?: string | null;
	onAtomicEntries?: (entries: unknown[], leafId: string | null) => void;
	remoteFrom?: { session: string; turn?: string };
	onRemoteTurn?: (point: { session: string; turn: string }) => void;
};

export type PlannerChannel = {
	room: DocumentRoom;
	repository: HostedRepository;
	instructions:
		| string
		| ((
			workspace?: PlannerWorkspace | (RemoteWorkspace & { forkedNatively?: boolean }),
		) => string);
	model?: string;
	/**
	 * The document's chosen model and thinking level when the session opens, already checked against
	 * the harness's catalog. A remote client that offered `session-choice` makes its session on it,
	 * with `model` as the model where none was chosen, as each turn has; every turn still passes its
	 * own `choice` to `stream`.
	 */
	choice?: PlannerChoice;
	/**
	 * `atomic` runs the session as a full Atomic session in the channel's workspace;
	 * `remote` runs it in the client attached to the channel.
	 */
	harness?: string;
	/** Active Chat instance for tool progress and job state; defaults to `room.plan.chat`. */
	chat?: Pick<
		NonNullable<DocumentRoom["plan"]["chat"]>,
		"job" | "toolProgress" | "toolFinished"
	>;
	/** Session-tree and remote fork hooks for Chat threads. */
	fork?: PlannerForkHooks;
	/**
	 * A thread's full Atomic Planner only: sends the Chat Planner of the same document a note of
	 * what was decided in the thread, offered to its turns as `tell_chat_planner`.
	 */
	tellChat?: TellChat;
	/** An answer to a reader's reaction: no tools, isolated on every harness. */
	reader?: true;
	/** Set only on a thread's Chat: what its session is, in the log. */
	thread?: true;
	/**
	 * Who caused the turn starting now, read as the session opens and as each turn starts: under
	 * `HARNESS=remote` a session's AI launch is that person's (see `RemotePlanner.payer`).
	 */
	payer?: () => Payer | undefined;
	/**
	 * Hears that the machine that runs a turn's model has its prompt, under `HARNESS=remote`: as its
	 * client sends the turn's first frame (`RemotePlanner.sent`), not as the socket takes the `turn`.
	 */
	sent?: () => void;
	/**
	 * Under `HARNESS=copilot-sdk`, the GitHub token of whoever caused the turn starting now, read as
	 * each turn starts: its Copilot calls run on it, in place of the Planner owner's.
	 */
	payerToken?: () => string | undefined;
	/**
	 * A remote session the process before handed over a running turn of (`turn-handover`), whose
	 * client resumed it: the session is taken as it is, under its own id, never started again.
	 */
	adopt?: { sessionId: string };
};

export type PlannerChoice = { model?: string; thinkingLevel?: string };

/**
 * The images and files sent with the message that began a turn, and whether its model reads
 * images. The first attempt of a turn is given them with its prompt; a repair is not.
 */
export type PlannerFiles = {
	attachments: readonly SentAttachment[];
	readsImages: boolean;
};

/**
 * The Chat message a turn answers, and `retry` when the turn runs it again after an earlier turn
 * for it failed. A remote client that offered `retry-turn` is told both.
 */
export type PlannerTurnMessage = { id: string; retry?: true };

export type PlannerSession = {
	/** The tools this session offers; a full Atomic session reports the set of its running turn. */
	activeTools?: readonly string[];
	/**
	 * Runs one turn. `choice` is what a person chose for the document, already checked against the
	 * harness's catalog: the model replaces the channel's, and the thinking level goes to the
	 * harness that offers one. Every turn passes it, a background job's included. `context` is what
	 * cannot go before a prompt that opens with a command: an Atomic session records it in the
	 * session before the command so later turns keep it, and any other harness adds it to the turn's
	 * instructions.
	 */
	stream: (
		prompt: string,
		abortSignal: AbortSignal,
		choice?: PlannerChoice,
		files?: PlannerFiles,
		message?: PlannerTurnMessage,
		context?: string,
	) => ReturnType<PlannerAgent["stream"]>;
	destroy: () => Promise<void>;
	/**
	 * Gives the running turn a person's message, which it reads at its next step. Rejects when no
	 * turn is running or its harness takes no input mid-run; whether one does is `plannerSteers`.
	 * Absent for a background job's session, which no one talks to.
	 */
	steer?: (text: string) => Promise<void>;
	/**
	 * The questions this session asked that no member has answered yet, and the requests whose
	 * result its client has not received. A session with either is kept past a turn that ended
	 * without it.
	 */
	inputs?: Pick<PendingInputs, "open" | "held" | "watch">;
	/**
	 * Whether the client that runs this session lost its link unexpectedly and may still come
	 * back: nothing it holds has ended, so the session is kept, however long that takes, until it
	 * does or something explicit ends it.
	 */
	suspended?: () => boolean;
	/**
	 * A remote Planner's: a turn's prompt reaches its machine only once its client has the turn,
	 * which `PlannerChannel.sent` hears, not as `stream` is called, when a harness of this process
	 * has it.
	 */
	sendsLater?: true;
	/** Whether the server is going down, so what its links close says nothing about the client. */
	shuttingDown?: () => boolean;
	/** Takes the binding of the owner's renewed credential in place of one that ended. */
	rebind?: (owner: ActiveOwnerBinding) => void;
	/** Records an in-flight credential rebind so host tools wait for it before failing. */
	rebinding?: (wait: Promise<void>) => void;
	/** Explicitly withdraws open questions held by this session (as when a person clicks Stop). */
	withdrawInputs?: () => void;
	/**
	 * Hands the running turn to the next process instead of ending it, for a remote client that
	 * offered `turn-handover`; `before` runs just before the turn ends here. Undefined when it could
	 * not, and the turn is then cut as before.
	 */
	handOver?: (withinMs: number, before: () => void) => Promise<PlannerHeldTurn | undefined>;
	/** Records what Chat needs to go on with the turn handed over, for the next process. */
	handedChat?: (chat: JsonValue) => void;
	/**
	 * Gives a remote client's link what Chat needs to take the turn it runs now back from its first
	 * frame after this process is killed (`RemotePlanner.armedChat`); undefined stops giving it.
	 */
	arming?: (chat: ((turn: string) => JsonValue | undefined) | undefined) => void;
	/** The turn handed over cannot be kept for the next process: its client is told to abort it. */
	abandonHandOver?: () => void;
	/** Chat saved the end of the turn: one armed as it ran is no longer kept for the next process. */
	endSaved?: () => void;
};

export type PlannerSessionDependencies = {
	agent?: PlannerAgent;
	headingAgent?: PlannerAgent;
	refineAgent?: PlannerAgent;
	proseAgent?: PlannerAgent;
	followupAgent?: PlannerAgent;
	reactionAgent?: PlannerAgent;
	/** A thread's full Atomic Planner, which is offered `tell_chat_planner`. */
	threadAgent?: PlannerAgent;
	githubTools?: typeof githubTools;
	createSandbox?: () => Promise<Sandbox>;
	registerCredential?: typeof registerCredential;
	timeoutMs?: number;
};

/**
 * The longest a remote Planner session takes to open, past which Chopin gives up on it. Its link
 * bounds each answer of its own: a start the client restores files for (`RESTORE_TIMEOUT_MS`),
 * then each start again of a session held elsewhere (three, `SESSION_HELD_RETRY_MS` apart), and a
 * fork that falls back to a start, with room for the checks between.
 */
const REMOTE_OPEN_TIMEOUT_MS = 4 * 60_000;

export async function openPlannerSession(
	owner: ActiveOwnerBinding,
	channel: PlannerChannel,
	deps: PlannerSessionDependencies = {},
): Promise<Result<PlannerSession, OpenError>> {
	let activeChat = channel.chat ?? channel.room.plan.chat;
	let job = activeChat?.job;
	let isolated = !!job || !!channel.reader;
	if (job && !Object.hasOwn(BACKGROUND_TOOL_NAMES, job.kind)) {
		return {
			ok: false,
			error: {
				kind: "Unavailable",
				cause: new Error(`Background ${job.kind} tools are not available`),
			},
		};
	}
	try {
		if (owner.signal.aborted) {
			return {
				ok: false,
				error: { kind: "Unavailable", cause: new Error("Planner owner unavailable") },
			};
		}
		if (!await owner.revalidate()) {
			return { ok: false, error: { kind: "Unavailable", cause: new OwnerRecheckFailed() } };
		}
	} catch (cause) {
		return { ok: false, error: { kind: "Unavailable", cause } };
	}
	let current = owner;
	let pendingRebind: Promise<void> | undefined;
	let waitForRebind = async (): Promise<void> => {
		for (let tries = 0; tries < 4; tries++) {
			let wait = pendingRebind;
			if (wait) {
				await wait.catch(() => {});
				continue;
			}
			if (current.currentToken()) return;
			if (!current.waitForRebind) return;
			let before = current;
			await current.waitForRebind().catch(() => {});
			if (!pendingRebind && current === before) return;
		}
	};
	let rebindable = channel.harness === "remote" && !isolated;
	let ownerEnded = rebindable ? new AbortController() : undefined;
	let stopWatchingOwner: (() => void) | undefined;
	let isSuspended = () => false;
	let isCredentialRenewal = (signal: AbortSignal): boolean => {
		let reason = signal.reason;
		let message = reason instanceof Error ? reason.message : String(reason ?? "");
		return message === "credential-rotated" || message === "credential-expired";
	};
	let watchOwner = (binding: ActiveOwnerBinding) => {
		stopWatchingOwner?.();
		stopWatchingOwner = undefined;
		if (!ownerEnded) return;
		let onAbort = () => {
			if (current !== binding) return;
			if (!isCredentialRenewal(binding.signal)) {
				ownerEnded?.abort(binding.signal.reason);
				return;
			}
			// Give ownerSignal / rebindRetained (whose abort listener may fire after ours)
			// a turn to register `pendingRebind` or call `rebind`; abort if neither happens
			// or if the rebind finishes without replacing this binding.
			queueMicrotask(() => {
				if (current !== binding || isSuspended()) return;
				if (!pendingRebind) {
					ownerEnded?.abort(binding.signal.reason);
					return;
				}
				void waitForRebind().then(() => {
					if (current === binding && binding.signal.aborted && !isSuspended()) {
						ownerEnded?.abort(binding.signal.reason);
					}
				});
			});
		};
		if (binding.signal.aborted) onAbort();
		else {
			binding.signal.addEventListener("abort", onAbort, { once: true });
			stopWatchingOwner = () => binding.signal.removeEventListener("abort", onAbort);
		}
	};
	let liveOwner: ActiveOwnerBinding = {
		get channelId() {
			return current.channelId;
		},
		get token() {
			return current.token;
		},
		get repository() {
			return current.repository;
		},
		get ownerSessionId() {
			return current.ownerSessionId;
		},
		get ownerGeneration() {
			return current.ownerGeneration;
		},
		get credentialRevision() {
			return current.credentialRevision;
		},
		get ownerUserId() {
			return current.ownerUserId;
		},
		get expiresAt() {
			return current.expiresAt;
		},
		get signal() {
			return ownerEnded ? ownerEnded.signal : current.signal;
		},
		currentToken: () => current.currentToken(),
		waitForRebind,
		revalidate: async () => {
			if (pendingRebind || current.signal.aborted || !current.currentToken()) {
				await waitForRebind();
			}
			let active = current;
			if (await active.revalidate()) return true;
			if (pendingRebind || active.signal.aborted || !active.currentToken()) {
				await waitForRebind();
				if (current !== active || (!current.signal.aborted && !!current.currentToken())) {
					return current.revalidate();
				}
			}
			return false;
		},
		release: () => current.release(),
	};
	let tools = lazyGithubTools(() => current, deps.githubTools ?? githubTools, waitForRebind);
	let sandbox: Sandbox;
	try {
		sandbox = await (deps.createSandbox ?? createJustBashNetworkSandboxSession)();
	} catch (cause) {
		return { ok: false, error: { kind: "Unavailable", cause } };
	}
	let unregister: (() => void) | undefined;
	let unregisterFull: (() => void) | undefined;
	let unregisterRemote: (() => void) | undefined;
	let session: Awaited<ReturnType<HarnessAgent["createSession"]>> | undefined;
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		if (owner.signal.aborted) throw new Error("Planner owner unavailable");
		let sessionId = channel.adopt?.sessionId ?? crypto.randomUUID();
		// The model's credential: each turn's payer's where the harness runs on a GitHub token, never
		// the Planner owner's for another person's turn.
		let modelToken = channel.payerToken ?? (() => current.currentToken());
		unregister = (deps.registerCredential ?? registerCredential)(sessionId, modelToken);
		// Background jobs keep the isolated boundary; only a Planner turn may run as a full session.
		let workspace = channel.harness === "atomic" && !isolated
			? await plannerWorkspace(channel.room.id, channel.repository)
			: undefined;
		let planner: FullPlanner | undefined;
		let inputs = new PendingInputs();
		if (workspace) {
			planner = {
				cwd: workspace.cwd,
				humanInput: createHumanInput(channel.room, undefined, inputs),
				toolReport: (id, output, state) => {
					let chat = channel.chat ?? channel.room.plan.chat;
					if (state === "running") chat?.toolProgress?.(id, output);
					else chat?.toolFinished?.(id, output, state === "done");
				},
				...(channel.fork?.atomicEntries !== undefined
					? { sessionEntries: channel.fork.atomicEntries }
					: {}),
				...(channel.fork?.atomicLeafId !== undefined
					? { branchLeafId: channel.fork.atomicLeafId }
					: {}),
				...(channel.fork?.onAtomicEntries
					? { onSessionEntries: channel.fork.onAtomicEntries }
					: {}),
			};
			unregisterFull = registerFullPlanner(sessionId, planner);
		}
		let remote: RemotePlanner | undefined;
		if (channel.harness === "remote") {
			let opensOn: PlannerChoice = {
				...(channel.model ? { model: channel.model } : {}),
				...channel.choice,
			};
			let held: RemotePlanner = {
				channelId: channel.room.id,
				isolated,
				kind: job
					? `job:${job.kind}`
					: channel.reader
					? "reaction"
					: channel.thread
					? "thread"
					: "chat",
				...(channel.payer ? { payer: channel.payer } : {}),
				...(channel.sent ? { sent: channel.sent } : {}),
				...(opensOn.model || opensOn.thinkingLevel ? { choice: opensOn } : {}),
				...(channel.fork?.remoteFrom ? { forkFrom: { ...channel.fork.remoteFrom } } : {}),
				...(channel.fork?.onRemoteTurn ? { onRemoteTurn: channel.fork.onRemoteTurn } : {}),
			};
			if (!isolated) {
				held.humanInput = report => createHumanInput(channel.room, report, inputs);
				held.holdInput = () => inputs.hold();
				if (channel.room.unsentDecisions) {
					held.unsentDecisions = channel.room.unsentDecisions;
				}
				held.toolReport = (id, output, state) => {
					let chat = channel.chat ?? channel.room.plan.chat;
					if (state === "running") chat?.toolProgress?.(id, output);
					else chat?.toolFinished?.(id, output, state === "done");
				};
			}
			remote = held;
			isSuspended = () => held.suspended === true;
			unregisterRemote = registerRemotePlanner(sessionId, held);
		}
		let noting = !!channel.tellChat && !!planner;
		let agent = job?.kind === "heading"
			? deps.headingAgent ?? deps.agent ?? headingPlannerAgent
			: job?.kind === "refine" || job?.kind === "suggest"
			? deps.refineAgent ?? deps.agent ?? refinePlannerAgent
			: job?.kind === "prose"
			? deps.proseAgent ?? deps.agent ?? prosePlannerAgent
			: job?.kind === "decision-followup"
			? deps.followupAgent ?? deps.agent ?? decisionFollowupPlannerAgent
			: channel.reader
			? deps.reactionAgent ?? deps.agent ?? reactionPlannerAgent
			: noting
			? deps.threadAgent ?? deps.agent ?? threadPlannerAgent
			: deps.agent ?? plannerAgent;
		let opening = agent.createSession({ sessionId, sandboxSession: sandbox });
		let deadline = new Promise<never>((_, reject) => {
			timeout = setTimeout(
				() => reject(new Error("Planner session timed out")),
				deps.timeoutMs ?? (channel.harness === "remote" ? REMOTE_OPEN_TIMEOUT_MS : 30_000),
			);
		});
		try {
			session = await Promise.race([opening, deadline]);
		} catch (cause) {
			void opening.then(late => late.destroy()).catch(() => {});
			throw cause;
		}
		let {
			choice: _opened,
			adopt: _adopt,
			payer: _payer,
			payerToken: _payerToken,
			...callOptions
		} = channel;
		let instructions = typeof channel.instructions === "function"
			? channel.instructions(
				workspace
					?? (remote && !isolated
						? { remote: true, forkedNatively: remote.forkedNatively === true }
						: undefined),
			)
			: channel.instructions;
		if (owner.signal.aborted) throw new Error("Planner owner unavailable");
		watchOwner(current);
		let active = session;
		let stopped: Promise<void> | undefined;
		let fixedTools = Object.freeze([
			...(job
				? BACKGROUND_TOOL_NAMES[job.kind]
				: channel.reader
				? REACTION_TOOL_NAMES
				: PLANNER_TOOL_NAMES),
			...(noting ? [THREAD_NOTE_TOOL_NAME] : []),
		]);
		return {
			ok: true,
			value: {
				get activeTools() {
					return planner?.activeTools ?? remote?.activeTools ?? fixedTools;
				},
				...(planner || remote && !isolated ? { inputs } : {}),
				...(remote ? { sendsLater: true as const } : {}),
				...(remote && !isolated
					? {
						rebind: (renewed: ActiveOwnerBinding) => {
							unregister?.();
							current = renewed;
							if (ownerEnded?.signal.aborted) ownerEnded = new AbortController();
							watchOwner(renewed);
							unregister = (deps.registerCredential ?? registerCredential)(sessionId, modelToken);
						},
						rebinding: (wait: Promise<void>) => {
							if (ownerEnded?.signal.aborted && isCredentialRenewal(current.signal)) {
								ownerEnded = new AbortController();
							}
							let tracked = wait.catch(() => {}).finally(() => {
								if (pendingRebind === tracked) pendingRebind = undefined;
							});
							pendingRebind = tracked;
						},
						suspended: () => remote.suspended === true,
						shuttingDown: () => remote.stopping === true,
						withdrawInputs: () => remote.withdrawInputs?.(),
						handOver: async (withinMs: number, before: () => void) => {
							let held = await remote.handOver?.(withinMs, before);
							// The session goes on in the next process, which takes it under the same id.
							if (held) {
								unregisterRemote?.();
								unregisterRemote = undefined;
							}
							return held;
						},
						handedChat: (chat: JsonValue) => remote.handedChat?.(chat),
						arming: (chat: ((turn: string) => JsonValue | undefined) | undefined) => {
							remote.armedChat = chat;
						},
						abandonHandOver: () => remote.abandonHandOver?.(),
						endSaved: () => remote.endSaved?.(),
					}
					: {}),
				stream: (prompt, abortSignal, choice, files, message, context) => {
					// The remote turn aborts it when the turn ends or the link drops mid-tool.
					let hostTools = remote ? new AbortController() : undefined;
					if (remote) {
						remote.hostTools = hostTools;
						remote.turnMessage = message;
					}
					// The level is on this turn alone, as the model is; an Atomic session records `context`
					// in the session before a command prompt so later turns still have it.
					return startingTurn(
						choice?.thinkingLevel,
						() =>
							agent.stream({
								session: active,
								prompt: files?.attachments.length
									? [promptWithAttachments(prompt, files.attachments, files.readsImages)]
									: prompt,
								abortSignal,
								options: {
									...callOptions,
									...(choice?.model ? { model: choice.model } : {}),
									instructions: context && !planner
										? `${instructions}\n\n${context}`
										: instructions,
									owner: liveOwner,
									githubTools: tools,
									...(hostTools ? { toolSignal: hostTools.signal } : {}),
								},
							}),
						planner ? context : undefined,
					);
				},
				...(job ? {} : { steer: (text: string) => active.experimental_steerTurn(text) }),
				destroy: () =>
					stopped ??= (async () => {
						try {
							await active.destroy();
						} finally {
							try {
								await sandbox.destroy();
							} finally {
								stopWatchingOwner?.();
								unregister?.();
								unregisterFull?.();
								unregisterRemote?.();
							}
						}
					})(),
			},
		};
	} catch (cause) {
		try {
			await session?.destroy();
		} catch (cleanupError) {
			console.error("[agent] Planner session cleanup failed:", cleanupError);
		}
		try {
			await sandbox.destroy();
		} catch (cleanupError) {
			console.error("[agent] Planner sandbox cleanup failed:", cleanupError);
		}
		unregister?.();
		unregisterFull?.();
		unregisterRemote?.();
		let message = cause instanceof Error ? cause.message : String(cause);
		let kind: "Timeout" | "ShuttingDown" | "HarnessCapabilityUnsupported" | "Unavailable" =
			message.includes("timed out")
				? "Timeout"
				: message.includes("shutting down")
				? "ShuttingDown"
				: message.includes("capability") || message.includes("unsupported")
				? "HarnessCapabilityUnsupported"
				: "Unavailable";
		return { ok: false, error: { kind, cause } };
	} finally {
		if (timeout) clearTimeout(timeout);
	}
}
