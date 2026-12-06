import { expect, spyOn, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { GitHubAppClient } from "../github/app";
import { fileAppKey } from "../github/app-key";
import { issuedTokens, TOKEN_ELAPSED_MARGIN_MS } from "./issued-tokens";

/** Tokens kept as Chopin hands them out, with GitHub refusing to answer the first `failing` revocations. */
function registry(live = new Set<string>(), failing = 0) {
	let revoked: string[] = [];
	let attempts = 0;
	let tokens = issuedTokens({
		revoke: async token => {
			if (++attempts <= failing) throw new Error("GitHub is out of reach");
			revoked.push(token);
		},
		live: async run => live.has(run),
		retryMs: 5,
	});
	return { tokens, revoked, attempts: () => attempts };
}

let hour = () => Date.now() + 3_600_000;

test("a run's end revokes at GitHub every token issued for it, and nothing else", async () => {
	let { tokens, revoked } = registry();
	tokens.add({ token: "ghs_a1", expiresAt: hour(), machineId: "M_1", run: "A" });
	tokens.add({ token: "ghs_a2", expiresAt: hour(), machineId: "M_1", run: "A" });
	tokens.add({ token: "ghs_b", expiresAt: hour(), machineId: "M_1", run: "B" });
	tokens.add({ token: "ghs_planner", expiresAt: hour(), machineId: "M_1" });
	tokens.ended("A");
	await Bun.sleep(10);
	expect(revoked.sort()).toEqual(["ghs_a1", "ghs_a2"]);
	// An end heard again revokes nothing twice.
	tokens.ended("A");
	await Bun.sleep(10);
	expect(revoked).toHaveLength(2);
});

test("a run taken from a machine has the tokens issued to it there revoked, and none it got on another since", async () => {
	let { tokens, revoked } = registry();
	tokens.add({ token: "ghs_old", expiresAt: hour(), machineId: "M_1", run: "A" });
	tokens.add({ token: "ghs_new", expiresAt: hour(), machineId: "M_2", run: "A" });
	tokens.endedOn("A", "M_1");
	await Bun.sleep(10);
	expect(revoked).toEqual(["ghs_old"]);
});

test("a person Chopin no longer vouches for has every token minted on their word revoked, and no one else's", async () => {
	let { tokens, revoked } = registry();
	tokens.add({ token: "ghs_run", expiresAt: hour(), machineId: "M_1", run: "A", user: "bob" });
	tokens.add({
		token: "ghs_guest",
		expiresAt: hour(),
		machineId: "M_1",
		planner: "D_1",
		requester: "bob",
		user: "bob",
	});
	tokens.add({ token: "ghs_alice", expiresAt: hour(), machineId: "M_1", run: "B", user: "alice" });
	tokens.add({ token: "ghs_owner", expiresAt: hour(), machineId: "M_1", planner: "D_2" });
	tokens.userEnded("bob");
	await Bun.sleep(10);
	expect(revoked.sort()).toEqual(["ghs_guest", "ghs_run"]);
});

test("a person ended as of a time has the tokens minted on their word by then, or within a second after, revoked, and keeps those minted later", async () => {
	let { tokens, revoked } = registry();
	let wall = Date.now();
	let monotonic = 1_000;
	let now = spyOn(Date, "now").mockImplementation(() => wall);
	let elapsed = spyOn(performance, "now").mockImplementation(() => monotonic);
	let later = (ms: number) => {
		wall += ms;
		monotonic += ms;
	};
	try {
		tokens.add({ token: "ghs_before", expiresAt: hour(), machineId: "M_1", run: "A", user: "bob" });
		let endedAt = new Date(wall);
		later(1_000);
		tokens.add({ token: "ghs_second", expiresAt: hour(), machineId: "M_1", run: "B", user: "bob" });
		later(1);
		tokens.add({ token: "ghs_after", expiresAt: hour(), machineId: "M_1", run: "C", user: "bob" });
		tokens.userEnded("bob", endedAt);
		await Bun.sleep(10);
		expect(revoked.sort()).toEqual(["ghs_before", "ghs_second"]);
		expect(tokens.kept("ghs_after")).toBe(true);
	} finally {
		now.mockRestore();
		elapsed.mockRestore();
	}
});

test("a revoked machine's tokens are all revoked, its Planner's too", async () => {
	let { tokens, revoked } = registry();
	tokens.add({ token: "ghs_run", expiresAt: hour(), machineId: "M_1", run: "A" });
	tokens.add({ token: "ghs_planner", expiresAt: hour(), machineId: "M_1" });
	tokens.add({ token: "ghs_other", expiresAt: hour(), machineId: "M_2", run: "B" });
	tokens.machineRevoked("M_1");
	await Bun.sleep(10);
	expect(revoked.sort()).toEqual(["ghs_planner", "ghs_run"]);
});

test("a Planner leaving its machine revokes the tokens issued to it there, and no other launch's", async () => {
	let { tokens, revoked } = registry();
	tokens.add({ token: "ghs_p1", expiresAt: hour(), machineId: "M_1", planner: "D_1" });
	tokens.add({ token: "ghs_p1_again", expiresAt: hour(), machineId: "M_1", planner: "D_1" });
	tokens.add({ token: "ghs_p2", expiresAt: hour(), machineId: "M_1", planner: "D_2" });
	tokens.add({ token: "ghs_elsewhere", expiresAt: hour(), machineId: "M_2", planner: "D_1" });
	tokens.add({
		token: "ghs_build",
		expiresAt: hour(),
		machineId: "M_1",
		run: "A",
		document: "D_1",
	});
	tokens.plannerEnded("M_1", "D_1");
	await Bun.sleep(10);
	expect(revoked.sort()).toEqual(["ghs_p1", "ghs_p1_again"]);
});

test("a Planner's token for a new requester revokes the one before's, on that machine only", async () => {
	let { tokens, revoked } = registry();
	tokens.add({
		token: "ghs_alice",
		expiresAt: hour(),
		machineId: "M_1",
		planner: "D_1",
		requester: "alice",
	});
	tokens.add({
		token: "ghs_alice_2",
		expiresAt: hour(),
		machineId: "M_1",
		planner: "D_1",
		requester: "alice",
	});
	tokens.add({
		token: "ghs_other",
		expiresAt: hour(),
		machineId: "M_2",
		planner: "D_1",
		requester: "alice",
	});
	await Bun.sleep(10);
	expect(revoked).toEqual([]);
	tokens.add({
		token: "ghs_bob",
		expiresAt: hour(),
		machineId: "M_1",
		planner: "D_1",
		requester: "bob",
	});
	await Bun.sleep(10);
	expect(revoked.sort()).toEqual(["ghs_alice", "ghs_alice_2"]);
	// The machine's owner's own Planner of it is another requester too.
	tokens.add({ token: "ghs_owner", expiresAt: hour(), machineId: "M_1", planner: "D_1" });
	await Bun.sleep(10);
	expect(revoked).toContain("ghs_bob");
});

test("a revocation GitHub doesn't answer is tried again until it lands, and an expired token is left to lapse", async () => {
	let { tokens, revoked, attempts } = registry(new Set(), 3);
	tokens.add({ token: "ghs_valid", expiresAt: hour(), machineId: "M_1", run: "A" });
	tokens.add({ token: "ghs_expired", expiresAt: Date.now() - 1, machineId: "M_1", run: "A" });
	tokens.ended("A");
	for (let i = 0; i < 50 && !revoked.length; i++) await Bun.sleep(10);
	expect(revoked).toEqual(["ghs_valid"]);
	expect(attempts()).toBe(4);
});

test("the tokens of a run no longer live are revoked when checked, and a live run's are kept", async () => {
	let { tokens, revoked } = registry(new Set(["A"]));
	tokens.add({ token: "ghs_a", expiresAt: hour(), machineId: "M_1", run: "A", document: "D_1" });
	tokens.add({ token: "ghs_b", expiresAt: hour(), machineId: "M_1", run: "B", document: "D_2" });
	await tokens.check("D_1");
	await Bun.sleep(10);
	expect(revoked).toEqual([]);
	await tokens.check();
	await Bun.sleep(10);
	expect(revoked).toEqual(["ghs_b"]);
});

test("a token revoked on its own, as one minted for a run that ended meanwhile, is revoked once", async () => {
	let { tokens, revoked } = registry();
	tokens.add({ token: "ghs_late", expiresAt: hour(), machineId: "M_1", run: "A" });
	tokens.revoke("ghs_late");
	tokens.ended("A");
	await Bun.sleep(10);
	expect(revoked).toEqual(["ghs_late"]);
});

test("a token GitHub says is revoked or unknown already, as when its machine revoked it first, is asked about once", async () => {
	let { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	for (let status of [401, 404]) {
		let asked = 0;
		let app = new GitHubAppClient({ id: "1", key: fileAppKey(privateKey) }, {
			api: "https://api.github.test",
			fetch: async () => {
				asked++;
				return new Response(null, { status });
			},
		});
		let tokens = issuedTokens({
			revoke: token => app.revoke(token),
			live: async () => false,
			retryMs: 5,
		});
		tokens.add({ token: "ghs_gone", expiresAt: hour(), machineId: "M_1", run: "A" });
		tokens.ended("A");
		await Bun.sleep(50);
		expect(asked, String(status)).toBe(1);
	}
});

test("a check revokes every token of a machine storage says is gone, its Planner's too, as when its end was never heard", async () => {
	let revoked: string[] = [];
	let tokens = issuedTokens({
		revoke: async token => void revoked.push(token),
		live: async () => true,
		machineLive: async machineId => machineId !== "M_gone",
	});
	tokens.add({ token: "ghs_planner", expiresAt: hour(), machineId: "M_gone" });
	tokens.add({ token: "ghs_run", expiresAt: hour(), machineId: "M_gone", run: "A" });
	tokens.add({ token: "ghs_kept", expiresAt: hour(), machineId: "M_live" });
	await tokens.check();
	await Bun.sleep(10);
	expect(revoked.sort()).toEqual(["ghs_planner", "ghs_run"]);
});

test("a machine whose token was replaced has every token it asked for with another revoked, here at once and by a check", async () => {
	let revoked: string[] = [];
	let old = new Uint8Array(32).fill(1);
	let now = new Uint8Array(32).fill(2);
	let tokens = issuedTokens({
		revoke: async token => void revoked.push(token),
		live: async () => true,
		machineLive: async (_machineId, tokenHash) =>
			!!tokenHash && Buffer.from(tokenHash).equals(Buffer.from(now)),
	});
	tokens.add({ token: "ghs_old", expiresAt: hour(), machineId: "M_1", tokenHash: old, run: "A" });
	tokens.add({ token: "ghs_before", expiresAt: hour(), machineId: "M_1", run: "A" });
	tokens.add({ token: "ghs_now", expiresAt: hour(), machineId: "M_1", tokenHash: now, run: "A" });
	tokens.add({ token: "ghs_other", expiresAt: hour(), machineId: "M_2", tokenHash: old, run: "B" });
	tokens.tokenReplaced({ id: "M_1", tokenHash: now });
	await Bun.sleep(10);
	expect(revoked.sort()).toEqual(["ghs_before", "ghs_old"]);
	revoked.length = 0;
	tokens.add({ token: "ghs_late", expiresAt: hour(), machineId: "M_1", tokenHash: old, run: "A" });
	await tokens.check();
	await Bun.sleep(10);
	expect(revoked.sort()).toEqual(["ghs_late", "ghs_other"]);
});

test("a watch notes an end that would revoke a token for what it watches, revokes nothing, and notes nothing once stopped", async () => {
	let { tokens, revoked } = registry();
	let run = tokens.watch({ machineId: "M_1", run: "A", user: "bob" });
	let other = tokens.watch({ machineId: "M_1", run: "B", user: "alice" });
	tokens.endedOn("A", "M_2");
	expect([run.ended(), other.ended()]).toEqual([false, false]);
	tokens.endedOn("A", "M_1");
	expect([run.ended(), other.ended()]).toEqual([true, false]);
	// A run's end marks its watch though no token was kept for it yet.
	let build = tokens.watch({ machineId: "M_1", run: "build-1", user: "bob" });
	tokens.ended("build-1");
	expect(build.ended()).toBe(true);
	other.stop();
	tokens.userEnded("alice");
	expect(other.ended()).toBe(false);
	await Bun.sleep(10);
	expect(revoked).toEqual([]);
});

test("a person ended as of a time has revoked, too, a token kept before this process's wall clock stepped back, which can't be told minted after it", async () => {
	let { tokens, revoked } = registry();
	let wall = Date.parse("2026-09-01T09:00:30.000Z");
	let monotonic = 1_000;
	let now = spyOn(Date, "now").mockImplementation(() => wall);
	let elapsed = spyOn(performance, "now").mockImplementation(() => monotonic);
	let later = (ms: number, step = 0) => {
		monotonic += ms;
		wall += ms + step;
	};
	try {
		tokens.add({ token: "ghs_before", expiresAt: wall + 3_600_000, machineId: "M_1", user: "bob" });
		// Ten seconds on, the wall clock steps back a minute; five more, and the person is refused.
		later(10_000, -60_000);
		later(5_000);
		let refusedAt = new Date(wall);
		later(5_000);
		tokens.add({ token: "ghs_after", expiresAt: wall + 3_600_000, machineId: "M_1", user: "bob" });
		tokens.userEnded("bob", refusedAt);
		await Bun.sleep(10);
		expect(revoked).toEqual(["ghs_before"]);
		expect(tokens.kept("ghs_after")).toBe(true);
	} finally {
		now.mockRestore();
		elapsed.mockRestore();
	}
});

test("a machine's tokens are settled only once GitHub confirmed each revocation, never while one is held or in flight", async () => {
	let { tokens, revoked } = registry(new Set(), 2);
	expect(tokens.settled("M_1")).toBe(true);
	tokens.add({ token: "ghs_planner", expiresAt: hour(), machineId: "M_1", planner: "D_1" });
	tokens.add({ token: "ghs_other", expiresAt: hour(), machineId: "M_2", planner: "D_2" });
	expect(tokens.settled("M_1")).toBe(false);
	tokens.machineRevoked("M_1");
	// GitHub refuses the first two attempts: the revocation is in flight, so nothing is settled yet.
	expect(tokens.settled("M_1")).toBe(false);
	await Bun.sleep(60);
	expect(revoked).toEqual(["ghs_planner"]);
	expect(tokens.settled("M_1")).toBe(true);
	expect(tokens.settled("M_2")).toBe(false);
});

test("a token never confirmed revoked stays unsettled for an hour and the margin of elapsed time, whatever the wall clock says", () => {
	let monotonic = 1_000;
	let clock = spyOn(performance, "now").mockImplementation(() => monotonic);
	try {
		// GitHub never answers its revocation, and the wall clock says it expired long ago.
		let { tokens } = registry(new Set(), Number.POSITIVE_INFINITY);
		tokens.add({
			token: "ghs_stuck",
			expiresAt: Date.now() - 2 * 3_600_000,
			machineId: "M_1",
			planner: "D_1",
		});
		tokens.machineRevoked("M_1");
		expect(tokens.settled("M_1")).toBe(false);
		monotonic += 60 * 60_000 + TOKEN_ELAPSED_MARGIN_MS - 1;
		expect(tokens.settled("M_1")).toBe(false);
		monotonic += 1;
		expect(tokens.settled("M_1")).toBe(true);
	} finally {
		clock.mockRestore();
	}
});

test("a machine isn't settled while a mint for it is in flight, from before its gate until its token is kept or none came of it", () => {
	let { tokens } = registry();
	let first = tokens.minting("M_1");
	let second = tokens.minting("M_1");
	expect(tokens.settled("M_1")).toBe(false);
	expect(tokens.settled("M_2")).toBe(true);
	// GitHub refused the first: no token came of it, but the second is still in flight.
	first.done();
	first.done();
	expect(tokens.settled("M_1")).toBe(false);
	tokens.add({ token: "ghs_second", expiresAt: hour(), machineId: "M_1", planner: "D_1" });
	second.done();
	// Its token is kept now, never confirmed revoked: still not settled.
	expect(tokens.settled("M_1")).toBe(false);
});

test("a mint whose outcome is unknown counts as a token received then and never revoked", () => {
	let monotonic = 1_000;
	let clock = spyOn(performance, "now").mockImplementation(() => monotonic);
	try {
		let { tokens } = registry();
		let mint = tokens.minting("M_1");
		monotonic += 30_000;
		mint.unknown();
		mint.done();
		expect(tokens.settled("M_1")).toBe(false);
		monotonic += 60 * 60_000 + TOKEN_ELAPSED_MARGIN_MS - 1;
		expect(tokens.settled("M_1")).toBe(false);
		monotonic += 1;
		expect(tokens.settled("M_1")).toBe(true);
	} finally {
		clock.mockRestore();
	}
});

test("a token GitHub says lives longer than an hour stays unsettled until then and the margin", () => {
	let monotonic = 1_000;
	let clock = spyOn(performance, "now").mockImplementation(() => monotonic);
	try {
		let { tokens } = registry(new Set(), Number.POSITIVE_INFINITY);
		tokens.add({
			token: "ghs_long",
			expiresAt: Date.now() + 2 * 3_600_000,
			machineId: "M_1",
			planner: "D_1",
		});
		monotonic += 60 * 60_000 + TOKEN_ELAPSED_MARGIN_MS;
		expect(tokens.settled("M_1")).toBe(false);
		monotonic += 60 * 60_000;
		expect(tokens.settled("M_1")).toBe(true);
	} finally {
		clock.mockRestore();
	}
});
