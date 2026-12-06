import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { checkpointFingerprint } from "../experiments/snapshot-checkpoint";
import { readAcceptedManifest, readAliasPreparation, readCheckpointHead } from "./checkpoint-head";
import capturedHead from "./checkpoint-head.fixture.json";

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
