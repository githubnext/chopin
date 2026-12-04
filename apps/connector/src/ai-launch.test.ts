import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { NO_AI_ACCOUNT_RUN } from "@chopin/protocol/ai-credentials";
import { keepAiLaunch, type KeptAiLaunch } from "./ai-launch";
import { ConnectorError } from "./mcp";
import { NoAiAccount, type RunAiLaunch } from "./machine";
import { pass } from "./testing/clock";
import { ended } from "./testing/ended";

// Each test moves the clock itself: the launches here last tens of milliseconds, which a busy
// machine's own clock can outrun between two lines of a test.
beforeEach(() => {
	jest.useFakeTimers();
});

let kept: KeptAiLaunch[] = [];
afterEach(async () => {
	for (let each of kept.splice(0)) await each.stop();
	jest.useRealTimers();
});

function launch(n: number, lifeMs: number, providers = ["openai", "anthropic"]): RunAiLaunch {
	return {
		launch: `launch_${n}`,
		expiresAt: Date.now() + lifeMs,
		providers: providers.map(provider => ({
			provider: provider as "openai",
			baseUrl: `https://chopin.test/api/v1/ai/${provider}`,
			placeholder: `chopin_ai_${provider}_${n}`,
			keyVariable: "OPENAI_API_KEY",
		})),
		withheld: [],
	};
}

/** A launch keeper whose Chopin answers each renewal with `answer`, recording what it was asked. */
function keeper(answer: (asked: number) => Promise<RunAiLaunch | undefined>, lifeMs = 200) {
	let log = {
		asked: 0,
		asking: 0,
		most: 0,
		ended: [] as string[],
		swapped: [] as string[],
		lost: [] as string[],
	};
	let held = keepAiLaunch({
		first: launch(0, lifeMs),
		renew: async () => {
			log.asked++;
			log.most = Math.max(log.most, ++log.asking);
			try {
				return await answer(log.asked);
			} finally {
				log.asking--;
			}
		},
		end: async value => void log.ended.push(value),
		replaced: next => void log.swapped.push(next.launch),
		lost: reason => void log.lost.push(reason),
		retryMs: 20,
		retryMaxMs: 40,
		replacedMs: 30,
	});
	kept.push(held);
	return { held, log };
}

test("a run's launch is renewed before each deadline for as long as the run lasts, and the one it replaced ends once its requests are done", async () => {
	let { held, log } = keeper(async asked => launch(asked, 200));
	await pass(700);
	// Renewed at half each launch's life left: several times over what one launch would last.
	expect(log.swapped.length).toBeGreaterThanOrEqual(4);
	expect(held.current().launch).toBe(log.swapped.at(-1)!);
	expect(held.current().expiresAt).toBeGreaterThan(Date.now());
	// Every launch but the one held now has been ended, in order, each once the one that replaced
	// it has been held for a moment: only the one replaced last may still be waiting for that.
	let replaced = ["launch_0", ...log.swapped.slice(0, -1)];
	expect(log.ended).toEqual(replaced.slice(0, log.ended.length));
	expect(log.ended.length).toBeGreaterThanOrEqual(replaced.length - 1);
	expect(log.lost).toEqual([]);
	expect(log.most).toBe(1);
	await held.stop();
	expect(log.ended.at(-1)).toBe(held.current().launch);
	let asked = log.asked;
	await pass(300);
	// Nothing is asked once the run has ended.
	expect(log.asked).toBe(asked);
});

test("a renewal that fails for now is tried again past the deadline and never ends the run", async () => {
	let { held, log } = keeper(async asked => {
		if (asked <= 5) throw new ConnectorError("unavailable", "Chopin is restarting", 503);
		return launch(asked, 10_000);
	}, 100);
	await pass(600);
	expect(log.lost).toEqual([]);
	expect(log.asked).toBe(6);
	expect(held.current().launch).toBe("launch_6");
	expect(log.most).toBe(1);
});

test("one renewal at a time, however slowly Chopin answers", async () => {
	let { log } = keeper(async asked => {
		await new Promise(resolve => setTimeout(resolve, 150));
		return launch(asked, 100);
	}, 60);
	await pass(600);
	expect(log.asked).toBeGreaterThanOrEqual(2);
	expect(log.most).toBe(1);
});

test("a renewal answered after the run ended is ended at once and never swapped in", async () => {
	let release!: () => void;
	let { held, log } = keeper(
		asked =>
			asked === 1
				? new Promise(resolve => release = () => resolve(launch(1, 10_000)))
				: Promise.resolve(undefined),
		40,
	);
	await pass(60);
	let stopping = held.stop();
	release();
	await stopping;
	expect(log.swapped).toEqual([]);
	expect(log.ended.sort()).toEqual(["launch_0", "launch_1"]);
});

test("Chopin saying the run is over ends it at once, with words its end says", async () => {
	for (let code of ["launch-ended", "run-unknown"]) {
		let { log } = keeper(async () => {
			throw new ConnectorError(code, "over", 409);
		}, 60);
		await pass(150);
		expect(log.lost, code).toEqual(["Chopin ended this run's access to its AI models."]);
		expect(log.asked, code).toBe(1);
	}
});

