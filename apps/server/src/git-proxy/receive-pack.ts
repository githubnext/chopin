/**
 * Git proxy `git-receive-pack` handlers (`GET info/refs?service=git-receive-pack` and
 * `POST git-receive-pack`): enforces Chopin's ref policy, stages every non-delete pack under
 * `refs/chopin/staging/<holder>/<index>`, verifies `.github/workflows` trees before any branch
 * moves, forwards compare-and-swap commands or `PATCH force: false` fast-forwards, settles
 * `document_refs` strictly from GitHub's confirmed `report-status`, and cleans up staging refs.
 */

import { TwoClockMoment } from "../two-clocks";
import { type AccessContext, type GitAccessCheck, isPlainBranchName } from "./access";
import type { ProxyInstallationTokens } from "./installation-tokens";
import { readCapped } from "./internal";
import { launchKey } from "./limits";
import { namesRepository, parseGitPath } from "./paths";
import { type BranchReservation, PushLimits } from "./push-limits";
import {
	EMPTY_PACK,
	encodeReceivePackHeader,
	encodeReportStatus,
	filterReceiveAdvert,
	isGitHubWorkflowRefusal,
	joinBytes,
	MAX_COMPRESSED_PUSH_BYTES,
	MAX_PUSH_BYTES,
	parseReceivePackStream,
	parseReportStatus,
	prependStream,
	type ReceiveCommand,
	ReceivePackWireError,
	workflowEditsOffMessage,
	ZERO_OID,
} from "./receive-pack-wire";
import type { GitProxyRefs, PushRefOperation } from "./refs-client";
import {
	type AdmittedHandler,
	presentedToken,
	UPSTREAM_HEADERS_MS,
	UPSTREAM_TOTAL_MS,
	upstreamBounds,
} from "./server";
import { RefusedRequest } from "./upload-pack";
import { type GitHubUpstream, isRateLimited, retryAfterOf } from "./upstream";
import { BranchRulesUnavailableError, type GitHubPushApi, isBranchProtected } from "./workflows";

const HOLD_TTL_MS = 60_000;
const HOLD_RENEW_MS = 20_000;
const MAX_REPORT_BYTES = 1024 * 1024;
/** Maximum refs dispatched together in a single outbound CAS batch so revalidation stays bounded. */
const MAX_CAS_BATCH_REFS = 16;
/** Maximum age of a batch's protection + hold revalidation checks at outbound dispatch. */
const MAX_CHECK_WINDOW_MS = 15_000;
/** Minimum hold lifetime that must still remain on every ref at outbound dispatch. */
const MIN_HOLD_REMAINING_MS = 10_000;

export type ReceivePackDeps = {
	access: GitAccessCheck;
	tokens: Pick<ProxyInstallationTokens, "get" | "forget">;
	upstream: GitHubUpstream;
	refs: GitProxyRefs;
	api: GitHubPushApi;
	pushLimits?: PushLimits;
	maxPushBytes?: number;
	maxCompressedPushBytes?: number;
	holdTtlMs?: number;
	holdRenewMs?: number;
	maxCheckWindowMs?: number;
	minHoldRemainingMs?: number;
	upstreamHeadersMs?: number;
	upstreamTotalMs?: number;
	now?: () => number;
	monotonic?: () => number;
	log?: (line: string) => void;
};

type HeldCommand = {
	index: number;
	cmd: ReceiveCommand;
	branch: string;
	operation: PushRefOperation;
	epoch?: number;
	operationToken: string;
	/** Conservative two-clock moment captured before take/renew so neither wall rollback nor suspend stretches holds. */
	holdAcquiredAt: TwoClockMoment;
	settled: boolean;
	holdLost: boolean;
	reservation?: BranchReservation;
	staging?: { ref: string; stagingToken: string };
	/** When set for a fast-forward, forward as CAS `pinnedTip -> cmd.new` (M7). */
	pinnedTip?: string;
};

/**
 * Whether `ref` is a branch named for the document: its last path component is the document's ID,
 * as for the branch a Planner publishes the document's plan files on. The document may fast-forward
 * it unless another document owns it, so a branch pushed before the proxy recorded anything, or
 * after a lost answer, still moves forward and never back. The name comes from the launch token's
 * document, never from a branch recorded through `record_plan_source`, which can name any branch.
 */
export function namedForDocument(ref: string, documentId: string): boolean {
	return ref.startsWith("refs/heads/") && ref.slice(ref.lastIndexOf("/") + 1) === documentId;
}

function says(status: number, message: string, headers: Record<string, string> = {}): Response {
	return new Response(`${message}\n`, {
		status,
		headers: {
			"content-type": "text/plain; charset=utf-8",
			"cache-control": "no-store",
			...headers,
		},
	});
}

function who(context: AccessContext): string {
	let launch = context.launch.kind === "run" ? `run ${context.launch.runId}` : "planner";
	return `${launch} on machine ${context.machineId} in ${context.repository.owner}/`
		+ `${context.repository.name} (repository ${context.repository.id}), document `
		+ `${context.documentId}, for user ${context.userId}`;
}

function capStream(
	stream: ReadableStream<Uint8Array>,
	maxBytes: number,
	message: string,
): ReadableStream<Uint8Array> {
	let total = 0;
	return stream.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				total += chunk.length;
				if (total > maxBytes) {
					controller.error(new RefusedRequest(413, message));
					return;
				}
				controller.enqueue(chunk);
			},
		}),
	);
}

