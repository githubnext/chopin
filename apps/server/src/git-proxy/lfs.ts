/**
 * Git LFS batch API pass-through for the git proxy (`POST /git/<owner>/<repo>/info/lfs/objects/batch`).
 * Accepts only `"operation": "download"` with a bounded, validated JSON body, uses a read-only
 * installation token, and refuses `"upload"` and every other operation with HTTP 403.
 */

import type { AccessContext, GitAccessCheck } from "./access";
import type { ProxyInstallationTokens } from "./installation-tokens";
import { readCapped } from "./internal";
import { namesRepository, parseGitPath } from "./paths";
import {
	type AdmittedHandler,
	presentedToken,
	UPSTREAM_HEADERS_MS,
	UPSTREAM_TOTAL_MS,
	upstreamBounds,
} from "./server";
import { type GitHubUpstream, isRateLimited, retryAfterOf } from "./upstream";

const LFS_MEDIA = "application/vnd.git-lfs+json";
const MAX_LFS_REQUEST_BYTES = 2 * 1024 * 1024;
const MAX_LFS_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_LFS_OBJECTS = 10_000;
const SHA256 = /^[0-9a-f]{64}$/;
const TRANSFER = /^[a-z0-9._-]{1,64}$/;

export type LfsBatchDeps = {
	access: GitAccessCheck;
	tokens: Pick<ProxyInstallationTokens, "get" | "forget">;
	upstream: GitHubUpstream;
	maxBodyBytes?: number;
	upstreamHeadersMs?: number;
	upstreamTotalMs?: number;
	now?: () => number;
	log?: (line: string) => void;
};

function lfsJson(status: number, body: unknown, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"content-type": LFS_MEDIA,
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

function hasControlChars(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		let c = text.charCodeAt(i);
		if (c < 0x20 || c === 0x7f) return true;
	}
	return false;
}

async function readBoundedText(
	request: Request,
	maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; status: 413 }> {
	let lengthHeader = request.headers.get("content-length");
	if (lengthHeader !== null && /^[0-9]+$/.test(lengthHeader.trim())) {
		if (Number(lengthHeader.trim()) > maxBytes) return { ok: false, status: 413 };
	}
	if (!request.body) return { ok: true, text: "" };
	let reader = request.body.getReader();
	let chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			let step = await reader.read();
			if (step.done) break;
			if (!step.value?.length) continue;
			total += step.value.length;
			if (total > maxBytes) {
				await reader.cancel().catch(() => {});
				return { ok: false, status: 413 };
			}
			chunks.push(step.value);
		}
	} finally {
		reader.releaseLock();
	}
	let out = new Uint8Array(total);
	let at = 0;
	for (let chunk of chunks) {
		out.set(chunk, at);
		at += chunk.length;
	}
	return { ok: true, text: new TextDecoder().decode(out) };
}

type SanitizedLfsBatch = {
	operation: "download";
	objects: Array<{ oid: string; size: number }>;
	transfers?: string[];
	ref?: { name: string };
	hash_algo?: "sha256";
};

function parseAndSanitizeBatch(
	parsed: unknown,
): { ok: true; payload: SanitizedLfsBatch } | { ok: false; status: 400 | 403; message: string } {
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { ok: false, status: 400, message: "LFS batch request must be a JSON object." };
	}
	let record = parsed as Record<string, unknown>;
	if (typeof record.operation !== "string" || record.operation.length === 0) {
		return { ok: false, status: 400, message: "LFS batch request must name an operation." };
	}
	if (record.operation !== "download") {
		return {
			ok: false,
			status: 403,
			message: "Chopin's git proxy serves Git LFS downloads only; LFS uploads aren't allowed.",
		};
	}
	if (
		!Array.isArray(record.objects) || record.objects.length === 0
		|| record.objects.length > MAX_LFS_OBJECTS
	) {
		return {
			ok: false,
			status: 400,
			message: `LFS batch request must list between 1 and ${MAX_LFS_OBJECTS} objects.`,
		};
	}
	let objects: Array<{ oid: string; size: number }> = [];
	for (let entry of record.objects) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			return { ok: false, status: 400, message: "Each LFS object must be an object." };
		}
		let { oid, size } = entry as Record<string, unknown>;
		if (
			typeof oid !== "string" || !SHA256.test(oid)
			|| typeof size !== "number" || !Number.isSafeInteger(size) || size < 0
		) {
			return {
				ok: false,
				status: 400,
				message: "Each LFS object must carry a 64-hex sha256 oid and non-negative integer size.",
			};
		}
		objects.push({ oid, size });
	}
	let payload: SanitizedLfsBatch = { operation: "download", objects };
	if (record.transfers !== undefined) {
		if (!Array.isArray(record.transfers) || record.transfers.length > 16) {
			return { ok: false, status: 400, message: "Invalid LFS transfers list." };
		}
		let transfers: string[] = [];
		for (let item of record.transfers) {
			if (typeof item !== "string" || !TRANSFER.test(item)) {
				return { ok: false, status: 400, message: "Invalid LFS transfer name." };
			}
			transfers.push(item);
		}
		if (transfers.length > 0) payload.transfers = transfers;
	}
	if (record.ref !== undefined) {
		if (!record.ref || typeof record.ref !== "object" || Array.isArray(record.ref)) {
			return { ok: false, status: 400, message: "Invalid LFS ref." };
		}
		let name = (record.ref as Record<string, unknown>).name;
		if (
			typeof name !== "string" || name.length === 0 || name.length > 266 || hasControlChars(name)
		) {
			return { ok: false, status: 400, message: "Invalid LFS ref name." };
		}
		payload.ref = { name };
	}
	if (record.hash_algo !== undefined) {
		if (record.hash_algo !== "sha256") {
			return { ok: false, status: 400, message: "Only sha256 LFS objects are supported." };
		}
		payload.hash_algo = "sha256";
	}
	return { ok: true, payload };
}