test("losing an AI account, or a provider the agent started with, ends the run once the launch it holds ends", async () => {
	let { log } = keeper(async () => {
		throw new NoAiAccount("chopin needs an AI account to run this.");
	}, 200);
	await pass(150);
	// The launch held still serves the agent until its deadline.
	expect(log.lost).toEqual([]);
	await pass(150);
	// In Chopin's own words, whatever the refusal said.
	expect(log.lost).toEqual([NO_AI_ACCOUNT_RUN]);

	let gone = keeper(async asked => ({
		...launch(asked, 10_000, ["openai"]),
		withheld: [{ provider: "anthropic", reason: "no-account" }],
	}), 200);
	await pass(300);
	// Each renewal that lacked it was ended and never swapped in; it was asked for again meanwhile.
	expect(gone.log.swapped).toEqual([]);
	expect(gone.log.ended.length).toBeGreaterThanOrEqual(2);
	expect(gone.log.ended.every(launch => launch !== "launch_0")).toBe(true);
	expect(gone.log.lost).toEqual([
		"Chopin no longer gives this run anthropic, which its agent started with, so it stopped. "
		+ "Connect the account again, then start it again.",
	]);
});

test("a renewal missing a provider for now is ended and asked for again, keeping the launch held", async () => {
	let { held, log } = keeper(async asked =>
		asked === 1
			? {
				...launch(1, 10_000, ["openai"]),
				withheld: [{ provider: "anthropic", reason: "sign-in-unavailable" }],
			}
			: launch(asked, 10_000), 100);
	await pass(250);
	expect(log.ended).toEqual(["launch_1", "launch_0"]);
	expect(log.swapped).toEqual(["launch_2"]);
	expect(held.current().providers.map(grant => grant.provider)).toEqual(["openai", "anthropic"]);
	expect(log.lost).toEqual([]);
});

test("Chopin unable to finish checking the accounts is a reason that passes, never the run's end", async () => {
	let { held, log } = keeper(async asked => {
		if (asked <= 4) {
			throw new NoAiAccount("Chopin couldn't check the AI accounts.", { unchecked: true });
		}
		return launch(asked, 10_000);
	}, 100);
	await pass(500);
	expect(log.lost).toEqual([]);
	expect(held.current().launch).toBe("launch_5");
});

test("an account connected again before the launch held expires keeps the run going", async () => {
	let { held, log } = keeper(async asked => {
		if (asked <= 2) throw new NoAiAccount("chopin needs an AI account to run this.");
		return launch(asked, 10_000);
	}, 300);
	await pass(500);
	expect(log.lost).toEqual([]);
	expect(held.current().launch).toBe("launch_3");
});

test("a renewal missing a provider Chopin doesn't say it withheld, as when its account was removed, ends the run once the launch it holds ends", async () => {
	let { held, log } = keeper(async asked => launch(asked, 10_000, ["openai"]), 200);
	await pass(120);
	// The launch held still serves the agent until its deadline, and the narrower one is never used.
	expect(log.lost).toEqual([]);
	expect(log.swapped).toEqual([]);
	expect(held.current().launch).toBe("launch_0");
	await pass(180);
	expect(log.lost).toEqual([
		"Chopin no longer gives this run anthropic, which its agent started with, so it stopped. "
		+ "Connect the account again, then start it again.",
	]);
});

test("a renewal Chopin answers with no launch at all is asked for again, and renewing goes on", async () => {
	let { held, log } = keeper(async asked => asked === 1 ? undefined : launch(asked, 10_000), 100);
	await pass(250);
	expect(log.asked).toBe(2);
	expect(held.current().launch).toBe("launch_2");
	expect(log.lost).toEqual([]);
});

test("a launch that arrives already expired, as when clocks disagree, is never asked for again at once", async () => {
	let { log } = keeper(async asked => launch(asked, -60_000), 60);
	await pass(300);
	// The first renewal comes at about 30 ms; after it, none sooner than the 20 ms retry apart.
	expect(log.asked).toBeGreaterThanOrEqual(2);
	expect(log.asked).toBeLessThanOrEqual(15);
	expect(log.lost).toEqual([]);
});

test(
	"a renewal on its way when the run stops has its launch ended once Chopin answers, and the stop doesn't wait for it",
	async () => {
		// This one waits on what happens rather than on the clock.
		jest.useRealTimers();
		let asked = Promise.withResolvers<void>();
		let answer = Promise.withResolvers<void>();
		let ends = ended("AI launches weren't ended");
		let held = keepAiLaunch({
			first: launch(0, 200),
			// Chopin hands the renewal's launch out at once, and is slow to send it; an abort drops the
			// answer, as fetch does.
			renew: async signal => {
				asked.resolve();
				await Promise.race([
					answer.promise,
					new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
				]);
				return launch(1, 200);
			},
			end: async value => ends.add(value),
			replaced: () => {},
			lost: () => {},
			retryMs: 20,
		});
		try {
			await asked.promise;
			let stopping = await Promise.race([
				held.stop().then(() => "stopped"),
				Bun.sleep(2000).then(() => "waiting"),
			]);
			expect(stopping).toBe("stopped");
			await ends.of(["launch_0"]);
			answer.resolve();
			await ends.of(["launch_1"]);
		} finally {
			answer.resolve();
		}
	},
	30_000,
);