function decodedPushBody(
	request: Request,
	maxPushBytes: number,
	maxCompressedPushBytes: number,
): ReadableStream<Uint8Array> {
	let encoding = (request.headers.get("content-encoding") ?? "").trim().toLowerCase();
	if (encoding && encoding !== "identity" && encoding !== "gzip") {
		throw new RefusedRequest(
			415,
			"Chopin's git proxy accepts uncompressed or gzipped pushes only.",
		);
	}
	let rawLimit = encoding === "gzip" ? maxCompressedPushBytes : maxPushBytes;
	let lengthHeader = request.headers.get("content-length");
	if (lengthHeader !== null && /^[0-9]+$/.test(lengthHeader.trim())) {
		if (Number(lengthHeader.trim()) > rawLimit) {
			throw new RefusedRequest(413, "This push is larger than Chopin's git proxy allows.");
		}
	}
	let base = request.body ?? new ReadableStream<Uint8Array>({
		start(controller) {
			controller.close();
		},
	});
	let cappedRaw = capStream(
		base,
		rawLimit,
		"This push is larger than Chopin's git proxy allows.",
	);
	if (encoding !== "gzip") return cappedRaw;
	return capStream(
		cappedRaw.pipeThrough(
			new DecompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>,
		),
		maxPushBytes,
		"This decompressed push is larger than Chopin's git proxy allows.",
	);
}

