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
