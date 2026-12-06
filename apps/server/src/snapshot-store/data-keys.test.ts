import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { userAndChannel } from "../storage/contract-support";
import { MemoryStorage } from "../storage/memory/adapter";
import {
	checkSnapshotDeployment,
	keyVaultWrapper,
	localWrapper,
	memoryKeyId,
	readSnapshotSecret,
	snapshotBaseKeyContext,
	snapshotKeyContext,
	SnapshotKeys,
	snapshotKeyWrapper,
} from "./data-keys";

const SECRET = new Uint8Array(32).fill(1);
const NEXT = new Uint8Array(32).fill(2);
const KEY = new Uint8Array(32).fill(9);

describe("a local wrapping key", () => {
	test("opens a data key only for the document, purpose and version it was wrapped for", async () => {
		let wrapper = localWrapper(SECRET);
		let context = snapshotKeyContext("doc", "disk", 1);
		let { wrapperId, wrapped } = await wrapper.wrap(KEY, context);
		expect(wrapperId).toMatch(/^local:[0-9a-f]{16}$/);
		expect(Buffer.from(wrapped).includes(Buffer.from(KEY))).toBe(false);
		expect(await wrapper.unwrap(wrapped, wrapperId, context)).toEqual(KEY);
		for (
			let other of [
				snapshotKeyContext("other", "disk", 1),
				snapshotKeyContext("doc", "memory", 1),
				snapshotKeyContext("doc", "disk", 2),
			]
		) {
			await expect(wrapper.unwrap(wrapped, wrapperId, other)).rejects.toThrow(
				"isn't this document's",
			);
		}
	});

	test("rotates: the next secret opens what the previous one wrapped, and only today's is current", async () => {
		let context = snapshotKeyContext("doc", "disk", 1);
		let old = await localWrapper(SECRET).wrap(KEY, context);
		let rotated = localWrapper(NEXT, [SECRET]);
		expect(await rotated.unwrap(old.wrapped, old.wrapperId, context)).toEqual(KEY);
		expect(rotated.current(old.wrapperId)).toBe(false);
		expect(rotated.current((await rotated.wrap(KEY, context)).wrapperId)).toBe(true);
		await expect(localWrapper(NEXT).unwrap(old.wrapped, old.wrapperId, context)).rejects.toThrow(
			"Set SNAPSHOT_PREVIOUS_KEY_FILE",
		);
	});
});

describe("a Key Vault wrapping key", () => {
	/** A Key Vault key that wraps by returning its input, as RSA-OAEP would hide it. */
	function vault() {
		let version = 1;
		return {
			id: { url: "https://v.vault.azure.net/keys/k", host: "v.vault.azure.net", name: "k" },
			rotate: () => void version++,
			wrap: async (_algorithm: string, key: Uint8Array) => ({
				keyId: `https://v.vault.azure.net/keys/k/${String(version).padStart(32, "0")}`,
				value: new Uint8Array(key),
			}),
			unwrap: async (_algorithm: string, wrapped: Uint8Array, keyId: string) => ({
				keyId,
				value: new Uint8Array(wrapped),
			}),
		};
	}

	test("checks Key Vault gave back this row's key before it is used, and knows a rotated version", async () => {
		let key = vault();
		let wrapper = keyVaultWrapper(key as never);
		let context = snapshotKeyContext("doc", "disk", 1);
		expect(wrapper.current("anything")).toBeUndefined();
		let { wrapperId, wrapped } = await wrapper.wrap(KEY, context);
		expect(await wrapper.unwrap(wrapped, wrapperId, context)).toEqual(KEY);
		await expect(
			wrapper.unwrap(wrapped, wrapperId, snapshotKeyContext("other", "disk", 1)),
		).rejects.toThrow("isn't this document's");
		expect(wrapper.current(wrapperId)).toBe(true);
		key.rotate();
		await wrapper.wrap(KEY, context);
		expect(wrapper.current(wrapperId)).toBe(false);
	});
});

