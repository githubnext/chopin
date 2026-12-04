import { expect, test } from "bun:test";

import { GitHubError, GitHubTokenError } from "../github/client";
import { testLease } from "../storage/contract-support";
import { MemoryStorage } from "../storage/memory/adapter";
import { MachineError, Machines } from "./machines";

import type { GitHubTokenGrant } from "../github/client";

const KEY = new Uint8Array(32).fill(7);

function grant(access: string, refresh: string, accessExpiresIn = 28_800): GitHubTokenGrant {
	return {
		accessToken: access,
		accessExpiresIn,
		refreshToken: refresh,
		refreshExpiresIn: 15_897_600,
	};
}

async function setup() {
	let storage = new MemoryStorage();
	await storage.users.put({ id: "alice", login: "alice", avatarUrl: "", now: new Date() });
	let lease = await testLease(storage);
	let now = new Date("2026-03-01T00:00:00.000Z");
	let refreshed: string[] = [];
	let github = {
		next: 1,
		refuse: false,
		refresh: async (token: string) => {
			refreshed.push(token);
			if (github.refuse) throw new GitHubTokenError("GitHub rejected the token refresh", 401, true);
			github.next++;
			return grant(`ghu_machine_${github.next}`, `ghr_machine_${github.next}`);
		},
	};
	let admitted = true;
	/** Whom GitHub refused through a machine, and when GitHub last took that machine's token. */
	let refusals: Array<{ userId: string; validAt: Date }> = [];
	let create = (
		refresh = (token: string) => github.refresh(token),
		scope: { origin: string; previousOrigins?: string[] } = { origin: "https://chopin.test" },
	) =>
		new Machines(storage, () => now, {
			key: KEY,
			...scope,
			clientId: "client",
			refresh,
			authorize: async () => admitted,
			lease: () => lease,
			refused: async (userId, validAt) => void refusals.push({ userId, validAt }),
		});
	let machines = create();
	let paired = await machines.pair({
		userId: "alice",
		label: "laptop",
		repositories: [{ repositoryId: "R_1", repository: "org/repo", commit: "a".repeat(40) }],
		autoRun: true,
		grant: grant("ghu_machine_1", "ghr_machine_1"),
	});
	return {
		storage,
		machines,
		create,
		paired,
		github,
		refreshed,
		advance: (ms: number) => now = new Date(now.getTime() + ms),
		now: () => now,
		clock: () => now,
		deny: () => admitted = false,
		refusals,
	};
}

function unexpectedRefresh(token: string): never {
	throw new Error(`no refresh expected for ${token}`);
}

async function failure(promise: Promise<unknown>) {
	let error = await promise.then(() => undefined, err => err);
	expect(error).toBeInstanceOf(MachineError);
	return (error as MachineError).code;
}

test("a paired machine stores only its token hash and ciphertext, and survives a restart", async () => {
	let { storage, create, paired } = await setup();
	expect(paired.token).toMatch(/^chopin_m_[A-Za-z0-9_-]{43}$/);
	let stored = (await storage.machines.get(paired.machine.id))!;
	let raw = new TextDecoder().decode(stored.credentials!.ciphertext);
	for (let secret of [paired.token, "ghu_machine_1", "ghr_machine_1"]) {
		expect(raw).not.toContain(secret);
		expect(JSON.stringify(stored)).not.toContain(secret);
	}
	expect(Buffer.from(stored.tokenHash).toString("utf8")).not.toContain(paired.token);

	// A new process reads the same storage with the same key.
	let restarted = create();
	let machine = await restarted.authenticate(paired.token);
	expect(machine.id).toBe(paired.machine.id);
	expect(await restarted.use(machine, async token => token)).toBe("ghu_machine_1");
});

test("an unknown, malformed, or revoked token is refused as machine-revoked", async () => {
	let { machines, paired } = await setup();
	expect(await failure(machines.authenticate("chopin_m_" + "A".repeat(43)))).toBe(
		"machine-revoked",
	);
	expect(await failure(machines.authenticate("not a token"))).toBe("machine-revoked");
	expect(await machines.revoke(paired.machine.id, "bob")).toBe(false);
	expect(await machines.revoke(paired.machine.id, "alice")).toBe(true);
	expect(await failure(machines.authenticate(paired.token))).toBe("machine-revoked");
	expect(await machines.list("alice")).toEqual([]);
});

