import { snapshotObject } from "./snapshot-json";

const HELPER_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const STORAGE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const CHAIN = /^planner-(?:0|[1-9][0-9]{0,15})$/;
const BLOB_HOST = /^[a-z0-9]{3,24}\.blob\.core\.windows\.net$/;
const KEY_ID = /^[a-f0-9]{16}$/;
const DIGEST = /^[a-f0-9]{64}$/;

export const MEMORY_REFUSALS = [
	"other-document",
	"not-terminal",
	"digest-mismatch",
	"already-restored",
	"bad-snapshot",
	"not-found",
	"state-unavailable",
	"config-mismatch",
	"compat-mismatch",
	"restore-failed",
	"restore-timeout",
	"fetch-failed",
	"apply-failed",
] as const;

export type MemoryRefusalCode = (typeof MEMORY_REFUSALS)[number];

export type RestoreCompatibility = {
	cpuFeatures: string | null;
	vmm: string;
	snapshotFormat: number;
	firmware: string;
	toolsDisk: string | null;
	devices: string;
	memoryBytes: number;
};

export type SnapshotMemoryKey = {
	version: number;
	key: string;
	snapshotId: string;
};

export type SnapshotMemoryGrant =
	& (
		| { resume: "memory"; key: SnapshotMemoryKey }
		| { resume: "disk"; reason: { code: string; field?: string } }
	)
	& {
		writeKey?: SnapshotMemoryKey;
	};

const MEMORY_SNAPSHOT_ID = /^mem-[0-9a-f]{32}$/;
const REASON_CODE = /^[a-z][a-z0-9-]{0,63}$/;
const REASON_FIELD = /^[A-Za-z][A-Za-z0-9]{0,63}$/;

export type SignedImageRecord = { v: 1; keyId: string; payload: string; signature: string };
type Credential = { type: "azure-sas"; sas: string; expiresAt: string };
type StorageGrant = { url: string; host: string; credential: Credential };
export type SnapshotGrant = StorageGrant & {
	chain: string;
	generation: number;
	turn?: string;
	/**
	 * A person asked to restore the saved point `generation` names: the wake restores it and publishes
	 * it as the generation after `head`, Chopin's newest.
	 */
	rollback?: { head: number };
	memory?: SnapshotMemoryGrant;
	record: SignedImageRecord;
	recordExpiresAt: number;
	/**
	 * With Chopin's snapshot encryption on: the key the document's saved files are sealed under, and its
	 * repository's base key, which its base is sealed under, each with its version. The engine reads
	 * each from a private file for each command that needs it.
	 */
	encryption?: { disk: SnapshotKey; base: SnapshotKey };
	base: StorageGrant & {
		id: string;
		contentId: string;
		rawSha256: string;
		compactSha256: string;
		/** The repository commit the base was built from, where Chopin knows it. */
		commit?: string;
		record: SignedImageRecord;
	};
};
/** A 32-byte snapshot key Chopin handed out, and its version. */
export type SnapshotKey = { version: number; key: Uint8Array };

/**
 * A key as a wake or a base build job answers it, `{ version, key }` with the key in base64url: none
 * where it isn't one.
 */
export function readKey(value: unknown): SnapshotKey | undefined {
	let data = snapshotObject(value);
	if (!data || Object.keys(data).length !== 2) return undefined;
	let { version, key } = data;
	if (
		typeof version !== "number" || !Number.isSafeInteger(version) || version < 1
		|| typeof key !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(key)
	) return undefined;
	let bytes = Buffer.from(key, "base64url");
	return bytes.length === 32 ? { version, key: new Uint8Array(bytes) } : undefined;
}

export type SnapshotGrantResult =
	| { kind: "image"; grant: SnapshotGrant }
	| { kind: "legacy" }
	| {
		kind: "pending";
		reason: "settlement-pending" | "base-unavailable" | "store-unavailable" | "keys-unavailable";
		retryAfterMs?: number;
	};

function readRecord(value: unknown) {
	let envelope = snapshotObject(value);
	if (!envelope || Object.keys(envelope).length !== 4) return undefined;
	let { v, keyId, payload, signature } = envelope;
	if (
		v !== 1 || typeof keyId !== "string" || !KEY_ID.test(keyId)
		|| typeof payload !== "string" || !/^[A-Za-z0-9_-]{1,12288}$/.test(payload)
		|| typeof signature !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(signature)
	) return undefined;
	let fields: Record<string, unknown> | undefined;
	try {
		fields = snapshotObject(
			JSON.parse(
				new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(payload, "base64url")),
			),
		);
	} catch {
		return undefined;
	}
	if (
		!fields || fields.purpose !== "record" || typeof fields.expiresAt !== "number"
		|| !Number.isSafeInteger(fields.expiresAt) || fields.expiresAt <= Date.now()
		|| typeof fields.digest !== "string" || !DIGEST.test(fields.digest)
		|| typeof fields.helperKeyId !== "string" || !KEY_ID.test(fields.helperKeyId)
	) return undefined;
	return {
		envelope: { v, keyId, payload, signature } satisfies SignedImageRecord,
		fields,
		expiresAt: fields.expiresAt,
	};
}

function readStore(value: Record<string, unknown>) {
	let { url, host, credential } = value;
	if (typeof url !== "string" || typeof host !== "string" || !BLOB_HOST.test(host)) {
		return undefined;
	}
	let prefix = `https://${host}/`;
	if (!url.startsWith(prefix)) return undefined;
	let parts = url.slice(prefix.length).split("/");
	if (!parts.every(part => STORAGE_ID.test(part))) return undefined;
	let key = snapshotObject(credential);
	if (
		key?.type !== "azure-sas" || typeof key.sas !== "string" || !key.sas
		|| typeof key.expiresAt !== "string" || !(Date.parse(key.expiresAt) > Date.now())
	) return undefined;
	let storage: StorageGrant = {
		url,
		host,
		credential: { type: "azure-sas", sas: key.sas, expiresAt: key.expiresAt },
	};
	return { storage, parts };
}