describe("the settings", () => {
	test("read a 32-byte secret as raw bytes, hex or base64, and refuse anything else with the fix", async () => {
		let folder = await mkdtemp(join(tmpdir(), "snapshot-secret-"));
		try {
			let path = join(folder, "key");
			for (
				let written of [
					Buffer.from(SECRET),
					Buffer.from(SECRET).toString("hex") + "\n",
					Buffer.from(SECRET).toString("base64"),
				]
			) {
				await writeFile(path, written);
				expect(readSnapshotSecret(path, "SNAPSHOT_KEY_FILE")).toEqual(SECRET);
			}
			await writeFile(path, "too short");
			expect(() => readSnapshotSecret(path, "SNAPSHOT_KEY_FILE")).toThrow(
				"SNAPSHOT_KEY_FILE must hold a 32-byte secret: 32 raw bytes, 64 hex digits, or base64. Make one with: openssl rand -hex 32",
			);
			expect(() => readSnapshotSecret(join(folder, "missing"), "SNAPSHOT_KEY_FILE")).toThrow(
				"SNAPSHOT_KEY_FILE names a file Chopin can't read (ENOENT)",
			);
		} finally {
			await rm(folder, { recursive: true, force: true });
		}
	});

	test("turn encryption on with exactly one wrapping key, and leave it off with none", async () => {
		let folder = await mkdtemp(join(tmpdir(), "snapshot-secret-"));
		try {
			let file = join(folder, "key");
			await writeFile(file, Buffer.from(SECRET).toString("hex"));
			let vault = "https://v.vault.azure.net/keys/k";
			// No wrapping key: encryption is off.
			expect(snapshotKeyWrapper({})).toBeUndefined();
			// One set but blank, as a deployment that rendered it empty would: refused, never off.
			for (let name of ["SNAPSHOT_KEY_VAULT_KEY", "SNAPSHOT_KEY_FILE"]) {
				for (let blank of ["", "  \t"]) {
					expect(() => snapshotKeyWrapper({ [name]: blank })).toThrow(
						`${name} is set but empty. Unset it to leave snapshot encryption off, or set it to the wrapping key`,
					);
				}
			}
			// A wrapping key alone turns it on.
			expect(snapshotKeyWrapper({ SNAPSHOT_KEY_FILE: file })).toBeDefined();
			expect(snapshotKeyWrapper({ SNAPSHOT_KEY_VAULT_KEY: vault })).toBeDefined();
			expect(() => snapshotKeyWrapper({ SNAPSHOT_KEY_FILE: file, SNAPSHOT_KEY_VAULT_KEY: vault }))
				.toThrow("Set only one of SNAPSHOT_KEY_VAULT_KEY and SNAPSHOT_KEY_FILE");
			expect(() =>
				snapshotKeyWrapper({ SNAPSHOT_KEY_VAULT_KEY: vault, SNAPSHOT_PREVIOUS_KEY_FILE: file })
			).toThrow("a Key Vault key rotates by its versions");
			// A rotation's previous secret with no current one: nothing to rotate to.
			expect(() => snapshotKeyWrapper({ SNAPSHOT_PREVIOUS_KEY_FILE: file })).toThrow(
				"SNAPSHOT_PREVIOUS_KEY_FILE rotates SNAPSHOT_KEY_FILE away from that secret: set SNAPSHOT_KEY_FILE to the new secret too, or unset SNAPSHOT_PREVIOUS_KEY_FILE",
			);
		} finally {
			await rm(folder, { recursive: true, force: true });
		}
	});

	test("refuse a Key Vault key pinned to one version, which a new version would never rotate", () => {
		let on = (key: string) => () => snapshotKeyWrapper({ SNAPSHOT_KEY_VAULT_KEY: key });
		expect(on(`https://v.vault.azure.net/keys/k/${"a".repeat(32)}`)).toThrow(
			"SNAPSHOT_KEY_VAULT_KEY names a version of its key: drop the /VERSION part, as in https://VAULT.vault.azure.net/keys/NAME.",
		);
		expect(on("https://v.example.com/keys/k")).toThrow(
			"SNAPSHOT_KEY_VAULT_KEY must be a Key Vault key identifier without a version, such as https://VAULT.vault.azure.net/keys/NAME",
		);
	});

	test("refuse a rotation whose previous secret is the current one, as after overwriting it", async () => {
		let folder = await mkdtemp(join(tmpdir(), "snapshot-secret-"));
		try {
			let file = join(folder, "key");
			let copy = join(folder, "copy");
			await writeFile(file, Buffer.from(SECRET).toString("hex"));
			await writeFile(copy, Buffer.from(SECRET).toString("base64"));
			for (let previous of [file, copy]) {
				expect(() =>
					snapshotKeyWrapper({
						SNAPSHOT_KEY_FILE: file,
						SNAPSHOT_PREVIOUS_KEY_FILE: previous,
					})
				).toThrow(
					`SNAPSHOT_PREVIOUS_KEY_FILE holds the same secret as SNAPSHOT_KEY_FILE, so nothing rotates. Set it to the file of the secret you rotate away from: move that secret aside before you make a new one (mv ${file} ${file}.previous), then set SNAPSHOT_PREVIOUS_KEY_FILE=${file}.previous`,
				);
			}
			await writeFile(copy, Buffer.alloc(32, 9).toString("hex"));
			expect(
				snapshotKeyWrapper({
					SNAPSHOT_KEY_FILE: file,
					SNAPSHOT_PREVIOUS_KEY_FILE: copy,
				}),
			).toBeDefined();
		} finally {
			await rm(folder, { recursive: true, force: true });
		}
	});
});