/**
 * Returns true if a GitHub LFS batch answer echoes back the proxy's installation token (plaintext,
 * URL-encoded, base64/base64url/hex-encoded, Basic-encoded, or inside any `actions.*.header`).
 */
function leaksInstallationToken(parsedAnswer: unknown, installationToken: string): boolean {
	if (!installationToken) return false;
	let serialized = JSON.stringify(parsedAnswer);
	// Decode valid percent-encoded bytes independently (replacing invalid UTF-8 bytes with U+FFFD
	// rather than discarding the whole contiguous `%XX` run) so an adjacent invalid byte like `%FF`
	// or an unrelated bare `%` cannot disable decoding of an encoded token.
	let decodedUri = serialized.replace(/(?:%[0-9a-fA-F]{2})+/g, match => {
		let bytes = new Uint8Array(match.length / 3);
		for (let i = 0; i < bytes.length; i++) {
			bytes[i] = Number.parseInt(match.slice(i * 3 + 1, i * 3 + 3), 16);
		}
		return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
	});
	let needles = new Set<string>([
		installationToken,
		encodeURIComponent(installationToken),
		Buffer.from(installationToken).toString("base64"),
		Buffer.from(installationToken).toString("base64").replace(/=+$/, ""),
		Buffer.from(installationToken).toString("base64url"),
		Buffer.from(`:${installationToken}`).toString("base64").replace(/=+$/, ""),
		Buffer.from(`x-access-token:${installationToken}`).toString("base64"),
		Buffer.from(`x-access-token:${installationToken}`).toString("base64").replace(/=+$/, ""),
		Buffer.from(`x-access-token:${installationToken}`).toString("base64url"),
		Buffer.from(installationToken).toString("hex"),
	]);
	for (let needle of needles) {
		if (needle.length > 0 && (serialized.includes(needle) || decodedUri.includes(needle))) {
			return true;
		}
	}
	if (!parsedAnswer || typeof parsedAnswer !== "object" || Array.isArray(parsedAnswer)) {
		return false;
	}
	let objects = (parsedAnswer as { objects?: unknown }).objects;
	if (!Array.isArray(objects)) return false;
	for (let obj of objects) {
		if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
		let actions = (obj as { actions?: unknown }).actions;
		if (!actions || typeof actions !== "object" || Array.isArray(actions)) continue;
		for (let action of Object.values(actions as Record<string, unknown>)) {
			if (!action || typeof action !== "object" || Array.isArray(action)) continue;
			let header = (action as { header?: unknown }).header;
			if (!header || typeof header !== "object" || Array.isArray(header)) continue;
			for (let [name, value] of Object.entries(header as Record<string, unknown>)) {
				if (typeof value !== "string") continue;
				if (value.includes(installationToken)) return true;
				if (name.toLowerCase() === "authorization") {
					let trimmed = value.trim();
					if (trimmed.toLowerCase().startsWith("basic ")) {
						let payload = trimmed.slice(6).trim();
						try {
							let decoded = Buffer.from(payload, "base64").toString("utf8");
							if (decoded.includes(installationToken)) return true;
						} catch {
							// ignore non-base64
						}
					}
				}
			}
		}
	}
	return false;
}

