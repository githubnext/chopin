import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJson, type CanonicalValue } from "../experiments/pool-signed";
import { checkpointFingerprint } from "../experiments/snapshot-checkpoint";

const HEAD_BYTES = 4 * 1024;
const MANIFEST_BYTES = 16 * 1024 * 1024;
const MAX_STACK_LAYERS = 16;
const MAX_MANIFEST_IMAGE_BYTES = 1024 * 1024 * 1024 * 1024;
const MAX_SNAPSHOT_CHUNK_SIZE_BYTES = 64 * 1024 * 1024;
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const generation = z.number().int().positive();
export const snapshotId = z.string().regex(/^snap-[0-9a-f]{32}$/);
const safeSnapshotId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/).refine(id =>
	!id.includes("..")
);
const headSchema = z.object({
	version: z.literal(1),
	generation,
	snapshotId,
	manifestKey: z.string(),
	manifestSha256: digest,
});
const baseId = z.string().min(1).max(128);
const rangeSchema = z.strictObject({
	offset: z.number().int().nonnegative(),
	length: z.number().int().positive(),
});
const chunkSchema = z.strictObject({
	bucket: z.number().int().nonnegative(),
	ranges: z.array(rangeSchema).min(1),
	dataKey: z.string(),
	dataSha256: digest,
	dataBytes: z.number().int().nonnegative(),
	encoding: z.enum(["zstd", "none"]),
	rawSha256: digest,
	rawBytes: z.number().int().nonnegative(),
});
const diffSchema = z.strictObject({
	chunkSizeBytes: z.number().int(),
	chunks: z.array(chunkSchema),
	rangeCount: z.number().int().nonnegative(),
	diffDataBytes: z.number().int().nonnegative(),
	storedBytes: z.number().int().nonnegative(),
	rawBdiffSha256: digest,
	targetRawSha256: digest.optional(),
});
const againstSchema = z.union([
	z.literal("base"),
	z.strictObject({ generation, snapshotId: safeSnapshotId }),
]);
const layerSchema = z.strictObject({
	...diffSchema.shape,
	generation,
	snapshotId: safeSnapshotId,
	against: againstSchema,
	imageBytes: z.number().int().positive().max(MAX_MANIFEST_IMAGE_BYTES),
});
const v3ManifestSchema = z.object({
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
const v4ManifestSchema = z.strictObject({
	version: z.literal(4),
	chain: z.string(),
	snapshotId,
	generation,
	baseId,
	createdAt: z.string(),
	os: z.string(),
	arch: z.string(),
	imageFormat: z.string(),
	imageBytes: z.number().int().positive().max(MAX_MANIFEST_IMAGE_BYTES),
	attestation: z.unknown().optional(),
	base: z.record(z.string(), z.unknown()),
	diff: diffSchema,
	engine: z.string(),
	rolledBackFromGeneration: generation.optional(),
	forkedFrom: z.unknown().optional(),
	history: z.array(z.object({ generation, baseId })).optional(),
	blobs: z.array(z.string()),
	memory: z.strictObject({ snapshotId: z.string(), keyId: z.string() }).optional(),
	layers: z.array(layerSchema).min(2).max(MAX_STACK_LAYERS),
});
type ParsedManifest = z.infer<typeof v3ManifestSchema> | z.infer<typeof v4ManifestSchema>;
type ManifestChunk = z.infer<typeof chunkSchema>;
type ManifestDiff = z.infer<typeof diffSchema>;
const imageContentV3 = z.object({
	version: z.literal(3),
	os: z.string(),
	arch: z.string(),
	imageFormat: z.string(),
	imageBytes: z.number().int().nonnegative(),
	base: z.record(z.string(), z.unknown()),
	diff: z.record(z.string(), z.unknown()),
	engine: z.string(),
	blobs: z.array(z.string()),
});
const imageContentV4 = z.object({
	version: z.literal(4),
	os: z.string(),
	arch: z.string(),
	imageFormat: z.string(),
	imageBytes: z.number().int().nonnegative(),
	base: z.record(z.string(), z.unknown()),
	diff: diffSchema,
	layers: z.array(layerSchema).min(2).max(MAX_STACK_LAYERS),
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

function dataObjectKey(sha256: string): string {
	return `data/sha256/${sha256.slice(0, 2)}/${sha256}`;
}

function validateDiffBlock(diff: ManifestDiff, imageBytes: number): Set<string> | undefined {
	if (
		!Number.isSafeInteger(diff.chunkSizeBytes) || diff.chunkSizeBytes < 4096
		|| diff.chunkSizeBytes > MAX_SNAPSHOT_CHUNK_SIZE_BYTES || diff.chunkSizeBytes % 4096 !== 0
		|| !Number.isSafeInteger(diff.rangeCount) || !Number.isSafeInteger(diff.diffDataBytes)
		|| diff.diffDataBytes > imageBytes || !Number.isSafeInteger(diff.storedBytes)
	) return undefined;
	let prevBucket = -1;
	let totalRaw = 0;
	let totalData = 0;
	let totalRanges = 0;
	let keys = new Set<string>();
	for (let chunk of diff.chunks) {
		if (
			!Number.isSafeInteger(chunk.bucket) || chunk.bucket <= prevBucket
			|| !Number.isSafeInteger(chunk.rawBytes) || !Number.isSafeInteger(chunk.dataBytes)
			|| chunk.dataKey !== dataObjectKey(chunk.dataSha256)
			|| chunk.rawBytes > diff.chunkSizeBytes
			|| (chunk.encoding === "none" && chunk.dataBytes !== chunk.rawBytes)
			|| (chunk.encoding === "zstd"
				&& (chunk.dataBytes < 1
					|| chunk.dataBytes > chunk.rawBytes + Math.floor(chunk.rawBytes / 128) + 512))
		) return undefined;
		prevBucket = chunk.bucket;
		keys.add(chunk.dataKey);
		let bucketStart = chunk.bucket * diff.chunkSizeBytes;
		let bucketEnd = Math.min(bucketStart + diff.chunkSizeBytes, imageBytes);
		if (!(bucketStart < bucketEnd)) return undefined;
		let sumRange = 0;
		let prevEnd = -1;
		for (let range of chunk.ranges) {
			if (
				!Number.isSafeInteger(range.offset) || !Number.isSafeInteger(range.length)
				|| range.offset < bucketStart || range.offset % 4096 !== 0
				|| (range.length % 4096 !== 0 && range.offset + range.length !== imageBytes)
				|| range.offset < prevEnd || range.offset + range.length > bucketEnd
			) return undefined;
			prevEnd = range.offset + range.length;
			sumRange += range.length;
			totalRanges += 1;
		}
		if (sumRange !== chunk.rawBytes) return undefined;
		totalRaw += chunk.rawBytes;
		totalData += chunk.dataBytes;
	}
	if (
		totalRanges !== diff.rangeCount || totalRaw !== diff.diffDataBytes
		|| totalData !== diff.storedBytes
	) return undefined;
	return keys;
}

function sameChunks(a: readonly ManifestChunk[], b: readonly ManifestChunk[]): boolean {
	return a.length === b.length && a.every((chunk, i) => {
		let other = b[i]!;
		return chunk.bucket === other.bucket && chunk.dataKey === other.dataKey
			&& chunk.dataSha256 === other.dataSha256 && chunk.dataBytes === other.dataBytes
			&& chunk.encoding === other.encoding && chunk.rawSha256 === other.rawSha256
			&& chunk.rawBytes === other.rawBytes && chunk.ranges.length === other.ranges.length
			&& chunk.ranges.every((r, j) =>
				r.offset === other.ranges[j]!.offset && r.length === other.ranges[j]!.length
			);
	});
}

function validateV4Manifest(manifest: z.infer<typeof v4ManifestSchema>): boolean {
	if (
		manifest.attestation !== undefined
		&& (manifest.rolledBackFromGeneration !== undefined || manifest.forkedFrom !== undefined)
	) return false;
	if (
		manifest.rolledBackFromGeneration !== undefined
		&& manifest.rolledBackFromGeneration >= manifest.generation
	) return false;
	if (
		manifest.forkedFrom !== undefined
		&& (manifest.generation !== 1 || manifest.rolledBackFromGeneration !== undefined)
	) return false;
	if (!validateDiffBlock(manifest.diff, manifest.imageBytes)) return false;
	let seenIds = new Set<string>();
	let chunkKeys = new Set<string>();
	let baseImageBytes = typeof manifest.base.imageBytes === "number"
			&& Number.isSafeInteger(manifest.base.imageBytes) && manifest.base.imageBytes > 0
		? manifest.base.imageBytes
		: undefined;
	if (manifest.imageFormat === "xfs-raw" && baseImageBytes === undefined) return false;
	let previous: z.infer<typeof layerSchema> | undefined;
	for (let layer of manifest.layers) {
		if (seenIds.has(layer.snapshotId)) return false;
		seenIds.add(layer.snapshotId);
		if (previous === undefined) {
			if (layer.against !== "base") return false;
		} else if (
			layer.against === "base" || layer.against.generation !== previous.generation
			|| layer.against.snapshotId !== previous.snapshotId
		) return false;
		if (manifest.imageFormat === "xfs-raw" && layer.imageBytes !== baseImageBytes) return false;
		let layerKeys = validateDiffBlock(layer, layer.imageBytes);
		if (!layerKeys) return false;
		for (let key of layerKeys) chunkKeys.add(key);
		previous = layer;
	}
	let last = manifest.layers[manifest.layers.length - 1]!;
	let { diff } = manifest;
	if (
		last.imageBytes !== manifest.imageBytes || last.chunkSizeBytes !== diff.chunkSizeBytes
		|| last.rangeCount !== diff.rangeCount || last.diffDataBytes !== diff.diffDataBytes
		|| last.storedBytes !== diff.storedBytes || last.rawBdiffSha256 !== diff.rawBdiffSha256
		|| last.targetRawSha256 !== diff.targetRawSha256 || !sameChunks(last.chunks, diff.chunks)
	) return false;
	let declaredBlobs = new Set(manifest.blobs);
	if (declaredBlobs.size !== manifest.blobs.length) return false;
	let matchesChunksOnly = declaredBlobs.size === chunkKeys.size
		&& [...chunkKeys].every(key => declaredBlobs.has(key));
	let baseCompactKey = typeof manifest.base.compactKey === "string"
		? manifest.base.compactKey
		: undefined;
	let expectedWithBase = baseCompactKey ? new Set([baseCompactKey, ...chunkKeys]) : undefined;
	let matchesWithBase = expectedWithBase !== undefined
		&& declaredBlobs.size === expectedWithBase.size
		&& [...expectedWithBase].every(key => declaredBlobs.has(key));
	return matchesChunksOnly || matchesWithBase;
}

function parseManifest(raw: unknown): ParsedManifest | undefined {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	let version = (raw as { version?: unknown }).version;
	if (version === 3) {
		if ("layers" in raw) return undefined;
		let parsed = v3ManifestSchema.safeParse(raw);
		return parsed.success ? parsed.data : undefined;
	}
	if (version === 4) {
		let parsed = v4ManifestSchema.safeParse(raw);
		return parsed.success && validateV4Manifest(parsed.data) ? parsed.data : undefined;
	}
	return undefined;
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
	let data = parseManifest(raw);
	return data ? { data, raw, manifestSha256 } : "invalid";
}

const imageBase = z.object({
	base: z.object({ baseId, rawSha256: digest, compactSha256: digest }),
});
function matches(
	manifest: { data: ParsedManifest; raw: unknown },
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
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	let version = (raw as { version?: unknown }).version;
	let content = version === 4
		? imageContentV4.safeParse(raw)
		: version === 3 && !("layers" in raw)
		? imageContentV3.safeParse(raw)
		: undefined;
	if (!content?.success) return undefined;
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
	manifest: { data: ParsedManifest; raw: unknown },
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
