import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJson, type CanonicalValue } from "../experiments/pool-signed";
import { checkpointFingerprint } from "../experiments/snapshot-checkpoint";

const HEAD_BYTES = 4 * 1024;
const MANIFEST_BYTES = 16 * 1024 * 1024;
const MAX_STACK_LAYERS = 16;
const MAX_MANIFEST_IMAGE_BYTES = 1024 * 1024 * 1024 * 1024;
const MAX_SNAPSHOT_CHUNK_SIZE_BYTES = 64 * 1024 * 1024;
const BASE_RAW_SEGMENT_BYTES = 1024 * 1024 * 1024;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SAFE_SNAPSHOT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_BASE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SNAPSHOT_ID_RE = /^snap-[0-9a-f]{32}$/;
const MEMORY_SNAPSHOT_ID_RE = /^mem-[0-9a-f]{32}$/;
const MEMORY_KEY_ID_RE = /^[0-9a-f]{16}$/;
const OS_RE = /^[a-z0-9]{1,32}$/;
const ARCH_RE = /^[a-z0-9_]{1,32}$/;
const ALLOWED_V4_KEYS = new Set([
	"version",
	"chain",
	"snapshotId",
	"generation",
	"baseId",
	"createdAt",
	"os",
	"arch",
	"imageFormat",
	"imageBytes",
	"attestation",
	"base",
	"diff",
	"engine",
	"rolledBackFromGeneration",
	"forkedFrom",
	"history",
	"blobs",
	"memory",
	"layers",
]);
const ALLOWED_DIFF_KEYS = new Set([
	"chunkSizeBytes",
	"chunks",
	"rangeCount",
	"diffDataBytes",
	"storedBytes",
	"rawBdiffSha256",
	"targetRawSha256",
]);
const ALLOWED_LAYER_KEYS = new Set([
	...ALLOWED_DIFF_KEYS,
	"generation",
	"snapshotId",
	"against",
	"imageBytes",
]);
const ALLOWED_CHUNK_KEYS = new Set([
	"bucket",
	"ranges",
	"dataKey",
	"dataSha256",
	"dataBytes",
	"encoding",
	"rawSha256",
	"rawBytes",
]);
const ALLOWED_RANGE_KEYS = new Set(["offset", "length"]);
const IMAGE_FORMATS = new Set(["xfs-raw", "vhdx-ntfs", "apfs-sparseimage"]);
const ENGINES = new Set(["metadata-only", "clone-base", "content"]);
const digest = z.string().regex(SHA256_HEX_RE);
const generation = z.number().int().positive();
export const snapshotId = z.string().regex(SNAPSHOT_ID_RE);
const headSchema = z.object({
	version: z.literal(1),
	generation,
	snapshotId,
	manifestKey: z.string(),
	manifestSha256: digest,
});
const baseId = z.string().min(1).max(128);
type ValidatedV3Manifest = {
	version: 3;
	chain: string;
	snapshotId: string;
	generation: number;
	baseId: string;
	attestation?: unknown;
	rolledBackFromGeneration?: number;
	forkedFrom?: unknown;
	history?: Array<{ generation: number; baseId: string }>;
};
type ManifestRange = { offset: number; length: number };
type ManifestChunk = {
	bucket: number;
	ranges: ManifestRange[];
	dataKey: string;
	dataSha256: string;
	dataBytes: number;
	encoding: "zstd" | "none";
	rawSha256: string;
	rawBytes: number;
};
type ManifestDiff = {
	chunkSizeBytes: number;
	chunks: ManifestChunk[];
	rangeCount: number;
	diffDataBytes: number;
	storedBytes: number;
	rawBdiffSha256: string;
	targetRawSha256?: string;
};
type ManifestLayer = ManifestDiff & {
	generation: number;
	snapshotId: string;
	against: "base" | { generation: number; snapshotId: string };
	imageBytes: number;
};
export type ValidatedV4Manifest = {
	version: 4;
	chain: string;
	snapshotId: string;
	generation: number;
	baseId: string;
	createdAt: string;
	os: string;
	arch: string;
	imageFormat: "xfs-raw" | "vhdx-ntfs" | "apfs-sparseimage";
	imageBytes: number;
	attestation?: unknown;
	base: Record<string, unknown> & {
		baseId: string;
		rawSha256: string;
		compactSha256: string;
		compactRawSha256: string;
		compactKey: string;
		compactEncoding: "bdiff" | "bdiff+zstd";
		imageBytes: number;
		compactBytes: number;
		compactRawBytes: number;
		envHash: string;
	};
	diff: ManifestDiff;
	layers: ManifestLayer[];
	engine: "metadata-only" | "clone-base" | "content";
	blobs: string[];
	rolledBackFromGeneration?: number;
	forkedFrom?: { chain: string; generation: number; snapshotId: string };
	history?: Array<{ generation: number; baseId: string }>;
	memory?: { snapshotId: string; keyId: string };
};
type ParsedManifest = ValidatedV3Manifest | ValidatedV4Manifest;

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

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
	for (let key of Object.keys(obj)) {
		if (!allowed.has(key)) return false;
	}
	return true;
}

