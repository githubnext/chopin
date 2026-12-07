/**
 * The git proxy's client for Chopin's server's branch-ownership, hold, and staging-ref routes.
 * Imports nothing of the server's storage or auth code so the proxy stays isolated in its process.
 */

import type { InternalClient } from "./internal";

export type PushRefOperation = "create" | "update" | "delete" | "fast-forward";

export type BranchOwner = {
	documentId: string;
	sha: string;
	epoch: number;
};

export type PushRefHold = {
	token: string;
	repositoryId: string;
	ref: string;
	holder: string;
	documentId: string;
	operation: PushRefOperation;
	epoch?: number;
	holdMs: number;
};

export type TakeHoldResult = { taken: true; operationToken: string } | { taken: false };
export type RenewHoldResult = { renewed: true; operationToken: string } | { renewed: false };

export type StagingSweepReport = {
	swept: number;
	skipped: number;
	failed: number;
};

export interface GitProxyRefs {
	owner(
		input: { token: string; repositoryId: string; ref: string },
	): Promise<BranchOwner | undefined>;
	inPullRequestBranches(
		input: { token: string; repositoryId: string; ref: string; documentId: string },
	): Promise<boolean>;
	take(hold: PushRefHold): Promise<TakeHoldResult>;
	renew(hold: PushRefHold & { operationToken: string }): Promise<RenewHoldResult>;
	release(
		input: { operationToken: string; repositoryId: string; ref: string; holder: string },
	): Promise<void>;
	created(
		input: {
			operationToken: string;
			repositoryId: string;
			ref: string;
			holder: string;
			sha: string;
		},
	): Promise<BranchOwner | undefined>;
	updated(
		input: {
			operationToken: string;
			repositoryId: string;
			ref: string;
			holder: string;
			old: string;
			sha: string;
		},
	): Promise<boolean>;
	deleted(
		input: {
			operationToken: string;
			repositoryId: string;
			ref: string;
			holder: string;
			old: string;
		},
	): Promise<void>;
	unknown(
		input: { operationToken: string; repositoryId: string; ref: string; holder: string },
	): Promise<void>;
	recordStaging(
		input: { token: string; operationToken: string; repositoryId: string; index: number },
	): Promise<{ ref: string; stagingToken: string }>;
	deleteStaging(
		input: { stagingToken: string; repositoryId: string; ref: string },
	): Promise<void>;
	sweepStaging(input: { olderThanMs: number; limit?: number }): Promise<StagingSweepReport>;
}

const SHA = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

function parseOwner(value: unknown): BranchOwner | undefined {
	if (value === null || value === undefined) return undefined;
	if (typeof value !== "object") throw new Error("malformed branch owner answer");
	let { documentId, sha, epoch } = value as Record<string, unknown>;
	if (
		typeof documentId !== "string" || documentId.length === 0 || typeof sha !== "string"
		|| !SHA.test(sha) || typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 1
	) {
		throw new Error("malformed branch owner answer");
	}
	return { documentId, sha, epoch };
}

function expectOk(path: string, status: number, body: unknown): Record<string, unknown> {
	if (status !== 200 || typeof body !== "object" || body === null) {
		throw new Error(`Chopin's server answered ${path} with ${status}`);
	}
	return body as Record<string, unknown>;
}

function expectBoolean(path: string, field: string, body: Record<string, unknown>): boolean {
	if (typeof body[field] !== "boolean") {
		throw new Error(`Chopin's server answered ${path} without boolean ${field}`);
	}
	return body[field];
}

function expectTokenField(path: string, field: string, body: Record<string, unknown>): string {
	let value = body[field];
	if (typeof value !== "string" || value.length === 0) {
		throw new Error(`Chopin's server answered ${path} without ${field}`);
	}
	return value;
}

function expectCount(path: string, field: string, body: Record<string, unknown>): number {
	let value = body[field];
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
		throw new Error(`Chopin's server answered ${path} without count ${field}`);
	}
	return value;
}

