import { requestSchema } from "@chopin/experiment";
import type { LaunchLine } from "@chopin/protocol/launch-lines";
import { activityText } from "@chopin/protocol/activity";
import { clockTime } from "@chopin/protocol/provider-wait";
import type { BuildRequest } from "@chopin/protocol/implementation";
import type { Chat } from "@chopin/protocol";
import { ConnectorError, remote } from "./mcp";
import { ConnectorStopped, failureKind } from "./connection";
import { errorCode } from "./machine";
import { backoff, delay, RUN_GRACE_MS, runReports } from "./reconnect";
import {
	ACCESS_ENDED,
	AI_ACCOUNT_UNCHECKED,
	AI_REFUSED,
	AI_UNAVAILABLE,
	BUILD_FAILED,
	endedBy,
	forgottenMessage,
	githubRefusal,
	MACHINE_SESSIONS_UNAVAILABLE,
	MACHINE_STOPPED,
	MACHINE_STOPPED_INVESTIGATION,
	NO_AI_ACCOUNT,
	NO_RESULT,
	NO_ROOM,
	OUT_OF_MEMORY,
	outOfReach,
	RESTARTED,
	SESSIONS_UNAVAILABLE,
	STOPPED,
	STOPPED_IN_CHOPIN,
	timedOut,
	type Told,
	WORK_FAILED,
} from "./told-chopin";
import { guestRepositoryPath } from "./launch-spec";
import type { RunWorktrees } from "./implementation";
import { type MemoryGitToken, memoryGitToken } from "./git-token";
import {
	githubEnvironment,
	GitHubLapsed,
	GitHubRefused,
	type GitHubToken,
	githubToken,
	githubToolsEnvironment,
	type MemoryGitHubToken,
	memoryGitHubToken,
	revokeGitHubToken,
	withoutGitHub,
} from "./github-token";
import type { GitHubGrantRequest, HostedCapabilities, RunAiLaunch } from "./machine";
import {
	endMachineAiLaunch,
	machineAiLaunch,
	NoAiAccount,
	serverHostedCapabilities,
} from "./machine";
import {
	type AiRelay,
	type RelayedBridge,
	type RelayedGit,
	type RelayedLaunch,
	type RelayedMcp,
	relayReach,
	startAiRelay,
	useGitProxyPush,
} from "./ai-relay";
import { AI_END_MS, keepAiLaunch, type KeptAiLaunch } from "./ai-launch";
import { agentAiEnvironment, managedEnvironment } from "./ai-agent";
import { formatRelayCredentialFile } from "./credential-relay";
import { type McpTokenFile, mcpTokenFile, type MemoryMcpToken, memoryMcpToken } from "./mcp-token";
import { AgentFailed, AgentTimedOut, runAgent } from "./acp";
import {
	GITHUB_TOOLS,
	RELAY_CREDENTIALS,
	RELAY_GIT,
	RELAY_GIT_HEADER,
	withoutRelayGit,
} from "./hosted-services";
import {
	type ClassifiedReason,
	type FailureFacts,
	type FailureKind,
	failureReason,
	tryAgainAt,
} from "@chopin/protocol/agent-failure";
import type { AgentInfo } from "./acp";
import { createOutput } from "./output";
import { endingOf } from "./ending";
import type { JobKind, Output } from "./output";
import { NoRoom, OutOfMemory, type Sandbox } from "./sandbox";
import {
	type AgentStore,
	GuestStoreUnavailable,
	keepSessionsIn,
	launchStore,
	launchStores,
	type MachineStores,
	MachineStoreUnavailable,
	type SessionStore,
	stopLaunchStore,
} from "./machine-store";
import {
	agentFolder,
	endWorkspace,
	prepareWorkspace,
	runAttempt,
	type StartFailures,
	tokenFolder,
} from "./workspace";
import type { Checkouts } from "./checkouts";
import { endGuestLaunch, type GuestFolder, guestFolder, makeGuestFolder } from "./guests";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { RunOutcome } from "./workspace";
import { implementationPrompt, rebuildPrompt } from "./implementation";
import { background } from "./background";
import { redacted, shownText } from "./terminal-text";

