import { expect, test } from "bun:test";
import { type BaseBuildRuntime, runBaseBuild } from "./base-build";
import { ConnectorError } from "./mcp";

let clean = { signed: "clean checkout" };
let prepared = { signed: "checkout with setup" };
let base = {
	contentId: "base-0123456789abcdef0123456789abcdef",
	rawSha256: "a".repeat(64),
	compactSha256: "b".repeat(64),
};
let leaseId = "2ade5f62-05e8-4b8c-b623-e12ce574d809";

function builder(setup: Awaited<ReturnType<BaseBuildRuntime["setup"]>>) {
	let events: string[] = [];
	let reports: unknown[] = [];
	let open = false;
	let runtime: BaseBuildRuntime = {
		async mount() {
			events.push("mount");
		},
		async clone() {
			events.push("clone");
		},
		async checkpoint() {
			expect(open).toBe(false);
			open = true;
			let image = events.includes("setup") ? "prepared" : "clean";
			events.push(`checkpoint:${image}`);
			return {
				attestation: image === "clean" ? clean : prepared,
				position: image === "clean" ? 1 : 2,
				async upload() {
					expect(open).toBe(true);
					events.push(`upload:${image}`);
					return base;
				},
				async release() {
					events.push(`release:${image}`);
					open = false;
				},
			};
		},
		async setup() {
			events.push("setup");
			return setup;
		},
		async detach() {
			events.push("detach");
		},
		async report(report) {
			events.push("report");
			reports.push(report);
		},
	};
	return { runtime, events, reports };
}

function run(runtime: BaseBuildRuntime, signal = new AbortController().signal) {
	return runBaseBuild({ leaseId, deadline: performance.now() + 60 * 60_000, runtime, signal });
}

test("failed repository setup publishes only the clean checkout and its attestation", async () => {
	let { runtime, events, reports } = builder({ ok: false, step: 2, exitCode: 7 });
	await expect(run(runtime)).resolves.toBe("reported");
	expect(events).toEqual([
		"mount",
		"clone",
		"checkpoint:clean",
		"setup",
		"upload:clean",
		"release:clean",
		"detach",
		"report",
	]);
	expect(reports).toEqual([
		{ ...base, lease: leaseId, attestation: clean, setup: { ok: false, step: 2, exitCode: 7 } },
	]);
});

test("a setup Chopin can't use, as a blueprint that isn't valid, publishes the clean checkout and says why in Chopin's words", async () => {
	let { runtime, events, reports } = builder({ ok: false, unusable: "invalid" });
	await expect(run(runtime)).resolves.toBe("reported");
	expect(events).toEqual([
		"mount",
		"clone",
		"checkpoint:clean",
		"setup",
		"upload:clean",
		"release:clean",
		"detach",
		"report",
	]);
	expect(reports).toEqual([
		{ ...base, lease: leaseId, attestation: clean, setup: { ok: false, unusable: "invalid" } },
	]);
});

test("a build that fails leaves its own error in this machine's log, never in its report", async () => {
	let { runtime, reports } = builder({ ok: true });
	runtime.setup = async () => {
		throw new Error("The repository setup didn't return a usable result.");
	};
	let told: string[] = [];
	await expect(
		runBaseBuild({
			leaseId,
			deadline: performance.now() + 60 * 60_000,
			runtime,
			signal: new AbortController().signal,
			told: line => told.push(line),
		}),
	).resolves.toBe("failed");
	expect(reports).toEqual([{ lease: leaseId, failed: true }]);
	expect(told).toEqual([
		"This machine didn't make a repository base: The repository setup didn't return a usable result.",
	]);
});

test("successful setup releases the clean checkpoint before taking the prepared one", async () => {
	let { runtime, events, reports } = builder({ ok: true });
	await expect(run(runtime)).resolves.toBe("reported");
	expect(events).toEqual([
		"mount",
		"clone",
		"checkpoint:clean",
		"setup",
		"release:clean",
		"checkpoint:prepared",
		"upload:prepared",
		"release:prepared",
		"detach",
		"report",
	]);
	expect(reports).toEqual([{
		...base,
		lease: leaseId,
		attestation: prepared,
		setup: { ok: true },
	}]);
});

test("setup does not start when the lease has only the upload reserve left", async () => {
	let { runtime, events, reports } = builder({ ok: true });
	await expect(runBaseBuild({
		leaseId,
		deadline: performance.now() + 60_000,
		runtime,
		signal: new AbortController().signal,
	})).resolves.toBe("reported");
	expect(events).not.toContain("setup");
	expect(events).toContain("upload:clean");
	expect(reports).toEqual([
		{ ...base, lease: leaseId, attestation: clean, setup: { ok: false, timedOut: true } },
	]);
});

test("a running setup gets stopped before the clean checkpoint is uploaded", async () => {
	let { runtime, events, reports } = builder({ ok: true });
	runtime.setup = async signal => {
		await new Promise<void>(resolve => {
			signal.addEventListener("abort", () => resolve(), { once: true });
		});
		events.push("setup-stopped");
		return { ok: true };
	};
	let keepAlive = setInterval(() => {}, 100);
	try {
		await expect(runBaseBuild({
			leaseId,
			deadline: performance.now() + 15 * 60_000 + 100,
			runtime,
			signal: new AbortController().signal,
		})).resolves.toBe("reported");
	} finally {
		clearInterval(keepAlive);
	}
	expect(events).toContain("setup-stopped");
	expect(events.indexOf("setup-stopped")).toBeLessThan(events.indexOf("upload:clean"));
	expect(reports).toEqual([
		{ ...base, lease: leaseId, attestation: clean, setup: { ok: false, timedOut: true } },
	]);
});

