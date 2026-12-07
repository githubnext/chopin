import { describe, expect, it, setSystemTime } from "bun:test";

import { testLease } from "../storage/contract-support";
import { MemoryStorage } from "../storage/memory/adapter";
import { CopilotTokenRefused, CopilotUnavailable } from "./copilot";
import { AiCredentials } from "./credentials";
import { storedMachineMay } from "../testing/machine-may";

import type { CopilotToken } from "./copilot";

/** How Copilot answers the next questions: access, no seat, a token it won't take, or no answer. */
type Answer = "access" | "none" | "refused" | "down" | { retryAt: number };

/**
 * A deployment whose Copilot answers each question about a GitHub token as `world.answer` says,
 * holding a question while `world.hold` is set, on storage that outlives `start()`'s restarts.
 */
async function world() {
	let now = new Date("2026-10-09T12:00:00.000Z");
	let steady = 0;
	let storage = new MemoryStorage();
	for (let [id, login] of [["U_mona", "mona"], ["U_hubot", "hubot"]] as const) {
		await storage.users.put({ id, login, avatarUrl: "avatar", now });
	}
	let lease = await testLease(storage);
	let state = {
		answer: "access" as Answer | ((token: string) => Answer),
		asked: 0,
		hold: undefined as Promise<void> | undefined,
		/** How long Copilot's answer of access lasts. */
		expiresIn: 30 * 60_000,
		/** The GitHub token a launch for `userId`, on `machineId` where it runs on one, is asked with. */
		token: ({ userId, machineId }: { userId: string; machineId?: string }) =>
			machineId ? `ghu_${machineId}` : `ghu_${userId}`,
	};
	let check = async (token: string): Promise<CopilotToken | undefined> => {
		state.asked++;
		let answer = typeof state.answer === "function" ? state.answer(token) : state.answer;
		let hold = state.hold;
		state.hold = undefined;
		await hold;
		if (answer === "none") return undefined;
		if (answer === "refused") throw new CopilotTokenRefused("401");
		if (answer === "down") throw new CopilotUnavailable("503");
		if (typeof answer === "object") throw new CopilotUnavailable("429", answer.retryAt);
		return { token, expiresAt: now.getTime() + state.expiresIn, raw: true };
	};
	let start = () =>
		new AiCredentials({
			storage,
			machineMay: storedMachineMay(storage.machines),
			key: new Uint8Array(32).fill(5),
			origin: "https://chopin.test",
			clock: () => now,
			monotonic: () => steady,
			githubToken: async input => state.token(input),
			copilotToken: check,
			lease: () => lease,
		});
	return {
		state,
		start,
		storage,
		now: () => now,
		advance(ms: number) {
			now = new Date(now.getTime() + ms);
			steady += ms;
		},
		/** The wall clock alone moves by `ms`: set back, or a suspend the monotonic clock doesn't count. */
		step(ms: number) {
			now = new Date(now.getTime() + ms);
		},
	};
}

/** The providers a launch for `userId` would be given now, on `machineId` if given, as one string. */
async function given(credentials: AiCredentials, userId: string, machineId?: string) {
	return (await credentials.available(userId, machineId)).providers.join(",") || "nothing";
}