test("an expiring access token is refreshed once and the rotation persists", async () => {
	let { machines, create, paired, refreshed, advance } = await setup();
	advance(28_800_000 - 60_000);
	let machine = await machines.authenticate(paired.token);
	let [first, second] = await Promise.all([
		machines.use(machine, async token => token),
		machines.use(machine, async token => token),
	]);
	expect([first, second]).toEqual(["ghu_machine_2", "ghu_machine_2"]);
	expect(refreshed).toEqual(["ghr_machine_1"]);
	let restarted = create();
	expect(await restarted.use(await restarted.authenticate(paired.token), async token => token))
		.toBe("ghu_machine_2");
	expect(refreshed).toEqual(["ghr_machine_1"]);
});

test("a rejected access token is refreshed and the call retried", async () => {
	let { machines, paired } = await setup();
	let machine = await machines.authenticate(paired.token);
	let seen: string[] = [];
	let value = await machines.use(machine, async token => {
		seen.push(token);
		if (token === "ghu_machine_1") throw new GitHubError("Bad credentials", 401);
		return "ok";
	});
	expect(value).toBe("ok");
	expect(seen).toEqual(["ghu_machine_1", "ghu_machine_2"]);
});

test("a refused refresh marks the machine for re-authorization, not revocation", async () => {
	let { machines, storage, paired, github, advance } = await setup();
	github.refuse = true;
	advance(28_800_000);
	let machine = await machines.authenticate(paired.token);
	expect(await failure(machines.use(machine, async token => token))).toBe("machine-reauthorize");
	expect(await failure(machines.authenticate(paired.token))).toBe("machine-reauthorize");
	let stored = (await storage.machines.get(paired.machine.id))!;
	expect(stored.reauthorizeAt).toBeDefined();
	expect(stored.revokedAt).toBeUndefined();
	expect(stored.credentials).toBeUndefined();
	expect((await machines.list("alice")).map(value => value.id)).toEqual([paired.machine.id]);
});

test("a freshly refreshed token GitHub still refuses needs re-authorization", async () => {
	let { machines, paired } = await setup();
	let machine = await machines.authenticate(paired.token);
	expect(
		await failure(machines.use(machine, async () => {
			throw new GitHubError("Bad credentials", 401);
		})),
	).toBe("machine-reauthorize");
});

test("GitHub refusing a machine's authorization is told with when GitHub last took its token", async () => {
	let refusedRefresh = await setup();
	let paired = refusedRefresh.now();
	refusedRefresh.github.refuse = true;
	refusedRefresh.advance(28_800_000);
	let machine = await refusedRefresh.machines.authenticate(refusedRefresh.paired.token);
	await failure(refusedRefresh.machines.use(machine, async token => token));
	expect(refusedRefresh.refusals).toEqual([{ userId: "alice", validAt: paired }]);

	// GitHub took the token it refreshed just before it refused that one too.
	let refusedToken = await setup();
	let answered = await refusedToken.machines.authenticate(refusedToken.paired.token);
	refusedToken.advance(60_000);
	await failure(refusedToken.machines.use(answered, async () => {
		throw new GitHubError("Bad credentials", 401);
	}));
	expect(refusedToken.refusals).toEqual([{ userId: "alice", validAt: refusedToken.now() }]);

	// A refresh token that ran out on its own is no refusal.
	let expired = await setup();
	expired.advance(15_897_600_000);
	let lapsed = await expired.machines.authenticate(expired.paired.token);
	expect(await failure(expired.machines.use(lapsed, async token => token))).toBe(
		"machine-reauthorize",
	);
	expect(expired.refusals).toEqual([]);
});

test("an owner who is no longer admitted loses the machine", async () => {
	let { machines, paired, deny } = await setup();
	deny();
	let machine = await machines.authenticate(paired.token);
	expect(await failure(machines.use(machine, async token => token))).toBe("machine-revoked");
	expect(await failure(machines.authenticate(paired.token))).toBe("machine-revoked");
});

