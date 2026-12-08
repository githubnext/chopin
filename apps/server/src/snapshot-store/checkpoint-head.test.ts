import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { checkpointFingerprint } from "../experiments/snapshot-checkpoint";
import {
	readAcceptedManifest,
	readAliasCandidate,
	readAliasPreparation,
	readCheckpointHead,
	readRollbackCandidate,
	type SnapshotObjectReader,
} from "./checkpoint-head";
import capturedHead from "./checkpoint-head.fixture.json";
import restoredHead from "./restored-head.fixture.json";

let snapshotId = "snap-f354a0a9f2aa429a8f916a8b325ba634";
let chain = "planner-0";
let expected = { generation: 7, baseId: "base-1" };
let attestation = { v: 1, keyId: "key", payload: "opaque", signature: "proof" };
let manifest = JSON.stringify({
	version: 3,
	chain,
	snapshotId,
	generation: 7,
	baseId: "base-1",
	createdAt: "2026-01-01T00:00:00Z",
	os: "linux",
	arch: "x64",
	imageFormat: "xfs",
	imageBytes: 500,
	attestation,
	base: {},
	diff: {},
	engine: "metadata-only",
	blobs: [],
	extraField: "not part of the checkpoint",
	history: [{
		generation: 6,
		baseId: "base-1",
		snapshotId: "older",
		manifestSha256: "a".repeat(64),
	}],
});
let head = {
	version: 1,
	generation: 7,
	writerId: "writer",
	snapshotId,
	manifestKey: `manifests/${snapshotId}.json`,
	manifestSha256: createHash("sha256").update(manifest).digest("hex"),
	baseFingerprint: "b".repeat(64),
	updatedAt: "2026-01-01T00:00:00Z",
};

test("reads only the chain head and its local manifest", async () => {
	let calls: string[] = [];
	let read = (value: typeof head) =>
		readCheckpointHead(chain, expected, async key => {
			calls.push(key);
			return new Response(key.startsWith("heads/") ? JSON.stringify(value) : manifest);
		});
	expect(await read(head)).toEqual({
		kind: "candidate",
		attestation,
		snapshotId,
		manifestSha256: head.manifestSha256,
	});
	expect(calls).toEqual([`heads/${chain}.json`, head.manifestKey]);
	calls = [];
	expect(await read({ ...head, manifestKey: "https://another.example/manifest.json" })).toEqual({
		kind: "skipped",
	});
	expect(calls).toEqual([`heads/${chain}.json`]);
});

test("reads a head and manifest emitted by a save that pruned its predecessor", async () => {
	let body = await Bun.file(new URL("./checkpoint-manifest.fixture.txt", import.meta.url))
		.arrayBuffer();
	let capturedBase = "base-9bb93a49babf93ddfcdbbac4c393927d";
	let answer = await readCheckpointHead(
		"attested-chain",
		{ generation: 2, baseId: capturedBase },
		async key =>
			key === "heads/attested-chain.json" ? Response.json(capturedHead) : new Response(body),
	);
	expect(answer).toEqual({
		kind: "candidate",
		snapshotId: capturedHead.snapshotId,
		manifestSha256: capturedHead.manifestSha256,
		attestation: {
			signer: "vm-key-1",
			chain: "attested-chain",
			generation: 2,
			baseId: capturedBase,
		},
	});
});

test("a retained predecessor must match, but a missing history entry does not hide the checkpoint", async () => {
	let { history, ...withoutHistory } = JSON.parse(manifest);
	let read = (manifestFields: unknown) => {
		let body = JSON.stringify(manifestFields);
		let headWithDigest = {
			...head,
			manifestSha256: createHash("sha256").update(body).digest("hex"),
		};
		return readCheckpointHead(
			chain,
			expected,
			async key => new Response(key.startsWith("heads/") ? JSON.stringify(headWithDigest) : body),
		);
	};
	let sha = (fields: unknown) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");
	expect(await read(withoutHistory)).toEqual({
		kind: "candidate",
		attestation,
		snapshotId,
		manifestSha256: sha(withoutHistory),
	});
	expect(await read({ ...withoutHistory, history })).toEqual({
		kind: "candidate",
		attestation,
		snapshotId,
		manifestSha256: sha({ ...withoutHistory, history }),
	});
	expect(await read({ ...withoutHistory, history: [{ generation: 5, baseId: "base-1" }] })).toEqual(
		{ kind: "skipped" },
	);
});

test("a missing or over-cap head is skipped, but a store failure defers the decision", async () => {
	let read = (response: Response) => readCheckpointHead(chain, expected, async () => response);
	expect(await read(new Response(null, { status: 404 }))).toEqual({ kind: "skipped" });
	expect(await read(new Response('{"version":true}'))).toEqual({ kind: "skipped" });
	expect(await read(new Response("x".repeat(100_000)))).toEqual({ kind: "skipped" });
	expect(await read(new Response(null, { status: 503 }))).toEqual({ kind: "unreachable" });
});

