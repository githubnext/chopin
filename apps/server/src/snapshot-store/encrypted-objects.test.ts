import { describe, expect, test } from "bun:test";
import { hkdfSync } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import VECTORS from "./atomic-encryption-vectors.fixture.json";
import { ENVELOPE_BYTES, objectKeys, openObject, storedName } from "./encrypted-objects";
import { ENGINE } from "./encrypted-objects.test-fixtures";

describe("objects the snapshot engine stores encrypted", () => {
	test("derive keys as RFC 5869's HKDF-SHA256 does with no salt", () => {
		// RFC 5869, test case 3: a 22-byte key, no salt and no info.
		let okm = hkdfSync("sha256", Buffer.alloc(22, 0x0b), new Uint8Array(0), new Uint8Array(0), 42);
		expect(Buffer.from(okm).toString("hex")).toBe(
			"8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8",
		);
		expect(objectKeys(Buffer.from(ENGINE.key, "hex")).keyId.toString("hex")).toBe(ENGINE.keyId);
	});

	test("open a manifest the engine sealed, and only under its own name and key", () => {
		let keys = objectKeys(Buffer.from(ENGINE.key, "hex"));
		let envelope = Buffer.from(ENGINE.envelope, "base64");
		expect(openObject(ENGINE.manifestKey, envelope, keys)?.toString("utf8")).toBe(ENGINE.manifest);
		expect(openObject("manifests/snap-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.json", envelope, keys))
			.toBeUndefined();
		expect(openObject(ENGINE.manifestKey, envelope, objectKeys(Buffer.alloc(32, 1))))
			.toBeUndefined();
		let changed = Buffer.from(envelope);
		changed[changed.length - 1]! ^= 1;
		expect(openObject(ENGINE.manifestKey, changed, keys)).toBeUndefined();
		expect(openObject(ENGINE.manifestKey, Buffer.from(ENGINE.manifest), keys)).toBeUndefined();
	});

	test("name each data object as the engine stores it, and leave every other name as it is", () => {
		let keys = objectKeys(Buffer.from(ENGINE.key, "hex"));
		for (let [address, stored] of Object.entries(ENGINE.keyed)) {
			expect(storedName(address, keys)).toBe(stored);
		}
		expect(storedName("manifests/snap-x.json", keys)).toBe("manifests/snap-x.json");
		expect(storedName("data/sha256/ff/ab" + "c".repeat(62), keys)).toBe(
			"data/sha256/ff/ab" + "c".repeat(62),
		);
	});
});

/**
 * The snapshot engine's own encryption functions, at the exact `@bastani/atomic` version Chopin
 * installs, sealed `atomic-encryption-vectors.fixture.json` (`scripts/snapshot-encryption-vectors.ts`,
 * from a checkout of that version's tag, with keys made for the vectors alone). Chopin reads them with
 * its own decoder, as the engine does.
 */
describe("objects sealed by the snapshot engine Chopin installs", () => {
	test("the vectors are the installed engine's", () => {
		// The nearest package.json above the package's entry that is its own, wherever it is installed.
		let entry = Bun.resolveSync("@bastani/atomic", import.meta.dir);
		let installed: string | undefined;
		for (
			let folder = dirname(entry);
			!installed && folder !== dirname(folder);
			folder = dirname(folder)
		) {
			let file = join(folder, "package.json");
			let found = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
			if (found?.name === "@bastani/atomic") installed = found.version;
		}
		expect(installed, `No package.json of @bastani/atomic above ${entry}`).toBeDefined();
		expect(
			installed,
			`Chopin installs @bastani/atomic ${installed}, but the vectors are ${VECTORS.atomic.version}'s. Check out Atomic's tag ${installed}, install and build it, then run: ${VECTORS.regenerate}`,
		).toBe(VECTORS.atomic.version);
	});

	let keys = objectKeys(Buffer.from(VECTORS.keys.dataKey, "hex"));

	test("derive the engine's keys from a document's data key", () => {
		expect({
			contentKey: keys.contentKey.toString("hex"),
			nameKey: keys.nameKey.toString("hex"),
			keyId: keys.keyId.toString("hex"),
		}).toEqual({
			contentKey: VECTORS.keys.contentKey,
			nameKey: VECTORS.keys.nameKey,
			keyId: VECTORS.keys.keyId,
		});
	});

	test("open a manifest the engine sealed", () => {
		let envelope = Buffer.from(VECTORS.manifest.envelope, "base64");
		expect(openObject(VECTORS.manifest.name, envelope, keys)?.toString("utf8")).toBe(
			VECTORS.manifest.plaintext,
		);
	});

	test("name each data object as the engine stores it", () => {
		let { address, storedName: stored, envelope } = VECTORS.dataObject;
		expect(storedName(address, keys)).toBe(stored);
		for (let [name, keyed] of Object.entries(VECTORS.storedNames)) {
			expect(storedName(name, keys)).toBe(keyed);
		}
		// Chopin opens no data object, but its envelope names the same key the manifest's does.
		let sealed = Buffer.from(envelope, "base64");
		expect(sealed.length).toBeGreaterThan(ENVELOPE_BYTES);
		expect(sealed.subarray(8, 16).toString("hex")).toBe(VECTORS.keys.keyId);
	});

	for (let refusal of VECTORS.refusals) {
		test(`open nothing the engine refuses: ${refusal.case}`, () => {
			expect(refusal.engineRefuses).toMatch(/^(corrupt|invalid-setting)$/);
			let key = refusal.dataKey === "otherDataKey"
				? VECTORS.keys.otherDataKey
				: VECTORS.keys.dataKey;
			let under = objectKeys(Buffer.from(key, "hex"));
			expect(openObject(refusal.name, Buffer.from(refusal.envelope, "base64"), under))
				.toBeUndefined();
		});
	}
});