describe("Copilot's answers about a person's GitHub token", () => {
	it("let the access Copilot confirmed stand for everyone while it can't be asked, asking only as each hold ends", async () => {
		let setting = await world();
		let credentials = setting.start();
		expect(await given(credentials, "U_mona")).toBe("github-copilot");
		expect(await given(credentials, "U_hubot")).toBe("github-copilot");
		setting.advance(30 * 60_000);
		setting.state.answer = "down";
		for (let minute = 0; minute < 4; minute++) {
			let asked = setting.state.asked;
			expect(await given(credentials, "U_mona")).toBe("github-copilot");
			expect(await given(credentials, "U_hubot")).toBe("github-copilot");
			expect(await given(credentials, "U_mona")).toBe("github-copilot");
			expect(setting.state.asked - asked).toBe(2);
			setting.advance(60_000);
		}
	});

	it("wait out the hold Copilot asked for, a person's own check included, standing meanwhile on the answer storage kept across a restart", async () => {
		let setting = await world();
		expect(await given(setting.start(), "U_mona")).toBe("github-copilot");
		setting.advance(5 * 60_000);
		setting.state.answer = { retryAt: setting.now().getTime() + 60 * 60_000 };
		let restarted = setting.start();
		expect((await restarted.check("U_mona", "ghu_U_mona")).copilotAccess).toBe("access");
		expect((await restarted.check("U_mona", "ghu_U_mona")).copilotAccess).toBe("access");
		expect(await given(restarted, "U_mona")).toBe("github-copilot");
		expect(setting.state.asked).toBe(2);
		setting.state.answer = "access";
		setting.advance(60 * 60_000);
		expect(await given(restarted, "U_mona")).toBe("github-copilot");
		expect(setting.state.asked).toBe(3);
	});

	it("serve an answer to an earlier question through the hold a later one left, still waiting out the time Copilot named", async () => {
		let setting = await world();
		let credentials = setting.start();
		let release = Promise.withResolvers<void>();
		setting.state.hold = release.promise;
		let first = given(credentials, "U_mona");
		await Bun.sleep(5);
		setting.state.answer = { retryAt: setting.now().getTime() + 60 * 60_000 };
		expect((await credentials.check("U_mona", "ghu_U_mona")).copilotAccess).toBe("unknown");
		release.resolve();
		expect(await first).toBe("github-copilot");
		setting.advance(5 * 60_000);
		expect(await given(credentials, "U_mona")).toBe("github-copilot");
		expect((await credentials.check("U_mona", "ghu_U_mona")).copilotAccess).toBe("access");
		expect(setting.state.asked).toBe(2);
		setting.state.answer = "access";
		setting.advance(60 * 60_000);
		expect((await credentials.check("U_mona", "ghu_U_mona")).copilotAccess).toBe("access");
		expect(setting.state.asked).toBe(3);
	});

	it("let an answer to an earlier question replace the hold a later one left", async () => {
		let setting = await world();
		let credentials = setting.start();
		let release = Promise.withResolvers<void>();
		setting.state.hold = release.promise;
		let first = given(credentials, "U_mona");
		await Bun.sleep(5);
		setting.state.answer = { retryAt: setting.now().getTime() + 60 * 60_000 };
		expect((await credentials.check("U_mona", "ghu_U_mona")).copilotAccess).toBe("unknown");
		release.resolve();
		expect(await first).toBe("github-copilot");
		setting.advance(5 * 60_000);
		expect(await given(credentials, "U_mona")).toBe("github-copilot");
		expect(setting.state.asked).toBe(2);
	});

	it("never let access Copilot gave on an older question override it refusing the token on a newer one, nor the other way round", async () => {
		for (
			let [first, then, after] of [["access", "refused", "nothing"], [
				"refused",
				"access",
				"github-copilot",
			]] as const
		) {
			let setting = await world();
			let credentials = setting.start();
			let release = Promise.withResolvers<void>();
			setting.state.hold = release.promise;
			setting.state.answer = first;
			let older = given(credentials, "U_mona");
			await Bun.sleep(5);
			setting.state.answer = then;
			await credentials.check("U_mona", "ghu_U_mona");
			release.resolve();
			await older;
			expect(await given(credentials, "U_mona")).toBe(after);
		}
	});

	it("let no access held for a token stand once Copilot refuses to authenticate it, and still wait out the time Copilot named", async () => {
		let setting = await world();
		let credentials = setting.start();
		expect(await given(credentials, "U_mona")).toBe("github-copilot");
		setting.advance(30 * 60_000);
		setting.state.answer = { retryAt: setting.now().getTime() + 60 * 60_000 };
		expect(await given(credentials, "U_mona")).toBe("github-copilot");
		expect(setting.state.asked).toBe(2);
		setting.advance(60_000);
		credentials.copilotRefused("ghu_U_mona", 401);
		expect(await given(credentials, "U_mona")).toBe("nothing");
		expect(setting.state.asked).toBe(2);
		setting.advance(60 * 60_000);
		setting.state.answer = "access";
		expect(await given(credentials, "U_mona")).toBe("github-copilot");
		expect(setting.state.asked).toBe(3);
	});

	it("never let a slow write bring back an answer storage was told to forget", async () => {
		let setting = await world();
		let answers = setting.storage.copilotAnswers;
		let put = answers.put.bind(answers);
		let slow = Promise.withResolvers<void>();
		answers.put = async (lease, answer) => {
			await slow.promise;
			return put(lease, answer);
		};
		let credentials = setting.start();
		expect(await given(credentials, "U_mona")).toBe("github-copilot");
		// The seat goes, and Copilot says so about another token of the account.
		setting.state.answer = "none";
		expect(await given(credentials, "U_mona", "M_studio")).toBe("nothing");
		slow.resolve();
		await Bun.sleep(5);
		setting.state.answer = "down";
		expect(await given(setting.start(), "U_mona")).toBe("nothing");
	});

	it("tell a person's launches once Copilot answers after it couldn't be asked, and tell no one again for the same answer", async () => {
		let setting = await world();
		let credentials = setting.start();
		let told: string[] = [];
		credentials.onChanged(userId => told.push(userId));
		setting.state.answer = "down";
		expect(await given(credentials, "U_mona")).toBe("nothing");
		setting.state.answer = "access";
		setting.advance(60_000);
		expect(await given(credentials, "U_mona")).toBe("github-copilot");
		expect(told).toEqual(["U_mona"]);
		setting.advance(30 * 60_000);
		expect(await given(credentials, "U_mona")).toBe("github-copilot");
		expect(told).toEqual(["U_mona"]);
	});

	it("ask again once Copilot refused a request sent with the token, an answer a minute old or more, letting no access stand for a token it refused to authenticate", async () => {
		for (let [status, after] of [[401, "nothing"], [403, "github-copilot"]] as const) {
			let setting = await world();
			let credentials = setting.start();
			expect(await given(credentials, "U_mona")).toBe("github-copilot");
			setting.state.answer = "down";
			credentials.copilotRefused("ghu_U_mona", status);
			expect(await given(credentials, "U_mona")).toBe("github-copilot");
			expect(setting.state.asked).toBe(1);
			setting.advance(60_000);
			credentials.copilotRefused("ghu_U_mona", status);
			expect(await given(credentials, "U_mona")).toBe(after);
			expect(setting.state.asked).toBe(2);
			expect(await given(setting.start(), "U_mona")).toBe(after);
		}
	});

	it("ask again once Copilot refused a request sent with a token whose answer a process whose clock ran ahead kept, a minute after it was restored", async () => {
		let setting = await world();
		// The process that asked Copilot and kept its answer reads ten minutes ahead.
		setting.step(10 * 60_000);
		expect(await given(setting.start(), "U_mona")).toBe("github-copilot");
		setting.step(-10 * 60_000);
		let credentials = setting.start();
		expect(await given(credentials, "U_mona")).toBe("github-copilot");
		expect(setting.state.asked).toBe(1);
		setting.state.answer = "down";
		setting.advance(60_000);
		credentials.copilotRefused("ghu_U_mona", 401);
		expect(await given(credentials, "U_mona")).toBe("nothing");
		expect(setting.state.asked).toBe(2);
	});

	it("ask again once Copilot refused a request sent with a token whose answer is a minute old, though the wall clock was set back an hour since", async () => {
		for (let restored of [false, true]) {
			let setting = await world();
			let credentials = setting.start();
			expect(await given(credentials, "U_mona")).toBe("github-copilot");
			if (restored) {
				credentials = setting.start();
				expect(await given(credentials, "U_mona")).toBe("github-copilot");
			}
			expect(setting.state.asked).toBe(1);
			setting.state.answer = "down";
			setting.step(-60 * 60_000);
			setting.advance(60_000);
			credentials.copilotRefused("ghu_U_mona", 401);
			expect(await given(credentials, "U_mona"), String({ restored })).toBe("nothing");
			expect(setting.state.asked).toBe(2);
		}
	});

	it("let the account's latest confirmed access stand for a token it was just given, while Copilot can't be asked", async () => {
		let setting = await world();
		let credentials = setting.start();
		expect(await given(credentials, "U_mona")).toBe("github-copilot");
		setting.advance(10 * 60_000);
		setting.state.answer = { retryAt: setting.now().getTime() + 60 * 60_000 };
		setting.state.token = () => "ghu_U_mona_renewed";
		expect(await given(credentials, "U_mona")).toBe("github-copilot");
		// Not for a token Copilot refused to authenticate.
		setting.state.answer = token => token === "ghu_M_studio" ? "refused" : "down";
		setting.state.token = ({ machineId }) => machineId ? `ghu_${machineId}` : "ghu_U_mona_renewed";
		expect(await given(credentials, "U_mona", "M_studio")).toBe("nothing");
	});

	it("ask again at once about a token Copilot refused to authenticate when it is checked or connected again", async () => {
		let setting = await world();
		let credentials = setting.start();
		let pat = "github_pat_mona_needs_copilot_requests_0000";
		setting.state.answer = "refused";
		let connect = () =>
			credentials.connect("U_mona", "github-copilot", { kind: "api-key", secret: pat }).then(
				summary => summary.copilotAccess,
				(err: Error) => err.message,
			);
		expect(await connect()).toBe("GitHub Copilot refused this token. Check it and try again.");
		setting.state.answer = "access";
		setting.advance(30_000);
		expect(await connect()).toBe("access");
		expect(setting.state.asked).toBe(2);
	});

	it("tell a person's launches once Copilot answers for a token the account was given while it couldn't be asked", async () => {
		let setting = await world();
		let credentials = setting.start();
		let told = 0;
		credentials.onChanged(() => told++);
		setting.state.answer = "down";
		expect(await given(credentials, "U_mona")).toBe("nothing");
		setting.state.answer = "access";
		setting.state.token = () => "ghu_U_mona_renewed";
		setting.advance(60_000);
		expect(await given(credentials, "U_mona")).toBe("github-copilot");
		expect(told).toBe(1);
	});

	it("tell no one when one of an account's tokens keeps failing and another's answer doesn't change", async () => {
		let setting = await world();
		let credentials = setting.start();
		setting.state.answer = token => token === "ghu_M_studio" ? "refused" : "access";
		let told = 0;
		credentials.onChanged(() => told++);
		expect(await given(credentials, "U_mona")).toBe("github-copilot");
		for (let cycle = 0; cycle < 4; cycle++) {
			expect(await given(credentials, "U_mona", "M_studio")).toBe("nothing");
			setting.advance(30 * 60_000);
			expect(await given(credentials, "U_mona")).toBe("github-copilot");
		}
		expect(told).toBe(0);
		// Its people are told once the token that failed is answered.
		setting.state.answer = "access";
		setting.advance(5 * 60_000);
		expect(await given(credentials, "U_mona", "M_studio")).toBe("github-copilot");
		expect(told).toBe(1);
	});

	it("let no access stand once Copilot says the account can't use Copilot, or refuses to authenticate the token", async () => {
		for (let denial of ["none", "refused"] as const) {
			let setting = await world();
			let credentials = setting.start();
			expect(await given(credentials, "U_mona")).toBe("github-copilot");
			setting.advance(30 * 60_000);
			setting.state.answer = denial;
			expect(await given(credentials, "U_mona")).toBe("nothing");
			setting.state.answer = "down";
			setting.advance(30 * 60_000);
			expect(await given(credentials, "U_mona")).toBe("nothing");
			// Nor does storage bring it back after a restart.
			expect(await given(setting.start(), "U_mona")).toBe("nothing");
		}
	});

	it("hold Copilot's answer no longer than its time, a minute short of 30 minutes, when the wall clock is set back an hour", async () => {
		let setting = await world();
		let credentials = setting.start();
		expect(await given(credentials, "U_mona")).toBe("github-copilot");
		let asked = setting.state.asked;
		setting.state.answer = "none";
		setting.step(-60 * 60_000);
		setting.advance(29 * 60_000 - 1_000);
		expect(await given(credentials, "U_mona")).toBe("github-copilot");
		expect(setting.state.asked).toBe(asked);
		setting.advance(1_000);
		expect(await given(credentials, "U_mona")).toBe("nothing");
		expect(setting.state.asked).toBe(asked + 1);
	});

	it("hold Copilot's answer no longer than its time, a minute short of 30 minutes, across a suspend, which only the wall clock counts", async () => {
		let setting = await world();
		let credentials = setting.start();
		expect(await given(credentials, "U_mona")).toBe("github-copilot");
		let asked = setting.state.asked;
		setting.state.answer = "none";
		setting.step(29 * 60_000 - 1_000);
		expect(await given(credentials, "U_mona")).toBe("github-copilot");
		expect(setting.state.asked).toBe(asked);
		setting.step(1_000);
		expect(await given(credentials, "U_mona")).toBe("nothing");
		expect(setting.state.asked).toBe(asked + 1);
	});

	it("reuse no kept answer that has lapsed by storage's own clock, however far back a restarted process's wall clock is set", async () => {
		let setting = await world();
		// Storage keeps time by its own clock, here the system's, apart from this process's.
		(setting.storage as { now?: () => Promise<Date> }).now = async () => new Date();
		let stored = setting.now().getTime();
		setSystemTime(new Date(stored));
		try {
			// Kept a minute short of 30 minutes, by storage's clock.
			expect(await given(setting.start(), "U_mona")).toBe("github-copilot");
			let asked = setting.state.asked;
			setting.state.answer = "none";
			// Half an hour on by storage's clock, it has lapsed, though a restarted process's clock
			// is an hour behind.
			setSystemTime(new Date(stored + 30 * 60_000));
			setting.advance(-60 * 60_000);
			expect(await given(setting.start(), "U_mona")).toBe("nothing");
			expect(setting.state.asked).toBe(asked + 1);
		} finally {
			setSystemTime();
		}
	});

	it("hold a kept answer no longer than storage says it has left, however slow a restarted process's clock", async () => {
		let setting = await world();
		// Storage keeps time by its own clock, here the system's, apart from this process's.
		(setting.storage as { now?: () => Promise<Date> }).now = async () => new Date();
		let stored = setting.now().getTime();
		setSystemTime(new Date(stored));
		try {
			// An answer of access for 2 minutes, kept a minute short of that: for 1 minute.
			setting.state.expiresIn = 2 * 60_000;
			expect(await given(setting.start(), "U_mona")).toBe("github-copilot");
			let asked = setting.state.asked;
			setting.state.answer = "none";
			// A restarted process whose clock runs an hour behind storage's takes the kept answer.
			setting.advance(-60 * 60_000);
			let restarted = setting.start();
			expect(await given(restarted, "U_mona")).toBe("github-copilot");
			expect(setting.state.asked).toBe(asked);
			// Two minutes on, by both: the answer has lapsed in storage, and in what it held of it.
			setting.advance(2 * 60_000);
			setSystemTime(new Date(stored + 2 * 60_000));
			expect(await given(restarted, "U_mona")).toBe("nothing");
			expect(setting.state.asked).toBe(asked + 1);
		} finally {
			setSystemTime();
		}
	});

	it("count a kept answer's time left from before it was read, so one that comes back after it is no answer and Copilot is asked afresh", async () => {
		let setting = await world();
		(setting.storage as { now?: () => Promise<Date> }).now = async () => new Date();
		let stored = setting.now().getTime();
		setSystemTime(new Date(stored));
		try {
			// Kept for 1 minute, by storage's clock.
			setting.state.expiresIn = 2 * 60_000;
			expect(await given(setting.start(), "U_mona")).toBe("github-copilot");
			let asked = setting.state.asked;
			setting.state.answer = "none";
			// Storage says it has a minute left, and its answer takes a minute and a half to come back.
			let lasting = setting.storage.copilotAnswers.lasting.bind(setting.storage.copilotAnswers);
			setting.storage.copilotAnswers.lasting = async (key, at) => {
				let found = await lasting(key, at);
				setting.advance(90_000);
				return found;
			};
			// It is no answer: Copilot is asked afresh.
			expect(await given(setting.start(), "U_mona")).toBe("nothing");
			expect(setting.state.asked).toBe(asked + 1);
		} finally {
			setSystemTime();
		}
	});

	it("keep an answer in storage no longer than its time from when Copilot was asked, by storage's clock, however far ahead the writer's clock and however long the write waited", async () => {
		let setting = await world();
		(setting.storage as { now?: () => Promise<Date> }).now = async () => new Date();
		let stored = setting.now().getTime();
		setSystemTime(new Date(stored));
		try {
			// The writer's clock is an hour ahead of storage's, and the write of a 29-minute answer
			// waits 35 minutes before it goes out.
			setting.step(60 * 60_000);
			let released = Promise.withResolvers<void>();
			let wrote = Promise.withResolvers<void>();
			let put = setting.storage.copilotAnswers.put.bind(setting.storage.copilotAnswers);
			setting.storage.copilotAnswers.put = async (lease, answer) => {
				await released.promise;
				try {
					await put(lease, answer);
				} finally {
					wrote.resolve();
				}
			};
			expect(await given(setting.start(), "U_mona")).toBe("github-copilot");
			let asked = setting.state.asked;
			setting.state.answer = "none";
			setting.advance(35 * 60_000);
			setSystemTime(new Date(stored + 35 * 60_000));
			released.resolve();
			await wrote.promise;
			// A process that starts now finds nothing that lasts, and asks Copilot.
			expect(await given(setting.start(), "U_mona")).toBe("nothing");
			expect(setting.state.asked).toBe(asked + 1);
		} finally {
			setSystemTime();
		}
	});
});