test("a reported generation's manifest is accepted by its exact bytes, read by its ID", async () => {
	let fingerprint = checkpointFingerprint(attestation)!;
	let reads: string[] = [];
	let accept = (
		body: string,
		fields: Partial<{ generation: number; attestationFingerprint: string }> = {},
	) =>
		readAcceptedManifest(
			chain,
			{ ...expected, snapshotId, attestationFingerprint: fingerprint, ...fields },
			async key => {
				reads.push(key);
				return new Response(body);
			},
		);
	expect(await accept(manifest)).toEqual({
		kind: "candidate",
		manifestSha256: createHash("sha256").update(manifest).digest("hex"),
	});
	// Read by its own key, never through the chain's head, which may have moved on.
	expect(reads).toEqual([`manifests/${snapshotId}.json`]);
	expect(await accept(manifest, { generation: 8 })).toEqual({ kind: "skipped" });
	expect(await accept(manifest, { attestationFingerprint: "e".repeat(64) })).toEqual({
		kind: "skipped",
	});
	expect(
		await readAcceptedManifest(chain, {
			...expected,
			snapshotId,
			attestationFingerprint: fingerprint,
		}, async () => new Response(null, { status: 503 })),
	).toEqual({ kind: "unreachable" });
});

test("an accepted manifest replaced under the same attestation is never read as that generation", async () => {
	let accepted = createHash("sha256").update(manifest).digest("hex");
	let swapped = JSON.stringify({
		...JSON.parse(manifest),
		diff: { chunks: [{ dataKey: "swapped" }] },
	});
	let nextHead = {
		...head,
		generation: 8,
		snapshotId: "snap-" + "8".repeat(32),
		manifestKey: `manifests/snap-${"8".repeat(32)}.json`,
	};
	let source = {
		...expected,
		snapshotId,
		attestationFingerprint: checkpointFingerprint(attestation)!,
	};
	let prepare = (body: string, manifestSha256?: string) =>
		readAliasPreparation(
			chain,
			{ ...source, ...(manifestSha256 ? { manifestSha256 } : {}) },
			async key => new Response(key.startsWith("heads/") ? JSON.stringify(nextHead) : body),
		);
	expect((await prepare(manifest, accepted)).kind).toBe("ready");
	expect(await prepare(swapped, accepted)).toEqual({ kind: "skipped" });
	// A record that pinned no manifest is never aliased.
	expect(await prepare(manifest)).toEqual({ kind: "skipped" });
});

/** A 404 from the store, naming the error `code` where given, as Azure does. */
function missing(code?: string) {
	return new Response(null, { status: 404, headers: code ? { "x-ms-error-code": code } : {} });
}

/** A 206 from the store with `body`, saying `range` as its Content-Range where given. */
function ranged(body: string, range: string | null) {
	return new Response(body, {
		status: 206,
		headers: range === null ? {} : { "content-range": range },
	});
}

test("an object the store says is gone is skipped, but any other missing answer defers the decision", async () => {
	let read = (response: Response) => readCheckpointHead(chain, expected, async () => response);
	expect(await read(missing())).toEqual({ kind: "skipped" });
	expect(await read(missing("BlobNotFound"))).toEqual({ kind: "skipped" });
	// The container or the account gone, or a 404 that isn't the blob's: not proof the files are.
	expect(await read(missing("ContainerNotFound"))).toEqual({ kind: "unreachable" });
	expect(await read(missing("ResourceNotFound"))).toEqual({ kind: "unreachable" });
	expect(await read(new Response(null, { status: 403 }))).toEqual({ kind: "unreachable" });
});

test("a ranged answer is read only where it is the whole object, within its cap", async () => {
	let headBytes = JSON.stringify(head);
	let read = (headAnswer: () => Response) =>
		readCheckpointHead(
			chain,
			expected,
			async key => key.startsWith("heads/") ? headAnswer() : new Response(manifest),
		);
	let candidate = {
		kind: "candidate" as const,
		attestation,
		snapshotId,
		manifestSha256: head.manifestSha256,
	};
	let whole = `bytes 0-${headBytes.length - 1}/${headBytes.length}`;
	expect(await read(() => ranged(headBytes, whole))).toEqual(candidate);
	for (
		let range of [
			null,
			"",
			// Only part of the object.
			`bytes 0-${headBytes.length - 2}/${headBytes.length}`,
			// Not from its start.
			`bytes 1-${headBytes.length - 1}/${headBytes.length}`,
			// More text around a whole range.
			`${whole}0`,
			`${whole}/x`,
			`x${whole}`,
			// Its length past the head's cap, though the range says it is whole.
			"bytes 0-99999/100000",
		]
	) {
		expect(await read(() => ranged(headBytes, range)), String(range)).toEqual({ kind: "skipped" });
	}
});

/**
 * A chain as Atomic's engine left it after `snapshots host restore --generation 1` over saved point 2
 * (captured from a real run, Atomic d9194eb79d), in the bytes it wrote: generation 1 a save, with its
 * helper's attestation and a memory image; generation 3 that save published again as `withoutLineage`
 * writes it, with `rolledBackFromGeneration: 1` and no attestation or memory image of its own.
 */
let restored = {
	source: await Bun.file(new URL("./restored-source-manifest.fixture.txt", import.meta.url)).text(),
	manifest: await Bun.file(new URL("./restored-manifest.fixture.txt", import.meta.url)).text(),
};
let restoredChain = "planner-0";
let sha = (text: string) => createHash("sha256").update(text).digest("hex");
let restoredSource = (() => {
	let manifest = JSON.parse(restored.source);
	return {
		generation: 1,
		baseId: manifest.baseId,
		baseContent: {
			id: manifest.base.baseId,
			rawSha256: manifest.base.rawSha256,
			compactSha256: manifest.base.compactSha256,
		},
		snapshotId: manifest.snapshotId,
		manifestSha256: sha(restored.source),
		attestationFingerprint: checkpointFingerprint(manifest.attestation)!,
	};
})();

