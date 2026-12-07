#!/usr/bin/env bun
/**
 * Writes `apps/server/src/snapshot-store/atomic-encryption-vectors.fixture.json`: objects sealed by
 * the snapshot engine's own encryption functions, from the exact Atomic version Chopin installs.
 * `encrypted-objects.test.ts` reads them with Chopin's decoder, and fails while the installed
 * `@bastani/atomic` is another version. Run this whenever Chopin moves to another one:
 *
 *   git -C ATOMIC_CHECKOUT checkout VERSION   # the tag named exactly as the version Chopin installs
 *   (cd ATOMIC_CHECKOUT && bun install && bun run build)
 *   bun scripts/snapshot-encryption-vectors.ts ATOMIC_CHECKOUT
 *
 * It refuses a checkout that isn't at that tag. It doesn't import the checkout's files, whatever its
 * working tree holds: it exports the tag's `packages/coding-agent/src` afresh into a folder inside the
 * checkout and imports the engine from there, so the checkout gives only the installed dependencies.
 * The keys are made here from fixed labels for these vectors alone; no real key is ever used.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const ROOT = dirname(import.meta.dir);
const OUT = join(ROOT, "apps/server/src/snapshot-store/atomic-encryption-vectors.fixture.json");
const ENCRYPTION = "packages/coding-agent/src/core/snapshot-storage";

let checkout = process.argv[2];
if (!checkout) {
	console.error("Usage: bun scripts/snapshot-encryption-vectors.ts ATOMIC_CHECKOUT");
	process.exit(2);
}
checkout = resolve(checkout);

/** The version of `@bastani/atomic` the server installs: the nearest package.json above its entry that is its own. */
function installedVersion(): string {
	let entry = Bun.resolveSync("@bastani/atomic", join(ROOT, "apps/server"));
	for (let folder = dirname(entry); folder !== dirname(folder); folder = dirname(folder)) {
		let file = join(folder, "package.json");
		let found = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
		if (found?.name === "@bastani/atomic") return found.version;
	}
	throw new Error(`No package.json of @bastani/atomic above ${entry}`);
}
let installed = installedVersion();

let git = (...args: string[]) =>
	execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();
let commit = git("rev-parse", `refs/tags/${installed}^{commit}`);
let atomicPackage = JSON.parse(git("show", `${commit}:packages/coding-agent/package.json`));
let refusal = atomicPackage.name !== "@bastani/atomic" || atomicPackage.version !== installed
	? `its tag ${installed} has ${atomicPackage.name} ${atomicPackage.version} in packages/coding-agent`
	: git("rev-parse", "HEAD") !== commit
	? `it isn't at tag ${installed} (${commit}), so its installed dependencies aren't that tag's`
	: undefined;
if (refusal) {
	console.error(
		`${checkout} can't make the vectors for @bastani/atomic ${installed}, which Chopin installs: ${refusal}.`,
	);
	process.exit(1);
}

// The tag's own bytes, never the working tree's: inside the checkout, so its dependencies resolve.
let exported = mkdtempSync(join(checkout, ".chopin-vectors-"));
process.on("exit", () => rmSync(exported, { recursive: true, force: true }));
execFileSync("tar", ["-x", "-C", exported], {
	input: execFileSync("git", ["-C", checkout, "archive", commit, "packages/coding-agent/src"], {
		maxBuffer: 1 << 30,
	}),
});
/** The engine's keys and the functions of `encryption.ts` used here, as the tag declares them. */
type Keys = { contentKey: Uint8Array; nameKey: Uint8Array; keyId: Uint8Array };
let engine: {
	deriveSnapshotEncryptionKeys(key: Uint8Array): Keys;
	keyedDataObjectKey(nameKey: Uint8Array, sha256: string): string;
	encryptSnapshotPayload(
		name: string,
		plaintext: Uint8Array,
		sha256: string,
		keys: Keys,
	): Uint8Array;
	decryptSnapshotPayload(
		name: string,
		envelope: Uint8Array,
		sha256: string | undefined,
		keys: Keys,
		storageUrl: string,
	): Uint8Array;
} = await import(join(exported, ENCRYPTION, "encryption.ts"));
let { SnapshotStoreError }: {
	SnapshotStoreError: abstract new(...args: never[]) => Error & { code: string };
} = await import(join(exported, ENCRYPTION, "errors.ts"));

/** A 32-byte key made for these vectors alone, from `label`. */
let testKey = (label: string) =>
	createHash("sha256").update(`chopin snapshot encryption vectors: ${label}`).digest();
let sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
let hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
let base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

let dataKey = testKey("data key");
let otherDataKey = testKey("another data key");
let keys = engine.deriveSnapshotEncryptionKeys(dataKey);
let otherKeys = engine.deriveSnapshotEncryptionKeys(otherDataKey);

