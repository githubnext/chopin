import { expect, test } from "bun:test";

import type { Lease } from "../storage/model";

import { type SnapshotCollections, SnapshotStore } from "./store";

/** A delimited listing's XML, as a hierarchical account writes it. */
function listing(prefix: string, body: string) {
	return `<?xml version="1.0" encoding="utf-8"?><EnumerationResults ServiceEndpoint="https://chopinsnap.blob.core.windows.net/" ContainerName="snapshots">`
		+ `<Prefix>${prefix}</Prefix><Delimiter>/</Delimiter><Blobs>${body}</Blobs><NextMarker /></EnumerationResults>`;
}

/**
 * A storage account with a hierarchical namespace (ADLS Gen2) lists a directory, with a delimiter, as
 * a `BlobPrefix` that carries its own `Properties` (`ResourceType` directory), and lists the
 * directories under a prefix, without a delimiter, as blobs too. These listings are the shapes a real
 * account returned (account name and times changed).
 */
function hierarchicalAzure(
	repository: string,
	document: string,
	written: string,
	options: { emptyDocument?: boolean } = {},
) {
	let deleted: string[] = [];
	let props = (kind: "directory" | "file") =>
		`<Properties><Creation-Time>${written}</Creation-Time><Last-Modified>${written}</Last-Modified>`
		+ `<Etag>0x8DF5311168E8308</Etag><ResourceType>${kind}</ResourceType><Content-Length>${
			kind === "file" ? 1 : 0
		}</Content-Length>`
		+ `<BlobType>BlockBlob</BlobType></Properties>`;
	let fetch = async (url: string, init?: RequestInit) => {
		if (url.startsWith("http://169.254.169.254/")) return Response.json({ access_token: "token" });
		if (init?.method === "DELETE") {
			deleted.push(decodeURIComponent(new URL(url).pathname));
			return new Response(null, { status: 202 });
		}
		let query = new URL(url).searchParams;
		let prefix = query.get("prefix") ?? "";
		let delimited = query.has("delimiter");
		if (prefix === "" && delimited) {
			return new Response(
				listing("", `<BlobPrefix><Name>${repository}/</Name>${props("directory")}</BlobPrefix>`),
			);
		}
		if (prefix === `${repository}/` && delimited) {
			return new Response(
				listing(
					prefix,
					`<BlobPrefix><Name>${repository}/${document}/</Name>${props("directory")}</BlobPrefix>`,
				),
			);
		}
		if (prefix === `${repository}/${document}/` && !options.emptyDocument) {
			return new Response(listing(
				prefix,
				`<Blob><Name>${prefix}1.bin</Name>${props("file")}</Blob>`
					+ `<Blob><Name>${prefix}d</Name>${props("directory")}</Blob>`
					+ `<Blob><Name>${prefix}d/2.bin</Name>${props("file")}</Blob>`,
			));
		}
		return new Response(listing(prefix, ""));
	};
	return { fetch, deleted };
}

/** Storage as a sweep asks it, where every document is deleted and no collection waits. */
function deletedDocuments(): [SnapshotCollections, () => Lease] {
	let epoch = 0;
	return [{
		beginDocumentCollection: async () => ({ epoch: ++epoch, generations: [] }),
		beginBasesCollection: async () => ({ epoch: ++epoch, bases: [] }),
		planCollection: async () => true,
		endCollection: async () => {},
		unfinishedCollections: async () => [],
		recordSnapshotUsage: async () => {},
		memoryImages: async () => [],
	}, () => ({ name: "writer", owner: "test", fencing: 1, expiresAt: new Date(0) })];
}

test("the sweep deletes a gone document's saved files and then its folders on an account with a hierarchical namespace", async () => {
	let written = "Sat, 05 Dec 2026 12:00:00 GMT";
	let start = Date.parse("2026-12-05T13:00:00Z");
	let now = start;
	let azure = hierarchicalAzure("R_kgDOabc", "doc-gone", written);
	let store = new SnapshotStore({
		url: "https://chopinsnap.blob.core.windows.net/snapshots",
		account: "chopinsnap",
		container: "snapshots",
	}, { fetch: azure.fetch, now: () => now });
	await store.sweep(...deletedDocuments());
	// Files first, then folders deepest first, then the document's own folder.
	expect(azure.deleted).toEqual([
		"/snapshots/R_kgDOabc/doc-gone/1.bin",
		"/snapshots/R_kgDOabc/doc-gone/d/2.bin",
		"/snapshots/R_kgDOabc/doc-gone/d",
		"/snapshots/R_kgDOabc/doc-gone",
	]);
});

test("the sweep deletes a gone document's folder that's already empty on an account with a hierarchical namespace", async () => {
	let written = "Sat, 05 Dec 2026 12:00:00 GMT";
	let start = Date.parse("2026-12-05T13:00:00Z");
	let now = start;
	let azure = hierarchicalAzure("R_kgDOabc", "doc-gone", written, { emptyDocument: true });
	let store = new SnapshotStore({
		url: "https://chopinsnap.blob.core.windows.net/snapshots",
		account: "chopinsnap",
		container: "snapshots",
	}, { fetch: azure.fetch, now: () => now });
	await store.sweep(...deletedDocuments());
	expect(azure.deleted).toEqual(["/snapshots/R_kgDOabc/doc-gone"]);
});