/** The store's objects for the chain, its head naming `manifest` as generation `generation`. */
function restoredStore(manifest: string, generation = 3): SnapshotObjectReader {
	let { snapshotId } = JSON.parse(manifest);
	let objects = new Map([
		[`manifests/${restoredSource.snapshotId}.json`, restored.source],
		[`manifests/${snapshotId}.json`, manifest],
		[
			`heads/${restoredChain}.json`,
			JSON.stringify({
				...restoredHead,
				generation,
				snapshotId,
				manifestKey: `manifests/${snapshotId}.json`,
				manifestSha256: sha(manifest),
			}),
		],
	]);
	return async key => {
		let value = objects.get(key);
		return new Response(value ?? null, { status: value === undefined ? 404 : 200 });
	};
}

/** The engine's restored generation 3 with `change` made to it. */
function changed(change: (manifest: Record<string, unknown>) => void) {
	let manifest = JSON.parse(restored.manifest);
	change(manifest);
	return JSON.stringify(manifest);
}

let restoredMutants = {
	"carries an attestation": changed(manifest => {
		manifest.attestation = JSON.parse(restored.source).attestation;
	}),
	"holds other files": changed(manifest => {
		manifest.blobs = (manifest.blobs as string[]).slice(1);
	}),
	"was restored from another saved point": changed(manifest => {
		manifest.rolledBackFromGeneration = 2;
	}),
};

test("the captured restore is the engine's bytes, and its source the saved point Chopin recorded", () => {
	// Reading the head and the manifests as these tests do reads exactly what the engine wrote.
	expect(sha(restored.manifest)).toBe(restoredHead.manifestSha256);
	expect(JSON.stringify(JSON.parse(restored.manifest))).toBe(restored.manifest);
	expect(restoredSource.manifestSha256).toBe(
		"6ce60c88bbbc215f9278daa014a760f683faa91209327c813adc49d3c2ce9fbd",
	);
	expect(restoredSource.attestationFingerprint).toMatch(/^[0-9a-f]{64}$/);
});

test("a restore the engine published is recorded as the saved point it restored", async () => {
	let read = (manifest: string) =>
		readRollbackCandidate(
			restoredChain,
			{ source: restoredSource, head: 2, generation: 3 },
			restoredStore(manifest),
		);
	expect(await read(restored.manifest)).toEqual({
		kind: "candidate",
		generation: 3,
		snapshotId: "snap-6051a24d0eff18800c123a80f0bb637c",
		manifestSha256: "10bda70934fba2ce6372c11b724c452ce7d8aece316a7a442d03efe959df158e",
	});
	for (let [change, manifest] of Object.entries(restoredMutants)) {
		expect(await read(manifest), change).toEqual({ kind: "skipped" });
	}
});

test("an alias the engine published over a save Chopin never accepted is recorded", async () => {
	// Generation 2 is in the store, but Chopin's head is still 1: the next wake publishes 1 again as 3.
	let unaccepted = changed(manifest => {
		manifest.generation = 2;
		manifest.snapshotId = "snap-e53161d13d6cc03bfd7c1034c5922c49";
	});
	let prepared = await readAliasPreparation(
		restoredChain,
		restoredSource,
		restoredStore(unaccepted, 2),
	);
	if (prepared.kind !== "ready") throw new Error(`not ready: ${prepared.kind}`);
	let read = (manifest: string) =>
		readAliasCandidate(
			restoredChain,
			{ ...restoredSource, contentHash: prepared.contentHash },
			restoredStore(manifest),
		);
	expect(await read(restored.manifest)).toEqual({
		kind: "candidate",
		snapshotId: "snap-6051a24d0eff18800c123a80f0bb637c",
		manifestSha256: "10bda70934fba2ce6372c11b724c452ce7d8aece316a7a442d03efe959df158e",
	});
	for (let [change, manifest] of Object.entries(restoredMutants)) {
		expect(await read(manifest), change).toEqual({ kind: "skipped" });
	}
});

test("a restore is never taken for the save a lost machine left past Chopin's head", async () => {
	expect(
		await readCheckpointHead(
			restoredChain,
			{ generation: 3, baseId: restoredSource.baseId, baseContent: restoredSource.baseContent },
			restoredStore(restored.manifest),
		),
	).toEqual({ kind: "skipped" });
});

test("a restored saved point is itself one a later alias or restore starts from", async () => {
	// Chopin records the restore as generation 3 with its source's signed record.
	let recorded = {
		...restoredSource,
		generation: 3,
		aliasedFrom: 1,
		snapshotId: "snap-6051a24d0eff18800c123a80f0bb637c",
		manifestSha256: sha(restored.manifest),
	};
	let objects = (head: string, generation: number): SnapshotObjectReader => {
		let inner = restoredStore(head, generation);
		return async (key, cap) =>
			key === `manifests/${recorded.snapshotId}.json`
				? new Response(restored.manifest)
				: inner(key, cap);
	};
	// A later save, 4, that Chopin never accepted: the next wake publishes 3 again past it.
	let unaccepted = changed(manifest => {
		manifest.generation = 4;
		manifest.snapshotId = "snap-" + "4".repeat(32);
		manifest.attestation = JSON.parse(restored.source).attestation;
		delete manifest.rolledBackFromGeneration;
	});
	let prepared = await readAliasPreparation(restoredChain, recorded, objects(unaccepted, 4));
	expect(prepared).toEqual({
		kind: "ready",
		contentHash: (await readAliasPreparation(
			restoredChain,
			restoredSource,
			restoredStore(unaccepted, 2),
		) as { contentHash: string }).contentHash,
	});
	// A person restores 3 at the next wake: the engine publishes it again as 5, as it wrote 3.
	let again = changed(manifest => {
		manifest.generation = 5;
		manifest.snapshotId = "snap-" + "5".repeat(32);
		manifest.rolledBackFromGeneration = 3;
	});
	let rollback = (source: typeof recorded) =>
		readRollbackCandidate(restoredChain, { source, head: 4, generation: 5 }, objects(again, 5));
	expect(await rollback(recorded)).toEqual({
		kind: "candidate",
		generation: 5,
		snapshotId: "snap-" + "5".repeat(32),
		manifestSha256: sha(again),
	});
	// A record that names another source than its manifest does is refused.
	expect(await rollback({ ...recorded, aliasedFrom: 2 })).toEqual({ kind: "skipped" });
});