/** The engine's own decryption of `envelope` as `name`: its plaintext, or the code it refused with. */
function engineOpens(name: string, envelope: Uint8Array, under = keys, expected?: string) {
	try {
		return { plaintext: engine.decryptSnapshotPayload(name, envelope, expected, under, "vectors") };
	} catch (error) {
		if (error instanceof SnapshotStoreError) return { refused: error.code };
		throw error;
	}
}

let blob = new TextEncoder().encode("a data object the snapshot engine stores encrypted\n");
let blobSha = sha256(blob);
let address = `data/sha256/${blobSha.slice(0, 2)}/${blobSha}`;
let blobEnvelope = engine.encryptSnapshotPayload(address, blob, blobSha, keys);
let otherAddresses = ["ab" + "c".repeat(62), "12" + "3".repeat(62)].map(sha =>
	`data/sha256/${sha.slice(0, 2)}/${sha}`
);

let manifestName = "manifests/snap-0123456789abcdef0123456789abcdef.json";
let manifest = JSON.stringify({
	snapshotId: "snap-0123456789abcdef0123456789abcdef",
	blobs: [address, ...otherAddresses],
	diff: { chunks: [{ dataKey: address }] },
});
let manifestBytes = new TextEncoder().encode(manifest);
let envelope = engine.encryptSnapshotPayload(manifestName, manifestBytes, "", keys);
let opened = engineOpens(manifestName, envelope);
let blobOpened = engineOpens(address, blobEnvelope, keys, blobSha);
if (
	!opened.plaintext || Buffer.from(opened.plaintext).toString("utf8") !== manifest
	|| !blobOpened.plaintext || sha256(blobOpened.plaintext) !== blobSha
) {
	throw new Error("The engine doesn't open what it sealed");
}

let changed = (edit: (bytes: Buffer) => void) => {
	let bytes = Buffer.from(envelope);
	edit(bytes);
	return bytes;
};
let refusals = [
	{
		case: "a manifest sealed under another data key",
		name: manifestName,
		envelope,
		dataKey: "other",
	},
	{
		case: "a manifest read under another object's name",
		name: "manifests/snap-fedcba9876543210fedcba9876543210.json",
		envelope,
	},
	{ case: "a data object read as a manifest", name: manifestName, envelope: blobEnvelope },
	{
		case: "a manifest cut short inside its header",
		name: manifestName,
		envelope: envelope.subarray(0, 30),
	},
	{
		case: "a manifest cut short by a byte",
		name: manifestName,
		envelope: envelope.subarray(0, -1),
	},
	{
		case: "a manifest with a flipped byte in its tag",
		name: manifestName,
		envelope: changed(bytes => {
			bytes[8 + 8 + 12] = bytes[8 + 8 + 12]! ^ 1;
		}),
	},
	{
		case: "a manifest with a flipped byte in its ciphertext",
		name: manifestName,
		envelope: changed(bytes => {
			bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
		}),
	},
	{
		case: "an envelope of an unknown version (ATENC3)",
		name: manifestName,
		envelope: changed(bytes => {
			bytes[5] = 0x33;
		}),
	},
	{
		case: "an envelope of the earlier version (ATENC1)",
		name: manifestName,
		envelope: changed(bytes => {
			bytes[5] = 0x31;
		}),
	},
	{ case: "a manifest that isn't an envelope", name: manifestName, envelope: manifestBytes },
].map(({ dataKey: which, ...refusal }) => {
	let read = engineOpens(refusal.name, refusal.envelope, which === "other" ? otherKeys : keys);
	if (!read.refused) throw new Error(`The engine opens ${refusal.case}`);
	return {
		...refusal,
		envelope: base64(refusal.envelope),
		dataKey: which === "other" ? "otherDataKey" : "dataKey",
		engineRefuses: read.refused,
	};
});

let vectors = {
	regenerate: "bun scripts/snapshot-encryption-vectors.ts ATOMIC_CHECKOUT",
	atomic: { package: "@bastani/atomic", version: installed, tag: installed, commit },
	keys: {
		dataKey: hex(dataKey),
		otherDataKey: hex(otherDataKey),
		contentKey: hex(keys.contentKey),
		nameKey: hex(keys.nameKey),
		keyId: hex(keys.keyId),
	},
	manifest: { name: manifestName, plaintext: manifest, envelope: base64(envelope) },
	dataObject: {
		address,
		storedName: engine.keyedDataObjectKey(keys.nameKey, blobSha),
		envelope: base64(blobEnvelope),
	},
	storedNames: Object.fromEntries(
		otherAddresses.map(name => [name, engine.keyedDataObjectKey(keys.nameKey, name.slice(-64))]),
	),
	refusals,
};
writeFileSync(OUT, `${JSON.stringify(vectors, null, "\t")}\n`);
console.log(`Wrote ${OUT} from @bastani/atomic ${installed} (tag ${installed}, ${commit}).`);