function isSafeId(value: unknown, pattern: RegExp): value is string {
	return typeof value === "string" && pattern.test(value) && !value.includes("..");
}

function isValidIsoTimestamp(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= 64
		&& !Number.isNaN(Date.parse(value));
}

function computeBaseId(imageFormat: string, rawSha256: string): string {
	return `base-${
		createHash("sha256").update(`${imageFormat}\0${rawSha256}`).digest("hex").slice(0, 32)
	}`;
}

function validRawSha256SegmentStates(states: unknown, imageBytes: number): boolean {
	if (states === undefined) return true;
	if (!Array.isArray(states)) return false;
	let expected = imageBytes === 0 ? 0 : Math.ceil(imageBytes / BASE_RAW_SEGMENT_BYTES) - 1;
	if (states.length !== expected) return false;
	for (let state of states) {
		if (typeof state !== "string" || !SHA256_HEX_RE.test(state)) return false;
	}
	return true;
}

function dataObjectKey(sha256: string): string {
	return `data/sha256/${sha256.slice(0, 2)}/${sha256}`;
}

/** Fail-fast check of a v4 diff or layer block; returns its chunk keys or undefined on the first bad element. */
function validateDiffBlock(
	raw: unknown,
	imageBytes: number,
	allowedKeys: ReadonlySet<string>,
): Set<string> | undefined {
	if (!isRecord(raw) || !hasOnlyKeys(raw, allowedKeys)) return undefined;
	let {
		chunkSizeBytes,
		chunks,
		rangeCount,
		diffDataBytes,
		storedBytes,
		rawBdiffSha256,
		targetRawSha256,
	} = raw;
	if (
		typeof chunkSizeBytes !== "number" || !Number.isSafeInteger(chunkSizeBytes)
		|| chunkSizeBytes < 4096 || chunkSizeBytes > MAX_SNAPSHOT_CHUNK_SIZE_BYTES
		|| chunkSizeBytes % 4096 !== 0 || typeof rangeCount !== "number"
		|| !Number.isSafeInteger(rangeCount) || rangeCount < 0
		|| typeof diffDataBytes !== "number" || !Number.isSafeInteger(diffDataBytes)
		|| diffDataBytes < 0 || diffDataBytes > imageBytes || typeof storedBytes !== "number"
		|| !Number.isSafeInteger(storedBytes) || storedBytes < 0
		|| typeof rawBdiffSha256 !== "string" || !SHA256_HEX_RE.test(rawBdiffSha256)
		|| (targetRawSha256 !== undefined
			&& (typeof targetRawSha256 !== "string" || !SHA256_HEX_RE.test(targetRawSha256)))
		|| !Array.isArray(chunks)
	) return undefined;
	let prevBucket = -1;
	let totalRaw = 0;
	let totalData = 0;
	let totalRanges = 0;
	let keys = new Set<string>();
	for (let chunk of chunks) {
		if (!isRecord(chunk) || !hasOnlyKeys(chunk, ALLOWED_CHUNK_KEYS)) return undefined;
		let {
			bucket,
			ranges,
			dataKey,
			dataSha256,
			dataBytes,
			encoding,
			rawSha256,
			rawBytes,
		} = chunk;
		if (
			typeof bucket !== "number" || !Number.isSafeInteger(bucket) || bucket <= prevBucket
			|| typeof dataSha256 !== "string" || !SHA256_HEX_RE.test(dataSha256)
			|| typeof rawSha256 !== "string" || !SHA256_HEX_RE.test(rawSha256)
			|| dataKey !== dataObjectKey(dataSha256)
			|| (encoding !== "zstd" && encoding !== "none")
			|| typeof dataBytes !== "number" || !Number.isSafeInteger(dataBytes) || dataBytes < 0
			|| typeof rawBytes !== "number" || !Number.isSafeInteger(rawBytes) || rawBytes < 0
			|| rawBytes > chunkSizeBytes
			|| (encoding === "none" && (dataBytes !== rawBytes || dataSha256 !== rawSha256))
			|| (encoding === "zstd"
				&& (dataBytes < 1 || dataBytes > rawBytes + Math.floor(rawBytes / 128) + 512))
			|| !Array.isArray(ranges) || ranges.length === 0
		) return undefined;
		prevBucket = bucket;
		keys.add(dataKey);
		let bucketStart = bucket * chunkSizeBytes;
		let bucketEnd = Math.min(bucketStart + chunkSizeBytes, imageBytes);
		if (!(bucketStart < bucketEnd)) return undefined;
		let sumRange = 0;
		let prevEnd = -1;
		for (let range of ranges) {
			if (!isRecord(range) || !hasOnlyKeys(range, ALLOWED_RANGE_KEYS)) return undefined;
			let { offset, length } = range;
			if (
				typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < bucketStart
				|| offset % 4096 !== 0 || typeof length !== "number" || !Number.isSafeInteger(length)
				|| length <= 0 || (length % 4096 !== 0 && offset + length !== imageBytes)
				|| offset < prevEnd || offset + length > bucketEnd
			) return undefined;
			prevEnd = offset + length;
			sumRange += length;
			totalRanges += 1;
		}
		if (sumRange !== rawBytes) return undefined;
		totalRaw += rawBytes;
		totalData += dataBytes;
	}
	if (totalRanges !== rangeCount || totalRaw !== diffDataBytes || totalData !== storedBytes) {
		return undefined;
	}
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

/**
 * Fail-fast validation of a stacked v4 snapshot manifest matching the snapshot engine's restore
 * contract. Returns undefined on the first invalid field without accumulating per-element errors.
 */
export function parseV4Manifest(raw: unknown): ValidatedV4Manifest | undefined {
	if (!isRecord(raw) || !hasOnlyKeys(raw, ALLOWED_V4_KEYS)) return undefined;
	let {
		version,
		chain,
		snapshotId: id,
		generation: gen,
		baseId: topBaseId,
		createdAt,
		os,
		arch,
		imageFormat,
		imageBytes,
		attestation,
		base,
		diff,
		engine,
		rolledBackFromGeneration,
		forkedFrom,
		history,
		blobs,
		memory,
		layers,
	} = raw;
	if (
		version !== 4 || !isSafeId(chain, SAFE_SNAPSHOT_ID_RE)
		|| typeof id !== "string" || !SNAPSHOT_ID_RE.test(id)
		|| typeof gen !== "number" || !Number.isSafeInteger(gen) || gen < 1
		|| !isValidIsoTimestamp(createdAt)
		|| typeof os !== "string" || !OS_RE.test(os)
		|| typeof arch !== "string" || !ARCH_RE.test(arch)
		|| typeof imageFormat !== "string" || !IMAGE_FORMATS.has(imageFormat)
		|| typeof imageBytes !== "number" || !Number.isSafeInteger(imageBytes)
		|| imageBytes < 1 || imageBytes > MAX_MANIFEST_IMAGE_BYTES
		|| typeof engine !== "string" || !ENGINES.has(engine)
		|| !isRecord(base)
	) return undefined;
	// Base metadata required by the engine's restore reader.
	let {
		baseId: innerBaseId,
		rawSha256,
		compactSha256,
		compactRawSha256,
		compactKey,
		compactEncoding,
		imageBytes: baseImageBytes,
		compactBytes,
		compactRawBytes,
		envHash,
		rawSha256SegmentStates,
	} = base;
	if (
		!isSafeId(innerBaseId, SAFE_BASE_ID_RE) || topBaseId !== innerBaseId
		|| typeof rawSha256 !== "string" || !SHA256_HEX_RE.test(rawSha256)
		|| typeof compactSha256 !== "string" || !SHA256_HEX_RE.test(compactSha256)
		|| typeof compactRawSha256 !== "string" || !SHA256_HEX_RE.test(compactRawSha256)
		|| innerBaseId !== computeBaseId(imageFormat, rawSha256)
		|| (compactEncoding !== "bdiff" && compactEncoding !== "bdiff+zstd")
		|| typeof envHash !== "string" || envHash.length > 256
		|| compactKey !== dataObjectKey(compactSha256)
		|| typeof baseImageBytes !== "number" || !Number.isSafeInteger(baseImageBytes)
		|| baseImageBytes < 1 || baseImageBytes > MAX_MANIFEST_IMAGE_BYTES
		|| typeof compactBytes !== "number" || !Number.isSafeInteger(compactBytes) || compactBytes < 0
		|| typeof compactRawBytes !== "number" || !Number.isSafeInteger(compactRawBytes)
		|| compactRawBytes < 0
		|| (imageFormat === "xfs-raw" && imageBytes !== baseImageBytes)
		|| !validRawSha256SegmentStates(rawSha256SegmentStates, baseImageBytes)
	) return undefined;
	if (rolledBackFromGeneration !== undefined) {
		if (
			typeof rolledBackFromGeneration !== "number"
			|| !Number.isSafeInteger(rolledBackFromGeneration)
			|| rolledBackFromGeneration < 1 || rolledBackFromGeneration >= gen
		) return undefined;
	}
	if (forkedFrom !== undefined) {
		if (
			!isRecord(forkedFrom) || !isSafeId(forkedFrom.chain, SAFE_SNAPSHOT_ID_RE)
			|| typeof forkedFrom.generation !== "number"
			|| !Number.isSafeInteger(forkedFrom.generation) || forkedFrom.generation < 1
			|| !isSafeId(forkedFrom.snapshotId, SAFE_SNAPSHOT_ID_RE)
			|| gen !== 1 || rolledBackFromGeneration !== undefined
			|| (history !== undefined && (!Array.isArray(history) || history.length > 0))
		) return undefined;
	}
	if (
		attestation !== undefined
		&& (rolledBackFromGeneration !== undefined || forkedFrom !== undefined)
	) return undefined;
	if (history !== undefined) {
		if (!Array.isArray(history)) return undefined;
		let prevHistGen = 0;
		for (let entry of history) {
			if (!isRecord(entry)) return undefined;
			let {
				generation: hGen,
				snapshotId: hId,
				manifestKey: hKey,
				manifestSha256: hSha,
				baseId: hBase,
				dataBytes: hData,
				diffDataBytes: hDiff,
				createdAt: hAt,
			} = entry;
			if (
				typeof hGen !== "number" || !Number.isSafeInteger(hGen) || hGen <= prevHistGen
				|| hGen >= gen || !isSafeId(hId, SAFE_SNAPSHOT_ID_RE)
				|| hKey !== `manifests/${hId}.json`
				|| typeof hSha !== "string" || !SHA256_HEX_RE.test(hSha)
				|| !isSafeId(hBase, SAFE_BASE_ID_RE)
				|| typeof hData !== "number" || !Number.isSafeInteger(hData) || hData < 0
				|| typeof hDiff !== "number" || !Number.isSafeInteger(hDiff) || hDiff < 0
				|| !isValidIsoTimestamp(hAt)
			) return undefined;
			prevHistGen = hGen;
		}
	}
	if (memory !== undefined) {
		if (
			!isRecord(memory) || Object.keys(memory).length !== 2
			|| typeof memory.snapshotId !== "string" || !MEMORY_SNAPSHOT_ID_RE.test(memory.snapshotId)
			|| typeof memory.keyId !== "string" || !MEMORY_KEY_ID_RE.test(memory.keyId)
		) return undefined;
	}
	if (!validateDiffBlock(diff, imageBytes, ALLOWED_DIFF_KEYS)) return undefined;
	if (!Array.isArray(layers) || layers.length < 2 || layers.length > MAX_STACK_LAYERS) {
		return undefined;
	}
	let seenIds = new Set<string>();
	let chunkKeys = new Set<string>();
	let previous: { generation: number; snapshotId: string } | undefined;
	for (let layer of layers) {
		if (!isRecord(layer)) return undefined;
		let { generation: lGen, snapshotId: lId, against, imageBytes: lBytes } = layer;
		if (
			typeof lGen !== "number" || !Number.isSafeInteger(lGen) || lGen < 1
			|| !isSafeId(lId, SAFE_SNAPSHOT_ID_RE) || seenIds.has(lId)
			|| typeof lBytes !== "number" || !Number.isSafeInteger(lBytes)
			|| lBytes < 1 || lBytes > MAX_MANIFEST_IMAGE_BYTES
			|| (imageFormat === "xfs-raw" && lBytes !== baseImageBytes)
		) return undefined;
		if (previous === undefined) {
			if (against !== "base") return undefined;
		} else if (
			!isRecord(against) || Object.keys(against).length !== 2
			|| against.generation !== previous.generation || against.snapshotId !== previous.snapshotId
		) return undefined;
		let layerKeys = validateDiffBlock(layer, lBytes, ALLOWED_LAYER_KEYS);
		if (!layerKeys) return undefined;
		seenIds.add(lId);
		for (let key of layerKeys) chunkKeys.add(key);
		previous = { generation: lGen, snapshotId: lId };
	}
	let typedDiff = diff as ManifestDiff;
	let typedLayers = layers as ManifestLayer[];
	let last = typedLayers[typedLayers.length - 1]!;
	if (
		last.imageBytes !== imageBytes || last.chunkSizeBytes !== typedDiff.chunkSizeBytes
		|| last.rangeCount !== typedDiff.rangeCount || last.diffDataBytes !== typedDiff.diffDataBytes
		|| last.storedBytes !== typedDiff.storedBytes
		|| last.rawBdiffSha256 !== typedDiff.rawBdiffSha256
		|| last.targetRawSha256 !== typedDiff.targetRawSha256
		|| !sameChunks(last.chunks, typedDiff.chunks)
	) return undefined;
	if (!Array.isArray(blobs)) return undefined;
	let declaredBlobs = new Set<string>();
	for (let key of blobs) {
		if (typeof key !== "string" || declaredBlobs.has(key)) return undefined;
		declaredBlobs.add(key);
	}
	let matchesChunksOnly = declaredBlobs.size === chunkKeys.size
		&& [...chunkKeys].every(key => declaredBlobs.has(key));
	let expectedWithBase = new Set([compactKey, ...chunkKeys]);
	let matchesWithBase = declaredBlobs.size === expectedWithBase.size
		&& [...expectedWithBase].every(key => declaredBlobs.has(key));
	if (!matchesChunksOnly && !matchesWithBase) return undefined;
	return raw as ValidatedV4Manifest;
}

function parseV3Manifest(raw: Record<string, unknown>): ValidatedV3Manifest | undefined {
	if ("layers" in raw) return undefined;
	let {
		version,
		chain,
		snapshotId: id,
		generation: gen,
		baseId: bId,
		attestation,
		rolledBackFromGeneration,
		forkedFrom,
		history,
	} = raw;
	if (
		version !== 3 || typeof chain !== "string"
		|| typeof id !== "string" || !SNAPSHOT_ID_RE.test(id)
		|| typeof gen !== "number" || !Number.isSafeInteger(gen) || gen < 1
		|| typeof bId !== "string" || bId.length < 1 || bId.length > 128
	) return undefined;
	if (
		rolledBackFromGeneration !== undefined
		&& (typeof rolledBackFromGeneration !== "number"
			|| !Number.isSafeInteger(rolledBackFromGeneration) || rolledBackFromGeneration < 1)
	) return undefined;
	let parsedHistory: Array<{ generation: number; baseId: string }> | undefined;
	if (history !== undefined) {
		if (!Array.isArray(history)) return undefined;
		parsedHistory = [];
		for (let entry of history) {
			if (!isRecord(entry)) return undefined;
			let { generation: hGen, baseId: hBase } = entry;
			if (
				typeof hGen !== "number" || !Number.isSafeInteger(hGen) || hGen < 1
				|| typeof hBase !== "string" || hBase.length < 1 || hBase.length > 128
			) return undefined;
			parsedHistory.push({ generation: hGen, baseId: hBase });
		}
	}
	return {
		version: 3,
		chain,
		snapshotId: id,
		generation: gen,
		baseId: bId,
		...(attestation !== undefined ? { attestation } : {}),
		...(rolledBackFromGeneration !== undefined ? { rolledBackFromGeneration } : {}),
		...(forkedFrom !== undefined ? { forkedFrom } : {}),
		...(parsedHistory !== undefined ? { history: parsedHistory } : {}),
	};
}

function parseManifest(raw: unknown): ParsedManifest | undefined {
	if (!isRecord(raw)) return undefined;
	if (raw.version === 3) return parseV3Manifest(raw);
	if (raw.version === 4) return parseV4Manifest(raw);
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
// Matches the pre-v4 `z.record(z.string(), z.unknown())` projection semantics on v3 `base`/`diff`
// (dropping own `__proto__` without recursing into nested arrays).
const plainRecord = z.record(z.string(), z.unknown());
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

function contentHash(manifest: { data: ParsedManifest; raw: unknown }): string | undefined {
	let { data, raw } = manifest;
	let projection: unknown;
	if (data.version === 4) {
		projection = {
			version: 4,
			os: data.os,
			arch: data.arch,
			imageFormat: data.imageFormat,
			imageBytes: data.imageBytes,
			base: data.base,
			diff: data.diff,
			layers: data.layers,
			engine: data.engine,
			blobs: data.blobs,
		};
	} else {
		// Preserves the exact pre-v4 v3 projection (without `version`) so durable alias intents begun
		// before a server swap still match v3 candidates byte-for-byte.
		if (!isRecord(raw)) return undefined;
		let { os, arch, imageFormat, imageBytes, base, diff, engine, blobs } = raw;
		if (
			typeof os !== "string" || typeof arch !== "string" || typeof imageFormat !== "string"
			|| typeof imageBytes !== "number" || !Number.isSafeInteger(imageBytes) || imageBytes < 0
			|| !isRecord(base) || !isRecord(diff) || typeof engine !== "string"
			|| !Array.isArray(blobs)
		) return undefined;
		for (let blob of blobs) {
			if (typeof blob !== "string") return undefined;
		}
		let parsedBase = plainRecord.safeParse(base);
		let parsedDiff = plainRecord.safeParse(diff);
		if (!parsedBase.success || !parsedDiff.success) return undefined;
		projection = {
			os,
			arch,
			imageFormat,
			imageBytes,
			base: parsedBase.data,
			diff: parsedDiff.data,
			engine,
			blobs,
		};
	}
	try {
		return createHash("sha256").update(canonicalJson(projection as CanonicalValue)).digest("hex");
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
	let content = contentHash(sourceManifest);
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
		|| contentHash(manifest) !== expected.contentHash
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
	let content = contentHash(sourceManifest);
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
		|| contentHash(manifest) !== content
	) return { kind: "skipped" };
	return {
		kind: "candidate",
		generation,
		snapshotId: head.snapshotId,
		manifestSha256: manifest.manifestSha256,
	};
}