test("preserves the pre-upgrade v3 contentHash digest for durable alias intents across a server swap", async () => {
	// Literal canonical contentHash produced by the prior server's v3 projection (without `version`)
	// for `restored-source-manifest.fixture.txt`. Must stay byte-for-byte compatible across upgrades.
	let preUpgradeV3Digest = "1391f021e2a46d1220de7fbbdf0e2ddf28f0b3cb9d75bc01ee1c7be64af34ee8";
	expect(
		await readAliasCandidate(
			restoredChain,
			{ ...restoredSource, contentHash: preUpgradeV3Digest },
			restoredStore(restored.manifest),
		),
	).toEqual({
		kind: "candidate",
		snapshotId: "snap-6051a24d0eff18800c123a80f0bb637c",
		manifestSha256: "10bda70934fba2ce6372c11b724c452ce7d8aece316a7a442d03efe959df158e",
	});
	// Preserve pre-upgrade z.record() own-__proto__ stripping in v3 base/diff projections too.
	let withProtoBase = restored.manifest.replace(
		'"base":{"baseId":',
		'"base":{"__proto__":{"polluted":1},"baseId":',
	);
	expect(
		await readAliasCandidate(
			restoredChain,
			{ ...restoredSource, contentHash: preUpgradeV3Digest },
			restoredStore(withProtoBase),
		),
	).toEqual({
		kind: "candidate",
		snapshotId: "snap-6051a24d0eff18800c123a80f0bb637c",
		manifestSha256: sha(withProtoBase),
	});
});

type V4Chunk = {
	bucket: number;
	ranges: Array<{ offset: number; length: number }>;
	dataKey: string;
	dataSha256: string;
	dataBytes: number;
	encoding: "zstd" | "none";
	rawSha256: string;
	rawBytes: number;
};

type V4Diff = {
	chunkSizeBytes: number;
	chunks: V4Chunk[];
	rangeCount: number;
	diffDataBytes: number;
	storedBytes: number;
	rawBdiffSha256: string;
	targetRawSha256?: string;
};

type V4Layer = V4Diff & {
	generation: number;
	snapshotId: string;
	against: "base" | { generation: number; snapshotId: string };
	imageBytes: number;
};

type V4HistoryEntry = {
	generation: number;
	snapshotId: string;
	manifestKey: string;
	manifestSha256: string;
	baseId: string;
	dataBytes: number;
	diffDataBytes: number;
	createdAt: string;
};

function v4BaseId(imageFormat: string, rawSha256: string): string {
	return `base-${
		createHash("sha256").update(`${imageFormat}\0${rawSha256}`).digest("hex").slice(0, 32)
	}`;
}

function v4Chunk(hexByte: string, bucket: number, offset: number, length = 4096): V4Chunk {
	let dataSha256 = hexByte.repeat(64);
	return {
		bucket,
		ranges: [{ offset, length }],
		dataKey: `data/sha256/${dataSha256.slice(0, 2)}/${dataSha256}`,
		dataSha256,
		dataBytes: length,
		encoding: "none",
		rawSha256: dataSha256,
		rawBytes: length,
	};
}

function v4HistoryEntry(gen: number, baseIdValue: string): V4HistoryEntry {
	let id = `snap-${String(gen).padStart(32, "0")}`;
	return {
		generation: gen,
		snapshotId: id,
		manifestKey: `manifests/${id}.json`,
		manifestSha256: "a".repeat(64),
		baseId: baseIdValue,
		dataBytes: 4096,
		diffDataBytes: 4096,
		createdAt: "2026-12-08T00:00:00.000Z",
	};
}

function v4Layer(
	opts: {
		generation: number;
		snapshotId: string;
		against: "base" | { generation: number; snapshotId: string };
		imageBytes?: number;
		chunkSizeBytes?: number;
		chunks: V4Chunk[];
		rawBdiffSha256?: string;
		targetRawSha256?: string;
	},
): V4Layer {
	let rangeCount = opts.chunks.reduce((sum, c) => sum + c.ranges.length, 0);
	let diffDataBytes = opts.chunks.reduce((sum, c) => sum + c.rawBytes, 0);
	let storedBytes = opts.chunks.reduce((sum, c) => sum + c.dataBytes, 0);
	return {
		generation: opts.generation,
		snapshotId: opts.snapshotId,
		against: opts.against,
		imageBytes: opts.imageBytes ?? 16_777_216,
		chunkSizeBytes: opts.chunkSizeBytes ?? 65_536,
		chunks: opts.chunks,
		rangeCount,
		diffDataBytes,
		storedBytes,
		rawBdiffSha256: opts.rawBdiffSha256 ?? "c".repeat(64),
		...(opts.targetRawSha256 !== undefined ? { targetRawSha256: opts.targetRawSha256 } : {}),
	};
}