test("a refresh refused because another instance rotated first uses that instance's credentials", async () => {
	let { storage, create, paired, advance } = await setup();
	// GitHub refresh tokens are single-use: the second instance to spend ghr_machine_1 is refused.
	let spent = new Set<string>();
	let issued = 1;
	let github = async (token: string) => {
		if (spent.has(token)) {
			throw new GitHubTokenError("GitHub rejected the token refresh", 400, true);
		}
		spent.add(token);
		issued++;
		return grant(`ghu_machine_${issued}`, `ghr_machine_${issued}`);
	};
	let reached = Promise.withResolvers<void>();
	let held = Promise.withResolvers<void>();
	let slow = create(async token => {
		reached.resolve();
		await held.promise;
		return github(token);
	});
	let fast = create(github);
	advance(28_800_000);
	let late = slow.use(await slow.authenticate(paired.token), async token => token);
	await reached.promise;
	expect(await fast.use(await fast.authenticate(paired.token), async token => token))
		.toBe("ghu_machine_2");
	held.resolve();
	expect(await late).toBe("ghu_machine_2");
	let stored = (await storage.machines.get(paired.machine.id))!;
	expect(stored.credentials?.revision).toBe(2);
	expect(stored.reauthorizeAt).toBeUndefined();
	expect(spent).toEqual(new Set(["ghr_machine_1"]));
});

test("a refresh refused while another instance rotates tells of no refusal", async () => {
	let { storage, create, paired, advance, refusals } = await setup();
	let refused = create(async () => {
		throw new GitHubTokenError("GitHub rejected the token refresh", 401, true);
	});
	let other = create();
	let reauthorize = storage.machines.reauthorize.bind(storage.machines);
	// The other instance rotates after this one found nothing newer, before it marks the machine.
	storage.machines.reauthorize = async (...args) => {
		await other.use(await other.authenticate(paired.token), async token => token);
		return reauthorize(...args);
	};
	advance(28_800_000);
	expect(await refused.use(await refused.authenticate(paired.token), async token => token))
		.toBe("ghu_machine_2");
	expect(refusals).toEqual([]);
});

test("a machine paired before the deployment moved keeps working and is re-encrypted under the new origin", async () => {
	let { storage, create, paired, refreshed } = await setup();
	let logged: unknown[][] = [];
	let info = console.info;
	console.info = (...values: unknown[]) => logged.push(values);
	try {
		// Restart after APP_ORIGIN moved to a new name, listing the old one as previous.
		let moved = create(unexpectedRefresh, {
			origin: "https://chopin.example.com",
			previousOrigins: ["https://chopin.test"],
		});
		let machine = await moved.authenticate(paired.token);
		let [first, second] = await Promise.all([
			moved.use(machine, async token => token),
			create(unexpectedRefresh, {
				origin: "https://chopin.example.com",
				previousOrigins: ["https://chopin.test"],
			}).use(machine, async token => token),
		]);
		expect([first, second]).toEqual(["ghu_machine_1", "ghu_machine_1"]);
	} finally {
		console.info = info;
	}
	expect(refreshed).toEqual([]);
	expect((await storage.machines.get(paired.machine.id))!.credentials?.revision).toBe(2);
	expect(logged.length).toBeGreaterThan(0);
	expect(JSON.stringify(logged)).not.toContain("ghu_machine_1");

	// Nothing depends on the old origin any more.
	let later = create(unexpectedRefresh, { origin: "https://chopin.example.com" });
	expect(await later.use(await later.authenticate(paired.token), async token => token))
		.toBe("ghu_machine_1");
});

test("a machine whose grant was stored under an origin not listed as previous is refused", async () => {
	let { storage, create, paired } = await setup();
	let moved = create(undefined, {
		origin: "https://chopin.example.com",
		previousOrigins: ["https://old.example.com"],
	});
	let machine = await moved.authenticate(paired.token);
	expect(await failure(moved.use(machine, async token => token))).toBe("machine-reauthorize");
	expect((await storage.machines.get(paired.machine.id))!.credentials?.revision).toBe(1);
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
	let machine = await create(unexpectedRefresh).authenticate(token);
	expect(machine.id).toBe(paired.machine.id);
	expect(await failure(machines.authenticate(paired.token))).toBe("machine-revoked");
	expect(await failure(create().authenticate(paired.token))).toBe("machine-revoked");
	// Its GitHub grant was stored again for the new token, and only that.
	let stored = (await storage.machines.get(paired.machine.id))!;
	expect(stored.credentials?.revision).toBe(2);
	expect(stored.pendingToken).toBeUndefined();
	for (let reader of [machines, create(unexpectedRefresh)]) {
		expect(await reader.use(await reader.authenticate(token), async github => github))
			.toBe("ghu_machine_1");
	}
});

