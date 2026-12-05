import { describe, expect, test } from "bun:test";

import { fakeAzure as azure } from "./fake-azure.test-fixtures";
import { SNAPSHOT_SAS_MS, SnapshotStore, snapshotStoreConfig } from "./store";

describe("SNAPSHOT_STORE_URL", () => {
	test("leaves the feature off without it", () => {
		expect(snapshotStoreConfig({})).toBeUndefined();
		expect(() => snapshotStoreConfig({ SNAPSHOT_STORE_CLIENT_ID: "x" })).toThrow(
			"needs SNAPSHOT_STORE_URL",
		);
	});

	test("names an account's container, and Chopin's identity signs in", () => {
		expect(snapshotStoreConfig({
			SNAPSHOT_STORE_URL: "https://chopinsnap.blob.core.windows.net/snapshots/",
			SNAPSHOT_STORE_CLIENT_ID: "client",
		})).toEqual({
			url: "https://chopinsnap.blob.core.windows.net/snapshots",
			account: "chopinsnap",
			container: "snapshots",
			clientId: "client",
		});
	});

	test("never carries a credential, and never names a prefix of Chopin's", () => {
		for (
			let url of [
				"https://chopinsnap.blob.core.windows.net/snapshots?sv=2025-01-05&sig=abc",
				"https://user:pass@chopinsnap.blob.core.windows.net/snapshots",
				"http://chopinsnap.blob.core.windows.net/snapshots",
				"https://chopinsnap.dfs.core.windows.net/snapshots",
				"https://chopinsnap.blob.core.windows.net/snapshots/repo",
				"https://chopinsnap.blob.core.windows.net/",
			]
		) {
			expect(() => snapshotStoreConfig({ SNAPSHOT_STORE_URL: url })).toThrow("SNAPSHOT_STORE_URL");
		}
	});
});

let config = {
	url: "https://chopinsnap.blob.core.windows.net/snapshots",
	account: "chopinsnap",
	container: "snapshots",
};

describe("a document's snapshot credential", () => {
	let start = Date.parse("2026-12-05T12:00:00Z");

	test("reaches the document's prefix, read, create and write, until its launch credential ends", async () => {
		let { fetch } = azure();
		let store = new SnapshotStore(config, { fetch, now: () => start });
		let grant = await store.grant(["R_kgDOabc", "doc-1"], start + 10 * 60_000);
		expect(grant.url).toBe("https://chopinsnap.blob.core.windows.net/snapshots/R_kgDOabc/doc-1");
		expect(grant.host).toBe("chopinsnap.blob.core.windows.net");
		expect(grant.credential.expiresAt).toBe("2026-12-05T12:10:00Z");
		let sas = new URLSearchParams(grant.credential.sas);
		expect(sas.get("sp")).toBe("rcw");
		expect(sas.get("sr")).toBe("d");
		expect(sas.get("sdd")).toBe("2");
		expect(sas.get("se")).toBe("2026-12-05T12:10:00Z");
	});

	test("lasts no more than 15 minutes, however long its launch credential does", async () => {
		let { fetch } = azure();
		let store = new SnapshotStore(config, { fetch, now: () => start });
		let grant = await store.grant(["repo", "doc"], start + 60 * 60_000);
		expect(Date.parse(grant.credential.expiresAt)).toBe(start + SNAPSHOT_SAS_MS);
	});

	test("asks Azure for a key once a day, not once a credential", async () => {
		let { asked, fetch } = azure();
		let now = start;
		let store = new SnapshotStore(config, { fetch, now: () => now });
		await Promise.all([
			store.grant(["repo", "a"], now + 600_000),
			store.grant(["repo", "b"], now + 600_000),
		]);
		now += 20 * 60 * 60_000;
		await store.grant(["repo", "c"], now + 600_000);
		expect(asked.filter(url => url.includes("userdelegationkey"))).toHaveLength(1);
		now += 3 * 60 * 60_000;
		await store.grant(["repo", "d"], now + 600_000);
		expect(asked.filter(url => url.includes("userdelegationkey"))).toHaveLength(2);
	});

	test("refuses a prefix that isn't plain ids, and a launch credential already ended", async () => {
		let { fetch } = azure();
		let store = new SnapshotStore(config, { fetch, now: () => start });
		for (let segments of [["repo", ".."], ["repo/doc"], [], ["repo", "doc%2F"]]) {
			await expect(store.grant(segments, start + 600_000)).rejects.toThrow("plain ids");
		}
		await expect(store.grant(["repo", "doc"], start)).rejects.toThrow("ended");
	});
});

/**
 * A container as Azure lists it, by name and last change, and answers a delete of one of them;
 * every other request is a managed identity's token.
 */
function container(blobs: Record<string, number>) {
	let left = new Map(Object.entries(blobs));
	let deleted: string[] = [];
	let fetch = async (url: string, init?: RequestInit) => {
		if (url.startsWith("http://169.254.169.254/")) return Response.json({ access_token: "token" });
		let parsed = new URL(url);
		if (init?.method === "DELETE") {
			let name = decodeURIComponent(parsed.pathname.split("/").slice(2).join("/"));
			deleted.push(name);
			left.delete(name);
			return new Response(null, { status: 202 });
		}
		let prefix = parsed.searchParams.get("prefix") ?? "";
		let delimiter = parsed.searchParams.get("delimiter");
		let names = [...left.keys()].filter(name => name.startsWith(prefix)).sort();
		let prefixes = delimiter
			? [...new Set(names.map(name => name.slice(prefix.length).split("/")[0]))].map(part =>
				`<BlobPrefix><Name>${prefix}${part}/</Name></BlobPrefix>`
			)
			: [];
		let items = delimiter
			? []
			: names.map(name =>
				`<Blob><Name>${name}</Name><Properties><Last-Modified>${
					new Date(left.get(name)!).toUTCString()
				}</Last-Modified></Properties></Blob>`
			);
		return new Response(
			`<?xml version="1.0"?><EnumerationResults><Blobs>${prefixes.join("")}${
				items.join("")
			}</Blobs><NextMarker/></EnumerationResults>`,
		);
	};
	return { fetch, deleted };
}

describe("the snapshot store's sweep", () => {
	let now = Date.parse("2026-12-05T12:00:00Z");
	let hour = 60 * 60_000;

	test("deletes what documents that are gone left, once nothing can still write there, and day-old probes, and nothing else", async () => {
		let azure = container({
			"repo/gone-quiet/manifests/a.json": now - 2 * hour,
			"repo/gone-quiet/data/sha256/ab/abcd": now - 3 * hour,
			"repo/gone-recent/manifests/b.json": now - 5 * 60_000,
			"repo/kept/manifests/c.json": now - 48 * hour,
			"_probe/old-machine/.atomic-probe": now - 25 * hour,
			"_probe/new-machine/.atomic-probe": now - hour,
		});
		let store = new SnapshotStore(config, { fetch: azure.fetch, now: () => now });
		let gone = new Set(["repo/gone-quiet", "repo/gone-recent"]);
		let deleted = await store.sweep(async (repository, document) =>
			gone.has(`${repository}/${document}`)
		);
		expect(deleted).toBe(3);
		expect(azure.deleted.sort()).toEqual([
			"_probe/old-machine/.atomic-probe",
			"repo/gone-quiet/data/sha256/ab/abcd",
			"repo/gone-quiet/manifests/a.json",
		]);
		// Within the hour, it doesn't look again.
		expect(await store.sweep(async () => true)).toBe(0);
	});
});