/** Calls Chopin's server over `POST /api/internal/git/refs/*` and `/staging/*`. */
export class RemoteDocumentRefs implements GitProxyRefs {
	#client: InternalClient;

	constructor(client: InternalClient) {
		this.#client = client;
	}

	async #post(path: string, payload: unknown): Promise<Record<string, unknown>> {
		let { status, body } = await this.#client.post(path, payload);
		return expectOk(path, status, body);
	}

	async owner(
		input: { token: string; repositoryId: string; ref: string },
	): Promise<BranchOwner | undefined> {
		let body = await this.#post("/api/internal/git/refs/owner", input);
		return parseOwner(body.owner);
	}

	async inPullRequestBranches(
		input: { token: string; repositoryId: string; ref: string; documentId: string },
	): Promise<boolean> {
		let path = "/api/internal/git/refs/in-pr-branches";
		let body = await this.#post(path, input);
		return expectBoolean(path, "inPullRequestBranches", body);
	}

	async take(hold: PushRefHold): Promise<TakeHoldResult> {
		let path = "/api/internal/git/refs/take";
		let body = await this.#post(path, hold);
		let taken = expectBoolean(path, "taken", body);
		if (!taken) return { taken: false };
		return { taken: true, operationToken: expectTokenField(path, "operationToken", body) };
	}

	async renew(hold: PushRefHold & { operationToken: string }): Promise<RenewHoldResult> {
		let path = "/api/internal/git/refs/renew";
		let body = await this.#post(path, hold);
		let renewed = expectBoolean(path, "renewed", body);
		if (!renewed) return { renewed: false };
		return { renewed: true, operationToken: expectTokenField(path, "operationToken", body) };
	}

	async release(
		input: { operationToken: string; repositoryId: string; ref: string; holder: string },
	): Promise<void> {
		await this.#post("/api/internal/git/refs/release", input);
	}

	async created(
		input: {
			operationToken: string;
			repositoryId: string;
			ref: string;
			holder: string;
			sha: string;
		},
	): Promise<BranchOwner | undefined> {
		let body = await this.#post("/api/internal/git/refs/created", input);
		return parseOwner(body.owner);
	}

	async updated(
		input: {
			operationToken: string;
			repositoryId: string;
			ref: string;
			holder: string;
			old: string;
			sha: string;
		},
	): Promise<boolean> {
		let path = "/api/internal/git/refs/updated";
		let body = await this.#post(path, input);
		return expectBoolean(path, "updated", body);
	}

	async deleted(
		input: {
			operationToken: string;
			repositoryId: string;
			ref: string;
			holder: string;
			old: string;
		},
	): Promise<void> {
		await this.#post("/api/internal/git/refs/deleted", input);
	}

	async unknown(
		input: { operationToken: string; repositoryId: string; ref: string; holder: string },
	): Promise<void> {
		await this.#post("/api/internal/git/refs/unknown", input);
	}

	async recordStaging(
		input: { token: string; operationToken: string; repositoryId: string; index: number },
	): Promise<{ ref: string; stagingToken: string }> {
		let path = "/api/internal/git/staging/record";
		let body = await this.#post(path, input);
		let ref = expectTokenField(path, "ref", body);
		if (!ref.startsWith("refs/chopin/staging/")) {
			throw new Error(`Chopin's server answered ${path} with non-staging ref`);
		}
		return { ref, stagingToken: expectTokenField(path, "stagingToken", body) };
	}

	async deleteStaging(
		input: { stagingToken: string; repositoryId: string; ref: string },
	): Promise<void> {
		await this.#post("/api/internal/git/staging/delete", input);
	}

	async sweepStaging(input: { olderThanMs: number; limit?: number }): Promise<StagingSweepReport> {
		let path = "/api/internal/git/staging/sweep";
		let body = await this.#post(path, input);
		return {
			swept: expectCount(path, "swept", body),
			skipped: expectCount(path, "skipped", body),
			failed: expectCount(path, "failed", body),
		};
	}
}