function v4Manifest(opts: {
	chain?: string;
	snapshotId?: string;
	generation?: number;
	imageFormat?: "xfs-raw" | "vhdx-ntfs" | "apfs-sparseimage";
	imageBytes?: number;
	layers?: V4Layer[];
	includeBaseBlob?: boolean;
	attestation?: unknown;
	rolledBackFromGeneration?: number;
	history?: V4HistoryEntry[];
	memory?: { snapshotId: string; keyId: string };
} = {}) {
	let imageFormat = opts.imageFormat ?? "xfs-raw";
	let imageBytes = opts.imageBytes ?? 16_777_216;
	let id1 = "snap-" + "1".repeat(32);
	let id2 = opts.snapshotId ?? ("snap-" + "2".repeat(32));
	let baseRawSha = "7".repeat(64);
	let computedBaseId = v4BaseId(imageFormat, baseRawSha);
	let baseCompactSha = "9".repeat(64);
	let baseCompactRawSha = "8".repeat(64);
	let baseCompactKey = `data/sha256/${baseCompactSha.slice(0, 2)}/${baseCompactSha}`;
	let layers = opts.layers ?? [
		v4Layer({
			generation: 1,
			snapshotId: id1,
			against: "base",
			imageBytes,
			chunks: [v4Chunk("1", 0, 4096, 4096)],
			rawBdiffSha256: "d".repeat(64),
		}),
		v4Layer({
			generation: opts.generation ?? 2,
			snapshotId: id2,
			against: { generation: 1, snapshotId: id1 },
			imageBytes,
			chunks: [v4Chunk("2", 1, 65_536, 4096)],
			rawBdiffSha256: "e".repeat(64),
		}),
	];
	let last = layers[layers.length - 1]!;
	let diff: V4Diff = {
		chunkSizeBytes: last.chunkSizeBytes,
		chunks: structuredClone(last.chunks),
		rangeCount: last.rangeCount,
		diffDataBytes: last.diffDataBytes,
		storedBytes: last.storedBytes,
		rawBdiffSha256: last.rawBdiffSha256,
		...(last.targetRawSha256 !== undefined ? { targetRawSha256: last.targetRawSha256 } : {}),
	};
	let blobs = [
		...new Set([
			...(opts.includeBaseBlob ? [baseCompactKey] : []),
			...layers.flatMap(layer => layer.chunks.map(c => c.dataKey)),
		]),
	].sort();
	let base = {
		baseId: computedBaseId,
		rawSha256: baseRawSha,
		imageBytes,
		compactKey: baseCompactKey,
		compactSha256: baseCompactSha,
		compactBytes: 4096,
		compactEncoding: "bdiff+zstd" as const,
		compactRawSha256: baseCompactRawSha,
		compactRawBytes: 8192,
		envHash: `sha256:${"6".repeat(64)}`,
	};
	return {
		version: 4 as const,
		chain: opts.chain ?? chain,
		snapshotId: id2,
		generation: opts.generation ?? 2,
		baseId: computedBaseId,
		createdAt: "2026-12-08T00:00:00.000Z",
		os: "linux",
		arch: "x64",
		imageFormat,
		imageBytes,
		...(opts.attestation !== undefined ? { attestation: opts.attestation } : {}),
		...(opts.rolledBackFromGeneration !== undefined
			? { rolledBackFromGeneration: opts.rolledBackFromGeneration }
			: {}),
		...(opts.history !== undefined ? { history: opts.history } : {}),
		...(opts.memory !== undefined ? { memory: opts.memory } : {}),
		base,
		diff,
		layers,
		engine: "metadata-only" as const,
		blobs,
	};
}

function v4Head(body: string, manifestObj: { generation: number; snapshotId: string }) {
	return {
		version: 1,
		generation: manifestObj.generation,
		snapshotId: manifestObj.snapshotId,
		manifestKey: `manifests/${manifestObj.snapshotId}.json`,
		manifestSha256: sha(body),
	};
}

