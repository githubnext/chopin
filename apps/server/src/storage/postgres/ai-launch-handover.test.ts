import { expect, it } from "bun:test";
import { AiCredentials } from "../../ai/credentials";
import { contractId, testLease } from "../contract-support";
import { PostgresStorage } from "./adapter";

let url = process.env.TEST_DATABASE_URL;

if (url) {
	it("the former writer reports a refused catalog launch cleanup without an error", async () => {
		let storage = new PostgresStorage(url);
		await storage.migrate();
		let lease = await testLease(storage);
		let userId = contractId("catalog-user");
		let launchId = contractId("catalog-launch");
		let now = new Date();
		let digest = crypto.getRandomValues(new Uint8Array(32));
		await storage.users.put({ id: userId, login: "mona", avatarUrl: "", now });
		await storage.aiPlaceholders.put([{
			digest,
			launchId,
			launchDigest: crypto.getRandomValues(new Uint8Array(32)),
			owner: "link:catalog",
			userId,
			provider: "openai",
			expiresAt: new Date(now.getTime() + 60_000),
		}]);
		let outgoing = Bun.spawn([
			process.execPath,
			"--no-env-file",
			"-e",
			`
			import { AiCredentials } from ${JSON.stringify(`${import.meta.dir}/../../ai/credentials.ts`)};
			import { endLaunch } from ${JSON.stringify(`${import.meta.dir}/../../ai/launches.ts`)};
			import { PostgresStorage } from ${JSON.stringify(`${import.meta.dir}/adapter.ts`)};
			let storage = new PostgresStorage(process.env.TEST_DATABASE_URL);
			let lease = JSON.parse(process.env.CATALOG_WRITER);
			lease.expiresAt = new Date(lease.expiresAt);
			let credentials = new AiCredentials({
				storage, lease: () => lease, key: new Uint8Array(32), origin: "https://chopin.test",
				githubToken: async () => undefined, copilotToken: async () => undefined,
				machineMay: async () => true,
			});
			console.log("catalog ready");
			await Bun.stdin.text();
			let reported = Promise.withResolvers();
			let info = console.info;
			let error = console.error;
			console.info = (...args) => { info(...args); reported.resolve(); };
			console.error = (...args) => { error(...args); reported.resolve(); };
			endLaunch(credentials, process.env.CATALOG_LAUNCH);
			await reported.promise;
			await storage.close();
		`,
		], {
			env: { ...process.env, CATALOG_WRITER: JSON.stringify(lease), CATALOG_LAUNCH: launchId },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		let output = outgoing.stdout.pipeThrough(new TextDecoderStream()).getReader();
		let errors = new Response(outgoing.stderr).text();
		try {
			expect((await output.read()).value).toContain("catalog ready");
			expect(await storage.leases.release(lease)).toBe(true);
			let successor = (await storage.leases.acquire(lease.name, "successor", 60_000))!;
			try {
				outgoing.stdin.end();
				expect(await outgoing.exited).toBe(0);
				expect(await errors).not.toContain("could not end an AI launch");
				expect((await output.read()).value).toContain(
					"skipped ending an AI launch because this server no longer holds the writer lease",
				);
				expect(await storage.aiPlaceholders.find(digest, now)).toMatchObject({ launchId });
				let incoming = new AiCredentials({
					storage,
					lease: () => successor,
					key: new Uint8Array(32),
					origin: "https://chopin.test",
					githubToken: async () => undefined,
					copilotToken: async () => undefined,
					machineMay: async () => true,
					ownerLive: async launch => launch.launchId !== launchId,
				});
				expect(await incoming.retire()).toBe(1);
				expect(await storage.aiPlaceholders.find(digest, now)).toBeUndefined();
			} finally {
				await storage.aiPlaceholders.deleteLaunch(successor, launchId);
				await storage.leases.release(successor);
			}
		} finally {
			if (outgoing.exitCode === null) outgoing.kill();
			await outgoing.exited;
			await storage.close();
		}
	}, 10_000);
} else {
	it.skip("AI launch handover needs TEST_DATABASE_URL", () => {});
}