describe("documents' data keys", () => {
	test("are made once per document and purpose, and the same key opens each time", async () => {
		let storage = new MemoryStorage();
		let { channelId: document, lease } = await userAndChannel(storage);
		let keys = new SnapshotKeys(localWrapper(SECRET), storage.machines);
		let [first, racing] = await Promise.all([
			keys.key(lease, document, "disk"),
			keys.key(lease, document, "disk"),
		]);
		expect(first.version).toBe(1);
		expect(racing.key).toEqual(first.key);
		expect((await keys.key(lease, document, "disk")).key).toEqual(first.key);
		expect((await keys.memoryWriteKey(lease, document, "M_a")).key).not.toEqual(first.key);
		await expect(keys.key(lease, "gone", "disk")).rejects.toThrow("The document is gone");
	});

	test("move under a rotated wrapping key without changing, and still open there", async () => {
		let storage = new MemoryStorage();
		let { channelId: document, lease } = await userAndChannel(storage);
		let before = await new SnapshotKeys(localWrapper(SECRET), storage.machines).key(
			lease,
			document,
			"disk",
		);
		let rotated = new SnapshotKeys(localWrapper(NEXT, [SECRET]), storage.machines);
		expect(await rotated.rewrap(lease)).toBe(1);
		expect(await rotated.rewrap(lease)).toBe(0);
		let kept = (await storage.machines.snapshotKey(document, "disk"))!;
		expect(localWrapper(NEXT).current(kept.wrapperId)).toBe(true);
		expect(
			(await new SnapshotKeys(localWrapper(NEXT), storage.machines).key(lease, document, "disk"))
				.key,
		)
			.toEqual(before.key);
	});
});

