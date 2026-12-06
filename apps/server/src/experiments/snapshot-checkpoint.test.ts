import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { type CanonicalValue, signer } from "./pool-signed";
import { verifyCheckpoint } from "./snapshot-checkpoint";

let key = () =>
	signer(
		generateKeyPairSync("ed25519").privateKey.export({
			format: "pem",
			type: "pkcs8",
		}).toString(),
	);

let now = 1_800_000_000_000;
let checkpoint = {
	document: "a-document",
	chain: "planner-0",
	generation: 7,
	baseId: "a-base",
	digest: "1".repeat(64),
	turn: "a-turn",
};

test("a checkpoint is accepted only for the expected lease key and fields", () => {
	let holder = key();
	let other = key();
	let { document, chain, generation, baseId, turn } = checkpoint;
	let expected = { document, chain, generation, baseId, turn };
	let signed = holder.sign("checkpoint", now + 10_000, checkpoint);
	expect(verifyCheckpoint(signed, holder.publicKey, expected, now)).toMatchObject({
		...checkpoint,
		signerKeyId: holder.keyId,
	});
	expect(verifyCheckpoint(signed, other.publicKey, expected, now)).toBeUndefined();
	expect(verifyCheckpoint(signed, holder.publicKey, expected, now + 10_000)).toBeUndefined();
	let tooLong = holder.sign(
		"checkpoint",
		now + 400 * 24 * 60 * 60_000 + 5 * 60_000 + 1,
		checkpoint,
	);
	expect(verifyCheckpoint(tooLong, holder.publicKey, expected, now)).toBeUndefined();
	let wrongFields: Record<string, string | number>[] = [
		{ document: "another-document" },
		{ chain: "planner-1800000000001" },
		{ generation: 8 },
		{ baseId: "another-base" },
		{ turn: "another-turn" },
		{ ignored: "not allowed" },
	];
	for (let wrong of wrongFields) {
		let attestation = holder.sign("checkpoint", now + 10_000, { ...checkpoint, ...wrong });
		expect(verifyCheckpoint(attestation, holder.publicKey, expected, now)).toBeUndefined();
	}
});

test("a checkpoint signed for 400 days by a helper whose clock runs up to five minutes ahead is accepted", () => {
	let holder = key();
	let { document, chain, generation, baseId, turn } = checkpoint;
	let expected = { document, chain, generation, baseId, turn };
	let days400 = 400 * 24 * 60 * 60_000;
	for (let ahead of [0, 1, 4 * 60_000 + 59_000, 5 * 60_000]) {
		let signed = holder.sign("checkpoint", now + ahead + days400, checkpoint);
		expect(verifyCheckpoint(signed, holder.publicKey, expected, now), `${ahead} ms ahead`)
			.toMatchObject(checkpoint);
	}
	for (let ahead of [5 * 60_000 + 1, 5 * 60_000 + 1_000]) {
		let signed = holder.sign("checkpoint", now + ahead + days400, checkpoint);
		expect(verifyCheckpoint(signed, holder.publicKey, expected, now), `${ahead} ms ahead`)
			.toBeUndefined();
	}
});

test("a memory checkpoint is accepted with its whole memory set, and refused with part of it or anything more", () => {
	let holder = key();
	let { document, chain, generation, baseId, turn } = checkpoint;
	let expected = { document, chain, generation, baseId, turn };
	let memory = {
		memory: { digest: "6".repeat(64), bytes: 24 * 2 ** 30 },
		state: { digest: "7".repeat(64), bytes: 2_000_000 },
		config: { digest: "8".repeat(64) },
		parent: null,
		compat: {
			cpuModel: null,
			cpuFeatures: null,
			vmm: "b".repeat(64),
			firmware: "c".repeat(64),
			toolsDisk: null,
			memoryBytes: 24 * 2 ** 30,
			snapshotFormat: 1,
			devices: "f".repeat(64),
		},
		terminal: true,
	};
	let signed = holder.sign("checkpoint", now + 10_000, { ...checkpoint, ...memory });
	let verified = verifyCheckpoint(signed, holder.publicKey, expected, now);
	expect(verified).toMatchObject({ ...checkpoint, memory });
	// A turn-end checkpoint is accepted too: it is recorded, never resumed.
	let turnEnd = holder.sign("checkpoint", now + 10_000, {
		...checkpoint,
		...memory,
		terminal: false,
	});
	expect(verifyCheckpoint(turnEnd, holder.publicKey, expected, now)?.memory?.terminal).toBe(false);
	// A disk-only checkpoint carries no memory.
	expect(
		verifyCheckpoint(
			holder.sign("checkpoint", now + 10_000, checkpoint),
			holder.publicKey,
			expected,
			now,
		),
	)
		.not.toHaveProperty("memory");
	for (let field of Object.keys(memory)) {
		let { [field as keyof typeof memory]: _, ...partial } = memory;
		let attestation = holder.sign("checkpoint", now + 10_000, { ...checkpoint, ...partial });
		expect(verifyCheckpoint(attestation, holder.publicKey, expected, now), field).toBeUndefined();
	}
	let wrongs: Record<string, CanonicalValue>[] = [
		{ extra: 1 },
		{ memory: { ...memory.memory, extra: 1 } },
		{ compat: { ...memory.compat, baseImage: "d".repeat(64) } },
		{ terminal: "yes" },
		{ parent: 0 },
	];
	for (let wrong of wrongs) {
		let attestation = holder.sign("checkpoint", now + 10_000, {
			...checkpoint,
			...memory,
			...wrong,
		});
		expect(verifyCheckpoint(attestation, holder.publicKey, expected, now), JSON.stringify(wrong))
			.toBeUndefined();
	}
});
