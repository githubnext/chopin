import { expect, test } from "bun:test";

import { testLease } from "../storage/contract-support";
import { MemoryStorage } from "../storage/memory/adapter";
import { MachineError, Machines } from "./machines";

const KEY = new Uint8Array(32).fill(7);

async function setup() {
	let storage = new MemoryStorage();
	let lease = await testLease(storage);
	let now = new Date("2026-03-01T00:00:00.000Z");
	let create = () => new Machines(storage, () => now, { key: KEY, lease: () => lease });
	let machines = create();
	let paired = await machines.pairPool("pool-linux-1");
	return {
		storage,
		machines,
		create,
		paired,
		advance: (ms: number) => now = new Date(now.getTime() + ms),
		clock: () => now,
	};
}

async function failure(promise: Promise<unknown>) {
	let error = await promise.then(() => undefined, err => err);
	expect(error).toBeInstanceOf(MachineError);
	return (error as MachineError).code;
}

test("a paired machine stores only its token hash, holds no GitHub authorization, and survives a restart", async () => {
	let { storage, create, paired } = await setup();
	expect(paired.token).toMatch(/^chopin_m_[A-Za-z0-9_-]{43}$/);
	let stored = (await storage.machines.get(paired.machine.id))!;
	expect(JSON.stringify(stored)).not.toContain(paired.token);
	expect(Buffer.from(stored.tokenHash).toString("utf8")).not.toContain(paired.token);
	expect(stored.credentials).toBeUndefined();

	// A new process reads the same storage.
	let restarted = create();
	expect((await restarted.authenticate(paired.token)).id).toBe(paired.machine.id);
});

test("an unknown, malformed, or revoked token is refused as machine-revoked", async () => {
	let { machines, paired } = await setup();
	expect(await failure(machines.authenticate("chopin_m_" + "A".repeat(43)))).toBe(
		"machine-revoked",
	);
	expect(await failure(machines.authenticate("not a token"))).toBe("machine-revoked");
	expect(await machines.revokePool(paired.machine.id)).toBe(true);
	expect(await failure(machines.authenticate(paired.token))).toBe("machine-revoked");
});

async function issued(machines: Machines, token: string) {
	let answer = await machines.issueToken(await machines.authenticate(token));
	if (!("token" in answer)) throw new Error(`no token issued: wait ${answer.retryAfterMs} ms`);
	return answer.token;
}

test("a token issued to replace a machine's works beside it until its first use, then alone", async () => {
	let { storage, machines, create, paired, advance } = await setup();
	advance(30_000);
	let token = await issued(machines, paired.token);
	expect(token).toMatch(/^chopin_m_[A-Za-z0-9_-]{43}$/);
	expect((await machines.authenticate(paired.token)).id).toBe(paired.machine.id);
	let machine = await create().authenticate(token);
	expect(machine.id).toBe(paired.machine.id);
	expect(await failure(machines.authenticate(paired.token))).toBe("machine-revoked");
	expect(await failure(create().authenticate(paired.token))).toBe("machine-revoked");
	expect((await storage.machines.get(paired.machine.id))!.pendingToken).toBeUndefined();
	expect((await machines.authenticate(token)).id).toBe(paired.machine.id);
});

test("a machine that never stored its new token keeps its old one, and the new one stops working", async () => {
	let { machines, paired, advance } = await setup();
	advance(30_000);
	let lost = await issued(machines, paired.token);
	advance(10 * 60_000);
	expect(await failure(machines.authenticate(lost))).toBe("machine-revoked");
	expect((await machines.authenticate(paired.token)).id).toBe(paired.machine.id);
	// Asked again with its old token, it is issued one that replaces the first.
	let token = await issued(machines, paired.token);
	expect(await failure(machines.authenticate(lost))).toBe("machine-revoked");
	expect((await machines.authenticate(token)).id).toBe(paired.machine.id);
	expect(await failure(machines.authenticate(paired.token))).toBe("machine-revoked");
});

