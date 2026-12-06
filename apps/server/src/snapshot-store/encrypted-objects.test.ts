import { describe, expect, test } from "bun:test";
import { hkdfSync } from "node:crypto";

import { objectKeys, openObject, storedName } from "./encrypted-objects";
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