type Options = {
	/** Called with the agent's name and version once it has answered ACP initialize. */
	onAgent?: (info: AgentInfo) => void;
	/** Where each run's own clone of its repository is made (see `checkouts`). */
	checkouts: Checkouts;
	directory: string;
	command: string[];
	url: string;
	signal: AbortSignal;
	heartbeatMs?: number;
	output?: Output;
	/** Whether other runs go beside this one now, so its terminal lines start with its name. */
	alongside?: () => boolean;
	/** How long the agent keeps running while Chopin is out of reach; ten minutes by default. */
	graceMs?: number;
	/**
	 * How long the agent keeps running while Chopin refuses only as a server that forgot this
	 * connection does; two minutes by default. The connector then stops, as pairing is needed.
	 */
	forgetMs?: number;
	/** How long an investigation's agent may work, for tests; `INVESTIGATION_LIMIT_MS` by default. */
	investigationLimitMs?: number;
	/** The jitter source for retries, for tests. */
	random?: () => number;
	/** The clock for how long Chopin has been out of reach, for tests. */
	now?: () => number;
	/** Where an agent that fails to start is recorded for `chopin status`. */
	failures?: StartFailures;
	/**
	 * The `--env` variables connect saved, for the agent: its operator's, the same for every launch,
	 * holding no secret.
	 */
	env?: Record<string, string>;
	/** The machine token, to ask Chopin for the GitHub token every run needs. */
	machine?: string;
	/**
	 * Asks Chopin for a run's GitHub token, written in `folder`; by default with `machine`. A run
	 * with neither is refused, as one Chopin gave no token is.
	 */
	github?: (request: GitHubGrantRequest & { folder: string }) => Promise<GitHubToken>;
	/** Asks Chopin for a run's in-memory full GitHub token for the git relay, for tests. */
	fullGithub?: (request: Omit<GitHubGrantRequest, "uses">) => Promise<MemoryGitHubToken>;
	/** Hosted services the run's agent declared before spawn, or an async resolver for them. */
	uses?: readonly string[] | ((signal: AbortSignal) => Promise<readonly string[]>);
	/** Whether Chopin advertises `gitRelay: true`, for tests; `serverHostedCapabilities` by default. */
	gitRelay?: (signal: AbortSignal) => Promise<boolean>;
	/** Hosted service capabilities advertised by Chopin, for tests; `serverHostedCapabilities` by default. */
	hostedCapabilities?: (signal: AbortSignal) => Promise<HostedCapabilities>;
	/** Upstream base URL for the git relay, for tests; `https://github.com` by default. */
	gitUpstreamBase?: string;
	/** Redirect base URL for sibling repositories on the git relay, for tests. */
	gitRedirectBase?: string;
	/**
	 * Revokes a GitHub token the run was handed, at GitHub, once the run no longer needs it, for
	 * tests; `revokeGitHubToken` by default.
	 */
	revokeGitHub?: (token: string, signal: AbortSignal) => Promise<void>;
	/** The soonest a credential is renewed after its last renewal, for tests; its retry wait by default. */
	renewFloorMs?: number;
	/** Where the agent starts: a sandbox of its own. */
	sandbox: Sandbox;
	agentStore?: AgentStore;
	/** The machine's store as each run finds it as it starts, in place of `agentStore`. */
	machineStore?: MachineStores;
	/**
	 * Asks Chopin for the run's AI launch with the run's credential, and ends it with the launch's own;
	 * by default with `machine`. A run with neither, or against a Chopin that hands out no launch
	 * (undefined), starts its agent on its own models, as before. One Chopin answers has no AI account
	 * to run on (`NoAiAccount`) starts no agent at all and ends saying so.
	 */
	ai?: {
		launch(run: string, signal: AbortSignal): Promise<RunAiLaunch | undefined>;
		end(launch: string): Promise<void>;
	};
};
/** Chopin could not give a run its AI launch: the run starts no agent, and its end says why. */
class AiLaunchFailed extends Error {
	override name = "AiLaunchFailed";
}

/**
 * How long an investigation's agent may work before it is stopped. A build's or
 * rebuild's has no limit: nobody can tell beforehand how long its checks take, so it works until it
 * ends its turn, a person stops it, or it can no longer reach Chopin.
 */
export const INVESTIGATION_LIMIT_MS = 60 * 60 * 1000;
/**
 * Why chopin stops, given as its runs' signal's reason, where it stops other than by a person's
 * Ctrl-C at its terminal: its service stopping or restarting (SIGTERM, or a stop asked through a
 * file), or chopin ending on a failure. A run it cuts says its machine stopped, not that someone
 * stopped it.
 */
export const CONNECTOR_STOPPING = "connector-stopping";
/** Which failure an agent's turn that ended without finishing is, by its ACP stop reason. */
const STOPPED_BY: Record<string, FailureKind> = {
	refusal: "refused",
	max_tokens: "output-limit",
	max_turn_requests: "other",
};
/** How a guest launch's journal says it ended blocked: which task, and why, stays in Chopin. */
const GUEST_BLOCKED = "Its agent blocked a task.";
/** A run out of reach says it is still trying at most this often. */
const RETRY_SAID_MS = 10_000;

/** A refusal's message without the code Chopin put in front of it. */
function refusalMessage(error: unknown): string | undefined {
	let message = error instanceof Error ? error.message.replace(/^[a-z][a-z0-9-]*:\s*/, "") : "";
	return message.trim() || undefined;
}