test("a machine is issued a token at most every 30 seconds, and one of concurrent asks", async () => {
	let { machines, create, paired, advance } = await setup();
	let machine = await machines.authenticate(paired.token);
	// Its token was issued as it was paired.
	expect(await machines.issueToken(machine)).toEqual({ retryAfterMs: 30_000 });
	advance(30_000);
	let answers = await Promise.all([machines.issueToken(machine), create().issueToken(machine)]);
	expect(answers.filter(answer => "token" in answer)).toHaveLength(1);
	expect(answers.filter(answer => "retryAfterMs" in answer)).toEqual([{ retryAfterMs: 30_000 }]);
	advance(10_000);
	expect(await machines.issueToken(await machines.authenticate(paired.token))).toEqual({
		retryAfterMs: 20_000,
	});
});

test("instances first using a new token at once replace the machine's token once", async () => {
	let { storage, machines, create, paired, advance } = await setup();
	advance(30_000);
	let token = await issued(machines, paired.token);
	let found = await Promise.all(
		[machines, create(), create()].map(each => each.authenticate(token)),
	);
	expect(found.map(machine => machine.id)).toEqual(Array(3).fill(paired.machine.id));
	expect((await storage.machines.get(paired.machine.id))!.tokenHash).toEqual(
		new Uint8Array(new Bun.CryptoHasher("sha256").update(token).digest()),
	);
});

test("a token replaced since it was authenticated is issued no new one", async () => {
	let { machines, paired, advance } = await setup();
	advance(30_000);
	let token = await issued(machines, paired.token);
	let before = await machines.authenticate(paired.token);
	await machines.authenticate(token);
	advance(30_000);
	expect(await failure(machines.issueToken(before))).toBe("machine-revoked");
	let machine = await machines.authenticate(token);
	expect(machine.pendingToken).toBeUndefined();
	expect("token" in await machines.issueToken(machine)).toBe(true);
});

test("a machine revoked while a token is issued to it is refused as revoked", async () => {
	let { machines, paired, advance } = await setup();
	advance(30_000);
	let machine = await machines.authenticate(paired.token);
	expect(await machines.revokePool(paired.machine.id)).toBe(true);
	expect(await failure(machines.issueToken(machine))).toBe("machine-revoked");
});

test("every issuer hears both a machine's end and its token's replacement", async () => {
	let { machines, paired, advance } = await setup();
	let heard: string[] = [];
	for (let name of ["first", "second"]) {
		machines.issuer({
			name,
			ended: machineId => void heard.push(`${name} ended ${machineId === paired.machine.id}`),
			replaced: machine => void heard.push(`${name} replaced ${machine.id === paired.machine.id}`),
		});
	}
	expect(machines.issuers()).toEqual(["first", "second"]);
	advance(30_000);
	let token = await issued(machines, paired.token);
	let machine = await machines.authenticate(token);
	expect(heard).toEqual(["first replaced true", "second replaced true"]);
	expect(machine.tokenHash).toEqual(
		new Uint8Array(new Bun.CryptoHasher("sha256").update(token).digest()),
	);
	await machines.revokePool(paired.machine.id);
	expect(heard.slice(2)).toEqual(["first ended true", "second ended true"]);
});

test("a pool machine spent ends what every issuer handed out under it, and keeps its token", async () => {
	let { machines } = await setup();
	let { machine, token } = await machines.pairPool("pool-1");
	let heard: string[] = [];
	let failing = true;
	for (let name of ["logins", "launches"]) {
		machines.issuer({
			name,
			ended: async machineId => {
				heard.push(`${name} ended ${machineId === machine.id}`);
				if (name === "logins" && failing) throw new Error("the database is out of reach");
			},
			replaced: () => void heard.push("replaced"),
		});
	}
	machines.onEnded(machineId => void heard.push(`listener ${machineId === machine.id}`));
	// One that can't end what it handed out fails the spend, once every other was asked.
	await expect(machines.spent(machine.id)).rejects.toThrow("the database is out of reach");
	expect(heard).toEqual(["listener true", "logins ended true", "launches ended true"]);
	failing = false;
	await machines.spent(machine.id);
	expect((await machines.authenticate(token)).id).toBe(machine.id);
});
