import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJson, type CanonicalValue } from "../experiments/pool-signed";
import { checkpointFingerprint } from "../experiments/snapshot-checkpoint";

const HEAD_BYTES = 4 * 1024;
const MANIFEST_BYTES = 1024 * 1024;
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const generation = z.number().int().positive();
export const snapshotId = z.string().regex(/^snap-[0-9a-f]{32}$/);
const headSchema = z.object({
	version: z.literal(1),
	generation,
	snapshotId,
	manifestKey: z.string(),
	manifestSha256: digest,
});
const baseId = z.string().min(1).max(128);
const manifestSchema = z.object({
	version: z.literal(3),
	chain: z.string(),
	snapshotId,
	generation,
	baseId,
	// Only on a generation a save recorded through the helper's checkpoint: none on one a restore,
	// an alias or a fork published.
	attestation: z.unknown().optional(),
	rolledBackFromGeneration: generation.optional(),
	forkedFrom: z.unknown().optional(),
	history: z.array(z.object({ generation, baseId })).optional(),
});
const imageContent = z.object({
	os: z.string(),
	arch: z.string(),
	imageFormat: z.string(),
	imageBytes: z.number().int().nonnegative(),
	base: z.record(z.string(), z.unknown()),
	diff: z.record(z.string(), z.unknown()),
	engine: z.string(),
	blobs: z.array(z.string()),
});

type Unavailable = { kind: "unreachable" };
type Skipped = { kind: "skipped" };
export type StoreCheckpointHead =
	| { kind: "candidate"; attestation: unknown; snapshotId: string; manifestSha256: string }
	| Skipped
	| Unavailable;
/** A reported generation's manifest as Chopin accepts it: the SHA-256 of its exact bytes. */
export type AcceptedManifest =
	| { kind: "candidate"; manifestSha256: string }
	| Skipped
	| Unavailable;
type ExpectedBase = {
	baseId: string;
	baseContent?: { id: string; rawSha256: string; compactSha256: string };
};
export type AliasSource = ExpectedBase & {
	generation: number;
	snapshotId?: string;
	/** The SHA-256 of the manifest's bytes as Chopin accepted them; a manifest that differs is refused. */
	manifestSha256?: string;
	attestationFingerprint: string;
	/** The generation this one restored, where a restore or an alias published it. */
	aliasedFrom?: number;
};
export type AliasPreparation =
	| { kind: "ready"; contentHash: string }
	| { kind: "current" }
	| Skipped
	| Unavailable;
export type AliasCandidate =
	| { kind: "candidate"; snapshotId: string; manifestSha256: string }
	| { kind: "prior" }
	| Skipped
	| Unavailable;

/** The restored saved point a waking machine published as the chain's next generation. */
export type RollbackCandidate =
	| { kind: "candidate"; generation: number; snapshotId: string; manifestSha256: string }
	| Skipped
	| Unavailable;

export type SnapshotObjectReader = (key: string, cap: number) => Promise<Response>;

