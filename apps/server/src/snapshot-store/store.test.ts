import { describe, expect, test } from "bun:test";

import { fakeAzure as azure } from "./fake-azure.test-fixtures";
import {
	SNAPSHOT_SAS_MS,
	SNAPSHOT_SWEEP_MS,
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
		await expect(sweeping.sweep(async () => true)).rejects.toThrow(SnapshotStoreError);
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
			await store.sweep(everythingGone).catch(error => {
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
		await store.sweep(everythingGone).catch(error => {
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
		await store.sweep(everythingGone).catch(error => {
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

describe("what the snapshot store holds", () => {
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
