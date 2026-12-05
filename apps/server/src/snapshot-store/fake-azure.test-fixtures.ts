import { SnapshotStore } from "./store";

/**
 * Azure as a snapshot store sees it: a managed identity's token, then a user delegation key that
 * lasts as long as it was asked to. `asked` holds every URL requested, in order.
 */
export function fakeAzure() {
	let asked: string[] = [];
	let fetch = async (url: string, init?: RequestInit) => {
		asked.push(url);
		if (url.startsWith("http://169.254.169.254/")) return Response.json({ access_token: "token" });
		let expiry = /<Expiry>([^<]*)</.exec(String(init?.body))![1];
		return new Response(
			`<?xml version="1.0" encoding="utf-8"?><UserDelegationKey><SignedOid>oid</SignedOid>`
				+ `<SignedTid>tid</SignedTid><SignedStart>2026-01-01T00:00:00Z</SignedStart>`
				+ `<SignedExpiry>${expiry}</SignedExpiry><SignedService>b</SignedService>`
				+ `<SignedVersion>2025-01-05</SignedVersion><Value>AAAA</Value></UserDelegationKey>`,
		);
	};
	return { asked, fetch };
}

/** A snapshot store on a fake Azure, for routes that hand its credentials out. */
export function fakeSnapshotStore(): SnapshotStore {
	return new SnapshotStore({
		url: "https://chopinsnap.blob.core.windows.net/snapshots",
		account: "chopinsnap",
		container: "snapshots",
	}, { fetch: fakeAzure().fetch });
}
