import { expect, spyOn, test } from "bun:test";
import { configured } from "./config-conversation.test-fixtures";

test("with no snapshot store set, snapshots are off", () => {
	expect(configured().snapshotStore).toBeUndefined();
});

test("a snapshot store set is read", () => {
	expect(
		configured({ SNAPSHOT_STORE_URL: "https://acct1.blob.core.windows.net/snapshots" })
			.snapshotStore,
	).toEqual({
		url: "https://acct1.blob.core.windows.net/snapshots",
		account: "acct1",
		container: "snapshots",
	});
});

test("a snapshot store setting Chopin can't use turns snapshots off with one line saying why, and Chopin still starts", () => {
	for (
		let env of [
			{ SNAPSHOT_STORE_URL: "http://acct1.blob.core.windows.net/snapshots" },
			{ SNAPSHOT_STORE_URL: "https://acct1.blob.core.windows.net/snapshots?sv=1&sig=x" },
			{ SNAPSHOT_STORE_URL: "not a url" },
			{ SNAPSHOT_STORE_URL: "https://acct1.blob.evil.example/snapshots" },
			{ SNAPSHOT_STORE_URL: "https://acct1.blob.core.windows.net.evil.example/snapshots" },
			{ SNAPSHOT_STORE_URL: "https://acct1.blob.core.windows.net:8443/snapshots" },
			{ SNAPSHOT_STORE_CLIENT_ID: "00000000-0000-0000-0000-000000000000" },
		]
	) {
		let logged = spyOn(console, "error").mockImplementation(() => {});
		try {
			expect(configured(env).snapshotStore, JSON.stringify(env)).toBeUndefined();
			expect(logged).toHaveBeenCalledTimes(1);
			expect(String(logged.mock.calls[0]?.[0])).toStartWith("chopin: snapshots are off: ");
		} finally {
			logged.mockRestore();
		}
	}
});
