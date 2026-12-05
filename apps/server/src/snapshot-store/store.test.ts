import { describe, expect, test } from "bun:test";

import { fakeAzure as azure } from "./fake-azure.test-fixtures";
import {
	SNAPSHOT_SAS_MS,
	snapshotCorrelation,
	SnapshotStore,
	snapshotStoreConfig,
	SnapshotStoreError,
} from "./store";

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

	test("refuses a correlation ID that isn't a GUID, which Azure would refuse", async () => {
		let store = new SnapshotStore(config, { fetch: azure().fetch, now: () => Date.now() });
		await expect(store.grant(["repo", "doc"], Date.now() + 60_000, "not-a-guid")).rejects.toThrow(
			SnapshotStoreError,
		);
		await expect(
			store.grant(["repo", "doc"], Date.now() + 60_000, snapshotCorrelation("m", "doc")),
		).resolves.toBeDefined();
	});

	test("refuses a prefix that isn't plain ids, and a launch credential already ended", async () => {
		let { fetch } = azure();
		let store = new SnapshotStore(config, { fetch, now: () => start });
		for (let segments of [["repo", ".."], ["repo/doc"], [], ["repo", "doc%2F"]]) {
			await expect(store.grant(segments, start + 600_000)).rejects.toThrow("plain ids");
		}
		await expect(store.grant(["repo", "doc"], start)).rejects.toThrow("ended");
	});

	test("asks for a key that starts five minutes ago and lasts a day", async () => {
		let bodies: string[] = [];
		let versions: Array<string | null> = [];
		let { fetch } = azure();
		let store = new SnapshotStore(config, {
			fetch: async (url, init) => {
				if (url.includes("userdelegationkey")) {
					bodies.push(String(init?.body));
					versions.push(new Headers(init?.headers).get("x-ms-version"));
				}
				return fetch(url, init);
			},
			now: () => start,
		});
		await store.grant(["repo", "doc"], start + 600_000);
		expect(bodies).toHaveLength(1);
		expect(bodies[0]).toContain("<Start>2026-12-05T11:55:00Z</Start>");
		expect(bodies[0]).toContain("<Expiry>2026-12-06T12:00:00Z</Expiry>");
		expect(versions).toEqual(["2025-01-05"]);
	});

	test("signs with its key while an hour of it is left past the credential, and asks again after", async () => {
		let { asked, fetch } = azure();
		let now = start;
		let store = new SnapshotStore(config, { fetch, now: () => now });
		await store.grant(["repo", "a"], now + 600_000);
		// The key ends 24 hours after it was asked for; a credential lasts 15 minutes at most.
		now = start + 24 * 60 * 60_000 - 60 * 60_000 - SNAPSHOT_SAS_MS;
		await store.grant(["repo", "b"], now + SNAPSHOT_SAS_MS);
		expect(asked.filter(url => url.includes("userdelegationkey"))).toHaveLength(1);
		now += 1_000;
		await store.grant(["repo", "c"], now + SNAPSHOT_SAS_MS);
		expect(asked.filter(url => url.includes("userdelegationkey"))).toHaveLength(2);
	});

	test("refuses a credential when Azure refuses a key, or answers one without a field it signs with", async () => {
		let answer = (text: string, status = 200) => async (url: string, init?: RequestInit) =>
			url.startsWith("http://169.254.169.254/")
				? azure().fetch(url, init)
				: new Response(text, { status, statusText: status === 200 ? "OK" : "Forbidden" });
		let refusing = new SnapshotStore(config, {
			fetch: answer("<Error><Code>AuthorizationPermissionMismatch</Code></Error>", 403),
			now: () => start,
		});
		await expect(refusing.grant(["repo", "doc"], start + 600_000)).rejects.toThrow(
			"AuthorizationPermissionMismatch",
		);
		let silent = new SnapshotStore(config, { fetch: answer("", 403), now: () => start });
		await expect(silent.grant(["repo", "doc"], start + 600_000)).rejects.toThrow("Forbidden");
		let fields = {
			SignedOid: "oid",
			SignedTid: "tid",
			SignedStart: "2026-12-05T11:55:00Z",
			SignedExpiry: "2026-12-06T12:00:00Z",
			SignedService: "b",
			SignedVersion: "2025-01-05",
			Value: "AAAA",
		};
		for (let missing of Object.keys(fields)) {
			let xml = Object.entries(fields)
				.filter(([name]) => name !== missing)
				.map(([name, value]) => `<${name}>${value}</${name}>`)
				.join("");
			let store = new SnapshotStore(config, {
				fetch: answer(`<?xml version="1.0"?><UserDelegationKey>${xml}</UserDelegationKey>`),
				now: () => start,
			});
			await expect(store.grant(["repo", "doc"], start + 600_000)).rejects.toThrow(
				`has no ${missing}`,
			);
		}
	});
});