test("a machine that never stored its new token keeps its old one, and the new one stops working", async () => {
	let { machines, paired, advance } = await setup();
	advance(30_000);
	let lost = await issued(machines, paired.token);
	advance(10 * 60_000);
	expect(await failure(machines.authenticate(lost))).toBe("machine-revoked");
	let machine = await machines.authenticate(paired.token);
	expect(await machines.use(machine, async github => github)).toBe("ghu_machine_1");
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
	let stored = (await storage.machines.get(paired.machine.id))!;
	expect(stored.credentials?.revision).toBe(2);
	let reader = create(unexpectedRefresh);
	expect(await reader.use(await reader.authenticate(token), async github => github))
		.toBe("ghu_machine_1");
});

test("a GitHub refresh racing the token's replacement keeps the grant GitHub issued, for the new token", async () => {
	let { storage, machines, create, paired, advance, refreshed } = await setup();
	advance(28_800_000 - 60_000);
	let token = await issued(machines, paired.token);
	let reached = Promise.withResolvers<void>();
	let held = Promise.withResolvers<void>();
	let slow = create(async refresh => {
		reached.resolve();
		await held.promise;
		refreshed.push(refresh);
		return grant("ghu_machine_2", "ghr_machine_2");
	});
	let late = slow.use(await slow.authenticate(paired.token), async github => github);
	await reached.promise;
	// Another instance replaces the token, storing the grant at revision 1 again as revision 2.
	await create(unexpectedRefresh).authenticate(token);
	held.resolve();
	expect(await late).toBe("ghu_machine_2");
	let stored = (await storage.machines.get(paired.machine.id))!;
	expect(stored.credentials?.revision).toBe(3);
	expect(stored.reauthorizeAt).toBeUndefined();
	let reader = create(unexpectedRefresh);
	expect(await reader.use(await reader.authenticate(token), async github => github))
		.toBe("ghu_machine_2");
	expect(refreshed).toEqual(["ghr_machine_1"]);
});

test("a refresh for a caller that read the machine before its token was replaced is stored for the new token", async () => {
	let { machines, create, paired, advance } = await setup();
	let before = await machines.authenticate(paired.token);
	advance(30_000);
	let token = await issued(machines, paired.token);
	await machines.authenticate(token);
	advance(28_800_000);
	expect(await machines.use(before, async github => github)).toBe("ghu_machine_2");
	let reader = create(unexpectedRefresh);
	expect(await reader.use(await reader.authenticate(token), async github => github))
		.toBe("ghu_machine_2");
});

test("a new token that waited too long by the time its first use is written is no token", async () => {
	let { storage, machines, paired, advance, clock } = await setup();
	advance(30_000);
	let token = await issued(machines, paired.token);
	let reached = Promise.withResolvers<void>();
	let held = Promise.withResolvers<void>();
	let slowMachines = new Proxy(storage.machines, {
		get(target, key) {
			if (key === "get") {
				return async (id: string) => {
					reached.resolve();
					await held.promise;
					return target.get(id);
				};
			}
			let value = Reflect.get(target, key);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	let slowStorage = new Proxy(storage, {
		get(target, key) {
			if (key === "machines") return slowMachines;
			let value = Reflect.get(target, key);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	let slow = new Machines(slowStorage, clock, {
		key: KEY,
		origin: "https://chopin.test",
		clientId: "client",
		refresh: unexpectedRefresh,
	});
	let late = slow.authenticate(token);
	await reached.promise;
	advance(10 * 60_000);
	held.resolve();
	expect(await failure(late)).toBe("machine-revoked");
	expect((await machines.authenticate(paired.token)).id).toBe(paired.machine.id);
	expect((await storage.machines.get(paired.machine.id))!.credentials?.revision).toBe(1);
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
	expect(await machines.revoke(paired.machine.id, "alice")).toBe(true);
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
	await machines.revoke(paired.machine.id, "alice");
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