function readKeyMaterial(value: unknown) {
	if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) return undefined;
	let bytes = Buffer.from(value, "base64url");
	return bytes.length === 32 && bytes.toString("base64url") === value ? value : undefined;
}

function readMemoryKey(value: unknown): SnapshotMemoryKey | undefined {
	let entry = snapshotObject(value);
	if (!entry) return undefined;
	let { version, key, snapshotId } = entry;
	let checkedKey = readKeyMaterial(key);
	if (
		typeof version !== "number" || !Number.isSafeInteger(version) || version < 1
		|| !checkedKey || typeof snapshotId !== "string" || !MEMORY_SNAPSHOT_ID.test(snapshotId)
	) return undefined;
	return { version, key: checkedKey, snapshotId };
}

function readMemoryGrant(value: unknown): SnapshotMemoryGrant | null | undefined {
	if (value === undefined) return null;
	let data = snapshotObject(value);
	if (!data) return undefined;
	let writeKey: SnapshotMemoryKey | undefined;
	if (data.writeKey !== undefined) {
		writeKey = readMemoryKey(data.writeKey);
		if (!writeKey) return undefined;
	}
	if (data.resume === "memory") {
		let keyEntry = snapshotObject(data.key);
		let checkedKey = readKeyMaterial(keyEntry?.key);
		if (
			!keyEntry || typeof keyEntry.version !== "number"
			|| !Number.isSafeInteger(keyEntry.version) || keyEntry.version < 1
			|| !checkedKey || typeof data.snapshotId !== "string"
			|| !MEMORY_SNAPSHOT_ID.test(data.snapshotId)
		) return undefined;
		return {
			resume: "memory",
			key: { version: keyEntry.version, key: checkedKey, snapshotId: data.snapshotId },
			...(writeKey ? { writeKey } : {}),
		};
	}
	if (data.resume === "disk") {
		let reason = snapshotObject(data.reason);
		if (
			!reason || typeof reason.code !== "string" || !REASON_CODE.test(reason.code)
			|| (reason.field !== undefined
				&& (typeof reason.field !== "string" || !REASON_FIELD.test(reason.field)))
		) return undefined;
		return {
			resume: "disk",
			reason: {
				code: reason.code,
				...(typeof reason.field === "string" ? { field: reason.field } : {}),
			},
			...(writeKey ? { writeKey } : {}),
		};
	}
	return undefined;
}

export function snapshotGrant(value: unknown, document: string): SnapshotGrant | undefined {
	let data = snapshotObject(value);
	if (!data || typeof data.chain !== "string" || !CHAIN.test(data.chain)) return undefined;
	let base = snapshotObject(data.base);
	if (!base) return undefined;
	let { id, contentId, rawSha256, compactSha256, commit } = base;
	if (
		typeof id !== "string" || !HELPER_ID.test(id)
		|| typeof contentId !== "string" || !/^base-[a-f0-9]{32}$/.test(contentId)
		|| typeof rawSha256 !== "string" || !DIGEST.test(rawSha256)
		|| typeof compactSha256 !== "string" || !DIGEST.test(compactSha256)
	) return undefined;
	let main = readStore(data);
	let baseStore = readStore(base);
	let wake = readRecord(data.record);
	let adopted = readRecord(base.record);
	let memory = readMemoryGrant(data.memory);
	let generation = wake?.fields.generation;
	// Keys Chopin handed out that can't be read are a grant this connector can't use, never one without.
	let sealed = data.encryption === undefined ? undefined : snapshotObject(data.encryption);
	let disk = sealed && readKey(sealed.disk);
	let baseKey = sealed && readKey(sealed.base);
	if (
		data.encryption !== undefined
		&& (!disk || !baseKey || Object.keys(sealed!).length !== 2)
	) return undefined;
	let rollback = data.rollback === undefined ? undefined : snapshotObject(data.rollback);
	let head = rollback?.head;
	if (
		data.rollback !== undefined
		&& (!rollback || Object.keys(rollback).length !== 1 || typeof head !== "number"
			|| !Number.isSafeInteger(head) || typeof generation !== "number" || generation < 1
			|| head <= generation)
	) return undefined;
	if (
		!main || !baseStore || !wake || !adopted || memory === undefined
		|| wake.fields.document !== document
		|| typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0
		|| adopted.fields.baseId !== base.id || wake.fields.helperKeyId !== adopted.fields.helperKeyId
		|| (generation === 0 && wake.fields.digest !== adopted.fields.digest)
		|| main.storage.host !== baseStore.storage.host || main.parts.length !== 3
		|| main.parts[2] !== document
		|| baseStore.parts.join("/") !== `${main.parts.slice(0, 2).join("/")}/_bases/${base.id}`
	) return undefined;
	return {
		...main.storage,
		chain: data.chain,
		generation,
		...(generation > 0 && typeof data.turn === "string" && STORAGE_ID.test(data.turn)
			? { turn: data.turn }
			: {}),
		...(typeof head === "number" ? { rollback: { head } } : {}),
		...(memory ? { memory } : {}),
		record: wake.envelope,
		recordExpiresAt: Math.min(wake.expiresAt, adopted.expiresAt),
		...(disk && baseKey ? { encryption: { disk, base: baseKey } } : {}),
		base: {
			...baseStore.storage,
			id,
			contentId,
			rawSha256,
			compactSha256,
			...(typeof commit === "string" && /^[0-9a-f]{40}$/.test(commit) ? { commit } : {}),
			record: adopted.envelope,
		},
	};
}