test("accepts valid stacked v4 manifests (2-layer, 4-layer with 64 MiB chunks, and forked non-monotonic layer generations)", async () => {
	// 2-layer v4 manifest on base with base compact key included in blobs and valid memory ref.
	let two = v4Manifest({
		attestation,
		includeBaseBlob: true,
		generation: 2,
		memory: { snapshotId: "mem-" + "a".repeat(32), keyId: "0123456789abcdef" },
	});
	let twoBody = JSON.stringify(two);
	let twoHead = v4Head(twoBody, two);
	let expectedBase = {
		baseId: two.baseId,
		baseContent: {
			id: two.base.baseId,
			rawSha256: two.base.rawSha256,
			compactSha256: two.base.compactSha256,
		},
	};
	expect(
		await readCheckpointHead(
			chain,
			{ ...expectedBase, generation: 2 },
			async key => new Response(key.startsWith("heads/") ? JSON.stringify(twoHead) : twoBody),
		),
	).toEqual({
		kind: "candidate",
		attestation,
		snapshotId: two.snapshotId,
		manifestSha256: twoHead.manifestSha256,
	});
	expect(
		await readAcceptedManifest(
			chain,
			{
				...expectedBase,
				generation: 2,
				snapshotId: two.snapshotId,
				attestationFingerprint: checkpointFingerprint(attestation)!,
			},
			async () => new Response(twoBody),
		),
	).toEqual({
		kind: "candidate",
		manifestSha256: twoHead.manifestSha256,
	});

	// 4-layer stacked v4 manifest with 64 MiB chunkSizeBytes and non-monotonic forked layer generations [9, 3, 7, 2].
	let chunkSize = 64 * 1024 * 1024;
	let imageBytes = 128 * 1024 * 1024;
	let id1 = "snap-" + "a".repeat(32);
	let id2 = "snap-" + "b".repeat(32);
	let id3 = "snap-" + "c".repeat(32);
	let id4 = "snap-" + "d".repeat(32);
	let four = v4Manifest({
		snapshotId: id4,
		generation: 2,
		imageBytes,
		attestation,
		layers: [
			v4Layer({
				generation: 9,
				snapshotId: id1,
				against: "base",
				imageBytes,
				chunkSizeBytes: chunkSize,
				chunks: [v4Chunk("1", 0, 0, 4096)],
			}),
			v4Layer({
				generation: 3,
				snapshotId: id2,
				against: { generation: 9, snapshotId: id1 },
				imageBytes,
				chunkSizeBytes: chunkSize,
				chunks: [v4Chunk("2", 0, 4096, 4096)],
			}),
			v4Layer({
				generation: 7,
				snapshotId: id3,
				against: { generation: 3, snapshotId: id2 },
				imageBytes,
				chunkSizeBytes: chunkSize,
				chunks: [v4Chunk("3", 1, chunkSize, 4096)],
			}),
			v4Layer({
				generation: 2,
				snapshotId: id4,
				against: { generation: 7, snapshotId: id3 },
				imageBytes,
				chunkSizeBytes: chunkSize,
				chunks: [v4Chunk("4", 1, chunkSize + 4096, 4096)],
			}),
		],
	});
	let fourBody = JSON.stringify(four);
	let fourHead = v4Head(fourBody, four);
	expect(
		await readCheckpointHead(
			chain,
			{ ...expectedBase, generation: 2 },
			async key => new Response(key.startsWith("heads/") ? JSON.stringify(fourHead) : fourBody),
		),
	).toEqual({
		kind: "candidate",
		attestation,
		snapshotId: four.snapshotId,
		manifestSha256: fourHead.manifestSha256,
	});
});

test("reads a valid engine-compatible v4 manifest over 1 MiB (within 16 MiB cap), skips past 16 MiB, and fails fast on hostile large arrays", async () => {
	let computedBaseId = v4BaseId("xfs-raw", "7".repeat(64));
	// Full engine-compatible history entries pad a valid v4 manifest past 1 MiB (within 16 MiB).
	let history = Array.from({ length: 4_000 }, (_, i) => v4HistoryEntry(i + 1, computedBaseId));
	let big = v4Manifest({ generation: 4_001, attestation, history });
	let bigBody = JSON.stringify(big);
	expect(Buffer.byteLength(bigBody, "utf8")).toBeGreaterThan(1024 * 1024);
	let bigHead = v4Head(bigBody, big);
	expect(
		await readCheckpointHead(
			chain,
			{ generation: 4_001, baseId: computedBaseId },
			async key => new Response(key.startsWith("heads/") ? JSON.stringify(bigHead) : bigBody),
		),
	).toEqual({
		kind: "candidate",
		attestation,
		snapshotId: big.snapshotId,
		manifestSha256: bigHead.manifestSha256,
	});

	let overCap = "x".repeat(16 * 1024 * 1024 + 64);
	let overHead = {
		...bigHead,
		manifestSha256: sha(overCap),
	};
	expect(
		await readCheckpointHead(
			chain,
			{ generation: 4_001, baseId: computedBaseId },
			async key => new Response(key.startsWith("heads/") ? JSON.stringify(overHead) : overCap),
		),
	).toEqual({ kind: "skipped" });

	// Hostile multi-MiB v4 manifest with tens of thousands of invalid history entries fails fast
	// on the first bad element without building per-element schema error lists.
	let hostileV4 = JSON.stringify({
		...v4Manifest({ generation: 60_000, attestation }),
		history: Array.from({ length: 50_000 }, () => ({ bad: true })),
	});
	expect(Buffer.byteLength(hostileV4, "utf8")).toBeGreaterThan(500_000);
	let hostileHead = v4Head(hostileV4, { generation: 60_000, snapshotId: big.snapshotId });
	let started = performance.now();
	expect(
		await readCheckpointHead(
			chain,
			{ generation: 60_000, baseId: computedBaseId },
			async key => new Response(key.startsWith("heads/") ? JSON.stringify(hostileHead) : hostileV4),
		),
	).toEqual({ kind: "skipped" });
	expect(performance.now() - started).toBeLessThan(2_000);
});

