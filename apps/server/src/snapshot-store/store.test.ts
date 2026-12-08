import { describe, expect, spyOn, test } from "bun:test";
import { createCipheriv, createHash } from "node:crypto";

import type {
	CollectionItem,
	KeptGeneration,
	MemoryImage,
	SnapshotUsage,
	UnfinishedCollection,
} from "../storage/model";

import { objectKeys, storedName } from "./encrypted-objects";
import { ENGINE } from "./encrypted-objects.test-fixtures";
import { fakeAzure as azure } from "./fake-azure.test-fixtures";
import {
	SNAPSHOT_SAS_MS,
	SNAPSHOT_SWEEP_MS,
	type SnapshotCollections,
	snapshotCorrelation,
	SnapshotProbeBusy,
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
			SNAPSHOT_STORE_CLIENT_ID: "7A1D2C3E-0000-4000-8000-000000000001",
		})).toEqual({
			url: "https://chopinsnap.blob.core.windows.net/snapshots",
			account: "chopinsnap",
			container: "snapshots",
			clientId: "7A1D2C3E-0000-4000-8000-000000000001",
		});
	});

	test("takes only a GUID as the client ID, as Chopin's log names it", () => {
		expect(() =>
			snapshotStoreConfig({
				SNAPSHOT_STORE_URL: "https://chopinsnap.blob.core.windows.net/snapshots",
				SNAPSHOT_STORE_CLIENT_ID: "SECRET~value",
			})
		).toThrow(
			"SNAPSHOT_STORE_CLIENT_ID must be a managed identity's client ID, a GUID such as 00000000-0000-0000-0000-000000000000",
		);
	});

	test("names the part of the URL to change, and never repeats the value", () => {
		for (
			let [url, part] of [
				["https://chopinsnap.blob.core.windows.net/snapshots?sv=2025-01-05&sig=SECRET", "query"],
				["https://SECRET:pass@chopinsnap.blob.core.windows.net/snapshots", "credential"],
				["http://chopinsnap.blob.core.windows.net/snapshots", "https://"],
				["https://chopinsnap.blob.core.windows.net:8443/snapshots", "port"],
				["https://chopinsnap.dfs.core.windows.net/snapshots", ".blob.core.windows.net"],
				["https://chopin-snap.blob.core.windows.net/snapshots", "3 to 24 lowercase letters"],
				["https://chopinsnap.blob.core.windows.net/", "add the container's name"],
				["https://chopinsnap.blob.core.windows.net/snapshots/repo", "no path after it"],
				["https://chopinsnap.blob.core.windows.net/Planner-Snapshots", "3 to 63 lowercase"],
				["SECRET", "isn't a URL"],
			]
		) {
			let refused = (() => {
				try {
					snapshotStoreConfig({ SNAPSHOT_STORE_URL: url });
				} catch (error) {
					return (error as Error).message;
				}
			})();
			expect(refused, url).toContain(part!);
			expect(refused, url).not.toContain("SECRET");
			expect(refused, url).not.toContain("Planner-Snapshots");
		}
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

	test("reads a repository's base alone where it is asked to read", async () => {
		let { fetch } = azure();
		let store = new SnapshotStore(config, { fetch, now: () => start });
		let base = "0b6c8f1e-2f6d-4a3e-9c1d-7e5f4a3b2c1d";
		let grant = await store.grant(
			["R_kgDOabc", "_bases", base],
			start + 10 * 60_000,
			undefined,
			"r",
		);
		expect(grant.url).toBe(
			`https://chopinsnap.blob.core.windows.net/snapshots/R_kgDOabc/_bases/${base}`,
		);
		let sas = new URLSearchParams(grant.credential.sas);
		expect(sas.get("sp")).toBe("r");
		expect(sas.get("sr")).toBe("d");
		expect(sas.get("sdd")).toBe("3");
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

describe("a probe", () => {
	test("hands out its credential only after Chopin wrote under the machine's probe prefix with it and read the same bytes back, then deletes what it wrote", async () => {
		let { asked, blobs, fetch } = azure();
		let store = new SnapshotStore(config, { fetch });
		let grant = await store.probe("machine-1");
		expect(grant.url).toBe("https://chopinsnap.blob.core.windows.net/snapshots/_probe/machine-1");
		let written = asked.filter(url => url.startsWith("PUT "));
		expect(written).toHaveLength(1);
		let [, blob, sas] = /^PUT (https:\/\/[^?]+)\?(.*)$/.exec(written[0]!)!;
		expect(blob).toStartWith(`${grant.url}/chopin-check-`);
		expect(sas).toBe(grant.credential.sas);
		expect(asked).toContain(`${blob}?${sas}`);
		expect(asked.at(-1)).toBe(`DELETE ${blob}`);
		expect(blobs.size).toBe(0);
	});

	/** Azure, failing at one of the probe's steps in one way. */
	function failing(step: string, how: string) {
		let { fetch } = azure();
		return async (url: string, init?: RequestInit) => {
			let method = init?.method ?? "GET";
			let at = url.startsWith("http://169.254.169.254/")
				? "token"
				: url.includes("comp=userdelegationkey")
				? "key"
				: method === "PUT"
				? "write"
				: method === "GET"
				? "read"
				: "delete";
			if (at !== step) return fetch(url, init);
			if (how === "unresolved") {
				throw Object.assign(new TypeError(`getaddrinfo ENOTFOUND, ${url}`), {
					code: "ENOTFOUND",
					path: url,
				});
			}
			if (how === "timeout") throw new DOMException(`timed out: ${url}`, "TimeoutError");
			if (how === "reset") {
				return new Response(
					new ReadableStream({
						pull(controller) {
							controller.error(new Error(`reset: ${url}`));
						},
					}),
				);
			}
			if (how === "other bytes") return new Response("not what was written");
			return new Response(
				`<Error><Code>AuthorizationPermissionMismatch</Code><Message>${url}</Message></Error>`,
				{ status: 403 },
			);
		};
	}

	test("refuses, naming where and never the credential, when any step before the read-back fails in any way", async () => {
		for (let step of ["token", "key", "write", "read"]) {
			for (let how of ["unresolved", "timeout", "reset", "refused", "other bytes"]) {
				if (how === "other bytes" && step !== "read") continue;
				let store = new SnapshotStore(config, { fetch: failing(step, how) });
				let error = await store.probe("machine-1").then(() => undefined, (error: unknown) => error);
				expect(error, `${step} ${how}`).toBeInstanceOf(SnapshotStoreError);
				let message = (error as Error).message;
				expect(message, `${step} ${how}`).toContain(
					step !== "token"
						? "chopinsnap.blob.core.windows.net"
						: how === "refused"
						? "managed identity"
						: "169.254.169.254",
				);
				for (let secret of ["sig=", "Bearer", "?", "AAAA", "reset:", "timed out:"]) {
					expect(message, `${step} ${how}`).not.toContain(secret);
				}
			}
		}
	});

	test("tries to delete what it wrote even when the read back fails", async () => {
		for (let how of ["refused", "other bytes", "unresolved"]) {
			let deleted: string[] = [];
			let fetch = failing("read", how);
			let store = new SnapshotStore(config, {
				fetch: async (url, init) => {
					if (init?.method === "DELETE") deleted.push(new URL(url).pathname);
					return fetch(url, init);
				},
			});
			await expect(store.probe("machine-1"), how).rejects.toThrow(SnapshotStoreError);
			expect(deleted, how).toHaveLength(1);
			expect(deleted[0], how).toStartWith("/snapshots/_probe/machine-1/chopin-check-");
		}
	});

	test("probes one name once every 10 seconds and four at once at most, asking Azure nothing beyond", async () => {
		let now = Date.parse("2026-12-05T12:00:00Z");
		let release!: () => void;
		let gate = new Promise<void>(resolve => {
			release = resolve;
		});
		let held = true;
		let { asked, fetch } = azure();
		let store = new SnapshotStore(config, {
			now: () => now,
			fetch: async (url, init) => {
				if (held && init?.method === "PUT") await gate;
				return fetch(url, init);
			},
		});
		let running = ["a", "b", "c", "d"].map(name => store.probe(name));
		await Bun.sleep(0);
		let before = asked.length;
		let busy = async (name: string) =>
			await store.probe(name).then(() => undefined, (error: unknown) => error);
		let fifth = await busy("e");
		expect(fifth).toBeInstanceOf(SnapshotProbeBusy);
		expect(await busy("a")).toBeInstanceOf(SnapshotProbeBusy);
		expect(asked).toHaveLength(before);
		held = false;
		release();
		await Promise.all(running);
		now += 4_000;
		let soon = await busy("a");
		expect(soon).toBeInstanceOf(SnapshotProbeBusy);
		expect((soon as SnapshotProbeBusy).retryAfterMs).toBe(6_000);
		expect((await store.probe("e")).url).toEndWith("/_probe/e");
		now += 6_000;
		expect((await store.probe("a")).url).toEndWith("/_probe/a");
	});

	test("never follows a redirect, and asks the metadata service directly, not through a proxy", async () => {
		let inits: Array<[string, RequestInit & { proxy?: unknown }]> = [];
		let { fetch } = azure();
		let store = new SnapshotStore(config, {
			fetch: async (url, init) => {
				inits.push([url, init ?? {}]);
				return fetch(url, init);
			},
		});
		await store.probe("machine-1");
		expect(inits.length).toBeGreaterThanOrEqual(5);
		for (let [url, init] of inits) {
			expect(init.redirect, url).toBe("manual");
			expect(init.proxy, url).toBe(url.startsWith("http://169.254.169.254/") ? false : undefined);
		}
		let elsewhere = "https://elsewhere.example/steal?sig=SECRET";
		for (let step of ["token", "key", "write", "read"]) {
			let redirecting = new SnapshotStore(config, {
				fetch: async (url, init) => {
					let method = init?.method ?? "GET";
					let at = url.startsWith("http://169.254.169.254/")
						? "token"
						: url.includes("comp=userdelegationkey")
						? "key"
						: method === "PUT"
						? "write"
						: "read";
					return at === step
						? new Response(null, { status: 307, headers: { location: elsewhere } })
						: fetch(url, init);
				},
			});
			let error = await redirecting.probe("m").then(() => undefined, (error: unknown) => error);
			expect(error, step).toBeInstanceOf(SnapshotStoreError);
			expect((error as Error).message, step).toContain("answered with a redirect (307)");
			expect((error as Error).message, step).not.toContain("elsewhere");
		}
	});

	test("still hands out its credential when deleting what it wrote fails, as the sweep deletes it a day later", async () => {
		for (let how of ["unresolved", "timeout", "refused"]) {
			let store = new SnapshotStore(config, { fetch: failing("delete", how) });
			expect((await store.probe("machine-1")).url, how).toEndWith("/_probe/machine-1");
		}
	});

	test("names the role, the network rule or the container to fix when Azure refuses", async () => {
		let refusing = (on: string, code: string) => async (url: string, init?: RequestInit) =>
			url.includes(on) && (init?.method ?? "GET") !== "DELETE"
				? new Response(`<Error><Code>${code}</Code></Error>`, {
					status: code === "ContainerNotFound" ? 404 : 403,
				})
				: azure().fetch(url, init);
		let probe = (
			fetch: (url: string, init?: RequestInit) => Promise<Response>,
			clientId?: string,
		) => new SnapshotStore({ ...config, ...clientId ? { clientId } : {} }, { fetch }).probe("m");
		await expect(probe(refusing("userdelegationkey", "AuthorizationPermissionMismatch"))).rejects
			.toThrow(
				"Azure refused Chopin a user delegation key on chopinsnap.blob.core.windows.net (403 AuthorizationPermissionMismatch). Give this VM's managed identity the Storage Blob Delegator role on the storage account chopinsnap.",
			);
		await expect(
			probe(refusing("chopin-check-", "AuthorizationPermissionMismatch"), "client-1"),
		).rejects.toThrow(
			"Azure refused a write with a credential Chopin signed on chopinsnap.blob.core.windows.net (403 AuthorizationPermissionMismatch). Give the managed identity client-1 the Storage Blob Data Contributor role on the container snapshots, and check that the container exists in the storage account chopinsnap.",
		);
		await expect(probe(refusing("userdelegationkey", "AuthorizationFailure"))).rejects.toThrow(
			"Allow Chopin's subnet in the networking of the storage account chopinsnap: public network access enabled from selected virtual networks, not Disabled, and a virtual network rule for the subnet.",
		);
		await expect(probe(refusing("chopin-check-", "ContainerNotFound"))).rejects.toThrow(
			"(404 ContainerNotFound). Create the container snapshots in the storage account chopinsnap, or correct SNAPSHOT_STORE_URL.",
		);
	});

	test("says which client ID to fix when this VM has no such managed identity", async () => {
		let noIdentity = async (url: string, init?: RequestInit) =>
			url.startsWith("http://169.254.169.254/")
				? Response.json({ error: "invalid_request", error_description: "Identity not found" }, {
					status: 400,
				})
				: azure().fetch(url, init);
		let store = (clientId?: string) =>
			new SnapshotStore({ ...config, ...clientId ? { clientId } : {} }, { fetch: noIdentity });
		await expect(store("client-1").probe("m")).rejects.toThrow(
			"This VM's managed identity gave no token for Azure Storage (400). Set SNAPSHOT_STORE_CLIENT_ID to the client ID of a user-assigned managed identity attached to this VM: client-1 isn't one.",
		);
		await expect(store().probe("m")).rejects.toThrow(
			"Attach a managed identity to this VM. If it has more than one, set SNAPSHOT_STORE_CLIENT_ID to the client ID of the one to use.",
		);
	});

	test("a store whose name doesn't resolve, or that doesn't answer, is named with why and what to check", async () => {
		let unresolved = new SnapshotStore(config, { fetch: failing("key", "unresolved") });
		await expect(unresolved.grant(["repo", "doc"], Date.now() + 60_000)).rejects.toThrow(
			"Chopin couldn't reach chopinsnap.blob.core.windows.net (its name doesn't resolve: ENOTFOUND). Check the storage account's name in SNAPSHOT_STORE_URL, and that this VM can reach chopinsnap.blob.core.windows.net.",
		);
		let silent = new SnapshotStore(config, { fetch: failing("key", "timeout") });
		await expect(silent.grant(["repo", "doc"], Date.now() + 60_000)).rejects.toThrow(
			"Chopin couldn't reach chopinsnap.blob.core.windows.net (no answer within 15 s).",
		);
		let sweeping = new SnapshotStore(config, { fetch: failing("read", "unresolved") });
		await expect(sweeping.sweep(...collections().args)).rejects.toThrow(SnapshotStoreError);
	});
});

describe("Chopin's check of its snapshot store at startup", () => {
	test("says it is ready once it wrote and read a blob with a credential it signed, in its own probe folder", async () => {
		let { asked, fetch } = azure();
		expect(await new SnapshotStore(config, { fetch }).check()).toEqual({
			ready: true,
			line:
				"chopin: snapshot store ready: Chopin signed a credential for https://chopinsnap.blob.core.windows.net/snapshots and wrote and read a blob with it",
		});
		expect(asked.find(url => url.startsWith("PUT "))).toStartWith(
			"PUT https://chopinsnap.blob.core.windows.net/snapshots/_probe/_chopin/chopin-check-",
		);
	});

	test("says why it isn't ready, and what to change, in one line", async () => {
		let refusing = async (url: string, init?: RequestInit) =>
			url.includes("userdelegationkey")
				? new Response("<Error><Code>AuthorizationPermissionMismatch</Code></Error>", {
					status: 403,
				})
				: azure().fetch(url, init);
		let { ready, line } = await new SnapshotStore(config, { fetch: refusing }).check();
		expect(ready).toBe(false);
		expect(line).toBe(
			"chopin: snapshot store can't hand out credentials: Azure refused Chopin a user delegation key on chopinsnap.blob.core.windows.net (403 AuthorizationPermissionMismatch). Give this VM's managed identity the Storage Blob Delegator role on the storage account chopinsnap.",
		);
		expect(line).not.toContain("\n");
	});
});

describe("what Chopin logs of its snapshot store", () => {
	test("logs a misconfiguration once, though the startup check and every sweep after it meet it, and again once it's back after the store worked", async () => {
		// The storage account's network rules leave Chopin's subnet out, so Azure refuses each request.
		let allowed = false;
		let working = container({});
		let fetch = async (url: string, init?: RequestInit) =>
			allowed || url.startsWith("http://169.254.169.254/")
				? working.fetch(url, init)
				: new Response("<Error><Code>AuthorizationFailure</Code></Error>", { status: 403 });
		let now = Date.parse("2026-12-05T12:00:00Z");
		let store = new SnapshotStore(config, { fetch, now: () => now });
		let lines: string[] = [];
		let sweep = async () => {
			now += SNAPSHOT_SWEEP_MS;
			await store.sweep(...collections().args).catch(error => {
				let line = store.sweepFailed(error);
				if (line) lines.push(line);
			});
		};
		lines.push((await store.check()).line!);
		await sweep();
		await sweep();
		expect(lines).toEqual([
			"chopin: snapshot store can't hand out credentials: Azure refused Chopin a user delegation key on chopinsnap.blob.core.windows.net (403 AuthorizationFailure). Allow Chopin's subnet in the networking of the storage account chopinsnap: public network access enabled from selected virtual networks, not Disabled, and a virtual network rule for the subnet.",
		]);

		allowed = true;
		await sweep();
		allowed = false;
		await sweep();
		await sweep();
		expect(lines).toHaveLength(2);
		expect(lines[1]).toBe(
			"chopin: could not sweep the snapshot store: Azure refused to list the container snapshots on chopinsnap.blob.core.windows.net (403 AuthorizationFailure). Allow Chopin's subnet in the networking of the storage account chopinsnap: public network access enabled from selected virtual networks, not Disabled, and a virtual network rule for the subnet.",
		);
	});

	test("logs a misconfiguration once when the first sweep meets it before the startup check finishes", async () => {
		let fetch = async (url: string, init?: RequestInit) =>
			url.startsWith("http://169.254.169.254/")
				? new Response("no identity", { status: 400 })
				: azure().fetch(url, init);
		let store = new SnapshotStore(config, { fetch });
		let lines: string[] = [];
		await store.sweep(...collections().args).catch(error => {
			let line = store.sweepFailed(error);
			if (line) lines.push(line);
		});
		let { ready, line } = await store.check();
		if (line) lines.push(line);
		expect(ready).toBe(false);
		expect(lines).toEqual([
			"chopin: could not sweep the snapshot store: This VM's managed identity gave no token for Azure Storage (400). Attach a managed identity to this VM. If it has more than one, set SNAPSHOT_STORE_CLIENT_ID to the client ID of the one to use.",
		]);
	});

	test("logs each of two misconfigurations the check and a sweep meet", async () => {
		// Chopin's identity has neither the role that asks for a delegation key nor the one that reads
		// the container.
		let fetch = async (url: string, init?: RequestInit) =>
			url.includes("comp=userdelegationkey") || url.includes("comp=list")
				? new Response("<Error><Code>AuthorizationPermissionMismatch</Code></Error>", {
					status: 403,
				})
				: azure().fetch(url, init);
		let store = new SnapshotStore(config, { fetch });
		let lines = [(await store.check()).line!];
		await store.sweep(...collections().args).catch(error => {
			let line = store.sweepFailed(error);
			if (line) lines.push(line);
		});
		expect(lines.map(line => line.slice(line.indexOf(". ") + 2))).toEqual([
			"Give this VM's managed identity the Storage Blob Delegator role on the storage account chopinsnap.",
			"Give this VM's managed identity the Storage Blob Data Contributor role on the container snapshots, and check that the container exists in the storage account chopinsnap.",
		]);
	});
});

/**
 * A container as Azure lists it, by name and last change, answers a read of a blob written with a
 * body, and a delete of one of them only as it was listed (its ETag); every other request is a
 * managed identity's token. `failing.deletes` answers each delete with that status instead.
 */
function container(
	blobs: Record<string, number | { at: number; body: string | Uint8Array }>,
	options: { badListing?: string } = {},
) {
	let left = new Map(
		Object.entries(blobs).map(([name, blob]) => [name, typeof blob === "number" ? blob : blob.at]),
	);
	let bodies = new Map(
		Object.entries(blobs).flatMap(([name, blob]) =>
			typeof blob === "number" ? [] : [[name, blob.body] as const]
		),
	);
	let versions = new Map([...left.keys()].map(name => [name, 1]));
	let deleted: string[] = [];
	let failing: { deletes: number | false } = { deletes: false };
	let etag = (name: string) => `"0x${versions.get(name)}"`;
	/** Writes `name` again, as a SAS still live would: its ETag and time change. */
	let write = (name: string, at: number, body?: string | Uint8Array) => {
		left.set(name, at);
		if (body !== undefined) bodies.set(name, body);
		versions.set(name, (versions.get(name) ?? 0) + 1);
	};
	let fetch = async (url: string, init?: RequestInit) => {
		if (url.startsWith("http://169.254.169.254/")) return Response.json({ access_token: "token" });
		let parsed = new URL(url);
		let name = decodeURIComponent(parsed.pathname.split("/").slice(2).join("/"));
		if (init?.method === "DELETE") {
			if (failing.deletes) return new Response(null, { status: failing.deletes });
			let match = new Headers(init.headers).get("if-match");
			if (!left.has(name)) return new Response(null, { status: 404 });
			if (!match || match !== etag(name)) return new Response(null, { status: 412 });
			deleted.push(name);
			left.delete(name);
			bodies.delete(name);
			return new Response(null, { status: 202 });
		}
		if (parsed.searchParams.get("comp") !== "list") {
			let body = left.has(name) ? bodies.get(name) : undefined;
			return body === undefined
				? new Response("<Error><Code>BlobNotFound</Code></Error>", { status: 404 })
				: new Response(typeof body === "string" ? body : new Uint8Array(body));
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
					}</Last-Modified><Etag>${etag(name)}</Etag><Content-Length>${
						Buffer.byteLength(bodies.get(name) ?? "x")
					}</Content-Length></Properties></Blob>`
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
	return { fetch, deleted, write, remove, failing, has: (name: string) => left.has(name) };
}

/**
 * Storage as a sweep asks it. `documents` names each document that exists by `REPOSITORY/DOCUMENT`,
 * with its current chain and its recorded generations; any other is deleted. `busy` documents (or
 * `bases:REPOSITORY`) can't be collected now; `bases` names each repository's kept bases. What each
 * collection planned and whether it ended is kept, in `plans` and `ended`, as is the usage each
 * recorded.
 */
function collections(
	options: {
		documents?: Record<
			string,
			{ chain: string; generations?: KeptGeneration[]; memoryKeyVersion?: number }
		>;
		/** The memory images Chopin issued for each document, by its id. */
		memory?: Record<string, MemoryImage[]>;
		busy?: string[];
		bases?: Record<string, string[]>;
		unfinished?: UnfinishedCollection[];
	} = {},
) {
	let epoch = 100;
	let scopes = new Map<number, string>();
	let plans = new Map<string, CollectionItem[]>();
	let ended: string[] = [];
	let usage: SnapshotUsage[] = [];
	let unfinished = [...options.unfinished ?? []];
	let fake: SnapshotCollections = {
		async beginDocumentCollection(_lease, repositoryId, document) {
			let scope = `${repositoryId}/${document}`;
			if (options.busy?.includes(scope)) return "busy";
			let found = options.documents?.[scope];
			scopes.set(++epoch, scope);
			return {
				epoch,
				...(found ? { chain: found.chain } : {}),
				generations: found?.generations ?? [],
				...(found?.memoryKeyVersion === undefined
					? {}
					: { memoryKeyVersion: found.memoryKeyVersion }),
			};
		},
		async beginBasesCollection(_lease, repositoryId) {
			let scope = `bases:${repositoryId}`;
			if (options.busy?.includes(scope)) return "busy";
			scopes.set(++epoch, scope);
			return { epoch, bases: options.bases?.[repositoryId] ?? [] };
		},
		async planCollection(_lease, at, plan) {
			let scope = scopes.get(at);
			if (!scope || plans.has(scope)) return false;
			plans.set(scope, plan);
			return true;
		},
		async endCollection(_lease, at) {
			let scope = scopes.get(at) ?? unfinished.find(found => found.epoch === at)?.epoch.toString();
			ended.push(scope!);
			unfinished = unfinished.filter(found => found.epoch !== at);
		},
		async unfinishedCollections() {
			return unfinished;
		},
		async recordSnapshotUsage(_lease, _epoch, recorded) {
			usage.push(recorded);
		},
		async memoryImages(document) {
			return options.memory?.[document] ?? [];
		},
	};
	return { fake, plans, ended, usage, args: [fake, writer] as const };
}

/** The writer lease a sweep writes under. */
function writer() {
	return { name: "writer", owner: "test", fencing: 1, expiresAt: new Date(0) };
}

/** A manifest naming `blobs`, as the engine writes one, and the SHA-256 Chopin recorded of it. */
function manifest(id: string, blobs: string[]) {
	let body = JSON.stringify({
		version: 3,
		snapshotId: id,
		blobs,
		diff: { chunks: blobs.map(dataKey => ({ dataKey })) },
	});
	return { body, sha256: createHash("sha256").update(body).digest("hex") };
}

/** A data object's name, as the engine names it by its contents' SHA-256. */
function data(seed: string) {
	let sha = createHash("sha256").update(seed).digest("hex");
	return `data/sha256/${sha.slice(0, 2)}/${sha}`;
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

describe("what the snapshot store holds", () => {
	test("reads a document's sealed manifest as it holds it, under the document's data key, and nothing for one another key sealed", async () => {
		let { fetch: fake } = azure();
		let sealed = Buffer.from(ENGINE.envelope, "base64");
		let fetch = async (url: string, init?: RequestInit) => {
			let path = new URL(url).pathname;
			if (path === `/snapshots/repo/doc/${ENGINE.manifestKey}`) {
				return new Response(new Uint8Array(sealed));
			}
			if (path === "/snapshots/repo/doc/heads/planner-0.json") {
				return new Response('{"generation":1}');
			}
			return await fake(url, init);
		};
		let read = async (key: Uint8Array, name: string) => {
			let store = new SnapshotStore(config, { fetch, documentKey: async () => key });
			let get = await store.documentReader("repo", "doc");
			let answer = await get!(name, 4096);
			return [answer.status, await answer.text()];
		};
		let key = Buffer.from(ENGINE.key, "hex");
		expect(await read(key, ENGINE.manifestKey)).toEqual([200, ENGINE.manifest]);
		expect(await read(key, "heads/planner-0.json")).toEqual([200, '{"generation":1}']);
		expect(await read(new Uint8Array(32).fill(9), ENGINE.manifestKey)).toEqual([200, ""]);
		// A store that sends a manifest past its cap, whatever the range asked, is read no further than
		// a sealed manifest can be: it opens to nothing.
		let endless = new SnapshotStore(config, {
			fetch: async (url: string, init?: RequestInit) =>
				new URL(url).pathname === `/snapshots/repo/doc/${ENGINE.manifestKey}`
					? new Response(
						new ReadableStream({
							pull: controller => controller.enqueue(new Uint8Array(64 * 1024)),
						}),
					)
					: await fake(url, init),
			documentKey: async () => key,
		});
		let answer = await (await endless.documentReader("repo", "doc"))!(ENGINE.manifestKey, 4096);
		expect([answer.status, await answer.text()]).toEqual([200, ""]);
	});

	test("reads a blob under a prefix, and its size, as Chopin's own identity, telling a missing blob from a missing container", async () => {
		let asked: Array<{ method: string; url: string; authorization: string | null }> = [];
		let answers: Record<string, () => Response> = {
			"repo/_bases/b1/bases/base-1.json": () => new Response('{"version":1}'),
			"repo/_bases/b1/data/sha256/13/c": () =>
				new Response(null, { headers: { "content-length": "64" } }),
			"repo/_bases/b1/big.json": () => new Response("x".repeat(65)),
			"repo/_bases/b2/bases/base-1.json": () =>
				new Response("<Error><Code>ContainerNotFound</Code></Error>", { status: 404 }),
		};
		let store = new SnapshotStore(config, {
			fetch: async (url: string, init?: RequestInit) => {
				if (url.startsWith("http://169.254.169.254/")) {
					return Response.json({ access_token: "token" });
				}
				asked.push({
					method: init?.method ?? "GET",
					url,
					authorization: new Headers(init?.headers).get("authorization"),
				});
				let name = url.slice(`${config.url}/`.length);
				return answers[name]?.()
					?? new Response(null, { status: 404, headers: { "x-ms-error-code": "BlobNotFound" } });
			},
		});
		expect(await store.read(["repo", "_bases", "b1"], "bases/base-1.json", 64)).toBe(
			'{"version":1}',
		);
		expect(asked.at(-1)).toEqual({
			method: "GET",
			url: `${config.url}/repo/_bases/b1/bases/base-1.json`,
			authorization: "Bearer token",
		});
		expect(await store.size(["repo", "_bases", "b1"], "data/sha256/13/c")).toBe(64);
		expect(asked.at(-1)?.method).toBe("HEAD");
		// Missing, or longer than asked: nothing.
		expect(await store.read(["repo", "_bases", "b1"], "bases/base-2.json", 64)).toBeUndefined();
		expect(await store.size(["repo", "_bases", "b1"], "data/sha256/13/d")).toBeUndefined();
		expect(await store.read(["repo", "_bases", "b1"], "big.json", 64)).toBeUndefined();
		// A blob longer than asked is read no further than that.
		let pulled = 0;
		answers["repo/_bases/b1/endless.json"] = () =>
			new Response(
				new ReadableStream({
					pull(controller) {
						pulled++;
						controller.enqueue(new Uint8Array(16 * 1024));
					},
				}),
			);
		expect(await store.read(["repo", "_bases", "b1"], "endless.json", 64 * 1024)).toBeUndefined();
		expect(pulled).toBeLessThan(10);
		// A size Azure doesn't give is the store's fault, never zero.
		answers["repo/_bases/b1/data/sha256/13/e"] = () => new Response(null);
		await expect(store.size(["repo", "_bases", "b1"], "data/sha256/13/e")).rejects.toThrow(
			"gave no size",
		);
		// A container that isn't there is the store's fault, not a missing blob.
		await expect(store.read(["repo", "_bases", "b2"], "bases/base-1.json", 64)).rejects.toThrow(
			"ContainerNotFound",
		);
		// Plain ids only, never a way out of its prefix.
		await expect(store.read(["repo", ".."], "x.json", 64)).rejects.toThrow("plain ids");
		await expect(store.read(["repo"], "../other/x.json", 64)).rejects.toThrow("plain ids");
		await expect(store.size(["repo"], "a//b")).rejects.toThrow("plain ids");
	});
});

describe("the snapshot store's sweep", () => {
	let now = Date.parse("2026-12-05T12:00:00Z");
	let hour = 60 * 60_000;

	test("keeps everything where the current head, or the manifest it names, is there but can't be read whole or isn't one, or the head names a manifest that isn't there, and only then", async () => {
		let named = data("n");
		let head = JSON.stringify({ manifestKey: "manifests/snap-head.json" });
		let cases: Array<[string, string | undefined, string | undefined, string[]]> = [
			// The head: malformed, of another shape, and not there at all, which names nothing.
			["malformed head", "{", undefined, []],
			["head of another shape", JSON.stringify({ generation: 1 }), undefined, []],
			[
				"head past its cap",
				JSON.stringify({ manifestKey: "manifests/snap-head.json", pad: "x".repeat(8_192) }),
				undefined,
				[],
			],
			[
				"head naming outside manifests/",
				JSON.stringify({ manifestKey: "data/sha256/n/n.json" }),
				undefined,
				[],
			],
			["no head", undefined, undefined, [`repo/doc/${named}`]],
			// A head naming a manifest that isn't there: the engine writes the manifest first, so the chain
			// and the store disagree.
			["head naming a manifest that isn't there", head, undefined, []],
			// The manifest it names: past the 16 MiB a manifest may be, malformed, of another shape, and one
			// that names no data at all, which is a manifest all the same.
			["manifest too large", head, "x".repeat(16 * 1024 * 1024 + 65_536), []],
			["malformed manifest", head, "not a manifest", []],
			["empty object", head, "{}", []],
			[
				"manifest without its names",
				head,
				JSON.stringify({ version: 3, snapshotId: "snap-head" }),
				[],
			],
			["manifest without its chunks", head, JSON.stringify({ version: 3, blobs: [] }), []],
			[
				"unknown manifest version 5",
				head,
				JSON.stringify({ version: 5, blobs: [], diff: { chunks: [] } }),
				[],
			],
			[
				"v3 manifest carrying layers",
				head,
				JSON.stringify({ version: 3, blobs: [], diff: { chunks: [] }, layers: [] }),
				[],
			],
			[
				"v4 manifest without layers",
				head,
				JSON.stringify({ version: 4, blobs: [], diff: { chunks: [] } }),
				[],
			],
			[
				"v4 manifest with only 1 layer",
				head,
				JSON.stringify({ version: 4, blobs: [], diff: { chunks: [] }, layers: [{ chunks: [] }] }),
				[],
			],
			[
				"v4 manifest with malformed layer chunk",
				head,
				JSON.stringify({
					version: 4,
					blobs: [],
					diff: { chunks: [] },
					layers: [{ chunks: [{ dataKey: 123 }] }, { chunks: [] }],
				}),
				[],
			],
			[
				"v4 manifest with unsafe layer chunk path",
				head,
				JSON.stringify({
					version: 4,
					blobs: [],
					diff: { chunks: [] },
					layers: [{ chunks: [{ dataKey: "../other/doc" }] }, { chunks: [] }],
				}),
				[],
			],
			[
				"head manifestSha256 mismatch",
				JSON.stringify({
					manifestKey: "manifests/snap-head.json",
					manifestSha256: "0".repeat(64),
				}),
				manifest("snap-head", []).body,
				[],
			],
			["manifest naming nothing", head, manifest("snap-head", []).body, [`repo/doc/${named}`]],
		];
		for (let [kind, headBody, manifestBody, deleted] of cases) {
			let azure = container({
				...headBody === undefined
					? {}
					: { "repo/doc/heads/planner-5.json": { at: now, body: headBody } },
				...manifestBody === undefined
					? {}
					: { "repo/doc/manifests/snap-head.json": { at: now, body: manifestBody } },
				[`repo/doc/${named}`]: now,
			});
			let store = new SnapshotStore(config, { fetch: azure.fetch, now: () => now });
			await store.sweep(
				...collections({ documents: { "repo/doc": { chain: "planner-5", generations: [] } } }).args,
			);
			expect([kind, azure.deleted]).toEqual([kind, deleted]);
		}
	});

	test("opens a document's sealed manifests with its data key, keeps the objects they name by their keyed names, and keeps everything it can't open", async () => {
		let unnamed = `data/keyed/ff/ff${"0".repeat(62)}`;
		let blobs = () => ({
			"repo/doc/heads/planner-5.json": {
				at: now,
				body: JSON.stringify({ manifestKey: ENGINE.manifestKey }),
			},
			[`repo/doc/${ENGINE.manifestKey}`]: {
				at: now,
				body: new Uint8Array(Buffer.from(ENGINE.envelope, "base64")),
			},
			...Object.fromEntries(Object.values(ENGINE.keyed).map(name => [`repo/doc/${name}`, now])),
			[`repo/doc/${unnamed}`]: now,
		});
		let recorded = true;
		let storage = () =>
			collections({
				documents: {
					"repo/doc": {
						chain: "planner-5",
						generations: recorded
							? [{
								chain: "planner-5",
								generation: 1,
								snapshotId: ENGINE.manifestKey.slice("manifests/".length, -".json".length),
								manifestSha256: ENGINE.manifestSha256,
							}]
							: [],
					},
				},
			});
		let asked: string[] = [];
		let sweep = async (documentKey: (document: string) => Promise<Uint8Array>) => {
			let azure = container(blobs());
			let store = new SnapshotStore(config, {
				fetch: azure.fetch,
				now: () => now,
				documentKey: async document => {
					asked.push(document);
					return await documentKey(document);
				},
			});
			let warned: string[] = [];
			let warn = spyOn(console, "warn").mockImplementation((line: unknown) => {
				warned.push(String(line));
			});
			try {
				await store.sweep(...storage().args);
			} finally {
				warn.mockRestore();
			}
			let { measuredAt, ...unreadable } = store.unreadable()!;
			expect(measuredAt).toBe(now);
			return { deleted: azure.deleted, unreadable, warned };
		};
		expect(await sweep(async () => Buffer.from(ENGINE.key, "hex"))).toEqual({
			deleted: [`repo/doc/${unnamed}`],
			unreadable: { keyUnavailable: [], unopened: [] },
			warned: [],
		});
		expect(asked).toEqual(["doc"]);
		// A head whose manifest no generation recorded yet keeps what it names, and everything where
		// that manifest doesn't open.
		recorded = false;
		expect((await sweep(async () => Buffer.from(ENGINE.key, "hex"))).deleted).toEqual([
			`repo/doc/${unnamed}`,
		]);
		expect(await sweep(async () => new Uint8Array(32).fill(9))).toMatchObject({
			deleted: [],
			unreadable: { keyUnavailable: [], unopened: ["doc"] },
		});
		recorded = true;
		// Another key opens nothing, and a key that can't be had now leaves it all for later: each is
		// counted, by the document's ID alone, and said once.
		expect(await sweep(async () => new Uint8Array(32).fill(9))).toEqual({
			deleted: [],
			unreadable: { keyUnavailable: [], unopened: ["doc"] },
			warned: [
				"chopin: the snapshot store's cleanup kept every saved file of 1 document it couldn't read: 0 documents whose data key it couldn't open now, 1 document with a manifest their data key doesn't open (doc)",
			],
		});
		expect(
			await sweep(async () => {
				throw new Error("Key Vault refused to unwrap a key (403 Forbidden)");
			}),
		).toEqual({
			deleted: [],
			unreadable: { keyUnavailable: ["doc"], unopened: [] },
			warned: [
				"chopin: the snapshot store's cleanup kept every saved file of 1 document it couldn't read: 1 document whose data key it couldn't open now (doc), 0 documents with a manifest their data key doesn't open",
			],
		});
	});

	test("keeps everything where a sealed head's manifest is there but longer than any sealed manifest", async () => {
		let named = data("n");
		let azure = container({
			"repo/doc/heads/planner-5.json": {
				at: now,
				body: JSON.stringify({ manifestKey: "manifests/snap-big.json" }),
			},
			// Past the 16 MiB a manifest may be, and past its envelope too: it can't be read whole.
			"repo/doc/manifests/snap-big.json": { at: now, body: "x".repeat(16 * 1024 * 1024 + 65_536) },
			[`repo/doc/${named}`]: now,
		});
		let store = new SnapshotStore(config, {
			fetch: azure.fetch,
			now: () => now,
			documentKey: async () => Buffer.from(ENGINE.key, "hex"),
		});
		await store.sweep(
			...collections({ documents: { "repo/doc": { chain: "planner-5", generations: [] } } }).args,
		);
		expect(azure.deleted).toEqual([]);
	});

	test("keeps every layer's chunks of a valid stacked v4 manifest (including >1 MiB and sealed) and fails closed on head hash mismatch or malformed v4 shape", async () => {
		let buildV4 = (opts: {
			snapshotId: string;
			generation?: number;
			layer0Hex: string;
			layer1Hex: string;
			historyCount?: number;
		}) => {
			let imageBytes = 16_777_216;
			let baseRawSha = "7".repeat(64);
			let baseIdValue = `base-${
				createHash("sha256").update(`xfs-raw\0${baseRawSha}`).digest("hex").slice(0, 32)
			}`;
			let baseCompactSha = "9".repeat(64);
			let baseCompactKey = `data/sha256/${baseCompactSha.slice(0, 2)}/${baseCompactSha}`;
			let sha0 = opts.layer0Hex.repeat(64);
			let sha1 = opts.layer1Hex.repeat(64);
			let key0 = `data/sha256/${sha0.slice(0, 2)}/${sha0}`;
			let key1 = `data/sha256/${sha1.slice(0, 2)}/${sha1}`;
			let id1 = "snap-" + "1".repeat(32);
			let chunk0 = {
				bucket: 0,
				ranges: [{ offset: 4096, length: 4096 }],
				dataKey: key0,
				dataSha256: sha0,
				dataBytes: 4096,
				encoding: "none" as const,
				rawSha256: sha0,
				rawBytes: 4096,
			};
			let chunk1 = {
				bucket: 1,
				ranges: [{ offset: 65_536, length: 4096 }],
				dataKey: key1,
				dataSha256: sha1,
				dataBytes: 4096,
				encoding: "none" as const,
				rawSha256: sha1,
				rawBytes: 4096,
			};
			let gen = opts.generation ?? (opts.historyCount ? opts.historyCount + 1 : 2);
			let layer0 = {
				generation: 1,
				snapshotId: id1,
				against: "base" as const,
				imageBytes,
				chunkSizeBytes: 65_536,
				chunks: [chunk0],
				rangeCount: 1,
				diffDataBytes: 4096,
				storedBytes: 4096,
				rawBdiffSha256: "d".repeat(64),
			};
			let layer1 = {
				generation: gen,
				snapshotId: opts.snapshotId,
				against: { generation: 1, snapshotId: id1 },
				imageBytes,
				chunkSizeBytes: 65_536,
				chunks: [chunk1],
				rangeCount: 1,
				diffDataBytes: 4096,
				storedBytes: 4096,
				rawBdiffSha256: "e".repeat(64),
			};
			let history = opts.historyCount
				? Array.from({ length: opts.historyCount }, (_, i) => {
					let hId = `snap-${String(i + 1).padStart(32, "0")}`;
					return {
						generation: i + 1,
						snapshotId: hId,
						manifestKey: `manifests/${hId}.json`,
						manifestSha256: "a".repeat(64),
						baseId: baseIdValue,
						dataBytes: 4096,
						diffDataBytes: 4096,
						createdAt: "2026-12-08T00:00:00.000Z",
					};
				})
				: undefined;
			let obj = {
				version: 4 as const,
				chain: "planner-5",
				snapshotId: opts.snapshotId,
				generation: gen,
				baseId: baseIdValue,
				createdAt: "2026-12-08T00:00:00.000Z",
				os: "linux",
				arch: "x64",
				imageFormat: "xfs-raw" as const,
				imageBytes,
				base: {
					baseId: baseIdValue,
					rawSha256: baseRawSha,
					imageBytes,
					compactKey: baseCompactKey,
					compactSha256: baseCompactSha,
					compactBytes: 4096,
					compactEncoding: "bdiff+zstd" as const,
					compactRawSha256: "8".repeat(64),
					compactRawBytes: 8192,
					envHash: `sha256:${"6".repeat(64)}`,
				},
				diff: {
					chunkSizeBytes: layer1.chunkSizeBytes,
					chunks: [structuredClone(chunk1)],
					rangeCount: 1,
					diffDataBytes: 4096,
					storedBytes: 4096,
					rawBdiffSha256: layer1.rawBdiffSha256,
				},
				layers: [layer0, layer1],
				engine: "metadata-only" as const,
				blobs: [key0, key1].sort(),
				...(history ? { history } : {}),
			};
			return { obj, key0, key1 };
		};

		// 1. Valid >1 MiB (within 16 MiB) v4 manifest with head hash verified: keeps both layers, sweeps orphan.
		let snapId = "snap-" + "2".repeat(32);
		let { obj: bigObj, key0: layer0Chunk, key1: layer1Chunk } = buildV4({
			snapshotId: snapId,
			layer0Hex: "1",
			layer1Hex: "2",
			historyCount: 4_000,
		});
		let orphan = data("9");
		let v4Body = JSON.stringify(bigObj);
		expect(Buffer.byteLength(v4Body, "utf8")).toBeGreaterThan(1024 * 1024);
		let v4Sha = createHash("sha256").update(v4Body).digest("hex");
		let headWithSha = JSON.stringify({
			version: 1,
			generation: bigObj.generation,
			snapshotId: snapId,
			manifestKey: `manifests/${snapId}.json`,
			manifestSha256: v4Sha,
		});
		let azure = container({
			"repo/doc/heads/planner-5.json": { at: now, body: headWithSha },
			[`repo/doc/manifests/${snapId}.json`]: { at: now, body: v4Body },
			[`repo/doc/${layer0Chunk}`]: now,
			[`repo/doc/${layer1Chunk}`]: now,
			[`repo/doc/${orphan}`]: now,
		});
		let store = new SnapshotStore(config, { fetch: azure.fetch, now: () => now });
		await store.sweep(
			...collections({
				documents: {
					"repo/doc": {
						chain: "planner-5",
						generations: [{
							chain: "planner-5",
							generation: bigObj.generation,
							snapshotId: snapId,
							manifestSha256: v4Sha,
						}],
					},
				},
			}).args,
		);
		expect(azure.deleted).toEqual([`repo/doc/${orphan}`]);

		// 2. Unrecorded head: fail-closed (delete nothing) on head hash mismatch, head missing manifestSha256,
		//    broken `against` link, unexpected field naming an object, missing blobs entry, or bad base.
		let smallId = "snap-" + "3".repeat(32);
		let { obj: smallObj } = buildV4({ snapshotId: smallId, layer0Hex: "1", layer1Hex: "2" });
		let smallBody = JSON.stringify(smallObj);
		let smallSha = createHash("sha256").update(smallBody).digest("hex");
		let makeHead = (
			body: string,
			overrides: Partial<{
				version: number;
				generation: number;
				snapshotId: string;
				manifestKey: string;
				manifestSha256: string | null;
			}> = {},
		) =>
			JSON.stringify({
				version: overrides.version ?? 1,
				generation: overrides.generation ?? smallObj.generation,
				snapshotId: overrides.snapshotId ?? smallId,
				manifestKey: overrides.manifestKey ?? `manifests/${smallId}.json`,
				...(overrides.manifestSha256 === null
					? {}
					: {
						manifestSha256: overrides.manifestSha256
							?? createHash("sha256").update(body).digest("hex"),
					}),
			});
		let mutateBad = (fn: (m: Record<string, unknown>) => void) => {
			let copy = structuredClone(smallObj) as Record<string, unknown>;
			fn(copy);
			return JSON.stringify(copy);
		};
		let otherChainBody = mutateBad(m => {
			m.chain = "planner-9";
		});
		let otherSnapId = "snap-" + "4".repeat(32);
		let failClosedCases: Array<[string, string, string]> = [
			[
				"v4 head manifestSha256 mismatch",
				makeHead(smallBody, { manifestSha256: "0".repeat(64) }),
				smallBody,
			],
			[
				"v4 head omitting manifestSha256",
				JSON.stringify({ manifestKey: `manifests/${smallId}.json` }),
				smallBody,
			],
			[
				"v4 head with unsupported version 2 (matching digest)",
				makeHead(smallBody, { version: 2 }),
				smallBody,
			],
			[
				"v4 head generation mismatch (matching digest)",
				makeHead(smallBody, { generation: 99 }),
				smallBody,
			],
			[
				"v4 head snapshotId differs from manifestKey (matching digest)",
				makeHead(smallBody, { snapshotId: otherSnapId }),
				smallBody,
			],
			[
				"v4 head manifest chain differs from active chain (matching digest)",
				makeHead(otherChainBody),
				otherChainBody,
			],
			[
				"v4 head with broken against link",
				makeHead(
					mutateBad(m => {
						(m.layers as Array<Record<string, unknown>>)[1]!.against = {
							generation: 99,
							snapshotId: "snap-" + "1".repeat(32),
						};
					}),
				),
				mutateBad(m => {
					(m.layers as Array<Record<string, unknown>>)[1]!.against = {
						generation: 99,
						snapshotId: "snap-" + "1".repeat(32),
					};
				}),
			],
			[
				"v4 head with unexpected layer field naming an object",
				makeHead(
					mutateBad(m => {
						(m.layers as Array<Record<string, unknown>>)[0]!.extraRef = orphan;
					}),
				),
				mutateBad(m => {
					(m.layers as Array<Record<string, unknown>>)[0]!.extraRef = orphan;
				}),
			],
			[
				"v4 head with blobs missing lower layer chunk",
				makeHead(
					mutateBad(m => {
						m.blobs = [layer1Chunk];
					}),
				),
				mutateBad(m => {
					m.blobs = [layer1Chunk];
				}),
			],
			[
				"v4 head with invalid base.compactKey",
				makeHead(
					mutateBad(m => {
						(m.base as Record<string, unknown>).compactKey = `data/sha256/00/${"0".repeat(64)}`;
					}),
				),
				mutateBad(m => {
					(m.base as Record<string, unknown>).compactKey = `data/sha256/00/${"0".repeat(64)}`;
				}),
			],
		];
		for (let [label, headBody, manifestBody] of failClosedCases) {
			let badAzure = container({
				"repo/doc/heads/planner-5.json": { at: now, body: headBody },
				[`repo/doc/manifests/${smallId}.json`]: { at: now, body: manifestBody },
				[`repo/doc/${layer0Chunk}`]: now,
				[`repo/doc/${layer1Chunk}`]: now,
				[`repo/doc/${orphan}`]: now,
			});
			let badStore = new SnapshotStore(config, { fetch: badAzure.fetch, now: () => now });
			await badStore.sweep(
				...collections({ documents: { "repo/doc": { chain: "planner-5", generations: [] } } }).args,
			);
			expect([label, badAzure.deleted]).toEqual([label, []]);
		}

		// Also verify an unrecorded valid v4 head with matching version/chain/generation/snapshotId/digest
		// retains both layer chunks and sweeps only the orphan.
		let validUnrecordedAzure = container({
			"repo/doc/heads/planner-5.json": { at: now, body: makeHead(smallBody) },
			[`repo/doc/manifests/${smallId}.json`]: { at: now, body: smallBody },
			[`repo/doc/${layer0Chunk}`]: now,
			[`repo/doc/${layer1Chunk}`]: now,
			[`repo/doc/${orphan}`]: now,
		});
		let validUnrecordedStore = new SnapshotStore(config, {
			fetch: validUnrecordedAzure.fetch,
			now: () => now,
		});
		await validUnrecordedStore.sweep(
			...collections({ documents: { "repo/doc": { chain: "planner-5", generations: [] } } }).args,
		);
		expect(validUnrecordedAzure.deleted).toEqual([`repo/doc/${orphan}`]);

		// 3. Sealed (ATENC2 encrypted) valid v4 manifest with head hash verified: opens with document key,
		//    retains all layer chunks by their keyed names, and deletes unreferenced keyed blobs.
		let keyBytes = Buffer.from(ENGINE.key, "hex");
		let keys = objectKeys(keyBytes);
		let sealedKey = `manifests/${smallId}.json`;
		let iv = Buffer.alloc(12, 7);
		let cipher = createCipheriv("aes-256-gcm", keys.contentKey, iv);
		cipher.setAAD(
			Buffer.from(`atomic-snapshot-object/v2\0${keys.keyId.toString("hex")}\0${sealedKey}\0`),
		);
		let encrypted = Buffer.concat([cipher.update(smallBody, "utf8"), cipher.final()]);
		let envelope = Buffer.concat([
			Buffer.from("ATENC2\0\0", "latin1"),
			keys.keyId,
			iv,
			cipher.getAuthTag(),
			encrypted,
		]);
		let keyed0 = storedName(layer0Chunk, keys);
		let keyed1 = storedName(layer1Chunk, keys);
		let keyedOrphan = storedName(orphan, keys);
		let azureSealed = container({
			"repo/doc/heads/planner-5.json": {
				at: now,
				body: JSON.stringify({
					version: 1,
					generation: smallObj.generation,
					snapshotId: smallId,
					manifestKey: sealedKey,
					manifestSha256: smallSha,
				}),
			},
			[`repo/doc/${sealedKey}`]: { at: now, body: new Uint8Array(envelope) },
			[`repo/doc/${keyed0}`]: now,
			[`repo/doc/${keyed1}`]: now,
			[`repo/doc/${keyedOrphan}`]: now,
		});
		let storeSealed = new SnapshotStore(config, {
			fetch: azureSealed.fetch,
			now: () => now,
			documentKey: async () => keyBytes,
		});
		await storeSealed.sweep(
			...collections({
				documents: {
					"repo/doc": {
						chain: "planner-5",
						generations: [{
							chain: "planner-5",
							generation: 2,
							snapshotId: smallId,
							manifestSha256: smallSha,
						}],
					},
				},
			}).args,
		);
		expect(azureSealed.deleted).toEqual([`repo/doc/${keyedOrphan}`]);
	});

	test("deletes chains a reset left and saves never recorded, keeps the current chain's recorded generations and head, and deletes day-old probes", async () => {
		let kept = manifest("snap-1", [data("a"), data("b")]);
		let unrecorded = manifest("snap-2", [data("a"), data("c")]);
		let old = manifest("snap-0", [data("z")]);
		let azure = container({
			"repo/doc/heads/planner-5.json": {
				at: now,
				body: JSON.stringify({ manifestKey: "manifests/snap-1.json" }),
			},
			"repo/doc/manifests/snap-1.json": { at: now, body: kept.body },
			[`repo/doc/${data("a")}`]: now,
			[`repo/doc/${data("b")}`]: now,
			// A save the runner made and Chopin never recorded, then a chain a reset left.
			"repo/doc/manifests/snap-2.json": { at: now, body: unrecorded.body },
			[`repo/doc/${data("c")}`]: now,
			"repo/doc/heads/planner-0.json": { at: now, body: "{}" },
			"repo/doc/manifests/snap-0.json": { at: now, body: old.body },
			[`repo/doc/${data("z")}`]: now,
			// Something the engine doesn't write stays in a document that exists.
			"repo/doc/notes.txt": now,
			"_probe/old-machine/.atomic-probe": now - 25 * hour,
			"_probe/new-machine/.atomic-probe": now - hour,
		});
		let storage = collections({
			documents: {
				"repo/doc": {
					chain: "planner-5",
					generations: [{
						chain: "planner-5",
						generation: 1,
						snapshotId: "snap-1",
						manifestSha256: kept.sha256,
					}],
				},
			},
		});
		let store = new SnapshotStore(config, { fetch: azure.fetch, now: () => now });
		expect(await store.sweep(...storage.args)).toBe(6);
		expect(azure.deleted.sort()).toEqual([
			"_probe/old-machine/.atomic-probe",
			`repo/doc/${data("c")}`,
			`repo/doc/${data("z")}`,
			"repo/doc/heads/planner-0.json",
			"repo/doc/manifests/snap-0.json",
			"repo/doc/manifests/snap-2.json",
		].sort());
		// The plan is written whole before the first delete, and the collection ends.
		expect(storage.plans.get("repo/doc")?.map(item => item.name).sort()).toEqual(
			azure.deleted.filter(name => name.startsWith("repo/")).sort(),
		);
		expect(storage.ended).toEqual(["repo/doc"]);
		expect(storage.usage).toEqual([{
			document: "doc",
			repositoryId: "repo",
			bytes: Buffer.byteLength(kept.body)
				+ Buffer.byteLength(JSON.stringify({ manifestKey: "manifests/snap-1.json" })) + 3,
			objects: 5,
		}]);
	});

	test("deletes everything a deleted document's prefix holds", async () => {
		let azure = container({
			"repo/gone/manifests/a.json": now,
			[`repo/gone/${data("a")}`]: now,
			"repo/gone/notes.txt": now,
		});
		let storage = collections();
		let store = new SnapshotStore(config, { fetch: azure.fetch, now: () => now });
		expect(await store.sweep(...storage.args)).toBe(3);
		expect(storage.ended).toEqual(["repo/gone"]);
		expect(storage.usage).toEqual([]);
	});

	/** Memory image `n`'s id, and its manifest and first chunk under document `doc` of `repo`. */
	let memoryId = (n: number) => `mem-${String(n).repeat(32)}`;
	let memoryImage = (n: number) => ({
		[`repo/doc/memory/${memoryId(n)}/manifest.json`]: now,
		[`repo/doc/memory/${memoryId(n)}/chunks/000000`]: now,
	});
	let issued = (n: number, more: Partial<MemoryImage> = {}): MemoryImage => ({
		snapshotId: memoryId(n),
		keyVersion: n,
		image: `digest-${n}`,
		erased: false,
		consumed: false,
		...more,
	});

	test("deletes every memory image no wake can resume, keeping the head's while it can, and anything under memory/ Chopin never issued", async () => {
		let azure = container({
			...memoryImage(1),
			...memoryImage(2),
			...memoryImage(3),
			...memoryImage(4),
			...memoryImage(5),
			// Not an image's object as the engine names one, and an image Chopin never issued.
			"repo/doc/memory/notes.txt": now,
			[`repo/doc/memory/${memoryId(6)}/manifest.json`]: now,
		});
		let storage = collections({
			documents: { "repo/doc": { chain: "planner-5", memoryKeyVersion: 4 } },
			memory: {
				doc: [
					// Resumed, so consumed and its key gone; its key erased; issued, with no image recorded.
					issued(1, { erased: true, consumed: true }),
					issued(2, { erased: true }),
					issued(3, { image: null }),
					// The head's, which a wake can still resume; and one whose key is kept but isn't the head's.
					issued(4),
					issued(5),
				],
			},
		});
		let store = new SnapshotStore(config, { fetch: azure.fetch, now: () => now });
		expect(await store.sweep(...storage.args)).toBe(8);
		expect(azure.deleted.sort()).toEqual(
			[1, 2, 3, 5].flatMap(n => Object.keys(memoryImage(n))).sort(),
		);
		expect(storage.plans.get("repo/doc")?.map(item => item.name).sort()).toEqual(
			azure.deleted.sort(),
		);
	});

	test("keeps a memory image's object that a kept generation's manifest names, though no wake can resume the image", async () => {
		let named = `memory/${memoryId(2)}/chunks/000000`;
		let kept = manifest("snap-1", [named]);
		let azure = container({
			"repo/doc/manifests/snap-1.json": { at: now, body: kept.body },
			...memoryImage(2),
		});
		let storage = collections({
			documents: {
				"repo/doc": {
					chain: "planner-5",
					generations: [{
						chain: "planner-5",
						generation: 1,
						snapshotId: "snap-1",
						manifestSha256: kept.sha256,
					}],
				},
			},
			memory: { doc: [issued(2, { erased: true })] },
		});
		let store = new SnapshotStore(config, { fetch: azure.fetch, now: () => now });
		expect(await store.sweep(...storage.args)).toBe(1);
		expect(azure.deleted).toEqual([`repo/doc/memory/${memoryId(2)}/manifest.json`]);
	});

	for (
		let [why, head] of [
			["a wake consumed it", issued(4, { consumed: true })],
			["its key is gone", issued(4, { erased: true })],
		] as const
	) {
		test(`deletes the head's memory image too once ${why}, and every image of a head that has none`, async () => {
			let azure = container({ ...memoryImage(4) });
			let storage = collections({
				documents: { "repo/doc": { chain: "planner-5", memoryKeyVersion: 4 } },
				memory: { doc: [head] },
			});
			let store = new SnapshotStore(config, { fetch: azure.fetch, now: () => now });
			expect(await store.sweep(...storage.args)).toBe(2);
			let headless = container({ ...memoryImage(4) });
			let none = collections({
				documents: { "repo/doc": { chain: "planner-5" } },
				memory: { doc: [issued(4)] },
			});
			let again = new SnapshotStore(config, { fetch: headless.fetch, now: () => now });
			expect(await again.sweep(...none.args)).toBe(2);
		});
	}

	test("deletes nothing of a document that can't be collected now, as while its runner lease lives", async () => {
		let azure = container({ "repo/doc/manifests/a.json": now, [`repo/doc/${data("a")}`]: now });
		let storage = collections({ busy: ["repo/doc"] });
		let store = new SnapshotStore(config, { fetch: azure.fetch, now: () => now });
		expect(await store.sweep(...storage.args)).toBe(0);
		expect([azure.deleted, [...storage.plans.keys()], storage.ended]).toEqual([[], [], []]);
	});

	test("keeps everything when a kept generation's manifest is missing or isn't the one recorded", async () => {
		for (let variant of ["missing", "changed"] as const) {
			let recorded = manifest("snap-1", [data("a")]);
			let azure = container({
				...variant === "changed"
					? { "repo/doc/manifests/snap-1.json": { at: now, body: manifest("snap-1", []).body } }
					: {},
				[`repo/doc/${data("a")}`]: now,
				[`repo/doc/${data("b")}`]: now,
			});
			let storage = collections({
				documents: {
					"repo/doc": {
						chain: "planner-0",
						generations: [{
							chain: "planner-0",
							generation: 1,
							snapshotId: "snap-1",
							manifestSha256: recorded.sha256,
						}],
					},
				},
			});
			let store = new SnapshotStore(config, { fetch: azure.fetch, now: () => now });
			expect([variant, await store.sweep(...storage.args), azure.deleted]).toEqual([
				variant,
				0,
				[],
			]);
			expect([...storage.plans.keys()]).toEqual([]);
			expect(storage.ended).toEqual(["repo/doc"]);
		}
	});

	test("keeps everything of a document whose kept saves name a data object the store doesn't hold, and says so", async () => {
		let kept = manifest("snap-1", [data("a"), data("b")]);
		let held = (b: boolean) => ({
			"repo/doc/heads/planner-5.json": {
				at: now,
				body: JSON.stringify({ manifestKey: "manifests/snap-1.json" }),
			},
			"repo/doc/manifests/snap-1.json": { at: now, body: kept.body },
			[`repo/doc/${data("a")}`]: now,
			...b ? { [`repo/doc/${data("b")}`]: now } : {},
			// A chain a reset left, which a collection deletes once it knows what the kept save holds.
			"repo/doc/manifests/snap-0.json": { at: now, body: manifest("snap-0", [data("z")]).body },
			[`repo/doc/${data("z")}`]: now,
		});
		let sweep = async (b: boolean) => {
			let azure = container(held(b));
			let storage = collections({
				documents: {
					"repo/doc": {
						chain: "planner-5",
						generations: [{
							chain: "planner-5",
							generation: 1,
							snapshotId: "snap-1",
							manifestSha256: kept.sha256,
						}],
					},
				},
			});
			let store = new SnapshotStore(config, { fetch: azure.fetch, now: () => now });
			let warned: string[] = [];
			let warn = spyOn(console, "warn").mockImplementation((line: unknown) => {
				warned.push(String(line));
			});
			try {
				await store.sweep(...storage.args);
			} finally {
				warn.mockRestore();
			}
			return { deleted: azure.deleted.sort(), ended: storage.ended, warned };
		};
		// The save names b, and the store doesn't hold it: what the store holds and what the save says
		// disagree, so nothing is deleted.
		expect(await sweep(false)).toEqual({
			deleted: [],
			ended: ["repo/doc"],
			warned: [
				"chopin: the snapshot store's cleanup kept every saved file of 1 document whose kept saves name files the store doesn't hold (doc)",
			],
		});
		// With b there, the same collection goes ahead.
		expect(await sweep(true)).toEqual({
			deleted: [`repo/doc/${data("z")}`, "repo/doc/manifests/snap-0.json"].sort(),
			ended: ["repo/doc"],
			warned: [],
		});
	});

	test("deletes nothing of a sealed document whose data objects are stored under names its data key doesn't give them", async () => {
		// The engine stored the objects the manifest names under names another names key gives them, as it
		// would if its naming and Chopin's ever came apart. Chopin's names for them aren't listed, so the
		// objects the save needs would look unneeded.
		let drifted = objectKeys(new Uint8Array(32).fill(7));
		let stored = Object.keys(ENGINE.keyed).map(address => storedName(address, drifted));
		let azure = container({
			"repo/doc/heads/planner-5.json": {
				at: now,
				body: JSON.stringify({ manifestKey: ENGINE.manifestKey }),
			},
			[`repo/doc/${ENGINE.manifestKey}`]: {
				at: now,
				body: new Uint8Array(Buffer.from(ENGINE.envelope, "base64")),
			},
			...Object.fromEntries(stored.map(name => [`repo/doc/${name}`, now])),
		});
		let store = new SnapshotStore(config, {
			fetch: azure.fetch,
			now: () => now,
			documentKey: async () => Buffer.from(ENGINE.key, "hex"),
		});
		let warn = spyOn(console, "warn").mockImplementation(() => {});
		try {
			await store.sweep(
				...collections({
					documents: {
						"repo/doc": {
							chain: "planner-5",
							generations: [{
								chain: "planner-5",
								generation: 1,
								snapshotId: ENGINE.manifestKey.slice("manifests/".length, -".json".length),
								manifestSha256: ENGINE.manifestSha256,
							}],
						},
					},
				}).args,
			);
		} finally {
			warn.mockRestore();
		}
		expect(stored.every(name => name.startsWith("data/keyed/"))).toBe(true);
		expect(azure.deleted).toEqual([]);
	});

	test("keeps a blob written again after it was listed, and still ends its collection", async () => {
		let azure = container({ "repo/gone/manifests/a.json": now, "repo/gone/manifests/b.json": now });
		let store = new SnapshotStore(config, {
			fetch: async (url, init) => {
				// A credential still live writes b.json again after the sweep listed it, before its delete.
				if (init?.method === "DELETE" && url.endsWith("b.json")) {
					azure.write("repo/gone/manifests/b.json", now);
				}
				return azure.fetch(url, init);
			},
			now: () => now,
		});
		let storage = collections();
		expect(await store.sweep(...storage.args)).toBe(1);
		expect(azure.deleted).toEqual(["repo/gone/manifests/a.json"]);
		expect(storage.ended).toEqual(["repo/gone"]);
	});

	test("leaves a collection whose deletes Azure doesn't answer unfinished, and finishes it first a minute later", async () => {
		let azure = container({ "repo/gone/manifests/a.json": now });
		let clock = now;
		let storage = collections();
		let store = new SnapshotStore(config, { fetch: azure.fetch, now: () => clock });
		azure.failing.deletes = 500;
		await expect(store.sweep(...storage.args)).rejects.toThrow("didn't answer a delete");
		expect(storage.plans.get("repo/gone")).toEqual([{
			name: "repo/gone/manifests/a.json",
			etag: '"0x1"',
		}]);
		expect(storage.ended).toEqual([]);
		// Its plan is what the next sweep finishes, as any server process would after a restart.
		let next = collections({
			unfinished: [{
				epoch: 7,
				scope: { kind: "document", repositoryId: "repo", document: "gone" },
				plan: storage.plans.get("repo/gone")!,
			}],
		});
		azure.failing.deletes = false;
		clock = now + 60_000;
		expect(await store.sweep(...next.args)).toBe(1);
		expect(azure.deleted).toEqual(["repo/gone/manifests/a.json"]);
		expect(next.ended[0]).toBe("7");
	});

	test("ends a collection whose deletes Azure refuses outright, so the document's writes go on, and tries again an hour later", async () => {
		let azure = container({ "repo/gone/manifests/a.json": now, "repo/gone/manifests/b.json": now });
		let clock = now;
		let storage = collections();
		let store = new SnapshotStore(config, { fetch: azure.fetch, now: () => clock });
		azure.failing.deletes = 403;
		await expect(store.sweep(...storage.args)).rejects.toThrow(
			"Give Chopin's managed identity the Storage Blob Data Contributor role on the container snapshots",
		);
		expect(storage.ended).toEqual(["repo/gone"]);
		expect(azure.deleted).toEqual([]);
		// Not a minute later, as for a collection left unfinished: the next sweep is an hour on.
		clock = now + 60_000;
		expect(await store.sweep(...collections().args)).toBe(0);
		azure.failing.deletes = false;
		clock = now + SNAPSHOT_SWEEP_MS;
		expect(await store.sweep(...collections().args)).toBe(2);
	});

	test("keeps a collection an earlier pass left unanswered, even when Azure refuses its deletes now", async () => {
		let azure = container({ "repo/gone/manifests/a.json": now });
		let clock = now;
		let store = new SnapshotStore(config, { fetch: azure.fetch, now: () => clock });
		let first = collections();
		azure.failing.deletes = 500;
		await expect(store.sweep(...first.args)).rejects.toThrow("didn't answer a delete");
		// That pass's deletes may still land; a refusal of the next pass's says nothing of them.
		let replay = collections({
			unfinished: [{
				epoch: 7,
				scope: { kind: "document", repositoryId: "repo", document: "gone" },
				plan: first.plans.get("repo/gone")!,
			}],
		});
		azure.failing.deletes = 403;
		clock = now + 60_000;
		await expect(store.sweep(...replay.args)).rejects.toThrow("Storage Blob Data Contributor");
		expect(replay.ended).toEqual([]);
		// A minute later, once Azure deletes, it ends.
		azure.failing.deletes = false;
		clock = now + 120_000;
		expect(await store.sweep(...replay.args)).toBe(1);
		expect(replay.ended).toEqual(["7"]);
	});

	test("deletes at most 1,000 blobs in one collection, and the rest at the next sweep", async () => {
		let blobs: Record<string, number> = {};
		for (let i = 0; i < 1_001; i++) blobs[`repo/gone/manifests/${i}.json`] = now;
		let azure = container(blobs);
		let clock = now;
		let store = new SnapshotStore(config, { fetch: azure.fetch, now: () => clock });
		let storage = collections();
		expect(await store.sweep(...storage.args)).toBe(1_000);
		expect(storage.plans.get("repo/gone")).toHaveLength(1_000);
		expect(storage.ended).toEqual(["repo/gone"]);
		clock = now + SNAPSHOT_SWEEP_MS;
		expect(await store.sweep(...collections().args)).toBe(1);
	});

	test("keeps a blob written after the listing, which no plan names", async () => {
		let azure = container({ "repo/gone/manifests/a.json": now });
		let store = new SnapshotStore(config, {
			fetch: async (url, init) => {
				if (init?.method === "DELETE") azure.write(`repo/gone/${data("late")}`, now);
				return azure.fetch(url, init);
			},
			now: () => now,
		});
		expect(await store.sweep(...collections().args)).toBe(1);
		expect(azure.has(`repo/gone/${data("late")}`)).toBe(true);
	});

	test("keeps everything when a kept manifest names an object outside the document's own prefix", async () => {
		for (let outside of ["../other/data/sha256/ab/ab", "/repo/other/x", "data//x"]) {
			let kept = manifest("snap-1", [data("a"), outside]);
			let azure = container({
				"repo/doc/manifests/snap-1.json": { at: now, body: kept.body },
				[`repo/doc/${data("a")}`]: now,
				[`repo/doc/${data("b")}`]: now,
			});
			let storage = collections({
				documents: {
					"repo/doc": {
						chain: "planner-0",
						generations: [{
							chain: "planner-0",
							generation: 1,
							snapshotId: "snap-1",
							manifestSha256: kept.sha256,
						}],
					},
				},
			});
			let store = new SnapshotStore(config, { fetch: azure.fetch, now: () => now });
			expect([outside, await store.sweep(...storage.args), azure.deleted]).toEqual([
				outside,
				0,
				[],
			]);
		}
	});

	test("finishes a plan whose blobs went or were written since, and keeps the ones written since", async () => {
		let azure = container({ "repo/doc/manifests/a.json": now, "repo/doc/manifests/b.json": now });
		azure.write("repo/doc/manifests/b.json", now);
		let storage = collections({
			busy: ["repo/doc"],
			unfinished: [{
				epoch: 3,
				scope: { kind: "document", repositoryId: "repo", document: "doc" },
				plan: [
					{ name: "repo/doc/manifests/a.json", etag: '"0x1"' },
					{ name: "repo/doc/manifests/b.json", etag: '"0x1"' },
					{ name: "repo/doc/manifests/c.json", etag: '"0x1"' },
				],
			}],
		});
		let store = new SnapshotStore(config, { fetch: azure.fetch, now: () => now });
		expect(await store.sweep(...storage.args)).toBe(1);
		expect(azure.deleted).toEqual(["repo/doc/manifests/a.json"]);
		expect(azure.has("repo/doc/manifests/b.json")).toBe(true);
		expect(storage.ended).toEqual(["3"]);
	});

	test("deletes a repository's bases that it doesn't keep, and none while it can't collect them", async () => {
		let kept = "11111111-1111-4111-8111-111111111111";
		let old = "22222222-2222-4222-8222-222222222222";
		let azure = container({
			[`repo/_bases/${kept}/bases/base-a.json`]: now,
			[`repo/_bases/${old}/bases/base-b.json`]: now,
			[`repo/_bases/${old}/${data("b")}`]: now,
			// Not a base's folder: the store's own name stays.
			"repo/_bases/notes/x": now,
		});
		let busy = collections({ busy: ["bases:repo"] });
		let store = new SnapshotStore(config, { fetch: azure.fetch, now: () => now });
		expect(await store.sweep(...busy.args)).toBe(0);
		let storage = collections({ bases: { repo: [kept] } });
		store = new SnapshotStore(config, { fetch: azure.fetch, now: () => now });
		expect(await store.sweep(...storage.args)).toBe(2);
		expect(azure.deleted.sort()).toEqual([
			`repo/_bases/${old}/${data("b")}`,
			`repo/_bases/${old}/bases/base-b.json`,
		].sort());
		expect(storage.ended).toEqual(["bases:repo"]);
	});

	test("never deletes a top-level name of the store's own, or a prefix whose names aren't plain ids", async () => {
		let azure = container({
			"_staging/doc/manifests/a.json": now - 48 * hour,
			"repo/doc.v2/manifests/a.json": now - 48 * hour,
			"repo.v2/doc/manifests/b.json": now - 48 * hour,
		});
		let store = new SnapshotStore(config, { fetch: azure.fetch, now: () => now });
		expect(await store.sweep(...collections().args)).toBe(0);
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
				"repo/gone/manifests/a.json": now,
				"repo/kept/manifests/k.json": now,
				"other/doc/manifests/x.json": now,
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
				let listed = (await response.text()).replace(
					"</Blobs>",
					`<Blob><Name>${odd}</Name><Properties><Last-Modified>${
						new Date(now).toUTCString()
					}</Last-Modified><Etag>"0x1"</Etag></Properties></Blob></Blobs>`,
				);
				return new Response(listed);
			};
			let storage = collections({ busy: ["repo/kept", "other/doc"] });
			let store = new SnapshotStore(config, { fetch, now: () => now });
			expect([odd, await store.sweep(...storage.args), azure.deleted]).toEqual([odd, 0, []]);
		}
	});

	test("deletes nothing, and fails, when Azure refuses a listing", async () => {
		let azure = container({ "repo/gone/manifests/a.json": now });
		let fetch = async (url: string, init?: RequestInit) =>
			init?.method !== "DELETE" && !url.startsWith("http://169.254.169.254/")
				? new Response("<Error><Code>AuthorizationFailure</Code></Error>", { status: 403 })
				: azure.fetch(url, init);
		let store = new SnapshotStore(config, { fetch, now: () => now });
		await expect(store.sweep(...collections().args)).rejects.toThrow("AuthorizationFailure");
		expect(azure.deleted).toEqual([]);
	});

	test("keeps everything under a prefix where one blob is listed without its name, its ETag, or a time it can read", async () => {
		for (let variant of [0, 1, 2, 3]) {
			let azure = container({
				"repo/gone/manifests/a.json": now,
				"repo/gone/manifests/b.json": now,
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
			let storage = collections();
			let store = new SnapshotStore(config, { fetch, now: () => now });
			expect([variant, await store.sweep(...storage.args), azure.deleted]).toEqual([
				variant,
				0,
				[],
			]);
			expect(storage.ended).toEqual(["repo/gone"]);
		}
	});

	test("keeps every probe when the probes' listing can't be fully read", async () => {
		let azure = container({
			"_probe/a/.atomic-probe": now - 25 * hour,
			"_probe/b/.atomic-probe": now - 25 * hour,
		}, { badListing: "_probe/b/.atomic-probe" });
		let store = new SnapshotStore(config, { fetch: azure.fetch, now: () => now });
		expect(await store.sweep(...collections().args)).toBe(0);
		expect(azure.deleted).toEqual([]);
	});

	test("reads every page of a listing", async () => {
		let azure = container({ "repo/gone/manifests/a.json": now, "repo/gone/manifests/b.json": now });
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
		let store = new SnapshotStore(config, { fetch, now: () => now });
		expect(await store.sweep(...collections().args)).toBe(2);
		expect(azure.deleted.sort()).toEqual([
			"repo/gone/manifests/a.json",
			"repo/gone/manifests/b.json",
		]);
	});

	test("asks Azure nothing within an hour of its last sweep", async () => {
		let azure = container({ "repo/gone/manifests/a.json": now });
		let asked = 0;
		let fetch = async (url: string, init?: RequestInit) => {
			asked++;
			return azure.fetch(url, init);
		};
		let clock = now;
		let store = new SnapshotStore(config, { fetch, now: () => clock });
		await store.sweep(...collections({ busy: ["repo/gone"] }).args);
		let after = asked;
		clock = now + hour - 1;
		expect(await store.sweep(...collections().args)).toBe(0);
		expect(asked).toBe(after);
	});
});