/** Creates the Git LFS batch download handler wired into `createGitProxy({ lfs: { batch } })`. */
export function createLfsBatchHandler(deps: LfsBatchDeps): AdmittedHandler {
	let maxBodyBytes = deps.maxBodyBytes ?? MAX_LFS_REQUEST_BYTES;
	let headersMs = deps.upstreamHeadersMs ?? UPSTREAM_HEADERS_MS;
	let totalMs = deps.upstreamTotalMs ?? UPSTREAM_TOTAL_MS;
	let now = deps.now ?? Date.now;
	let log = deps.log ?? console.info;

	return async (request: Request, context: AccessContext): Promise<Response> => {
		let type = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
		if (type !== LFS_MEDIA && type !== "application/json") {
			return lfsJson(415, {
				message: `Git LFS batch requests must be sent as ${LFS_MEDIA}.`,
			});
		}
		let token = presentedToken(request);
		if (!token) {
			return lfsJson(401, { message: "Chopin's git proxy needs this launch's git token." });
		}
		let path = parseGitPath(new URL(request.url).pathname);
		if (!path) {
			return lfsJson(404, {
				message: "unknown repository path: Chopin serves /git/<owner>/<repo> alone.",
			});
		}
		let read = await readBoundedText(request, maxBodyBytes);
		if (!read.ok) {
			return lfsJson(413, {
				message: "This Git LFS batch request is larger than the proxy allows.",
			});
		}
		let rawJson: unknown;
		try {
			rawJson = JSON.parse(read.text);
		} catch {
			return lfsJson(400, { message: "Git LFS batch body isn't valid JSON." });
		}
		let checked = parseAndSanitizeBatch(rawJson);
		if (!checked.ok) {
			return lfsJson(checked.status, { message: checked.message });
		}

		let installation = await deps.tokens.get({
			gitToken: token,
			repositoryId: context.repository.id,
			userId: context.userId,
			permissions: "read",
		});
		let stored = `${context.repository.owner}/${context.repository.name}`;
		let fullName = await deps.upstream.fullName(context.repository.id, installation.token);
		if (!fullName) {
			return lfsJson(404, { message: `GitHub doesn't show ${stored} to Chopin's GitHub App.` });
		}
		if (!namesRepository(path, stored) && !namesRepository(path, fullName)) {
			return lfsJson(404, {
				message: `unknown repository path: this launch's repository is ${fullName}.`,
			});
		}

		// Re-check live launch access right before calling GitHub.
		let current = await deps.access.check(token);
		if (!current.ok || current.context.repository.id !== context.repository.id) {
			let refusal = current.ok
				? { status: 403, message: "This launch's repository changed." }
				: current.refusal;
			return lfsJson(refusal.status, { message: refusal.message });
		}

		let encoded = new TextEncoder().encode(JSON.stringify(checked.payload));
		let bounds = upstreamBounds(request.signal, headersMs, totalMs);
		let response: Response;
		try {
			response = await deps.upstream.git(
				fullName,
				"info/lfs/objects/batch",
				installation.token,
				{
					method: "POST",
					headers: {
						accept: LFS_MEDIA,
						"content-type": LFS_MEDIA,
					},
					body: new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(encoded);
							controller.close();
						},
					}),
					signal: bounds.signal,
				},
			);
		} catch (error) {
			bounds.done();
			if (bounds.why) throw bounds.why;
			throw error;
		}
		bounds.answered();
		try {
			if (response.status >= 300 && response.status < 400) {
				void response.body?.cancel();
				return lfsJson(502, {
					message: `GitHub answered a Git LFS request for ${fullName} with a redirect.`,
				});
			}
			if (isRateLimited(response) || response.status >= 500) {
				let retryAfter = retryAfterOf(response, now()) ?? "60";
				void response.body?.cancel();
				return lfsJson(
					503,
					{
						message:
							`GitHub is limiting or not answering Git LFS requests for ${fullName}. Try again in ${retryAfter} seconds.`,
					},
					{ "retry-after": retryAfter },
				);
			}
			if (response.status === 401) {
				deps.tokens.forget(context.repository.id);
				void response.body?.cancel();
				return lfsJson(
					503,
					{ message: `GitHub refused Chopin's token for ${fullName}. Try again.` },
					{ "retry-after": "1" },
				);
			}
			if (!response.ok) {
				void response.body?.cancel();
				let status = response.status === 404 ? 404 : response.status === 422 ? 422 : 403;
				return lfsJson(status, {
					message: `GitHub refused Git LFS batch download for ${fullName} (${response.status}).`,
				});
			}
			let bytes = await readCapped(response, MAX_LFS_RESPONSE_BYTES, bounds.signal);
			let parsedAnswer: unknown;
			try {
				parsedAnswer = JSON.parse(new TextDecoder().decode(bytes));
			} catch {
				return lfsJson(502, {
					message: `GitHub answered Git LFS for ${fullName} with invalid JSON.`,
				});
			}
			if (leaksInstallationToken(parsedAnswer, installation.token)) {
				return lfsJson(502, {
					message: `GitHub answered Git LFS for ${fullName} with an unexpected credential.`,
				});
			}
			// Re-check the same live launch and repository immediately before releasing GitHub's
			// download grants (pre-signed URLs and headers usable after this request ends).
			let finalCheck = await deps.access.check(token);
			if (!finalCheck.ok || finalCheck.context.repository.id !== context.repository.id) {
				let refusal = finalCheck.ok
					? { status: 403, message: "This launch's repository changed." }
					: finalCheck.refusal;
				return lfsJson(refusal.status, { message: refusal.message });
			}
			log(
				`chopin: git lfs download for ${who(context)}: ${checked.payload.objects.length} objects`,
			);
			return lfsJson(200, parsedAnswer);
		} finally {
			bounds.done();
		}
	};
}