test("refuses unknown manifest versions, v3 carrying layers, and malformed, un-restorable, or extra-field v4 manifests", async () => {
	let baseV4 = v4Manifest({ attestation, generation: 2 });
	let mutateV4 = (fn: (m: Record<string, unknown>) => void) => {
		let copy = structuredClone(baseV4) as Record<string, unknown>;
		fn(copy);
		return JSON.stringify(copy);
	};
	let cases: Array<[string, string, number, string]> = [
		[
			"unknown version 5",
			mutateV4(m => {
				m.version = 5;
			}),
			2,
			baseV4.baseId,
		],
		[
			"unknown version 2",
			mutateV4(m => {
				m.version = 2;
			}),
			2,
			baseV4.baseId,
		],
		[
			"v3 carrying layers",
			JSON.stringify({ ...JSON.parse(manifest), layers: baseV4.layers }),
			7,
			"base-1",
		],
		[
			"v4 missing layers",
			mutateV4(m => {
				delete m.layers;
			}),
			2,
			baseV4.baseId,
		],
		[
			"v4 with only 1 layer",
			mutateV4(m => {
				m.layers = [baseV4.layers[1]];
			}),
			2,
			baseV4.baseId,
		],
		[
			"v4 with 17 layers (over MAX_STACK_LAYERS)",
			mutateV4(m => {
				let layers: V4Layer[] = [];
				for (let i = 0; i < 17; i++) {
					let id = `snap-${String(i + 1).padStart(32, "0")}`;
					layers.push(
						v4Layer({
							generation: i + 1,
							snapshotId: id,
							against: i === 0
								? "base"
								: { generation: i, snapshotId: `snap-${String(i).padStart(32, "0")}` },
							chunks: [v4Chunk("1", 0, 4096, 4096)],
						}),
					);
				}
				m.layers = layers;
				m.diff = { ...baseV4.diff, chunks: structuredClone(layers[16]!.chunks) };
				m.blobs = [layers[0]!.chunks[0]!.dataKey];
			}),
			2,
			baseV4.baseId,
		],
		[
			"v4 base.compactKey does not match base.compactSha256",
			mutateV4(m => {
				(m.base as Record<string, unknown>).compactKey = `data/sha256/00/${"0".repeat(64)}`;
			}),
			2,
			baseV4.baseId,
		],
		[
			"v4 base.baseId does not match computeBaseId(imageFormat, rawSha256)",
			mutateV4(m => {
				(m.base as Record<string, unknown>).rawSha256 = "0".repeat(64);
			}),
			2,
			baseV4.baseId,
		],
		[
			"v4 missing required base.compactRawSha256",
			mutateV4(m => {
				delete (m.base as Record<string, unknown>).compactRawSha256;
			}),
			2,
			baseV4.baseId,
		],
		[
			"v4 invalid base.compactEncoding",
			mutateV4(m => {
				(m.base as Record<string, unknown>).compactEncoding = "gzip";
			}),
			2,
			baseV4.baseId,
		],
		[
			"v4 invalid base.rawSha256SegmentStates count",
			mutateV4(m => {
				(m.base as Record<string, unknown>).rawSha256SegmentStates = ["a".repeat(64)];
			}),
			2,
			baseV4.baseId,
		],
		[
			"v4 abbreviated history entry missing manifestKey/manifestSha256",
			mutateV4(m => {
				m.history = [{ generation: 1, baseId: baseV4.baseId }];
			}),
			2,
			baseV4.baseId,
		],
		[
			"v4 invalid memory.keyId format",
			mutateV4(m => {
				m.memory = { snapshotId: "mem-" + "a".repeat(32), keyId: "not-16-hex" };
			}),
			2,
			baseV4.baseId,
		],
		[
			"v4 encoding none with dataSha256 !== rawSha256",
			mutateV4(m => {
				(m.layers as V4Layer[])[0]!.chunks[0]!.rawSha256 = "f".repeat(64);
			}),
			2,
			baseV4.baseId,
		],
		[
			"v4 duplicate layer snapshotId",
			mutateV4(m => {
				let layers = m.layers as V4Layer[];
				layers[1]!.snapshotId = layers[0]!.snapshotId;
			}),
			2,
			baseV4.baseId,
		],
		[
			"v4 first layer against not base",
			mutateV4(m => {
				let layers = m.layers as V4Layer[];
				layers[0]!.against = { generation: 0, snapshotId: "snap-" + "0".repeat(32) };
			}),
			2,
			baseV4.baseId,
		],
		[
			"v4 broken against link on second layer",
			mutateV4(m => {
				let layers = m.layers as V4Layer[];
				layers[1]!.against = { generation: 99, snapshotId: layers[0]!.snapshotId };
			}),
			2,
			baseV4.baseId,
		],
		[
			"v4 extra key on against",
			mutateV4(m => {
				let layers = m.layers as Array<Record<string, unknown>>;
				layers[1]!.against = {
					generation: baseV4.layers[0]!.generation,
					snapshotId: baseV4.layers[0]!.snapshotId,
					extra: true,
				};
			}),
			2,
			baseV4.baseId,
		],
		[
			"v4 last layer differs from diff",
			mutateV4(m => {
				(m.diff as V4Diff).rawBdiffSha256 = "f".repeat(64);
			}),
			2,
			baseV4.baseId,
		],
		[
			"v4 unexpected top-level key",
			mutateV4(m => {
				m.extraField = "nope";
			}),
			2,
			baseV4.baseId,
		],
		[
			"v4 unexpected diff key",
			mutateV4(m => {
				(m.diff as Record<string, unknown>).extra = 1;
			}),
			2,
			baseV4.baseId,
		],
		[
			"v4 unexpected layer key",
			mutateV4(m => {
				(m.layers as Array<Record<string, unknown>>)[0]!.extra = 1;
			}),
			2,
			baseV4.baseId,
		],
		[
			"v4 unexpected chunk key",
			mutateV4(m => {
				((m.layers as V4Layer[])[0]!.chunks[0] as Record<string, unknown>).extra = 1;
			}),
			2,
			baseV4.baseId,
		],
		[
			"v4 unexpected range key",
			mutateV4(m => {
				((m.layers as V4Layer[])[0]!.chunks[0]!.ranges[0] as Record<string, unknown>).extra = 1;
			}),
			2,
			baseV4.baseId,
		],
		[
			"v4 xfs-raw layer imageBytes differs from base.imageBytes",
			mutateV4(m => {
				(m.layers as V4Layer[])[0]!.imageBytes = 8_388_608;
			}),
			2,
			baseV4.baseId,
		],
		[
			"v4 chunkSizeBytes over 64 MiB",
			mutateV4(m => {
				let layers = m.layers as V4Layer[];
				layers[0]!.chunkSizeBytes = 128 * 1024 * 1024;
			}),
			2,
			baseV4.baseId,
		],
		[
			"v4 blobs missing lower layer chunk",
			mutateV4(m => {
				m.blobs = [baseV4.layers[1]!.chunks[0]!.dataKey];
			}),
			2,
			baseV4.baseId,
		],
		[
			"v4 blobs with extra unreferenced key",
			mutateV4(m => {
				let extraSha = "f".repeat(64);
				m.blobs = [...baseV4.blobs, `data/sha256/ff/${extraSha}`];
			}),
			2,
			baseV4.baseId,
		],
		[
			"v4 blobs with duplicate key",
			mutateV4(m => {
				m.blobs = [baseV4.blobs[0], ...baseV4.blobs];
			}),
			2,
			baseV4.baseId,
		],
	];
	for (let [label, body, gen, expectedBaseId] of cases) {
		let parsed = JSON.parse(body) as { snapshotId: string; generation: number };
		let h = v4Head(body, { generation: gen, snapshotId: parsed.snapshotId });
		expect(
			await readCheckpointHead(
				chain,
				{ generation: gen, baseId: expectedBaseId },
				async key => new Response(key.startsWith("heads/") ? JSON.stringify(h) : body),
			),
			label,
		).toEqual({ kind: "skipped" });
	}
});

