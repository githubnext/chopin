import { createHmac } from "node:crypto";

/** The storage service version Chopin signs its snapshot credentials for. */
export const SAS_VERSION = "2025-01-05";

/** A user delegation key, as Azure Blob Storage's Get User Delegation Key returns it. */
export type DelegationKey = {
	signedOid: string;
	signedTid: string;
	signedStart: string;
	signedExpiry: string;
	signedService: string;
	signedVersion: string;
	/** Base64. */
	value: string;
};

/** A time as a SAS writes it: whole seconds, UTC. */
export function sasTime(at: Date): string {
	return at.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * A user delegation SAS for everything under `prefix` in `container` (`sr=d`, recursive below it),
 * as the query string Azure takes. `prefix` is whole path segments, with no leading or trailing
 * slash; `sdd` is their count, which Azure requires to equal the prefix's depth. `correlationId`
 * (`scid`, a GUID) appears in storage's logs beside each request made with it.
 */
export function prefixSas(options: {
	account: string;
	container: string;
	prefix: string;
	permissions: string;
	start: Date;
	expiry: Date;
	key: DelegationKey;
	correlationId?: string;
}): string {
	let { account, container, prefix, permissions, key, correlationId = "" } = options;
	let start = sasTime(options.start);
	let expiry = sasTime(options.expiry);
	let toSign = [
		permissions,
		start,
		expiry,
		`/blob/${account}/${container}/${prefix}`,
		key.signedOid,
		key.signedTid,
		key.signedStart,
		key.signedExpiry,
		key.signedService,
		key.signedVersion,
		"",
		"",
		correlationId,
		"",
		"https",
		SAS_VERSION,
		"d",
		"",
		"",
		"",
		"",
		"",
		"",
		"",
	].join("\n");
	let signature = createHmac("sha256", Buffer.from(key.value, "base64")).update(toSign).digest(
		"base64",
	);
	return new URLSearchParams({
		sp: permissions,
		st: start,
		se: expiry,
		skoid: key.signedOid,
		sktid: key.signedTid,
		skt: key.signedStart,
		ske: key.signedExpiry,
		sks: key.signedService,
		skv: key.signedVersion,
		spr: "https",
		sv: SAS_VERSION,
		sr: "d",
		sig: signature,
		sdd: String(prefix.split("/").length),
		...correlationId ? { scid: correlationId } : {},
	}).toString();
}
