import { SnapshotStore } from "./store";

/**
 * Azure as a snapshot store sees it: a managed identity's token, a user delegation key that lasts as
 * long as it was asked to, and blobs written, read and deleted by path. `asked` holds every request,
 * in order, as its method and URL; `blobs` what is stored, by path.
 */
export function fakeAzure() {
	let asked: string[] = [];
	let blobs = new Map<string, string>();
	let fetch = async (url: string, init?: RequestInit) => {
		let method = init?.method ?? "GET";
		asked.push(method === "GET" || method === "POST" ? url : `${method} ${url}`);
		if (url.startsWith("http://169.254.169.254/")) return Response.json({ access_token: "token" });
		if (url.includes("comp=userdelegationkey")) {
			let expiry = /<Expiry>([^<]*)</.exec(String(init?.body))![1];
			return new Response(
				`<?xml version="1.0" encoding="utf-8"?><UserDelegationKey><SignedOid>oid</SignedOid>`
					+ `<SignedTid>tid</SignedTid><SignedStart>2026-01-01T00:00:00Z</SignedStart>`
					+ `<SignedExpiry>${expiry}</SignedExpiry><SignedService>b</SignedService>`
					+ `<SignedVersion>2025-01-05</SignedVersion><Value>AAAA</Value></UserDelegationKey>`,
			);
		}
		let path = new URL(url).pathname;
		if (method === "PUT") {
			blobs.set(path, String(init?.body));
			return new Response(null, { status: 201, headers: { etag: `"0x${blobs.size}"` } });
		}
		if (method === "DELETE") {
			blobs.delete(path);
			return new Response(null, { status: 202 });
		}
		let blob = blobs.get(path);
		return blob === undefined
			? new Response("<Error><Code>BlobNotFound</Code></Error>", { status: 404 })
			: new Response(blob);
	};
	return { asked, blobs, fetch };
}

/**
 * A snapshot store on a fake Azure, for routes that hand its credentials out. A read of a key in
 * `objects`, by the last two parts of its path (`manifests/ID.json`, `heads/CHAIN.json`), finds that
 * object, once its promise in `waits` settles; any other request goes to `fetch`.
 */
export function fakeSnapshotStore(
	fetch: (url: string, init?: RequestInit) => Promise<Response> = fakeAzure().fetch,
): SnapshotStore & { objects: Map<string, string>; waits: Map<string, Promise<unknown>> } {
	let objects = new Map<string, string>();
	let waits = new Map<string, Promise<unknown>>();
	let store = new SnapshotStore({
		url: "https://chopinsnap.blob.core.windows.net/snapshots",
		account: "chopinsnap",
		container: "snapshots",
	}, {
		fetch: async (url, init) => {
			let key = new URL(url).pathname.split("/").slice(-2).join("/");
			if ((init?.method ?? "GET") === "GET" && (objects.has(key) || waits.has(key))) {
				await waits.get(key);
				let value = objects.get(key);
				return new Response(value, { status: value === undefined ? 404 : 200 });
			}
			return fetch(url, init);
		},
	});
	return Object.assign(store, { objects, waits });
}