test("v4 rollback and alias bind every layer and manifest version in contentHash", async () => {
	let srcId = "snap-" + "2".repeat(32);
	let srcObj = v4Manifest({ snapshotId: srcId, generation: 2, attestation });
	let srcBody = JSON.stringify(srcObj);
	let srcRecord = {
		generation: 2,
		baseId: srcObj.baseId,
		baseContent: {
			id: srcObj.base.baseId,
			rawSha256: srcObj.base.rawSha256,
			compactSha256: srcObj.base.compactSha256,
		},
		snapshotId: srcId,
		manifestSha256: sha(srcBody),
		attestationFingerprint: checkpointFingerprint(attestation)!,
	};

	let rbId = "snap-" + "4".repeat(32);
	let rbObj = {
		...structuredClone(srcObj),
		snapshotId: rbId,
		generation: 4,
		rolledBackFromGeneration: 2,
	};
	delete (rbObj as Record<string, unknown>).attestation;
	let rbBody = JSON.stringify(rbObj);

	let unacceptedId = "snap-" + "3".repeat(32);
	let unacceptedObj = v4Manifest({ snapshotId: unacceptedId, generation: 3, attestation });
	let unacceptedBody = JSON.stringify(unacceptedObj);

	let storeFor = (candBody: string, headGen: number, candId: string): SnapshotObjectReader => {
		let h = JSON.stringify({
			version: 1,
			generation: headGen,
			snapshotId: candId,
			manifestKey: `manifests/${candId}.json`,
			manifestSha256: sha(candBody),
		});
		let objects = new Map([
			[`manifests/${srcId}.json`, srcBody],
			[`manifests/${candId}.json`, candBody],
			[`heads/${chain}.json`, h],
		]);
		return async key => {
			let value = objects.get(key);
			return new Response(value ?? null, { status: value === undefined ? 404 : 200 });
		};
	};

	// Authentic v4 rollback and alias succeed.
	expect(
		await readRollbackCandidate(
			chain,
			{ source: srcRecord, head: 3, generation: 4 },
			storeFor(rbBody, 4, rbId),
		),
	).toEqual({
		kind: "candidate",
		generation: 4,
		snapshotId: rbId,
		manifestSha256: sha(rbBody),
	});
	let prepared = await readAliasPreparation(
		chain,
		srcRecord,
		storeFor(unacceptedBody, 3, unacceptedId),
	);
	expect(prepared.kind).toBe("ready");
	expect(
		await readAliasCandidate(
			chain,
			{ ...srcRecord, contentHash: (prepared as { contentHash: string }).contentHash },
			storeFor(rbBody, 4, rbId),
		),
	).toEqual({
		kind: "candidate",
		snapshotId: rbId,
		manifestSha256: sha(rbBody),
	});

	// Tampering ONLY with lower layer (layers[0]) while keeping diff (layers[1]) identical is refused!
	let tamperedLower = structuredClone(rbObj);
	tamperedLower.layers[0]!.rawBdiffSha256 = "f".repeat(64);
	let tamperedLowerBody = JSON.stringify(tamperedLower);
	expect(
		await readRollbackCandidate(
			chain,
			{ source: srcRecord, head: 3, generation: 4 },
			storeFor(tamperedLowerBody, 4, rbId),
		),
	).toEqual({ kind: "skipped" });
	expect(
		await readAliasCandidate(
			chain,
			{ ...srcRecord, contentHash: (prepared as { contentHash: string }).contentHash },
			storeFor(tamperedLowerBody, 4, rbId),
		),
	).toEqual({ kind: "skipped" });

	// Cross-version downgrade (v4 source -> v3 candidate with same diff/blobs) is refused!
	let downgradedV3 = { ...structuredClone(rbObj), version: 3 };
	delete (downgradedV3 as Record<string, unknown>).layers;
	let downgradedV3Body = JSON.stringify(downgradedV3);
	expect(
		await readRollbackCandidate(
			chain,
			{ source: srcRecord, head: 3, generation: 4 },
			storeFor(downgradedV3Body, 4, rbId),
		),
	).toEqual({ kind: "skipped" });
});