describe("a runner's memory write key", () => {
	let counting = () => {
		let local = localWrapper(SECRET);
		let wraps = 0;
		return {
			wrapper: {
				...local,
				wrap: (key: Uint8Array, context: string) => (wraps++, local.wrap(key, context)),
			},
			wraps: () => wraps,
		};
	};

	test("is issued past a memory key kept with no runner it was issued to", async () => {
		let storage = new MemoryStorage();
		let { channelId: document, lease } = await userAndChannel(storage);
		await storage.machines.addSnapshotKey(lease, {
			document,
			purpose: "memory",
			version: 1,
			wrapperId: "local:test",
			wrapped: new Uint8Array(48).fill(1),
		});
		let keys = new SnapshotKeys(localWrapper(SECRET), storage.machines);
		expect((await keys.memoryWriteKey(lease, document, "M_a")).version).toBe(2);
	});

	test("names its key by the ID the engine reports, which reveals nothing of it", () => {
		// The engine's published vector: key bytes 00 01 … 1f.
		expect(memoryKeyId(Uint8Array.from({ length: 32 }, (_, i) => i))).toBe("af794d8c2307fe97");
	});

	test("comes with its own place for the image, the same on every wake of the lease", async () => {
		let storage = new MemoryStorage();
		let { channelId: document, lease } = await userAndChannel(storage);
		let keys = new SnapshotKeys(localWrapper(SECRET), storage.machines);
		let first = await keys.memoryWriteKey(lease, document, "M_a");
		expect(first.snapshotId).toMatch(/^mem-[0-9a-f]{32}$/);
		expect((await keys.memoryWriteKey(lease, document, "M_a")).snapshotId).toBe(first.snapshotId);
		expect((await keys.memoryWriteKey(lease, document, "M_b")).snapshotId).not.toBe(
			first.snapshotId,
		);
	});

	test("refuses a runner whose key was used up, without wrapping one, as used up", async () => {
		let storage = new MemoryStorage();
		let { channelId: document, lease } = await userAndChannel(storage);
		let { wrapper, wraps } = counting();
		let keys = new SnapshotKeys(wrapper, storage.machines);
		let issued = await keys.memoryWriteKey(lease, document, "M_gone");
		expect((await keys.memoryWriteKey(lease, document, "M_gone")).key).toEqual(issued.key);
		// A runner no longer there can't save under it: the sweep erases its key.
		expect(await storage.machines.eraseUnresumableMemoryKeys(lease)).toBe(1);
		let before = wraps();
		await expect(keys.memoryWriteKey(lease, document, "M_gone")).rejects.toThrow(
			"This runner's memory key was used up, so its lease can't save memory again.",
		);
		expect(wraps()).toBe(before);
	});

	test("refuses a document that is gone as gone, wrapping once", async () => {
		let storage = new MemoryStorage();
		let { lease } = await userAndChannel(storage);
		let { wrapper, wraps } = counting();
		await expect(new SnapshotKeys(wrapper, storage.machines).memoryWriteKey(lease, "gone", "M_a"))
			.rejects
			.toThrow("The document is gone.");
		expect(wraps()).toBe(1);
	});
});

