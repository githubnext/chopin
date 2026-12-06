import { expect, test } from "bun:test";

import { unavailable } from "../storage/errors";
import { poolServer } from "../testing/pool-runners";

test("a checked revoke that commits, then can't finish ending what ran there, still answers the work it ended", async () => {
	let env = await poolServer();
	let machines = env.storage.machines;
	let get = machines.get.bind(machines);
	let revoke = machines.revokePoolIfWork.bind(machines);
	try {
		let machine = await env.connectPool("pool-1");
		await env.runtime.plannerAsked(env.channel.id, "chat-send", "U_member");
		await machine.poll([]);
		let path = `/api/pool/machines/${machine.id}`;
		let seen = await (await env.req("GET", `${path}/work`, { login: "member" })).json();
		expect(seen.work).toHaveLength(1);
		expect(seen.work[0]).toStartWith(`lease:${env.channel.id}@`);
		// Storage revokes it, then fails the reads that end what ran there.
		let committed = false;
		machines.revokePoolIfWork = async (...args) => {
			let outcome = await revoke(...args);
			committed = outcome.revoked;
			return outcome;
		};
		machines.get = async id => {
			if (id === machine.id && committed) throw unavailable("the database is away");
			return get(id);
		};
		let unfinished = await env.req("POST", `${path}/revoke`, {
			login: "member",
			body: { expectWorkHash: seen.workHash },
		});
		expect(committed).toBe(true);
		expect(unfinished.status).toBe(503);
		expect(unfinished.headers.get("retry-after")).toBe("5");
		expect(await unfinished.json()).toEqual({
			error: "unavailable",
			message:
				"The pool machine is revoked, but Chopin couldn't finish ending what ran there yet. Keep this answer's work and ended, then revoke it again to finish: that ends nothing more and lists nothing.",
			work: seen.work,
			ended: seen.work,
		});
		// Once storage answers again, a repeat finishes it, and lists nothing: this one ended nothing.
		machines.get = get;
		let repeated = await env.req("POST", `${path}/revoke`, {
			login: "member",
			body: { expectWorkHash: seen.workHash },
		});
		expect(repeated.status).toBe(200);
		expect(await repeated.json()).toEqual({ revoked: true });
	} finally {
		machines.get = get;
		machines.revokePoolIfWork = revoke;
		await env.cleanup();
	}
});