test("cancellation during upload still releases the checkpoint and never reports a base", async () => {
	let abort = new AbortController();
	let { runtime, events, reports } = builder({ ok: false, step: 1, exitCode: 7 });
	let checkpoint = runtime.checkpoint;
	runtime.checkpoint = async signal => {
		let copy = await checkpoint(signal);
		return {
			...copy,
			async upload(signal) {
				let id = await copy.upload(signal);
				abort.abort();
				return id;
			},
		};
	};
	await expect(run(runtime, abort.signal)).resolves.toBe("stopped");
	expect(events.slice(-3)).toEqual(["upload:clean", "release:clean", "detach"]);
	expect(reports).toEqual([]);
});

test("a lost successful report is not followed by a contradictory failure report", async () => {
	let { runtime, reports } = builder({ ok: true });
	let report = runtime.report;
	runtime.report = async (result, signal) => {
		await report(result, signal);
		throw new Error("The response was lost.");
	};
	await expect(run(runtime)).resolves.toBe("unconfirmed");
	expect(reports).toEqual([{
		...base,
		lease: leaseId,
		attestation: prepared,
		setup: { ok: true },
	}]);
});

test("a prepared checkpoint cannot replace the clean copy before setup", async () => {
	let { runtime, events, reports } = builder({ ok: true });
	let checkpoint = runtime.checkpoint;
	runtime.checkpoint = async signal => ({ ...await checkpoint(signal), position: 2 });
	await expect(run(runtime)).resolves.toBe("failed");
	expect(events).toEqual([
		"mount",
		"clone",
		"checkpoint:clean",
		"release:clean",
		"detach",
		"report",
	]);
	expect(reports).toEqual([{ lease: leaseId, failed: true }]);
});

test("a checkpoint refusal ends the build without an upload", async () => {
	let { runtime, events, reports } = builder({ ok: true });
	runtime.checkpoint = async () => {
		throw new Error("Checkpoint refused.");
	};
	await expect(run(runtime)).resolves.toBe("failed");
	expect(events).toEqual(["mount", "clone", "detach", "report"]);
	expect(reports).toEqual([{ lease: leaseId, failed: true }]);
});

test("a checkpoint the pool image helper finds too large to check reports the build as too large, and leaves the helper's words in this machine's log", async () => {
	let { runtime, events, reports } = builder({ ok: true });
	let words = "The image's digest would read 41 GiB, more than the 32 GiB the helper checks.";
	runtime.checkpoint = async () => {
		throw new ConnectorError("pool-image-too-large", words);
	};
	let told: string[] = [];
	await expect(
		runBaseBuild({
			leaseId,
			deadline: performance.now() + 60 * 60_000,
			runtime,
			signal: new AbortController().signal,
			told: line => told.push(line),
		}),
	).resolves.toBe("failed");
	expect(events).toEqual(["mount", "clone", "detach", "report"]);
	expect(reports).toEqual([{ lease: leaseId, failed: true, reason: "too-large" }]);
	expect(told).toEqual([
		`The pool image helper found this repository's base too large to check: ${words}`,
	]);
});

test("a lease already over, or a stop already asked, starts nothing and reports nothing", async () => {
	for (
		let [what, deadline, stop] of [
			["over", performance.now() - 1, false],
			["ending now", performance.now(), false],
			["unknown", Number.NaN, false],
			["stopped", performance.now() + 60 * 60_000, true],
		] as const
	) {
		let { runtime, events } = builder({ ok: true });
		let signal = stop ? AbortSignal.abort() : new AbortController().signal;
		await expect(runBaseBuild({ leaseId, deadline, runtime, signal }), what).resolves.toBe(
			"stopped",
		);
		expect(events, what).toEqual([]);
	}
});

test("a lease that ends during the build stops it, gives its image back, and reports nothing", async () => {
	let { runtime, events } = builder({ ok: true });
	runtime.clone = async () => {
		events.push("clone");
		await Bun.sleep(80);
	};
	await expect(
		runBaseBuild({
			leaseId,
			deadline: performance.now() + 40,
			runtime,
			signal: new AbortController().signal,
		}),
	)
		.resolves.toBe("stopped");
	expect(events).toEqual(["mount", "clone", "detach"]);
});

test("a base whose integrity information isn't whole is reported as a failed build", async () => {
	for (
		let given of [
			{ ...base, contentId: "base-0123" },
			{ ...base, contentId: `${base.contentId}0` },
			{ ...base, contentId: `x${base.contentId}` },
			{ ...base, rawSha256: "a".repeat(63) },
			{ ...base, rawSha256: `${"a".repeat(64)}0` },
			{ ...base, rawSha256: "A".repeat(64) },
			{ ...base, compactSha256: `0${"b".repeat(64)}` },
			{ ...base, compactSha256: "" },
		]
	) {
		let { runtime, reports } = builder({ ok: false, step: 1, exitCode: 1 });
		let checkpoint = runtime.checkpoint;
		runtime.checkpoint = async signal => ({
			...await checkpoint(signal),
			upload: async () => given,
		});
		await expect(run(runtime), JSON.stringify(given)).resolves.toBe("failed");
		expect(reports, JSON.stringify(given)).toEqual([{ lease: leaseId, failed: true }]);
	}
});

test("a report Chopin doesn't take leaves the build unconfirmed", async () => {
	let { runtime } = builder({ ok: true });
	runtime.report = async () => {
		throw new Error("Chopin didn't confirm the base build result.");
	};
	await expect(run(runtime)).resolves.toBe("unconfirmed");
});