/**
 * A container as Azure lists it, by name and last change, and answers a delete of one of them;
 * every other request is a managed identity's token.
 */
function container(blobs: Record<string, number>, options: { badListing?: string } = {}) {
	let left = new Map(Object.entries(blobs));
	let versions = new Map([...left.keys()].map(name => [name, 1]));
	let deleted: string[] = [];
	let etag = (name: string) => `"0x${versions.get(name)}"`;
	/** Writes `name` again, as a SAS still live would: its ETag and time change. */
	let write = (name: string, at: number) => {
		left.set(name, at);
		versions.set(name, (versions.get(name) ?? 0) + 1);
	};
	let fetch = async (url: string, init?: RequestInit) => {
		if (url.startsWith("http://169.254.169.254/")) return Response.json({ access_token: "token" });
		let parsed = new URL(url);
		if (init?.method === "DELETE") {
			let name = decodeURIComponent(parsed.pathname.split("/").slice(2).join("/"));
			let match = new Headers(init.headers).get("if-match");
			if (!match || match !== etag(name)) return new Response(null, { status: 412 });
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
				options.badListing === name
					? `<Blob><Name>${name}</Name><Properties></Properties></Blob>`
					: `<Blob><Name>${name}</Name><Properties><Last-Modified>${
						new Date(left.get(name)!).toUTCString()
					}</Last-Modified><Etag>${etag(name)}</Etag></Properties></Blob>`
			);
		return new Response(
			`<?xml version="1.0"?><EnumerationResults><Blobs>${prefixes.join("")}${
				items.join("")
			}</Blobs><NextMarker/></EnumerationResults>`,
		);
	};
	/** Takes `name` away, as an empty prefix is no longer listed. */
	let remove = (name: string) => {
		left.delete(name);
	};
	return { fetch, deleted, write, remove };
}

/** Only `repo/gone` is gone, as far as a sweep asks. */
async function onlyRepoGone(repository: string, document: string) {
	return `${repository}/${document}` === "repo/gone";
}

/** A listed blob's XML without its name, its ETag or its time, or with a time nobody can read. */
function unreadable(xml: string): string[] {
	return [
		xml.replace(/<Name>[^<]*<\/Name>/, ""),
		xml.replace(/<Etag>[^<]*<\/Etag>/, ""),
		xml.replace(/<Last-Modified>[^<]*<\/Last-Modified>/, ""),
		xml.replace(
			/<Last-Modified>[^<]*<\/Last-Modified>/,
			"<Last-Modified>yesterday</Last-Modified>",
		),
	];
}