// Missing or oversized objects cannot supply a checkpoint. Only a failed read defers settlement.
async function bounded(
	get: SnapshotObjectReader,
	key: string,
	cap: number,
): Promise<Uint8Array | "missing" | "invalid"> {
	let response = await get(key, cap);
	if (!response.ok) {
		await response.body?.cancel();
		let code = response.headers.get("x-ms-error-code");
		if (response.status === 404 && (code === null || code === "BlobNotFound")) return "missing";
		throw new Error("Snapshot object unavailable");
	}
	if (!response.body) return "invalid";
	if (response.status === 206) {
		let match = /^bytes 0-(\d+)\/(\d+)$/.exec(response.headers.get("content-range") ?? "");
		if (!match || Number(match[1]) + 1 !== Number(match[2]) || Number(match[2]) > cap) {
			await response.body.cancel();
			return "invalid";
		}
	}
	let chunks: Uint8Array[] = [];
	let size = 0;
	let reader = response.body.getReader();
	try {
		for (;;) {
			let { value, done } = await reader.read();
			if (done || value === undefined) return Buffer.concat(chunks, size);
			size += value.byteLength;
			if (size > cap) {
				await reader.cancel();
				return "invalid";
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
}

function json(bytes: Uint8Array): unknown {
	try {
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} catch {
		return undefined;
	}
}

async function readHead(chain: string, get: SnapshotObjectReader) {
	let bytes = await bounded(get, `heads/${chain}.json`, HEAD_BYTES).catch(() =>
		"unreachable" as const
	);
	if (typeof bytes === "string") return bytes;
	let parsed = headSchema.safeParse(json(bytes));
	if (!parsed.success || parsed.data.manifestKey !== `manifests/${parsed.data.snapshotId}.json`) {
		return "invalid";
	}
	return parsed.data;
}

async function readManifest(id: string, get: SnapshotObjectReader, sha?: string) {
	if (!snapshotId.safeParse(id).success) return "invalid";
	let bytes = await bounded(get, `manifests/${id}.json`, MANIFEST_BYTES).catch(() =>
		"unreachable" as const
	);
	if (typeof bytes === "string") return bytes;
	let manifestSha256 = createHash("sha256").update(bytes).digest("hex");
	if (sha !== undefined && manifestSha256 !== sha) return "invalid";
	let raw = json(bytes);
	let parsed = manifestSchema.safeParse(raw);
	return parsed.success ? { data: parsed.data, raw, manifestSha256 } : "invalid";
}

const imageBase = z.object({
	base: z.object({ baseId, rawSha256: digest, compactSha256: digest }),
});
function matches(
	manifest: { data: z.infer<typeof manifestSchema>; raw: unknown },
	chain: string,
	id: string,
	n: number,
	expected: ExpectedBase,
) {
	let { data, raw } = manifest;
	let stored = expected.baseContent;
	if (
		data.chain !== chain || data.snapshotId !== id || data.generation !== n
		|| data.baseId !== (stored?.id ?? expected.baseId)
	) return false;
	if (!stored) return true;
	let parsed = imageBase.safeParse(raw);
	return parsed.success && parsed.data.base.baseId === stored.id
		&& parsed.data.base.rawSha256 === stored.rawSha256
		&& parsed.data.base.compactSha256 === stored.compactSha256;
}

function contentHash(raw: unknown): string | undefined {
	let content = imageContent.safeParse(raw);
	if (!content.success) return undefined;
	try {
		return createHash("sha256").update(canonicalJson(content.data as CanonicalValue)).digest("hex");
	} catch (error) {
		if (error instanceof TypeError || error instanceof RangeError) return undefined;
		throw error;
	}
}

/**
 * Whether `manifest` is `source`'s own, as Chopin accepted it: a save's carries the attestation its
 * record names; a generation a restore or an alias published carries none, and names the generation
 * it restored. Its content is the one Chopin checked against that saved point's signed record.
 */
function isSource(
	manifest: { data: z.infer<typeof manifestSchema>; raw: unknown },
	chain: string,
	id: string,
	source: AliasSource,
) {
	return matches(manifest, chain, id, source.generation, source)
		&& (source.aliasedFrom === undefined
			? checkpointFingerprint(manifest.data.attestation) === source.attestationFingerprint
			: manifest.data.attestation === undefined
				&& manifest.data.rolledBackFromGeneration === source.aliasedFrom);
}

export async function readCheckpointHead(
	chain: string,
	expected: ExpectedBase & { generation: number },
	get: SnapshotObjectReader,
): Promise<StoreCheckpointHead> {
	let head = await readHead(chain, get);
	if (head === "unreachable") return { kind: "unreachable" };
	if (typeof head === "string" || head.generation !== expected.generation) {
		return { kind: "skipped" };
	}
	let manifest = await readManifest(head.snapshotId, get, head.manifestSha256);
	if (manifest === "unreachable") return { kind: "unreachable" };
	if (typeof manifest === "string") return { kind: "skipped" };
	let { data } = manifest;
	let parent = data.history?.at(-1);
	if (
		!matches(manifest, chain, head.snapshotId, expected.generation, expected)
		|| data.attestation === undefined || data.forkedFrom !== undefined
		|| data.rolledBackFromGeneration !== undefined
		|| (parent !== undefined
			&& (parent.generation !== expected.generation - 1
				|| parent.baseId !== (expected.baseContent?.id ?? expected.baseId)))
	) return { kind: "skipped" };
	return {
		kind: "candidate",
		attestation: data.attestation,
		snapshotId: head.snapshotId,
		manifestSha256: manifest.manifestSha256,
	};
}

/**
 * The manifest of the generation a lease holder reports saved, read by its ID (not through the
 * head, which may already have moved on) and accepted only where it is that generation of this
 * chain, on the expected base, carrying exactly the reported attestation: its bytes' SHA-256, which
 * every later read of it must match.
 */
export async function readAcceptedManifest(
	chain: string,
	expected: ExpectedBase & {
		generation: number;
		snapshotId: string;
		attestationFingerprint: string;
	},
	get: SnapshotObjectReader,
): Promise<AcceptedManifest> {
	let manifest = await readManifest(expected.snapshotId, get);
	if (manifest === "unreachable") return { kind: "unreachable" };
	if (
		typeof manifest === "string"
		|| !matches(manifest, chain, expected.snapshotId, expected.generation, expected)
		|| manifest.data.rolledBackFromGeneration !== undefined
		|| manifest.data.forkedFrom !== undefined
		|| checkpointFingerprint(manifest.data.attestation) !== expected.attestationFingerprint
	) return { kind: "skipped" };
	return { kind: "candidate", manifestSha256: manifest.manifestSha256 };
}

export async function readAliasPreparation(
	chain: string,
	source: AliasSource,
	get: SnapshotObjectReader,
): Promise<AliasPreparation> {
	let head = await readHead(chain, get);
	if (head === "unreachable") return { kind: "unreachable" };
	if (head === "missing" || (typeof head !== "string" && head.generation === source.generation)) {
		return { kind: "current" };
	}
	if (typeof head === "string" || head.generation !== source.generation + 1 || !source.snapshotId) {
		return { kind: "skipped" };
	}
	if (!source.manifestSha256) return { kind: "skipped" };
	let sourceManifest = await readManifest(source.snapshotId, get, source.manifestSha256);
	if (sourceManifest === "unreachable") return { kind: "unreachable" };
	if (
		typeof sourceManifest === "string"
		|| !isSource(sourceManifest, chain, source.snapshotId, source)
	) return { kind: "skipped" };
	let content = contentHash(sourceManifest.raw);
	return content ? { kind: "ready", contentHash: content } : { kind: "skipped" };
}

export async function readAliasCandidate(
	chain: string,
	expected: AliasSource & { generation: number; contentHash: string },
	get: SnapshotObjectReader,
): Promise<AliasCandidate> {
	let head = await readHead(chain, get);
	if (head === "unreachable") return { kind: "unreachable" };
	if (typeof head === "string") return { kind: "skipped" };
	if (head.generation === expected.generation + 1) return { kind: "prior" };
	if (head.generation !== expected.generation + 2) return { kind: "skipped" };
	let manifest = await readManifest(head.snapshotId, get, head.manifestSha256);
	if (manifest === "unreachable") return { kind: "unreachable" };
	if (
		typeof manifest === "string"
		|| !matches(manifest, chain, head.snapshotId, expected.generation + 2, expected)
		|| manifest.data.rolledBackFromGeneration !== expected.generation
		|| manifest.data.forkedFrom !== undefined
		// The engine writes a restored generation with no attestation of its own: no checkpoint
		// produced it. What binds it to the saved point is its content, equal to the source's.
		|| manifest.data.attestation !== undefined
		|| contentHash(manifest.raw) !== expected.contentHash
	) return { kind: "skipped" };
	return {
		kind: "candidate",
		snapshotId: head.snapshotId,
		manifestSha256: manifest.manifestSha256,
	};
}

/**
 * The saved point `source` restored as generation `generation`, one or two after `head` (two where
 * the store held one save Chopin never accepted): accepted only where the store's head is that
 * generation of this chain, on the expected base, says it was restored from `source`, carries no
 * attestation (the engine writes a restored generation with none, as no checkpoint produced it), and
 * holds exactly `source`'s content, read from `source`'s own manifest as Chopin accepted it and checked
 * against its signed record.
 */
export async function readRollbackCandidate(
	chain: string,
	expected: { source: AliasSource; head: number; generation: number },
	get: SnapshotObjectReader,
): Promise<RollbackCandidate> {
	let { source, head: recorded, generation } = expected;
	if (
		(generation !== recorded + 1 && generation !== recorded + 2) || !source.snapshotId
		|| !source.manifestSha256
	) return { kind: "skipped" };
	let sourceManifest = await readManifest(source.snapshotId, get, source.manifestSha256);
	if (sourceManifest === "unreachable") return { kind: "unreachable" };
	if (
		typeof sourceManifest === "string"
		|| !isSource(sourceManifest, chain, source.snapshotId, source)
	) return { kind: "skipped" };
	let content = contentHash(sourceManifest.raw);
	if (!content) return { kind: "skipped" };
	let head = await readHead(chain, get);
	if (head === "unreachable") return { kind: "unreachable" };
	if (typeof head === "string" || head.generation !== generation) return { kind: "skipped" };
	let manifest = await readManifest(head.snapshotId, get, head.manifestSha256);
	if (manifest === "unreachable") return { kind: "unreachable" };
	if (
		typeof manifest === "string"
		|| !matches(manifest, chain, head.snapshotId, generation, source)
		|| manifest.data.rolledBackFromGeneration !== source.generation
		|| manifest.data.forkedFrom !== undefined
		// No attestation of its own, as the engine writes a restored generation: its content, equal
		// to the source manifest's that Chopin checked above, is what binds it to the saved point.
		|| manifest.data.attestation !== undefined
		|| contentHash(manifest.raw) !== content
	) return { kind: "skipped" };
	return {
		kind: "candidate",
		generation,
		snapshotId: head.snapshotId,
		manifestSha256: manifest.manifestSha256,
	};
}