export async function runWork(
	api: Pick<Awaited<ReturnType<typeof remote>>, "call">,
	kind: "experiment" | "implementation",
	raw: unknown,
	options: Options,
) {
	let implementation = kind === "implementation";
	let claim = raw as {
		build: BuildRequest;
		documentId: string;
		/** The document's title, for the terminal. */
		title?: string;
		input: unknown;
		generation: number;
		runToken: string;
		/** A build's: the model and thinking level chosen in its document's Chat, if any. */
		modelChoice?: Chat.ModelChoice;
		/** This Chopin takes a failed build's `retryAt`, which it shows on each reader's own clock. */
		takesRetryAt?: true;
		/** This Chopin takes the `lines` of a run whose agent failed to start, which an older one refuses. */
		takesLines?: true;
		/**
		 * Its requester isn't the machine's owner: a teammate's build or investigation on a Shared
		 * machine. A Chopin from before says nothing.
		 */
		guest?: true;
	};
	let rebuild = implementation && claim.build.kind === "rebuild";
	let input = implementation
		? {
			id: claim.build.id,
			source: { ...claim.build.checkout, repositoryId: claim.build.repositoryId },
		}
		: requestSchema.parse(claim.input);
	/**
	 * Every run is a guest launch (see `guests.ts`): a folder of its own for what it leaves on the
	 * host, removed when it ends, and nothing of what it is about or what its agent said in this
	 * terminal, the machine's log or the run's journal: only what it is, by id, and how it ended, in
	 * Chopin's words.
	 */
	let guest: GuestFolder = guestFolder(
		options.directory,
		runAttempt(input.id, implementation ? 1 : claim.generation),
	);
	/** What the terminal calls the run: its id, as what it is about stays in Chopin. */
	let name = input.id;
	let output = options.output ?? createOutput();
	if (options.alongside) output = output.forRun(name, options.alongside);
	let agentMessage = "";
	let identity = implementation
		? { id: input.id, documentId: claim.documentId }
		: { id: input.id, generation: claim.generation };
	let abort = new AbortController();
	let cancel = () => abort.abort();
	options.signal.addEventListener("abort", cancel, { once: true });
	if (options.signal.aborted) abort.abort();
	let latestProgress = "Preparing checkout";
	/** Each tool call's ACP kind, which its later updates need not repeat. */
	let toolKinds = new Map<string, string>();
	/** Why the connector stopped the agent itself, when Chopin ended the run or stayed out of reach. */
	let ended: Told | undefined;
	/** Chopin forgot this connection, so the connector must stop once the run has reported. */
	let forgotten = false;
	/** A person stopped the build in Chopin, which says who in its own words: a stop, not a failure. */
	let stoppedInChopin: string | undefined;
	/** What its agent's launch last printed, where it failed to start, scrubbed (see `launchLines`). */
	let startLines: LaunchLine[] = [];
	/**
	 * Chopin answered that this rebuild's report landed: it stopped the build, which is done, and its
	 * agent is only finishing its turn.
	 */
	let landed = false;
	/** What the run does once its AI launch ended, which a rebuild first asks Chopin about. */
	let launchEnded: Promise<void> | undefined;
	let now = options.now ?? Date.now;
	/** When the terminal last said Chopin is out of reach, so retries say so at most every 10 s. */
	let saidAt = 0;
	// Each build report carries its own idempotencyKey, kept across its retries, so Chopin accepts a
	// report again whose answer was lost instead of refusing it as a second transition.
	let reports = runReports(api, {
		stop: options.signal,
		graceMs: options.graceMs,
		forgetMs: options.forgetMs,
		random: options.random,
		now,
		lost: () => {
			saidAt = now();
			output.offline();
		},
		back: ms => output.online(ms),
		expired(reason) {
			forgotten = reason === "forgotten";
			ended ??= forgotten
				? forgottenMessage()
				: outOfReach(options.graceMs ?? RUN_GRACE_MS);
			abort.abort();
		},
	});
	// A heartbeat that fails while Chopin is out of reach retries on the reconnect backoff, never
	// waiting longer than a heartbeat apart, and leaves the agent running; only Chopin ending the
	// run, or the grace period, stops it. A Chopin back from a restart hears the build again soon
	// enough to let it carry on.
	let heartbeatMs = options.heartbeatMs ?? 10_000;
	let beating = new AbortController();
	// Ctrl-C, the run ending and the grace period running out each abandon a heartbeat in flight.
	let beat = AbortSignal.any([beating.signal, options.signal, reports.signal]);
	let heartbeat = (async () => {
		let failures = 0;
		while (!beat.aborted) {
			await delay(
				failures
					? Math.min(backoff(failures - 1, options.random), heartbeatMs, reports.remaining())
					: heartbeatMs,
				beat,
			);
			if (beat.aborted) return;
			try {
				let result = await reports.attempt(
					implementation ? "renew_implementation_build" : "renew_experiment",
					{
						...identity,
						progress: latestProgress,
					},
					beat,
				);
				failures = 0;
				// A rebuild stops once its report lands; the agent may still be finishing its turn.
				if ((result as { state?: string } | undefined)?.state === "stopped") {
					if (rebuild) landed = true;
					return;
				}
			} catch (error) {
				// Ended from here: the run is over, or the grace period stopped the agent.
				if (beat.aborted) return;
				if (reports.retryable(error)) {
					failures++;
					let outage = reports.outage();
					if (failures > 1 && outage !== undefined && now() - saidAt >= RETRY_SAID_MS) {
						saidAt = now();
						output.stillTrying(failures - 1, outage, failureKind(error));
					}
					continue;
				}
				let code = errorCode(error);
				if (code === "build-stopped" && ended === undefined) {
					stoppedInChopin = refusalMessage(error) ?? STOPPED_IN_CHOPIN;
					ended = STOPPED_IN_CHOPIN;
				}
				// A build claimed before Chopin restarted is one it no longer knows.
				ended ??= code === "server-restarted"
					? RESTARTED
					: endedBy(code ?? "refused");
				abort.abort();
				return;
			}
		}
	})();
	let prepared: Awaited<ReturnType<typeof prepareWorkspace>> | undefined;
	/**
	 * Chopin's GitHub token for this run, which every run needs before anything starts: to clone or
	 * fetch the repository, and for the agent to push with.
	 * A refusal ends the run with the reason, and the machine never uses its own GitHub login.
	 */
	let issued: Promise<GitHubToken> | undefined;
	let github: GitHubToken | undefined;
	let fullIssued: Promise<MemoryGitHubToken> | undefined;
	let fullGithub: MemoryGitHubToken | undefined;
	let gitIssued: Promise<MemoryGitToken> | undefined;
	let gitToken: MemoryGitToken | undefined;
	let relayedGit: RelayedGit | undefined;
	/** Whether the agent declared `relay-git-header`, so its git is handed the relay key in a header, never in a URL. */
	let declaresRelayGitHeader = false;
	let useGitRelay = false;
	let useGitProxy = false;
	let tokens = tokenFolder(guest.slot);
	let repository = input.source.repository;
	let baseRequest: Omit<GitHubGrantRequest, "uses"> = {
		repository,
		purpose: "run",
		run: input.id,
		...(claim.documentId ? { document: claim.documentId } : {}),
	};
	let token = () =>
		issued ??= makeGuestFolder(guest).then(() => mkdir(tokens, { recursive: true, mode: 0o700 }))
			.then(() => {
				let request: GitHubGrantRequest & { folder: string } = {
					...baseRequest,
					...(useGitRelay ? { uses: [RELAY_GIT] } : {}),
					folder: tokens,
				};
				return options.github
					? options.github(request)
					: options.machine
					? githubToken({
						...request,
						url: options.url,
						machine: options.machine,
						keepTrying: implementation,
						revoke: options.revokeGitHub ?? revokeGitHubToken,
						...(options.renewFloorMs !== undefined ? { floorMs: options.renewFloorMs } : {}),
					})
					: Promise.reject(new GitHubRefused("no-grant", repository));
			});
	let fullToken = () =>
		fullIssued ??= options.fullGithub
			? options.fullGithub(baseRequest)
			: options.machine
			? memoryGitHubToken({
				...baseRequest,
				url: options.url,
				machine: options.machine,
				keepTrying: implementation,
				revoke: options.revokeGitHub ?? revokeGitHubToken,
				...(options.renewFloorMs !== undefined ? { floorMs: options.renewFloorMs } : {}),
			})
			: Promise.reject(new GitHubRefused("no-grant", repository));
	// A token that lapsed without a renewal stops the agent, which could no longer push.
	let lapsed = () => {
		let reason: unknown = github?.expired.reason;
		if (reason instanceof GitHubLapsed) ended ??= reason.told;
		abort.abort();
	};
	let fullLapsed = () => {
		let reason: unknown = fullGithub?.expired.reason ?? gitToken?.expired.reason;
		if (reason instanceof GitHubLapsed) ended ??= reason.told;
		abort.abort();
	};
	/**
	 * The run's AI launch ended, which stops its agent. Chopin ends a rebuild's as its report lands,
	 * while the agent still finishes its turn: once that report landed, as the heartbeat heard or Chopin
	 * answers when asked once now, the agent's turn is cancelled and the rebuild ends as it would have.
	 * A person's Stop in Chopin, heard in that answer, ends it as the heartbeat would. Any other end
	 * stops the run with `reason`. Once the run has given up its credentials (`beat` aborts), Chopin
	 * is asked nothing more.
	 */
	let aiEnded = (reason: Told) => {
		launchEnded ??= (async () => {
			if (rebuild && !landed && !beat.aborted) {
				let answer = await reports.attempt(
					"renew_implementation_build",
					{ ...identity, progress: latestProgress },
					beat,
				).catch(error => {
					if (errorCode(error) === "build-stopped" && ended === undefined) {
						stoppedInChopin = refusalMessage(error) ?? STOPPED_IN_CHOPIN;
						ended = STOPPED_IN_CHOPIN;
					}
					return undefined;
				});
				if ((answer as { state?: string } | undefined)?.state === "stopped") landed = true;
			}
			if (!landed) ended ??= reason;
			abort.abort();
		})();
	};
	/** The token the agent's backend shows Chopin's own tools, minted from the run's credential. */
	let mcp: McpTokenFile | undefined;
	let memoryMcp: MemoryMcpToken | undefined;
	let relayedMcp: RelayedMcp | undefined;
	let relayedMcpFile: string | undefined;
	let relayedBridge: RelayedBridge | undefined;
	let ai = options.ai ?? (options.machine
		? {
			launch: (run: string, signal: AbortSignal) =>
				machineAiLaunch(options.url, options.machine!, run, signal),
			end: (launch: string) =>
				endMachineAiLaunch(options.url, options.machine!, launch, AbortSignal.timeout(AI_END_MS)),
		}
		: undefined);
	/** What Chopin handed the run for its agent's models: kept here, and its stand-ins relayed. */
	let launched: RunAiLaunch | undefined;
	/** The launch renewed before each deadline for as long as the run lasts. */
	let kept: KeptAiLaunch | undefined;
	let relayed: RelayedLaunch | undefined;
	/** A relay of the run's own, where its sandbox has none. */
	let ownRelay: AiRelay | undefined;
	/** Where its agent keeps its Atomic sessions: a login of the run's own to its repository's database. */
	let sessions: SessionStore | undefined;
	let secrets = () => [
		claim.runToken,
		...Object.values(options.env ?? {}),
		...github?.secrets() ?? [],
		...gitToken?.secrets() ?? [],
		...fullGithub?.secrets() ?? [],
		...mcp?.secrets() ?? [],
		...memoryMcp?.secrets() ?? [],
		...relayedMcp ? [relayedMcp.key, relayedMcp.standIn] : [],
		...relayedBridge ? [relayedBridge.key] : [],
		...relayedGit ? [relayedGit.key] : [],
		...launched?.launch ? [launched.launch] : [],
		...launched?.providers.map(grant => grant.placeholder) ?? [],
		...kept?.secrets() ?? [],
		...sessions?.secrets() ?? [],
	];
	let agentStop: string | undefined;
	/** The model chosen in the build's document's Chat, once its session runs it. */
	let ranChoice: string | undefined;
	/**
	 * The provider and model of the run as Chopin gave them, never as its agent names them: the
	 * model chosen in Chat where the build runs it, else the one provider the launch granted.
	 */
	let given = (): Pick<FailureFacts, "provider" | "model"> => {
		if (ranChoice) return { model: ranChoice };
		let providers = [...new Set(launched?.providers.map(grant => grant.provider) ?? [])];
		return providers.length === 1 ? { provider: providers[0] } : {};
	};
	/** How the run ended, for its journal; a run cut short before it ends says nothing. */
	let outcome: RunOutcome | undefined;
	let limit = implementation ? undefined : options.investigationLimitMs ?? INVESTIGATION_LIMIT_MS;
	let released: Promise<unknown> | undefined;
	/**
	 * Once the agent has exited, or will never start, the run stops renewing every credential it
	 * holds and ends them, and stops its heartbeat, as its last report is sent, however long that
	 * takes to land: nothing renews for an agent that is gone, and a heartbeat answered meanwhile
	 * never says Chopin is back for a report it still can't deliver.
	 */
	let release = () =>
		released ??= (() => {
			beating.abort();
			relayed?.close();
			relayedGit?.close();
			relayedMcp?.close();
			relayedBridge?.close();
			github?.expired.removeEventListener("abort", lapsed);
			fullGithub?.expired.removeEventListener("abort", fullLapsed);
			gitToken?.expired.removeEventListener("abort", fullLapsed);
			return Promise.all([
				ownRelay?.close().catch(() => {}),
				kept ? kept.stop() : launched && ai ? ai.end(launched.launch).catch(() => {}) : undefined,
				mcp?.stop().catch(() => {}),
				memoryMcp?.stop().catch(() => {}),
				issued?.then(value => value.stop()).catch(() => {}),
				gitIssued?.then(value => value.stop()).catch(() => {}),
				fullIssued?.then(value => value.stop()).catch(() => {}),
				stopLaunchStore(sessions).catch(() => {}),
			]);
		})();
	try {
		// A machine that couldn't set up the store Chopin keeps starts no run, and says so before it
		// clones anything or asks for models; why stays here, in `chopin status`.
		let stores = launchStores(options);
		if (stores.storeProblem) {
			let refused = new MachineStoreUnavailable(stores.storeProblem);
			await options.failures?.failed(
				{ kind: "agent", how: refused.message, run: input.id, at: Date.now() },
				secrets(),
			);
			throw refused;
		}
		let declaredUses = typeof options.uses === "function"
			? await options.uses(abort.signal)
			: options.uses ?? [];
		let declaresRelayGit = declaredUses.includes(RELAY_GIT);
		let declaresGithubTools = declaredUses.includes(GITHUB_TOOLS);
		let declaresRelayCredentials = declaredUses.includes(RELAY_CREDENTIALS);
		declaresRelayGitHeader = declaredUses.includes(RELAY_GIT_HEADER);
		let missing = withoutRelayGit(declaredUses);
		if (missing) {
			throw new Error(
				`Agent declared "${missing}" without "relay-git": "${missing}" requires "relay-git".`,
			);
		}
		let capabilities: HostedCapabilities = declaresRelayGit
			? options.hostedCapabilities
				? await options.hostedCapabilities(abort.signal)
				: options.gitRelay
				? { gitRelay: await options.gitRelay(abort.signal), githubTools: false, gitPush: false }
				: options.machine
				? await serverHostedCapabilities(options.url, abort.signal)
				: { gitRelay: false, githubTools: false, gitPush: false }
			: { gitRelay: false, githubTools: false, gitPush: false };
		useGitRelay = declaresRelayGit && capabilities.gitRelay;
		useGitProxy = useGitRelay && capabilities.gitPush;
		let useGithubTools = false;
		if (useGitProxy) {
			let wantGithubTools = declaresGithubTools && capabilities.githubTools;
			let startGitExchange = () =>
				options.machine
					? memoryGitToken({
						url: options.url,
						machine: options.machine,
						credential: { run: claim.runToken },
						scheduled: true,
						...(options.renewFloorMs !== undefined ? { floorMs: options.renewFloorMs } : {}),
					})
					: Promise.reject(new GitHubRefused("no-grant", repository));
			if (wantGithubTools) {
				// Prepare local token folder BEFORE starting the exchange so a fast refusal is
				// immediately awaited by this launch rather than escaping as an unhandled rejection.
				await makeGuestFolder(guest);
				await mkdir(tokens, { recursive: true, mode: 0o700 });
				gitIssued = startGitExchange();
				gitToken = await gitIssued;
			} else {
				let narrowedPromise = token();
				gitIssued = startGitExchange();
				let [narrowedResult, gitResult] = await Promise.allSettled([narrowedPromise, gitIssued]);
				if (narrowedResult.status === "rejected" || gitResult.status === "rejected") {
					if (narrowedResult.status === "fulfilled") {
						await narrowedResult.value.stop().catch(() => {});
					}
					if (gitResult.status === "fulfilled") await gitResult.value.stop().catch(() => {});
					throw narrowedResult.status === "rejected"
						? narrowedResult.reason
						: (gitResult as PromiseRejectedResult).reason;
				}
				github = narrowedResult.value;
				gitToken = gitResult.value;
			}
			let relay = options.sandbox.aiRelay?.openGit
				? options.sandbox.aiRelay
				: (ownRelay ??= startAiRelay());
			let activeGit = gitToken;
			relayedGit = relay.openGit!({
				repository,
				token: () => activeGit.current(),
				authScheme: "bearer",
				proxyPush: true,
				upstreamBase: options.gitUpstreamBase ?? `${options.url.replace(/\/$/, "")}/git`,
				...(options.gitRedirectBase ? { redirectBase: options.gitRedirectBase } : {}),
				onUnauthorized: () => activeGit.refreshOnUnauthorized(),
			});
			gitToken.expired.addEventListener("abort", fullLapsed, { once: true });
			if (wantGithubTools) {
				if (!useGitProxyPush(relayedGit)) {
					throw new Error(
						"Chopin negotiated github-tools, but the launch git relay did not enable proxy-backed pushes.",
					);
				}
				if (!gitToken.identity) {
					throw new Error(
						"Chopin advertised githubTools without returning a commit identity for the git proxy token.",
					);
				}
				useGithubTools = true;
			}
		} else if (useGitRelay) {
			let narrowedPromise = token();
			let fullPromise = fullToken();
			let [narrowedResult, fullResult] = await Promise.allSettled([narrowedPromise, fullPromise]);
			if (narrowedResult.status === "rejected" || fullResult.status === "rejected") {
				if (narrowedResult.status === "fulfilled") {
					await narrowedResult.value.stop().catch(() => {});
				}
				if (fullResult.status === "fulfilled") await fullResult.value.stop().catch(() => {});
				throw narrowedResult.status === "rejected"
					? narrowedResult.reason
					: (fullResult as PromiseRejectedResult).reason;
			}
			github = narrowedResult.value;
			fullGithub = fullResult.value;
			let relay = options.sandbox.aiRelay?.openGit
				? options.sandbox.aiRelay
				: (ownRelay ??= startAiRelay());
			let activeFull = fullGithub;
			relayedGit = relay.openGit!({
				repository,
				token: () => activeFull.current(),
				...(options.gitUpstreamBase ? { upstreamBase: options.gitUpstreamBase } : {}),
				...(options.gitRedirectBase ? { redirectBase: options.gitRedirectBase } : {}),
			});
			fullGithub.expired.addEventListener("abort", fullLapsed, { once: true });
		}
		let checkout = relayedGit
			? await options.checkouts.guest(
				repository,
				useGithubTools
					? () => Promise.reject(new Error("github-tools launch has no sandbox GitHub token"))
					: token,
				guest.repo,
				false,
				{ baseUrl: relayedGit.hostHeaderBaseUrl, key: relayedGit.key },
			)
			: await options.checkouts.guest(repository, token, guest.repo);
		// Its clone is its own: fetching the run's commit into it takes the run's own token, in this
		// command's environment and no one else's.
		prepared = await prepareWorkspace(
			checkout.root,
			options.directory,
			input,
			implementation ? undefined : claim.generation,
			undefined,
			checkout.env,
			{ journal: guest.journal },
		);
		// The agent works in its sandbox's own clone of the repository, made as it starts.
		let work = guestRepositoryPath(repository, options.sandbox.work);
		let worktrees: RunWorktrees = { root: work, extras: options.sandbox.work };
		// A rebuild commits onto the existing pull request branches the agent checks out itself.
		let branch = implementation && !rebuild
			? `chopin/implement-${input.id.slice(0, 8)}`
			: undefined;
		if (!useGithubTools) {
			github = await token();
			github.expired.addEventListener("abort", lapsed, { once: true });
		}
		if (options.machine) {
			if (declaresRelayCredentials) {
				let relay = options.sandbox.aiRelay?.openMcp
					? options.sandbox.aiRelay
					: (ownRelay ??= startAiRelay());
				relayedMcp = relay.openMcp!({
					origin: options.url,
					token: () => memoryMcp?.current(),
					refresh: signal => memoryMcp ? memoryMcp.refresh(signal) : Promise.resolve(undefined),
				});
				let file = join(tokens, "mcp");
				memoryMcp = await memoryMcpToken({
					url: options.url,
					machine: options.machine,
					credential: { run: claim.runToken },
					scheduled: true,
					standIn: {
						file,
						contents: formatRelayCredentialFile(relayedMcp.url, relayedMcp.standIn),
						...(options.sandbox.relayProxy ? { proxy: options.sandbox.relayProxy } : {}),
					},
					...(options.renewFloorMs !== undefined ? { floorMs: options.renewFloorMs } : {}),
				});
				relayedMcpFile = file;
			} else {
				mcp = await mcpTokenFile({
					url: options.url,
					machine: options.machine,
					file: join(tokens, "mcp"),
					credential: { run: claim.runToken },
					scheduled: true,
					...(options.renewFloorMs !== undefined ? { floorMs: options.renewFloorMs } : {}),
				});
			}
		}
		let bridgeRelay = options.sandbox.aiRelay?.openBridge
			? options.sandbox.aiRelay
			: (ownRelay ??= startAiRelay());
		relayedBridge = bridgeRelay.openBridge!({
			origin: options.url,
			token: () => claim.runToken,
		});
		// The agent's models are reached with stand-ins through the relay, which adds the launch's own
		// credential; it gets a state directory of its own and nothing of the owner's agent setup.
		try {
			launched = await ai?.launch(claim.runToken, abort.signal);
		} catch (error) {
			// Never the machine owner's sign-ins in place of the person's accounts: no agent starts.
			if (abort.signal.aborted || error instanceof NoAiAccount) throw error;
			throw new AiLaunchFailed(
				errorCode(error) === "unavailable"
					? AI_UNAVAILABLE
					: `Chopin couldn't give this run its AI models: ${
						(error instanceof ConnectorError ? error.said : undefined) ?? refusalMessage(error)
							?? "it refused"
					}`,
				{ cause: error },
			);
		}
		// A run never runs on models of the machine's: only on its requester's AI accounts, which
		// Chopin gives as a launch.
		if (!launched) {
			throw new AiLaunchFailed(
				"Chopin gave this run no AI models of the person who asked for it, and it never runs on "
					+ "the machine's own.",
			);
		}
		let agentHome: string | undefined;
		let agentAi: Record<string, string> = {};
		if (launched) {
			let relay = options.sandbox.aiRelay ?? (ownRelay ??= startAiRelay());
			relayed = relay.open(
				launched.launch,
				launched.providers,
				() => aiEnded(ACCESS_ENDED),
				launched.expiresAt,
			);
			let open = relayed;
			let launcher = ai!;
			// However long the run works, its launch is renewed before each deadline; a renewal
			// Chopin refuses for good ends the run, and one that fails for now never does. One on its
			// way as the run stops is left to `kept.stop`, which ends the launch it brings back.
			kept = keepAiLaunch({
				first: launched,
				renew: async signal => await launcher.launch(claim.runToken, signal),
				end: launch => launcher.end(launch),
				replaced: next => open.replace(next.launch, next.providers, next.expiresAt),
				lost: aiEnded,
				...(options.renewFloorMs !== undefined ? { floorMs: options.renewFloorMs } : {}),
			});
			agentHome = agentFolder(guest.slot);
			await rm(agentHome, { recursive: true, force: true });
			await mkdir(agentHome, { recursive: true, mode: 0o700 });
			// Every run here is a build's or an investigation's, which nobody watches.
			agentAi = agentAiEnvironment({
				command: options.command,
				home: agentHome,
				providers: launched.providers,
				relayed,
				unattended: true,
			});
			if (stores.agentStore) {
				let atomic = agentAi.ATOMIC_CODING_AGENT_DIR!;
				sessions = await launchStore(stores.agentStore, { run: claim.runToken }, atomic, {
					signal: abort.signal,
				});
				if (sessions) keepSessionsIn(sessions, atomic, output);
			}
		}
		let kind: JobKind = rebuild
			? "rebuild"
			: implementation
			? "build"
			: "investigation";
		output.job(kind, name, guest.folder);
		let gitReach = relayedGit ? relayReach(relayedGit, declaresRelayGitHeader) : undefined;
		/** When its agent began to start: its start clears no failure that came after that. */
		let starting = Date.now();
		// A sandboxed agent can't reach this process's loopback bridge, and it may not honor the proxy
		// it must use to reach Chopin, so it gets the stdio bridge, which does.
		let stop = await runAgent({
			what: `the ${kind} ${input.id}`,
			...(options.onAgent ? { onInfo: options.onAgent } : {}),
			...(limit === undefined ? {} : { limitMs: limit }),
			// A build runs the model chosen in its document's Chat; a claim with none, its agent's own.
			...(implementation
				? {
					model: {
						choice: claim.modelChoice,
						said: (text: string) => output.model(redacted(text, secrets())),
						masked: (text: string) => redacted(text, secrets()),
						chosen: (model: string) => {
							ranChoice = model;
						},
					},
				}
				: {}),
			sandbox: options.sandbox,
			own: [tokens, ...agentHome ? [agentHome] : []],
			...(agentHome ? { agentHome } : {}),
			repository: {
				source: prepared.source,
				path: work,
				commit: prepared.commit,
				...branch ? { branch } : {},
				origin: `https://github.com/${repository}.git`,
			},
			command: options.command,
			cwd: work,
			env: {
				...(agentHome
					? managedEnvironment({}, options.env)
					: withoutGitHub(options.env ?? {})),
				...agentAi,
				...(useGithubTools && gitToken?.identity && relayedGit
					? githubToolsEnvironment(
						{
							identity: gitToken.identity,
							...(gitToken.starter ? { starter: gitToken.starter } : {}),
						},
						repository,
						gitReach!.gitRelayBaseUrl,
						gitReach!.gitRelayKey,
					)
					: github
					? githubEnvironment(github, repository, gitReach)
					: {}),
				...(relayedMcpFile
					? { CHOPIN_MCP_TOKEN_FILE: relayedMcpFile }
					: mcp
					? { CHOPIN_MCP_TOKEN_FILE: mcp.file }
					: {}),
				// Where a build adds the worktrees beside its repository, as its prompt names it too.
				...(implementation ? { CHOPIN_RUN_WORKTREES: worktrees.extras } : {}),
			},
			onStart: failure => {
				startLines = failure?.heard?.lines(text => redacted(text, secrets())) ?? [];
				background(
					"record how a run's agent started",
					() =>
						failure
							? options.failures?.failed(
								{
									kind: "agent",
									how: failure.how,
									run: input.id,
									...(startLines.length ? { lines: startLines } : {}),
									at: Date.now(),
								},
								secrets(),
							)
							: options.failures?.ran(starting),
				);
			},
			prompt: relocate => {
				let guestWorktrees: RunWorktrees = {
					root: relocate(work),
					extras: relocate(options.sandbox.work),
				};
				return rebuild
					? rebuildPrompt(guestWorktrees, { githubTools: useGithubTools })
					: implementation
					? implementationPrompt(guestWorktrees, { githubTools: useGithubTools })
					: "Use read_investigation from the Chopin MCP server to read the authorized request. "
						+ "Perform that investigation using your normal project instructions and tools. "
						+ "Submit a bounded result with submit_investigation_result, then finish. "
						+ "If screenshots are requested, install project dependencies as needed, capture "
						+ "the real UI, upload at most three images (1 MiB each) with "
						+ "upload_image_file({path}), and embed the returned "
						+ "paths as Markdown images in result.report. "
						+ "Do not commit or push unless the authorized brief specifically requests it.";
			},
			// Chopin's tools come from the bridge in the run's sandbox, through its proxy; an
			// investigation's upload_image_file reads an image in the sandbox's repository.
			mcpServers(_http, relocate) {
				let name = implementation ? "chopin-implementation" : "chopin-investigation";
				return [{
					name,
					...options.sandbox.bridge,
					env: [
						{
							name: "CHOPIN_BRIDGE_ORIGIN",
							value: options.sandbox.reached?.(relayedBridge!.url) ?? relayedBridge!.url,
						},
						...(!implementation ? [{ name: "CHOPIN_BRIDGE_ROOT", value: relocate(work) }] : []),
						...options.sandbox.guestEnvironment
							? Object.entries(options.sandbox.guestEnvironment).map(([name, value]) => ({
								name,
								value,
							}))
							: [],
					],
				}];
			},
			signal: abort.signal,
			onSession: implementation
				? session =>
					reports.deliver("report_implementation_build", {
						...identity,
						state: "running",
						session,
						idempotencyKey: crypto.randomUUID(),
					}).then(() => {})
				: undefined,
			onUpdate(value) {
				if (value.update.sessionUpdate === "tool_call") agentMessage = "";
				if (
					value.update.sessionUpdate === "tool_call"
					|| value.update.sessionUpdate === "tool_call_update"
				) {
					let { kind, title, toolCallId } = value.update;
					if (kind) toolKinds.set(toolCallId, kind);
					if (title) {
						latestProgress = activityText(title, toolKinds.get(toolCallId)) ?? latestProgress;
					}
				} else if (
					value.update.sessionUpdate === "agent_message_chunk"
					&& value.update.content.type === "text"
				) {
					agentMessage = (agentMessage + value.update.content.text).slice(-1500);
				}
			},
			// Nobody answers for its agent, nor sees what it asks.
			permission: async () => undefined,
			// What its agent says stays out of this terminal and the machine's log.
			stderr() {},
		}).catch(async error => {
			// A landed rebuild is done, whatever became of the turn its launch's end cut short.
			await launchEnded;
			if (landed) return "cancelled";
			throw error;
		});
		await launchEnded;
		if (!landed && (stop !== "end_turn" || abort.signal.aborted)) {
			agentStop = stop;
			let kind = abort.signal.aborted ? undefined : STOPPED_BY[stop];
			throw kind
				? new AgentFailed(`Its agent ended its turn: ${stop}.`, { kind })
				: new Error(`Agent stopped: ${stop}`);
		}
		background("let go of what a run held", release());
		let answer = await reports.deliver(
			implementation ? "report_implementation_build" : "complete_experiment",
			{
				...identity,
				...(implementation ? { state: "stopped", idempotencyKey: crypto.randomUUID() } : {}),
			},
		);
		// Chopin says how the build ended: blocked on a task, or the pull requests it opened.
		let ending = endingOf(answer);
		// What its tasks and pull requests were stays in Chopin.
		output.finished();
		outcome = ending?.kind === "blocked"
			? { state: "blocked", reason: GUEST_BLOCKED }
			: { state: "finished" };
	} catch (error) {
		// Ctrl-C reports why before the connector disconnects, so Chopin knows at once. An agent
		// that cancelled its own turn was interrupted too, unless the connector cancelled it. A
		// connector that stops otherwise, as its service does to restart, says its machine stopped.
		let machineStopped = options.signal.aborted && options.signal.reason === CONNECTOR_STOPPING;
		let stopped = !machineStopped
			&& (options.signal.aborted || agentStop === "cancelled" && !ended);
		let missing = !implementation && errorCode(error) === "missing-result";
		// An agent stopped at its time limit says so wherever the run's end shows: here, in its
		// journal and in Chopin, never as an unexplained failure.
		let late = error instanceof AgentTimedOut
			? error.limitMs
			: limit !== undefined && error instanceof Error && error.message === timedOut(limit)
			? limit
			: undefined;
		// The agent ended its turn in its own words, which say why, and, where its model's provider
		// asked it to wait longer than it would, when that wait ends.
		let failedTurn = error instanceof AgentFailed ? error : undefined;
		let retryAt = failedTurn?.retryAt;
		// Chopin hears only which kind of failure the agent's was, from a fixed set, with its HTTP
		// status, provider and model: a provider's words can hold anything, a credential included, so
		// they stay on this machine, in its terminal and the run's journal.
		let turnReason = failedTurn
			&& failureReason({ ...failedTurn.facts, ...given() }, failedTurn.message);
		let lost = implementation ? MACHINE_STOPPED : MACHINE_STOPPED_INVESTIGATION;
		let message = machineStopped
			? lost
			: stopped
			? STOPPED
			: ended
			? ended
			: missing
			? NO_RESULT + (agentMessage.trim() ? `\n\n${agentMessage.trim()}` : "")
			: turnReason
			? turnReason
			: error instanceof Error
			? error.message
			: "Local work failed";
		if (ended || stopped || machineStopped) retryAt = undefined;
		/** When to try again, on this machine's clock. */
		let again = () => retryAt === undefined ? "" : ` Try again at ${clockTime(retryAt, now())}.`;
		// Chopin is told only sentences it keeps as they are, its fixed set's or `told-chopin.ts`'s:
		// any other words, such as an error's or an agent's, stay on this machine. Where Chopin gave
		// no GitHub token or AI account, or couldn't give AI models, its reason says what fixes it.
		let told: Told | ClassifiedReason = machineStopped
			? lost
			: stopped
			? STOPPED
			: ended
			? ended
			: missing
			? NO_RESULT
			: turnReason
			? turnReason
			: late !== undefined
			? timedOut(late)
			: error instanceof GitHubRefused
			? githubRefusal(error.code, error.repository)
			: error instanceof NoAiAccount
			? error.unchecked ? AI_ACCOUNT_UNCHECKED : NO_AI_ACCOUNT
			: error instanceof AiLaunchFailed
			? error.message === AI_UNAVAILABLE ? AI_UNAVAILABLE : AI_REFUSED
			: error instanceof GuestStoreUnavailable
			? SESSIONS_UNAVAILABLE
			: error instanceof MachineStoreUnavailable
			? MACHINE_SESSIONS_UNAVAILABLE
			: error instanceof NoRoom
			? NO_ROOM
			: error instanceof OutOfMemory
			? OUT_OF_MEMORY
			: implementation
			? BUILD_FAILED
			: WORK_FAILED;
		/**
		 * How the run failed, for this terminal and its journal: only what Chopin is told, since an
		 * error's or an agent's words can quote what the person's work holds.
		 */
		let said = told + again();
		// A person's Stop in Chopin ended the build there already: nothing failed, and nothing is
		// left to report.
		let chopinStop = stopped ? undefined : stoppedInChopin;
		outcome = stopped
			? { state: "stopped" }
			: chopinStop !== undefined
			? { state: "stopped", reason: chopinStop }
			: { state: "failed", error: redacted(said, secrets()).slice(0, 2000) };
		if (stopped) output.stopped();
		else if (chopinStop !== undefined) output.stopped(chopinStop);
		else {
			output.failed(shownText(said, { masked: text => redacted(text, secrets()) }));
		}
		background("let go of what a run held", release());
		// After Ctrl-C, as chopin stops, or out of reach for the whole grace period, the failure gets
		// one bounded attempt.
		let send = stopped || machineStopped || reports.expired() ? reports.final : reports.deliver;
		if (chopinStop === undefined) {
			// Chopin shows a build's `retryAt` on each reader's own clock; any other failure, or a
			// Chopin that takes none, gets the time in its words.
			let timed = implementation && !!claim.takesRetryAt && retryAt !== undefined;
			let when = retryAt === undefined || timed ? "" : tryAgainAt(retryAt);
			await send(implementation ? "report_implementation_build" : "fail_experiment", {
				...identity,
				...(implementation ? { state: "failed", idempotencyKey: crypto.randomUUID() } : {}),
				error: (redacted(told, secrets()) + when).slice(0, 2000),
				...(timed ? { retryAt } : {}),
				// Why its agent failed to start, where this Chopin takes it.
				...(claim.takesLines && startLines.length ? { lines: startLines } : {}),
			}).catch(() => {});
		}
		// Retrying cannot reach a server that forgot this connection, so the connector stops too.
		if (forgotten && !stopped && !machineStopped) throw new ConnectorStopped("forgotten", message);
	} finally {
		await release();
		if (prepared) await endWorkspace(prepared, outcome).catch(() => {});
		// Its tokens were revoked and its sandbox is gone: what it left on the host goes too.
		// One Windows still holds open goes at the next start's sweep.
		await endGuestLaunch(guest).catch(() => {});
		await heartbeat;
		// Its question to Chopin, if its launch ended meanwhile, is over before the run's reports.
		await launchEnded;
		reports.close();
		options.signal.removeEventListener("abort", cancel);
	}
}