/** Every document is gone, as far as a sweep asks. */
async function everythingGone() {
	return true;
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
			"repo/_bases/base-1/image.bdiff": now - 48 * hour,
			"_probe/old-machine/.atomic-probe": now - 25 * hour,
			"_probe/new-machine/.atomic-probe": now - hour,
		});
		let clock = now;
		let store = new SnapshotStore(config, { fetch: azure.fetch, now: () => clock });
		let gone = new Set(["repo/gone-quiet", "repo/gone-recent"]);
		let isGone = async (repository: string, document: string) =>
			gone.has(`${repository}/${document}`);
		// The first sweep to find a document gone waits out any SAS handed out before it went.
		expect(await store.sweep(isGone)).toBe(1);
		// A SAS still live writes to one of them shortly before the next sweep.
		azure.write("repo/gone-recent/manifests/b.json", now + hour - 5 * 60_000);
		clock = now + hour;
		let deleted = await store.sweep(isGone);
		expect(deleted).toBe(2);
		expect(azure.deleted.sort()).toEqual([
			"_probe/old-machine/.atomic-probe",
			"repo/gone-quiet/data/sha256/ab/abcd",
			"repo/gone-quiet/manifests/a.json",
		]);
		// Within the hour, it doesn't look again.
		expect(await store.sweep(async () => true)).toBe(0);
	});

	test("never deletes a top-level name of the store's own, whatever a sweep is told is gone", async () => {
		let azure = container({ "_staging/doc/manifests/a.json": now - 48 * hour });
		let clock = now;
		let store = new SnapshotStore(config, { fetch: azure.fetch, now: () => clock });
		expect(await store.sweep(everythingGone)).toBe(0);
		clock = now + hour;
		expect(await store.sweep(everythingGone)).toBe(0);
		expect(azure.deleted).toEqual([]);
	});

	test("keeps every blob of a gone document while any of them was written within the last 20 minutes", async () => {
		let azure = container({
			"repo/gone/manifests/old.json": now - 3 * hour,
			"repo/gone/data/sha256/ab/abcd": now - 3 * hour,
		});
		let clock = now;
		let store = new SnapshotStore(config, { fetch: azure.fetch, now: () => clock });
		expect(await store.sweep(everythingGone)).toBe(0);
		clock = now + hour;
		// Exactly 20 minutes ago still counts as recent.
		azure.write("repo/gone/manifests/old.json", clock - SNAPSHOT_SAS_MS - 5 * 60_000);
		expect(await store.sweep(everythingGone)).toBe(0);
		expect(azure.deleted).toEqual([]);
	});

	test("keeps everything under a prefix whose listing names a blob outside it, or with an empty, . or .. part", async () => {
		for (
			let odd of [
				"repo/gone//manifests/a.json",
				"repo/gone/./manifests/a.json",
				"repo/gone/manifests/../../kept/manifests/k.json",
				"other/doc/manifests/x.json",
			]
		) {
			let azure = container({
				"repo/gone/manifests/a.json": now - 3 * hour,
				"repo/kept/manifests/k.json": now - 3 * hour,
				"other/doc/manifests/x.json": now - 3 * hour,
			});
			let fetch = async (url: string, init?: RequestInit) => {
				let response = await azure.fetch(url, init);
				let parsed = new URL(url);
				if (init?.method === "DELETE" || parsed.searchParams.get("prefix") !== "repo/gone/") {
					return response;
				}
				if (parsed.searchParams.get("delimiter")) return response;
				let listed = (await response.text()).replace(
					"</Blobs>",
					`<Blob><Name>${odd}</Name><Properties><Last-Modified>${
						new Date(now - 3 * hour).toUTCString()
					}</Last-Modified><Etag>"0x1"</Etag></Properties></Blob></Blobs>`,
				);
				return new Response(listed);
			};
			let clock = now;
			let store = new SnapshotStore(config, { fetch, now: () => clock });
			await store.sweep(onlyRepoGone);
			clock = now + hour;
			expect([odd, await store.sweep(onlyRepoGone), azure.deleted]).toEqual([odd, 0, []]);
		}
	});

	test("never deletes a prefix whose names aren't plain ids, whatever a sweep is told is gone", async () => {
		let azure = container({
			"repo/doc.v2/manifests/a.json": now - 48 * hour,
			"repo.v2/doc/manifests/b.json": now - 48 * hour,
		});
		let clock = now;
		let store = new SnapshotStore(config, { fetch: azure.fetch, now: () => clock });
		await store.sweep(everythingGone);
		clock = now + hour;
		expect(await store.sweep(everythingGone)).toBe(0);
		expect(azure.deleted).toEqual([]);
	});

	test("deletes nothing, and fails, when Azure refuses a listing", async () => {
		let azure = container({ "repo/gone/manifests/a.json": now - 3 * hour });
		let refusing = false;
		let fetch = async (url: string, init?: RequestInit) =>
			refusing && init?.method !== "DELETE" && !url.startsWith("http://169.254.169.254/")
				? new Response("<Error><Code>AuthorizationFailure</Code></Error>", { status: 403 })
				: azure.fetch(url, init);
		let clock = now;
		let store = new SnapshotStore(config, { fetch, now: () => clock });
		await store.sweep(everythingGone);
		clock = now + hour;
		refusing = true;
		await expect(store.sweep(everythingGone)).rejects.toThrow("AuthorizationFailure");
		expect(azure.deleted).toEqual([]);
	});

	test("keeps everything under a prefix where one blob is listed without its name, its ETag, or a time it can read", async () => {
		for (let variant of [0, 1, 2, 3]) {
			let azure = container({
				"repo/gone/manifests/a.json": now - 3 * hour,
				"repo/gone/manifests/b.json": now - 3 * hour,
			});
			let fetch = async (url: string, init?: RequestInit) => {
				let response = await azure.fetch(url, init);
				let parsed = new URL(url);
				if (
					init?.method === "DELETE" || parsed.searchParams.get("prefix") !== "repo/gone/"
					|| parsed.searchParams.get("delimiter")
				) {
					return response;
				}
				let text = await response.text();
				let blob =
					/<Blob><Name>repo\/gone\/manifests\/b\.json<\/Name>[\s\S]*?<\/Blob>/.exec(text)![0];
				return new Response(text.replace(blob, unreadable(blob)[variant]!));
			};
			let clock = now;
			let store = new SnapshotStore(config, { fetch, now: () => clock });
			await store.sweep(everythingGone);
			clock = now + hour;
			expect([variant, await store.sweep(everythingGone), azure.deleted]).toEqual([variant, 0, []]);
		}
	});

	test("keeps every probe when the probes' listing can't be fully read", async () => {
		let azure = container({
			"_probe/a/.atomic-probe": now - 25 * hour,
			"_probe/b/.atomic-probe": now - 25 * hour,
		}, { badListing: "_probe/b/.atomic-probe" });
		let store = new SnapshotStore(config, { fetch: azure.fetch, now: () => now });
		expect(await store.sweep(everythingGone)).toBe(0);
		expect(azure.deleted).toEqual([]);
	});

	test("reads every page of a listing", async () => {
		let azure = container({
			"repo/gone/manifests/a.json": now - 3 * hour,
			"repo/gone/manifests/b.json": now - 3 * hour,
		});
		let fetch = async (url: string, init?: RequestInit) => {
			let parsed = new URL(url);
			if (
				init?.method === "DELETE" || parsed.searchParams.get("prefix") !== "repo/gone/"
				|| parsed.searchParams.get("delimiter")
			) {
				return azure.fetch(url, init);
			}
			// Azure answers one blob a page, the next page named by its marker.
			let text = await (await azure.fetch(url, init)).text();
			let blobs = [...text.matchAll(/<Blob>[\s\S]*?<\/Blob>/g)].map(([blob]) => blob);
			let page = parsed.searchParams.get("marker") === "next" ? 1 : 0;
			return new Response(
				`<?xml version="1.0"?><EnumerationResults><Blobs>${blobs[page] ?? ""}</Blobs>`
					+ `<NextMarker>${page === 0 ? "next" : ""}</NextMarker></EnumerationResults>`,
			);
		};
		let clock = now;
		let store = new SnapshotStore(config, { fetch, now: () => clock });
		await store.sweep(everythingGone);
		clock = now + hour;
		expect(await store.sweep(everythingGone)).toBe(2);
		expect(azure.deleted.sort()).toEqual([
			"repo/gone/manifests/a.json",
			"repo/gone/manifests/b.json",
		]);
	});

	test("asks Azure nothing within an hour of its last sweep", async () => {
		let azure = container({ "repo/gone/manifests/a.json": now - 3 * hour });
		let asked = 0;
		let fetch = async (url: string, init?: RequestInit) => {
			asked++;
			return azure.fetch(url, init);
		};
		let clock = now;
		let store = new SnapshotStore(config, { fetch, now: () => clock });
		await store.sweep(everythingGone);
		let after = asked;
		clock = now + hour - 1;
		expect(await store.sweep(everythingGone)).toBe(0);
		expect(asked).toBe(after);
	});

	test("starts a document's wait again when its prefix went and came back", async () => {
		let azure = container({ "repo/gone/manifests/a.json": now - 3 * hour });
		let clock = now;
		let store = new SnapshotStore(config, { fetch: azure.fetch, now: () => clock });
		expect(await store.sweep(everythingGone)).toBe(0);
		// The prefix empties, so the next sweep no longer lists it.
		azure.remove("repo/gone/manifests/a.json");
		clock = now + hour;
		expect(await store.sweep(everythingGone)).toBe(0);
		// Written again by an old SAS's last write, then the document is gone again: its wait starts over.
		azure.write("repo/gone/manifests/a.json", now - 3 * hour);
		clock = now + 2 * hour;
		expect(await store.sweep(everythingGone)).toBe(0);
		clock = now + 3 * hour;
		expect(await store.sweep(everythingGone)).toBe(1);
	});

	test("keeps a blob written after it was listed, everything under a prefix it can't fully read, and a repository's bases", async () => {
		let azure = container({
			"repo/gone/manifests/a.json": now - 3 * hour,
			"repo/gone/manifests/b.json": now - 3 * hour,
			"repo/odd/manifests/c.json": now - 3 * hour,
			// A repository's bases are the store's own, not a document's, whoever asks.
			"repo/_bases/base-1/image.bdiff": now - 3 * hour,
		}, { badListing: "repo/odd/manifests/c.json" });
		let clock = now;
		let racing = false;
		let store = new SnapshotStore(config, {
			fetch: async (url, init) => {
				// A SAS still live writes b.json again after the sweep listed it, before its delete.
				if (racing && init?.method === "DELETE" && url.endsWith("b.json")) {
					racing = false;
					azure.write("repo/gone/manifests/b.json", clock);
				}
				return azure.fetch(url, init);
			},
			now: () => clock,
		});
		let gone = everythingGone;
		expect(await store.sweep(gone)).toBe(0);
		clock = now + hour;
		racing = true;
		expect(await store.sweep(gone)).toBe(1);
		expect(azure.deleted).toEqual(["repo/gone/manifests/a.json"]);
		clock = now + 2 * hour;
		expect(await store.sweep(gone)).toBe(1);
		expect(azure.deleted).toEqual(["repo/gone/manifests/a.json", "repo/gone/manifests/b.json"]);
	});
});
