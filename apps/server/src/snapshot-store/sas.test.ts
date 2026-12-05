import { describe, expect, test } from "bun:test";

import { prefixSas } from "./sas";

/**
 * A key and times fixed so the signature is known. The expected query string comes from the
 * independent signer that Azure accepted on a flat and a hierarchical-namespace account (every
 * check of a SAS rehearsal: a write inside the prefix, refusals outside it), run on these inputs.
 */
let key = {
	signedOid: "11111111-2222-3333-4444-555555555555",
	signedTid: "66666666-7777-8888-9999-000000000000",
	signedStart: "2026-12-05T00:00:00Z",
	signedExpiry: "2026-12-06T00:00:00Z",
	signedService: "b",
	signedVersion: "2025-01-05",
	value: Buffer.from(Array.from({ length: 32 }, (_, index) => index)).toString("base64"),
};

describe("a document's snapshot credential", () => {
	test("is the user delegation SAS Azure accepts for the prefix, read, create and write only", () => {
		expect(prefixSas({
			account: "acct",
			container: "snapshots",
			prefix: "R_kgDOabc/doc-1",
			permissions: "rcw",
			start: new Date("2026-12-05T12:00:00.000Z"),
			expiry: new Date("2026-12-05T12:15:00.000Z"),
			key,
		})).toBe(
			"sp=rcw&st=2026-12-05T12%3A00%3A00Z&se=2026-12-05T12%3A15%3A00Z"
				+ "&skoid=11111111-2222-3333-4444-555555555555&sktid=66666666-7777-8888-9999-000000000000"
				+ "&skt=2026-12-05T00%3A00%3A00Z&ske=2026-12-06T00%3A00%3A00Z&sks=b&skv=2025-01-05"
				+ "&spr=https&sv=2025-01-05&sr=d&sig=A3bn3eCIDLTBvFKPuC1JZR40blFXWMQqlK0Y%2FJ11UfQ%3D&sdd=2",
		);
	});

	test("names the launch it is for, so storage's logs tie each request to it", () => {
		expect(prefixSas({
			account: "acct",
			container: "snapshots",
			prefix: "R_kgDOabc/doc-1",
			permissions: "rcw",
			start: new Date("2026-12-05T12:00:00.000Z"),
			expiry: new Date("2026-12-05T12:15:00.000Z"),
			key,
			correlationId: "0f8fad5b-d9cb-469f-a165-70867728950e",
		})).toBe(
			"sp=rcw&st=2026-12-05T12%3A00%3A00Z&se=2026-12-05T12%3A15%3A00Z"
				+ "&skoid=11111111-2222-3333-4444-555555555555&sktid=66666666-7777-8888-9999-000000000000"
				+ "&skt=2026-12-05T00%3A00%3A00Z&ske=2026-12-06T00%3A00%3A00Z&sks=b&skv=2025-01-05"
				+ "&spr=https&sv=2025-01-05&sr=d&sig=VfSsflORqMdgIs3vUkuQTsso5%2FpzJMXqlAyM804F4mE%3D&sdd=2"
				+ "&scid=0f8fad5b-d9cb-469f-a165-70867728950e",
		);
	});
});