describe("repositories' base keys", () => {
	test("are made once per repository, under one deployment ID, and open only for their repository and deployment", async () => {
		let storage = new MemoryStorage();
		let { lease } = await userAndChannel(storage);
		let wrapper = localWrapper(SECRET);
		let [first, racing] = await Promise.all([
			new SnapshotKeys(wrapper, storage.machines).baseKey(lease, "R_one"),
			new SnapshotKeys(wrapper, storage.machines).baseKey(lease, "R_one"),
		]);
		expect(first.version).toBe(1);
		expect(racing.key).toEqual(first.key);
		let keys = new SnapshotKeys(wrapper, storage.machines);
		expect((await keys.baseKey(lease, "R_one")).key).toEqual(first.key);
		expect((await keys.baseKey(lease, "R_two")).key).not.toEqual(first.key);
		let deployment = (await storage.machines.snapshotDeployment()).id!;
		expect(deployment).toMatch(/^[0-9a-f-]{36}$/);
		let kept = (await storage.machines.snapshotBaseKey("R_one"))!;
		expect(Buffer.from(kept.wrapped).includes(Buffer.from(first.key))).toBe(false);
		expect(
			await wrapper.unwrap(
				kept.wrapped,
				kept.wrapperId,
				snapshotBaseKeyContext(deployment, "R_one", 1),
			),
		)
			.toEqual(first.key);
		await expect(
			wrapper.unwrap(kept.wrapped, kept.wrapperId, snapshotBaseKeyContext(deployment, "R_two", 1)),
		).rejects.toThrow("isn't this document's");
		await expect(
			wrapper.unwrap(kept.wrapped, kept.wrapperId, snapshotBaseKeyContext("another", "R_one", 1)),
		).rejects.toThrow("isn't this document's");
	});

	test("move under a rotated wrapping key without changing", async () => {
		let storage = new MemoryStorage();
		let { lease } = await userAndChannel(storage);
		let before = await new SnapshotKeys(localWrapper(SECRET), storage.machines).baseKey(
			lease,
			"R_one",
		);
		let next = new Uint8Array(32).fill(2);
		let rotated = new SnapshotKeys(localWrapper(next, [SECRET]), storage.machines);
		expect(await rotated.rewrap(lease)).toBe(1);
		let today = (await localWrapper(next).wrap(new Uint8Array(32), "probe")).wrapperId;
		expect(await storage.machines.snapshotBaseKeysToRewrap(today, 10)).toEqual([]);
		expect(
			(await new SnapshotKeys(localWrapper(next), storage.machines).baseKey(lease, "R_one")).key,
		)
			.toEqual(before.key);
	});

	test("start where only documents' keys are kept, as before base keys, and mint the deployment ID with the next key", async () => {
		let storage = new MemoryStorage();
		let { channelId, lease } = await userAndChannel(storage);
		// As a database from before base keys: a document's key, and no deployment ID.
		await storage.machines.addSnapshotKey(lease, {
			document: channelId,
			purpose: "disk",
			version: 1,
			wrapperId: "local:aaaaaaaaaaaaaaaa",
			wrapped: new Uint8Array([1]),
		});
		await checkSnapshotDeployment(storage.machines);
		expect(await storage.machines.snapshotDeployment()).toEqual({ baseKeys: false });
		let keys = new SnapshotKeys(localWrapper(SECRET), storage.machines);
		let other = (await userAndChannel(storage)).channelId;
		await keys.key(lease, other, "disk");
		let deployment = (await storage.machines.snapshotDeployment()).id;
		expect(deployment).toMatch(/^[0-9a-f-]{36}$/);
		await keys.baseKey(lease, "R_one");
		expect((await storage.machines.snapshotDeployment()).id).toBe(deployment!);
	});

	test("refuse to start, and to open or make a base key, where a base key is kept but the deployment ID is lost", async () => {
		let storage = new MemoryStorage();
		let { lease } = await userAndChannel(storage);
		await checkSnapshotDeployment(storage.machines);
		// As after a partial restore: a repository's base key, and no deployment ID.
		await storage.machines.addSnapshotBaseKey(lease, {
			repositoryId: "R_one",
			version: 1,
			wrapperId: "local:aaaaaaaaaaaaaaaa",
			wrapped: new Uint8Array([1]),
		});
		await expect(checkSnapshotDeployment(storage.machines)).rejects.toThrow(
			"Chopin's database keeps repositories' snapshot base keys (snapshot_base_keys) but not the deployment ID they are bound to (snapshot_deployment): a new ID would leave every base unreadable. Restore snapshot_deployment from the backup this database came from.",
		);
		let keys = new SnapshotKeys(localWrapper(SECRET), storage.machines);
		for (let repository of ["R_one", "R_two"]) {
			await expect(keys.baseKey(lease, repository)).rejects.toThrow(
				"not the deployment ID they are bound to (snapshot_deployment)",
			);
		}
	});
});