/** Creates the `advert` and `receivePack` handlers wired into `createGitProxy({ write })`. */
export function createReceivePackHandlers(deps: ReceivePackDeps): {
	advert: AdmittedHandler;
	receivePack: AdmittedHandler;
} {
	let pushLimits = deps.pushLimits ?? new PushLimits();
	let maxPushBytes = deps.maxPushBytes ?? MAX_PUSH_BYTES;
	let maxCompressedPushBytes = deps.maxCompressedPushBytes ?? MAX_COMPRESSED_PUSH_BYTES;
	let holdTtlMs = deps.holdTtlMs ?? HOLD_TTL_MS;
	let holdRenewMs = deps.holdRenewMs ?? HOLD_RENEW_MS;
	let maxCheckWindowMs = deps.maxCheckWindowMs
		?? Math.max(1, Math.min(MAX_CHECK_WINDOW_MS, Math.floor(holdTtlMs / 2)));
	let minHoldRemainingMs = deps.minHoldRemainingMs
		?? Math.max(1, Math.min(MIN_HOLD_REMAINING_MS, Math.floor(holdTtlMs / 3)));
	let headersMs = deps.upstreamHeadersMs ?? UPSTREAM_HEADERS_MS;
	let totalMs = deps.upstreamTotalMs ?? UPSTREAM_TOTAL_MS;
	let now = deps.now ?? Date.now;
	let monotonic = deps.monotonic ?? (() => performance.now());
	let moment = () => new TwoClockMoment(now, monotonic);
	let log = deps.log ?? console.info;

	async function resolveRepo(
		request: Request,
		context: AccessContext,
		token: string,
	): Promise<
		{ ok: true; fullName: string; readToken: string } | { ok: false; response: Response }
	> {
		let path = parseGitPath(new URL(request.url).pathname);
		if (!path) {
			return {
				ok: false,
				response: says(404, "unknown repository path: Chopin serves /git/<owner>/<repo> alone."),
			};
		}
		let readTok = await deps.tokens.get({
			gitToken: token,
			repositoryId: context.repository.id,
			userId: context.userId,
			permissions: "read",
		});
		let stored = `${context.repository.owner}/${context.repository.name}`;
		let fullName = await deps.upstream.fullName(context.repository.id, readTok.token);
		if (!fullName) {
			return {
				ok: false,
				response: says(404, `GitHub doesn't show ${stored} to Chopin's GitHub App.`),
			};
		}
		if (!namesRepository(path, stored) && !namesRepository(path, fullName)) {
			return {
				ok: false,
				response: says(404, `unknown repository path: this launch's repository is ${fullName}.`),
			};
		}
		return { ok: true, fullName, readToken: readTok.token };
	}

	async function advert(request: Request, context: AccessContext): Promise<Response> {
		if (context.readOnly) {
			return says(403, "A prototype run only reads its repository, so it can't push.");
		}
		let token = presentedToken(request);
		if (!token) return says(401, "Chopin's git proxy needs this launch's git token.");
		let resolved = await resolveRepo(request, context, token);
		if (!resolved.ok) return resolved.response;
		let { fullName } = resolved;
		let writeTok = await deps.tokens.get({
			gitToken: token,
			repositoryId: context.repository.id,
			userId: context.userId,
			permissions: "write",
			workflowEdits: context.workflowEdits,
			repositoryFullName: fullName,
		});
		let current = await deps.access.check(token);
		if (!current.ok || current.context.repository.id !== context.repository.id) {
			let refusal = current.ok
				? { status: 403, message: "This launch's repository changed." }
				: current.refusal;
			return says(refusal.status, refusal.message);
		}
		let bounds = upstreamBounds(request.signal, headersMs, totalMs);
		let response: Response;
		try {
			response = await deps.upstream.git(
				fullName,
				"info/refs?service=git-receive-pack",
				writeTok.token,
				{
					method: "GET",
					headers: { accept: "application/x-git-receive-pack-advertisement" },
					signal: bounds.signal,
				},
			);
		} catch (error) {
			bounds.done();
			if (bounds.why) throw bounds.why;
			throw error;
		}
		bounds.answered();
		let repository = `${context.repository.owner}/${context.repository.name}`;
		if (response.status >= 300 && response.status < 400) {
			void response.body?.cancel();
			bounds.done();
			return says(502, `GitHub answered a push to ${repository} with a redirect.`);
		}
		if (isRateLimited(response) || response.status >= 500) {
			let retryAfter = retryAfterOf(response, now()) ?? "60";
			void response.body?.cancel();
			bounds.done();
			return says(
				503,
				`GitHub is limiting or not answering requests for ${repository}. Try again in `
					+ `${retryAfter} seconds.`,
				{ "retry-after": retryAfter },
			);
		}
		if (response.status === 401) {
			deps.tokens.forget(context.repository.id);
			void response.body?.cancel();
			bounds.done();
			return says(503, `GitHub refused Chopin's token for ${repository}. Try again.`, {
				"retry-after": "1",
			});
		}
		if (!response.ok || !response.body) {
			void response.body?.cancel();
			bounds.done();
			return says(
				response.status === 404 ? 404 : 403,
				`GitHub refused a push to ${repository} (${response.status}).`,
			);
		}
		let filtered = await filterReceiveAdvert(response.body);
		let headers: Record<string, string> = {
			"content-type": response.headers.get("content-type")
				?? "application/x-git-receive-pack-advertisement",
		};
		let cc = response.headers.get("cache-control");
		if (cc) headers["cache-control"] = cc;
		bounds.done();
		return new Response(filtered, { status: 200, headers });
	}

	async function receivePack(request: Request, context: AccessContext): Promise<Response> {
		if (context.readOnly) {
			return says(403, "A prototype run only reads its repository, so it can't push.");
		}
		let token = presentedToken(request);
		if (!token) return says(401, "Chopin's git proxy needs this launch's git token.");
		let key = launchKey(context);
		let admittedPush = pushLimits.allowPush(key);
		if (!admittedPush.ok) {
			return says(
				429,
				`This launch reached its push rate limit. Try again in ${admittedPush.retryAfterSeconds} seconds.`,
				{ "retry-after": String(admittedPush.retryAfterSeconds) },
			);
		}

		let resolved = await resolveRepo(request, context, token);
		if (!resolved.ok) return resolved.response;
		let { fullName, readToken } = resolved;
		let writeTok = await deps.tokens.get({
			gitToken: token,
			repositoryId: context.repository.id,
			userId: context.userId,
			permissions: "write",
			workflowEdits: context.workflowEdits,
			repositoryFullName: fullName,
		});

		let bodyStream = decodedPushBody(
			request,
			deps.maxPushBytes ?? maxPushBytes,
			deps.maxCompressedPushBytes ?? maxCompressedPushBytes,
		);
		let parsed;
		try {
			parsed = await parseReceivePackStream(bodyStream);
		} catch (error) {
			if (error instanceof ReceivePackWireError) return says(error.status, error.message);
			throw error;
		}

		let results: Array<{ ref: string; ok: boolean; message?: string }> = parsed.commands.map(
			cmd => ({ ref: cmd.ref, ok: false, message: "refused" }),
		);
		let remotes: string[] = [];
		let workflowAdviceAdded = false;
		const addWorkflowAdvice = () => {
			if (workflowAdviceAdded) return;
			workflowAdviceAdded = true;
			remotes.push(workflowEditsOffMessage(fullName));
		};

		let held: HeldCommand[] = [];
		let reservations: BranchReservation[] = [];
		let holder = `p-${crypto.randomUUID().replaceAll("-", "")}`;
		let renewTimer: ReturnType<typeof setInterval> | undefined;
		let activeRenew: Promise<void> = Promise.resolve();
		let packConsumed = false;

		const cancelPack = async () => {
			if (packConsumed) return;
			packConsumed = true;
			await parsed.pack.cancel().catch(() => {});
		};

		const releaseHold = async (h: HeldCommand) => {
			h.reservation?.release();
			if (h.settled) return;
			h.settled = true;
			await deps.refs.release({
				operationToken: h.operationToken,
				repositoryId: context.repository.id,
				ref: h.cmd.ref,
				holder,
			}).catch(() => {});
		};

		const enqueueRenew = <T>(fn: () => Promise<T>): Promise<T> => {
			let next = activeRenew.then(fn, fn);
			activeRenew = next.then(() => {}, () => {});
			return next;
		};

		const renewOne = async (h: HeldCommand) => {
			if (h.settled || h.holdLost) return;
			let startedAt = moment();
			try {
				let renewed = await deps.refs.renew({
					token,
					operationToken: h.operationToken,
					repositoryId: context.repository.id,
					ref: h.cmd.ref,
					holder,
					documentId: context.documentId,
					operation: h.operation,
					...(h.epoch === undefined ? {} : { epoch: h.epoch }),
					holdMs: holdTtlMs,
				});
				if (h.settled) return;
				if (renewed.renewed) {
					h.operationToken = renewed.operationToken;
					h.holdAcquiredAt = startedAt;
				} else {
					h.holdLost = true;
				}
			} catch {
				if (!h.settled) h.holdLost = true;
			}
		};

		const renewHolds = async (targets: readonly HeldCommand[]) => {
			for (let h of targets) await renewOne(h);
		};

		const checkLiveWritable = async (): Promise<
			{ ok: true } | { ok: false; status: number; message: string }
		> => {
			let live = await deps.access.check(token);
			if (!live.ok) {
				return { ok: false, status: live.refusal.status, message: live.refusal.message };
			}
			if (live.context.repository.id !== context.repository.id) {
				return { ok: false, status: 403, message: "This launch's repository changed." };
			}
			if (live.context.readOnly) {
				return {
					ok: false,
					status: 403,
					message: "A prototype run only reads its repository, so it can't push.",
				};
			}
			if (writeTok.workflowEdits && !live.context.workflowEdits) {
				return {
					ok: false,
					status: 403,
					message: "Workflow edits are no longer allowed for this repository.",
				};
			}
			return { ok: true };
		};

		const readDefaultBranch = async (): Promise<string> => {
			try {
				return await deps.api.defaultBranch(fullName, readToken);
			} catch (error) {
				if (error instanceof BranchRulesUnavailableError) throw error;
				throw new BranchRulesUnavailableError();
			}
		};

		try {
			let defaultBranch = await readDefaultBranch();
			let candidates: Array<{
				index: number;
				cmd: ReceiveCommand;
				branch: string;
				operation: PushRefOperation;
				epoch?: number;
				reservation?: BranchReservation;
			}> = [];

			// Classify every command by ref policy & protection rules BEFORE taking holds or staging.
			for (let i = 0; i < parsed.commands.length; i++) {
				let cmd = parsed.commands[i]!;
				if (
					!cmd.ref.startsWith("refs/heads/")
					|| !isPlainBranchName(cmd.ref.slice("refs/heads/".length))
				) {
					results[i] = { ref: cmd.ref, ok: false, message: "refused: not a branch" };
					continue;
				}
				let branch = cmd.ref.slice("refs/heads/".length);
				let protection = await isBranchProtected(
					deps.api,
					fullName,
					branch,
					defaultBranch,
					readToken,
				);
				if (protection.protected) {
					results[i] = { ref: cmd.ref, ok: false, message: "refused: protected" };
					continue;
				}
				let isCreate = cmd.old === ZERO_OID;
				let isDelete = cmd.new === ZERO_OID;
				if (isCreate) {
					// Synchronously reserve branch capacity so concurrent pushes cannot exceed the cap.
					let reservation = pushLimits.reserveBranch(key);
					if (!reservation) {
						results[i] = {
							ref: cmd.ref,
							ok: false,
							message: "refused: branch creation limit reached for this launch",
						};
						continue;
					}
					reservations.push(reservation);
					candidates.push({ index: i, cmd, branch, operation: "create", reservation });
					continue;
				}
				let owner = await deps.refs.owner({
					token,
					repositoryId: context.repository.id,
					ref: cmd.ref,
				});
				if (owner && owner.documentId === context.documentId && owner.sha === cmd.old) {
					candidates.push({
						index: i,
						cmd,
						branch,
						operation: isDelete ? "delete" : "update",
						epoch: owner.epoch,
					});
					continue;
				}
				let ownNamed = namedForDocument(cmd.ref, context.documentId)
					&& !(owner && owner.documentId !== context.documentId);
				if (
					!isDelete
					&& (ownNamed
						|| await deps.refs.inPullRequestBranches({
							token,
							repositoryId: context.repository.id,
							ref: cmd.ref,
							documentId: context.documentId,
						}))
				) {
					candidates.push({ index: i, cmd, branch, operation: "fast-forward" });
					continue;
				}
				results[i] = { ref: cmd.ref, ok: false, message: "refused: not this document's branch" };
			}

			// Acquire holds in sorted ref order (deadlock-free) + M6 post-take recheck.
			candidates.sort((a, b) => (a.cmd.ref < b.cmd.ref ? -1 : a.cmd.ref > b.cmd.ref ? 1 : 0));
			for (let cand of candidates) {
				let takeStartedAt = moment();
				let takeRes = await deps.refs.take({
					token,
					repositoryId: context.repository.id,
					ref: cand.cmd.ref,
					holder,
					documentId: context.documentId,
					operation: cand.operation,
					...(cand.epoch === undefined ? {} : { epoch: cand.epoch }),
					holdMs: holdTtlMs,
				});
				if (!takeRes.taken) {
					cand.reservation?.release();
					results[cand.index] = {
						ref: cand.cmd.ref,
						ok: false,
						message: "refused: another push is updating this branch; try again",
					};
					continue;
				}
				let entry: HeldCommand = {
					...cand,
					operationToken: takeRes.operationToken,
					holdAcquiredAt: takeStartedAt,
					settled: false,
					holdLost: false,
				};
				// M6: re-verify ownership / prBranches AFTER acquiring the branch hold.
				if (cand.operation === "update" || cand.operation === "delete") {
					let ownerAfter = await deps.refs.owner({
						token,
						repositoryId: context.repository.id,
						ref: cand.cmd.ref,
					});
					if (
						!ownerAfter || ownerAfter.documentId !== context.documentId
						|| ownerAfter.sha !== cand.cmd.old || ownerAfter.epoch !== cand.epoch
					) {
						await releaseHold(entry);
						results[cand.index] = {
							ref: cand.cmd.ref,
							ok: false,
							message: "refused: not this document's branch",
						};
						continue;
					}
				} else if (cand.operation === "fast-forward") {
					let [ownerAfter, inPrAfter] = await Promise.all([
						deps.refs.owner({ token, repositoryId: context.repository.id, ref: cand.cmd.ref }),
						deps.refs.inPullRequestBranches({
							token,
							repositoryId: context.repository.id,
							ref: cand.cmd.ref,
							documentId: context.documentId,
						}),
					]);
					let ownNamed = namedForDocument(cand.cmd.ref, context.documentId);
					if (
						(!inPrAfter && !ownNamed)
						|| (ownerAfter && ownerAfter.documentId !== context.documentId)
					) {
						await releaseHold(entry);
						results[cand.index] = {
							ref: cand.cmd.ref,
							ok: false,
							message: "refused: not this document's branch",
						};
						continue;
					}
				}
				held.push(entry);
			}

			if (held.length === 0) {
				await cancelPack();
				let body = encodeReportStatus({
					unpack: "ok",
					results,
					remotes,
					capabilities: parsed.capabilities,
				});
				log(`chopin: git push for ${who(context)}: 0/${parsed.commands.length} refs updated`);
				return new Response(body, {
					status: 200,
					headers: {
						"content-type": "application/x-git-receive-pack-result",
						"cache-control": "no-store",
					},
				});
			}

			// Keep active holds renewed throughout staging, workflow checks, and all outbound writes.
			renewTimer = setInterval(() => {
				void enqueueRenew(() => renewHolds(held));
			}, holdRenewMs);

			// Step 1: Stage pack for all non-delete held commands (record in storage BEFORE upload!).
			let nonDeletes = held.filter(h => h.operation !== "delete");
			if (nonDeletes.length === 0) {
				await cancelPack();
			} else {
				let stagingCommands: ReceiveCommand[] = [];
				for (let s = 0; s < nonDeletes.length; s++) {
					let h = nonDeletes[s]!;
					let { ref: stagedRef, stagingToken } = await deps.refs.recordStaging({
						token,
						operationToken: h.operationToken,
						repositoryId: context.repository.id,
						index: s,
					});
					h.staging = { ref: stagedRef, stagingToken };
					stagingCommands.push({ old: ZERO_OID, new: h.cmd.new, ref: stagedRef });
				}
				let stageHeader = encodeReceivePackHeader(parsed.shallows, stagingCommands, [
					"report-status",
					"side-band-64k",
					"ofs-delta",
				]);
				packConsumed = true;
				let stageBody = prependStream(stageHeader, parsed.pack);
				let bounds = upstreamBounds(request.signal, headersMs, totalMs);
				let stageRes: Response;
				try {
					stageRes = await deps.upstream.git(fullName, "git-receive-pack", writeTok.token, {
						method: "POST",
						headers: {
							"content-type": "application/x-git-receive-pack-request",
							accept: "application/x-git-receive-pack-result",
						},
						body: stageBody,
						signal: bounds.signal,
					});
				} catch (error) {
					bounds.done();
					let cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
					if (cause instanceof RefusedRequest) throw cause;
					if (bounds.why) throw bounds.why;
					throw error;
				}
				bounds.answered();
				try {
					if (stageRes.status === 401) {
						deps.tokens.forget(context.repository.id);
						void stageRes.body?.cancel();
						return says(
							503,
							`GitHub refused Chopin's token for ${fullName}. Try again.`,
							{ "retry-after": "1" },
						);
					}
					if (isRateLimited(stageRes) || stageRes.status >= 500) {
						let retryAfter = retryAfterOf(stageRes, now()) ?? "60";
						void stageRes.body?.cancel();
						return says(
							503,
							`GitHub is limiting or not answering pushes to ${fullName}. Try again in ${retryAfter} seconds.`,
							{ "retry-after": retryAfter },
						);
					}
					if (!stageRes.ok) {
						void stageRes.body?.cancel();
						return says(
							stageRes.status === 404 ? 404 : 403,
							`GitHub refused staging for ${fullName} (${stageRes.status}).`,
						);
					}
					let stageBytes = await readCapped(stageRes, MAX_REPORT_BYTES, bounds.signal);
					let stageReport = parseReportStatus(stageBytes);
					if (stageReport.unpack !== "ok") {
						for (let h of nonDeletes) {
							await releaseHold(h);
							results[h.index] = {
								ref: h.cmd.ref,
								ok: false,
								message: `unpack failed: ${stageReport.unpack}`,
							};
						}
					} else {
						for (let h of nonDeletes) {
							let st = stageReport.statuses.get(h.staging!.ref);
							if (!st?.ok) {
								await releaseHold(h);
								if (isGitHubWorkflowRefusal(st?.message, stageReport.remotes)) {
									addWorkflowAdvice();
									results[h.index] = {
										ref: h.cmd.ref,
										ok: false,
										message: "refused: workflow edits are off",
									};
								} else {
									results[h.index] = {
										ref: h.cmd.ref,
										ok: false,
										message: st?.message ?? "staging refused by GitHub",
									};
								}
							}
						}
					}
				} finally {
					bounds.done();
				}

				// Step 2: Check .github/workflows tree via Git Trees API unless workflowEdits is on.
				let stagedAlive = nonDeletes.filter(h => !h.settled);
				if (stagedAlive.length > 0 && !writeTok.workflowEdits) {
					let acceptedTrees = new Set<string | null>();
					let defaultSnap = await deps.api.branch(fullName, defaultBranch, readToken);
					if (defaultSnap.exists) {
						if (!defaultSnap.sha) {
							throw new BranchRulesUnavailableError(
								"Chopin couldn't read the default branch commit from GitHub. Try again.",
							);
						}
						acceptedTrees.add(
							await deps.api.workflowsTreeId(fullName, defaultSnap.sha, readToken),
						);
					} else {
						// Only allow absence when GitHub explicitly confirmed 404 (empty repository).
						acceptedTrees.add(null);
					}
					if (context.baseBranch && context.baseBranch !== defaultBranch) {
						let baseCheck = await isBranchProtected(
							deps.api,
							fullName,
							context.baseBranch,
							defaultBranch,
							readToken,
						);
						if (baseCheck.protected && baseCheck.branch.exists) {
							if (!baseCheck.branch.sha) {
								throw new BranchRulesUnavailableError(
									"Chopin couldn't read the base branch commit from GitHub. Try again.",
								);
							}
							acceptedTrees.add(
								await deps.api.workflowsTreeId(fullName, baseCheck.branch.sha, readToken),
							);
						}
					}
					for (let h of stagedAlive) {
						let newWf = await deps.api.workflowsTreeId(fullName, h.cmd.new, readToken);
						if (acceptedTrees.has(newWf)) continue;
						if (h.operation === "update") {
							// M7: compare against CAS `old`, never an unpinned live branch tip.
							let oldWf = await deps.api.workflowsTreeId(fullName, h.cmd.old, readToken);
							if (newWf === oldWf) continue;
						} else if (h.operation === "fast-forward") {
							// M7: when relying on the branch's own workflow tree, pin tipBefore and verify ancestry.
							let tipSnap = await deps.api.branch(fullName, h.branch, readToken);
							if (tipSnap.exists) {
								if (!tipSnap.sha) {
									throw new BranchRulesUnavailableError(
										"Chopin couldn't read the target branch commit from GitHub. Try again.",
									);
								}
								let tipWf = await deps.api.workflowsTreeId(fullName, tipSnap.sha, readToken);
								if (
									newWf === tipWf
									&& await deps.api.descends(fullName, tipSnap.sha, h.cmd.new, readToken)
								) {
									h.pinnedTip = tipSnap.sha;
									continue;
								}
							}
						}
						await releaseHold(h);
						addWorkflowAdvice();
						results[h.index] = {
							ref: h.cmd.ref,
							ok: false,
							message: "refused: workflow edits are off",
						};
					}
				}
			}

			// Step 3: Forward approved commands to GitHub in bounded batches, revalidating default branch,
			// protection, hold remaining lifetime, check window, and live launch access right before EACH
			// outbound write.
			let casCandidates = held.filter(
				h => !h.settled && (h.operation !== "fast-forward" || h.pinnedTip !== undefined),
			);
			let patchGroup = held.filter(
				h => !h.settled && h.operation === "fast-forward" && h.pinnedTip === undefined,
			);
			let dispatchedAnyWrite = false;
			let launchAborted: { status: number; message: string } | undefined;

			for (let offset = 0; offset < casCandidates.length; offset += MAX_CAS_BATCH_REFS) {
				let batch = casCandidates.slice(offset, offset + MAX_CAS_BATCH_REFS).filter(h =>
					!h.settled
				);
				if (batch.length === 0) continue;

				let checkStartedAt = moment();
				let currentDefaultBranch: string;
				let casProtectedChecked: HeldCommand[] = [];
				try {
					currentDefaultBranch = await readDefaultBranch();
					for (let h of batch) {
						if (h.settled) continue;
						if (checkStartedAt.left(maxCheckWindowMs) < 0) {
							await releaseHold(h);
							results[h.index] = {
								ref: h.cmd.ref,
								ok: false,
								message: "refused: push checks timed out; try again",
							};
							continue;
						}
						let protection = await isBranchProtected(
							deps.api,
							fullName,
							h.branch,
							currentDefaultBranch,
							readToken,
						);
						if (protection.protected) {
							await releaseHold(h);
							results[h.index] = { ref: h.cmd.ref, ok: false, message: "refused: protected" };
							continue;
						}
						casProtectedChecked.push(h);
					}
				} catch (error) {
					if (!dispatchedAnyWrite && error instanceof BranchRulesUnavailableError) throw error;
					for (let h of batch) {
						if (h.settled) continue;
						await releaseHold(h);
						results[h.index] = {
							ref: h.cmd.ref,
							ok: false,
							message: "refused: couldn't read branch rules from GitHub; try again",
						};
					}
					continue;
				}

				if (casProtectedChecked.length === 0) continue;

				await enqueueRenew(() => renewHolds(casProtectedChecked));

				let liveCas = await checkLiveWritable();
				if (!liveCas.ok) {
					if (!dispatchedAnyWrite) return says(liveCas.status, liveCas.message);
					launchAborted = { status: liveCas.status, message: liveCas.message };
					for (let rest = offset; rest < casCandidates.length; rest++) {
						let rem = casCandidates[rest]!;
						if (rem.settled) continue;
						await releaseHold(rem);
						results[rem.index] = { ref: rem.cmd.ref, ok: false, message: liveCas.message };
					}
					break;
				}

				// Final synchronous freshness gate right before dispatch: reject stale protection checks
				// and any hold whose remaining lifetime (on either wall or monotonic clock) dropped below
				// minHoldRemainingMs while later checks or renewals ran.
				if (checkStartedAt.left(maxCheckWindowMs) < 0) {
					for (let h of casProtectedChecked) {
						if (h.settled) continue;
						await releaseHold(h);
						results[h.index] = {
							ref: h.cmd.ref,
							ok: false,
							message: "refused: push checks timed out; try again",
						};
					}
					continue;
				}

				let casGroup: HeldCommand[] = [];
				let expiredHolds: HeldCommand[] = [];
				for (let h of casProtectedChecked) {
					if (h.settled) continue;
					if (h.holdLost || h.holdAcquiredAt.left(holdTtlMs) < minHoldRemainingMs) {
						h.holdLost = true;
						h.settled = true;
						h.reservation?.release();
						results[h.index] = {
							ref: h.cmd.ref,
							ok: false,
							message: "refused: branch hold expired; try again",
						};
						expiredHolds.push(h);
						continue;
					}
					casGroup.push(h);
				}

				if (casGroup.length === 0) {
					for (let h of expiredHolds) {
						await deps.refs.release({
							operationToken: h.operationToken,
							repositoryId: context.repository.id,
							ref: h.cmd.ref,
							holder,
						}).catch(() => {});
					}
					continue;
				}

				dispatchedAnyWrite = true;
				let forwardCmds: ReceiveCommand[] = casGroup.map(h =>
					h.pinnedTip !== undefined
						? { old: h.pinnedTip, new: h.cmd.new, ref: h.cmd.ref }
						: h.cmd
				);
				let needsEmptyPack = forwardCmds.some(c => c.new !== ZERO_OID);
				let header = encodeReceivePackHeader([], forwardCmds, [
					"report-status",
					"side-band-64k",
					"delete-refs",
				]);
				let payload = needsEmptyPack ? joinBytes([header, EMPTY_PACK]) : header;
				let bounds = upstreamBounds(request.signal, headersMs, totalMs);
				let forwardRes: Response | undefined;
				let forwardError = false;
				let report: ReturnType<typeof parseReportStatus> | undefined;
				let reportIncomplete = false;
				try {
					try {
						forwardRes = await deps.upstream.git(fullName, "git-receive-pack", writeTok.token, {
							method: "POST",
							headers: {
								"content-type": "application/x-git-receive-pack-request",
								accept: "application/x-git-receive-pack-result",
							},
							body: new ReadableStream<Uint8Array>({
								start(controller) {
									controller.enqueue(payload);
									controller.close();
								},
							}),
							signal: bounds.signal,
						});
						bounds.answered();
					} catch {
						forwardError = true;
					}
					if (!forwardError && forwardRes && forwardRes.ok) {
						try {
							let bytes = await readCapped(forwardRes, MAX_REPORT_BYTES, bounds.signal);
							report = parseReportStatus(bytes);
						} catch {
							reportIncomplete = true;
						}
					}
				} finally {
					bounds.done();
				}

				if (forwardError || !forwardRes || !forwardRes.ok) {
					if (forwardRes?.status === 401) deps.tokens.forget(context.repository.id);
					void forwardRes?.body?.cancel();
					// Finalize quota and settled flags synchronously before any fallible storage writes.
					for (let h of casGroup) {
						h.settled = true;
						h.reservation?.commit();
						results[h.index] = {
							ref: h.cmd.ref,
							ok: false,
							message: "push outcome unknown: GitHub didn't confirm the update",
						};
					}
					for (let h of casGroup) {
						await deps.refs.unknown({
							operationToken: h.operationToken,
							repositoryId: context.repository.id,
							ref: h.cmd.ref,
							holder,
						}).catch(() => {});
					}
				} else if (reportIncomplete || !report) {
					// Truncated/malformed/timed-out report-status -> treat as lost answer (M1).
					for (let h of casGroup) {
						h.settled = true;
						h.reservation?.commit();
						results[h.index] = {
							ref: h.cmd.ref,
							ok: false,
							message: "push outcome unknown: GitHub's report-status was incomplete",
						};
					}
					for (let h of casGroup) {
						await deps.refs.unknown({
							operationToken: h.operationToken,
							repositoryId: context.repository.id,
							ref: h.cmd.ref,
							holder,
						}).catch(() => {});
					}
				} else if (report.unpack !== "ok") {
					for (let h of casGroup) {
						h.reservation?.release();
						results[h.index] = {
							ref: h.cmd.ref,
							ok: false,
							message: `unpack failed: ${report.unpack}`,
						};
					}
					for (let h of casGroup) {
						await releaseHold(h);
					}
				} else {
					// Synchronously finalize EVERY forwarded creation's quota and settled flag BEFORE
					// awaiting any fallible storage bookkeeping, so a storage failure on an earlier ref
					// can never release quota or holds for later creations GitHub already confirmed.
					for (let h of casGroup) {
						let st = report.statuses.get(h.cmd.ref);
						if (!st || st.ok) {
							h.settled = true;
							h.reservation?.commit();
						} else {
							h.reservation?.release();
						}
					}
					let firstStorageError: unknown;
					for (let h of casGroup) {
						let st = report.statuses.get(h.cmd.ref);
						if (!st) {
							// Ref omitted from report-status -> unknown (M1).
							await deps.refs.unknown({
								operationToken: h.operationToken,
								repositoryId: context.repository.id,
								ref: h.cmd.ref,
								holder,
							}).catch(() => {});
							results[h.index] = {
								ref: h.cmd.ref,
								ok: false,
								message: "push outcome unknown: GitHub didn't report this ref",
							};
							continue;
						}
						if (st.ok) {
							try {
								if (h.operation === "create") {
									await deps.refs.created({
										operationToken: h.operationToken,
										repositoryId: context.repository.id,
										ref: h.cmd.ref,
										holder,
										sha: h.cmd.new,
									});
								} else if (h.operation === "update") {
									await deps.refs.updated({
										operationToken: h.operationToken,
										repositoryId: context.repository.id,
										ref: h.cmd.ref,
										holder,
										old: h.cmd.old,
										sha: h.cmd.new,
									});
								} else if (h.operation === "delete") {
									await deps.refs.deleted({
										operationToken: h.operationToken,
										repositoryId: context.repository.id,
										ref: h.cmd.ref,
										holder,
										old: h.cmd.old,
									});
								} else {
									// A fast-forward (prBranches or a branch named for the document) records no ownership.
									await deps.refs.release({
										operationToken: h.operationToken,
										repositoryId: context.repository.id,
										ref: h.cmd.ref,
										holder,
									});
								}
								results[h.index] = { ref: h.cmd.ref, ok: true };
							} catch (error) {
								firstStorageError ??= error;
								await deps.refs.unknown({
									operationToken: h.operationToken,
									repositoryId: context.repository.id,
									ref: h.cmd.ref,
									holder,
								}).catch(() => {});
							}
						} else {
							await releaseHold(h);
							if (isGitHubWorkflowRefusal(st.message, report.remotes)) {
								addWorkflowAdvice();
							}
							results[h.index] = {
								ref: h.cmd.ref,
								ok: false,
								message: st.message ?? "refused",
							};
						}
					}
					if (firstStorageError !== undefined) throw firstStorageError;
				}
				for (let h of expiredHolds) {
					await deps.refs.release({
						operationToken: h.operationToken,
						repositoryId: context.repository.id,
						ref: h.cmd.ref,
						holder,
					}).catch(() => {});
				}
			}

			if (launchAborted) {
				for (let rem of patchGroup) {
					if (rem.settled) continue;
					await releaseHold(rem);
					results[rem.index] = { ref: rem.cmd.ref, ok: false, message: launchAborted.message };
				}
				patchGroup = [];
			}

			for (let p = 0; p < patchGroup.length; p++) {
				let h = patchGroup[p]!;
				if (h.settled) continue;

				let patchCheckStartedAt = moment();
				let patchDefaultBranch: string;
				let patchProtection: Awaited<ReturnType<typeof isBranchProtected>>;
				try {
					patchDefaultBranch = await readDefaultBranch();
					patchProtection = await isBranchProtected(
						deps.api,
						fullName,
						h.branch,
						patchDefaultBranch,
						readToken,
					);
				} catch (error) {
					if (!dispatchedAnyWrite && error instanceof BranchRulesUnavailableError) throw error;
					await releaseHold(h);
					results[h.index] = {
						ref: h.cmd.ref,
						ok: false,
						message: "refused: couldn't read branch rules from GitHub; try again",
					};
					continue;
				}
				if (patchProtection.protected) {
					await releaseHold(h);
					results[h.index] = { ref: h.cmd.ref, ok: false, message: "refused: protected" };
					continue;
				}

				await enqueueRenew(() => renewOne(h));
				let livePatch = await checkLiveWritable();
				if (!livePatch.ok) {
					if (!dispatchedAnyWrite) return says(livePatch.status, livePatch.message);
					for (let rest = p; rest < patchGroup.length; rest++) {
						let rem = patchGroup[rest]!;
						await releaseHold(rem);
						results[rem.index] = {
							ref: rem.cmd.ref,
							ok: false,
							message: livePatch.message,
						};
					}
					break;
				}
				if (patchCheckStartedAt.left(maxCheckWindowMs) < 0) {
					await releaseHold(h);
					results[h.index] = {
						ref: h.cmd.ref,
						ok: false,
						message: "refused: push checks timed out; try again",
					};
					continue;
				}
				if (h.holdLost || h.holdAcquiredAt.left(holdTtlMs) < minHoldRemainingMs) {
					h.holdLost = true;
					await releaseHold(h);
					results[h.index] = {
						ref: h.cmd.ref,
						ok: false,
						message: "refused: branch hold expired; try again",
					};
					continue;
				}

				dispatchedAnyWrite = true;
				try {
					let outcome = await deps.api.patchRefForceFalse(
						fullName,
						h.branch,
						h.cmd.new,
						writeTok.token,
					);
					await releaseHold(h);
					if (outcome.ok) {
						results[h.index] = { ref: h.cmd.ref, ok: true };
					} else {
						results[h.index] = {
							ref: h.cmd.ref,
							ok: false,
							message: outcome.nonFastForward ? "non-fast-forward" : outcome.message,
						};
					}
				} catch {
					// M1: lost answer on PATCH -> unknown().
					h.settled = true;
					await deps.refs.unknown({
						operationToken: h.operationToken,
						repositoryId: context.repository.id,
						ref: h.cmd.ref,
						holder,
					}).catch(() => {});
					results[h.index] = {
						ref: h.cmd.ref,
						ok: false,
						message: "push outcome unknown: GitHub didn't confirm the fast-forward",
					};
				}
			}

			let okCount = results.filter(r => r.ok).length;
			log(
				`chopin: git push for ${who(context)}: ${okCount}/${parsed.commands.length} refs updated`,
			);
			let body = encodeReportStatus({
				unpack: "ok",
				results,
				remotes,
				capabilities: parsed.capabilities,
			});
			return new Response(body, {
				status: 200,
				headers: {
					"content-type": "application/x-git-receive-pack-result",
					"cache-control": "no-store",
				},
			});
		} catch (error) {
			if (error instanceof BranchRulesUnavailableError) {
				return says(503, error.message, { "retry-after": "5" });
			}
			throw error;
		} finally {
			if (renewTimer !== undefined) clearInterval(renewTimer);
			await activeRenew.catch(() => {});
			for (let reservation of reservations) reservation.release();
			await cancelPack();
			// Step 4: Clean up staging refs on GitHub; only unstage from storage once GitHub confirms removal.
			for (let h of held) {
				if (!h.staging) continue;
				try {
					await deps.api.deleteStagingRef(fullName, h.staging.ref, writeTok.token);
					await deps.refs.deleteStaging({
						stagingToken: h.staging.stagingToken,
						repositoryId: context.repository.id,
						ref: h.staging.ref,
					}).catch(() => {});
				} catch {
					// Leave row in git_staging_refs for the server's staging sweep.
				}
			}
			for (let h of held) {
				if (!h.settled) await releaseHold(h);
			}
		}
	}

	return { advert, receivePack };
}
