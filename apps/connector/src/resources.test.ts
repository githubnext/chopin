import { describe, expect, jest, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import {
	type Admission,
	ADMIT_POLL_MS,
	capRefusal,
	cgroupCap,
	type CgroupFiles,
	keepLimits,
	type PoolCap,
	resourcePool,
	resourcesWords,
	savedLimits,
	sharesWords,
	windowsCap,
} from "./resources";
import { pass } from "./testing/clock";
import { unsupportedWords } from "./launch-spec";
import { HelperRefused } from "./windows-helper";
import { CONNECTOR_SHARED_BUDGET_HEADER, type UncappedReason } from "@chopin/protocol/connector";

const GIB = 1024 ** 3;
const HOST = { processors: 12, memoryMib: 64 * 1024, multiVcpu: false };

/** A cap that records what it is set to, in GiB and CPUs, with what its agents use in GiB. */
function recorder(options: { cpu?: boolean; used?: () => number | undefined } = {}) {
	let sets: Array<[number, number | undefined]> = [];
	let cap: PoolCap = {
		cpu: options.cpu ?? true,
		join: { procs: "/sys/fs/cgroup/agents/cgroup.procs" },
		set(memory, cpus) {
			sets.push([memory / GIB, cpus]);
		},
		used: () => {
			let used = options.used?.();
			return used === undefined ? undefined : used * GIB;
		},
	};
	return { cap, sets, last: () => sets.at(-1) };
}

/** Whether `promise` has settled, without waiting for it. */
async function settled(promise: Promise<unknown>) {
	let done = false;
	void promise.then(() => done = true, () => done = true);
	await Bun.sleep(0);
	return done;
}

describe("an agent's size", () => {
	test("unless its owner saved limits, the pool is every processor and the memory the machine itself needn't keep, each agent 1 GiB under it, at most 16 GiB, and one vCPU, as the machine reports", () => {
		let pool = resourcePool({ host: HOST });
		expect(pool.applied()).toEqual({
			cpus: 12,
			memoryMib: 59_392,
			capped: false,
			agentProcessors: 1,
			agentMemoryMib: 16_384,
			sizes: {
				planner: { processors: 1, memoryMib: 16_384 },
				build: { processors: 1, memoryMib: 16_384 },
			},
			// Three builds of 16 GiB, each with 1 GiB beside it, fit in 58 GiB.
			builds: 3,
		});
		expect(pool.headers()).toEqual({
			"chopin-connector-host-processors": "12",
			"chopin-connector-host-memory-mib": "65536",
			"chopin-connector-resources": "12,59392,0,1,16384",
			"chopin-connector-agent-sizes": "1,16384,1,16384",
			"chopin-connector-builds": "3",
		});
		pool.update({ cpus: 6, memoryMib: 8192 });
		expect(pool.headers()["chopin-connector-resources"]).toBe("6,8192,0,1,7168");
		expect(pool.headers()["chopin-connector-agent-sizes"]).toBe("1,7168,1,7168");
		expect(pool.headers()["chopin-connector-builds"]).toBe("1");
	});

	test("builds run as many at once as their owner saved, or, Auto, as many as both limits hold", () => {
		let pool = resourcePool({ host: { processors: 80, memoryMib: 629 * 1024, multiVcpu: true } });
		// Builds of 8 vCPUs and 16 GiB: the CPU limit holds 10 of them, the memory limit 35.
		expect(pool.builds()).toEqual({ count: 10, saved: false });
		pool.update({ build: { processors: 2, memoryMib: 4096 } });
		expect(pool.builds()).toEqual({ count: 16, saved: false });
		pool.update({ builds: 4 });
		expect(pool.builds()).toEqual({ count: 4, saved: true });
		expect(pool.headers()["chopin-connector-builds"]).toBe("4");
		pool.update({ cpus: 8, builds: 6 });
		// What its owner saved runs, whatever the limits; the pool lets each in as there is room.
		expect(pool.builds()).toEqual({ count: 6, saved: true });
		pool.update({});
		expect(pool.builds()).toEqual({ count: 10, saved: false });
	});

	test("a Planner and a build each boot with the size saved for its kind, and Auto as before", () => {
		let pool = resourcePool({
			host: { ...HOST, multiVcpu: true },
			saved: { planner: { processors: 2, memoryMib: 4096 } },
			available: () => 64 * GIB,
		});
		let sizes = () => {
			let planner = pool.admitNow("planner", "the Planner of https://chopin.example/d/1")!;
			let build = pool.admitNow("build", "the build run-1")!;
			planner.ended();
			build.ended();
			return [planner.size, build.size];
		};
		expect(sizes()).toEqual([
			{ processors: 2, memoryMib: 4096 },
			{ processors: 8, memoryMib: 16_384 },
		]);
		pool.update({
			planner: { processors: 2, memoryMib: 4096 },
			build: { processors: 8, memoryMib: 32_768 },
		});
		expect(sizes()).toEqual([
			{ processors: 2, memoryMib: 4096 },
			{ processors: 8, memoryMib: 32_768 },
		]);
		// The limits' header reads as before, an agent sized Auto; the sizes travel beside it.
		expect(pool.headers()).toMatchObject({
			"chopin-connector-resources": "12,59392,0,8,16384",
			"chopin-connector-agent-sizes": "2,4096,8,32768",
		});
	});

	test("a saved size the limits don't leave room for is held to them as each agent is let in, and given back as they rise", () => {
		let pool = resourcePool({
			host: { ...HOST, multiVcpu: true },
			saved: { cpus: 3, memoryMib: 8192, build: { processors: 8, memoryMib: 32_768 } },
			available: () => 64 * GIB,
		});
		let build = () => {
			let admitted = pool.admitNow("build")!;
			admitted.ended();
			return admitted.size;
		};
		// The most of 1, 2, 4 and 8 within 3 CPUs, and 1 GiB under the 8 GiB limit.
		expect(build()).toEqual({ processors: 2, memoryMib: 7168 });
		expect(pool.applied().sizes?.build).toEqual({ processors: 2, memoryMib: 7168 });
		pool.update({ cpus: 1, memoryMib: 2048, build: { processors: 8, memoryMib: 32_768 } });
		expect(build()).toEqual({ processors: 1, memoryMib: 1024 });
		pool.update({ build: { processors: 8, memoryMib: 32_768 } });
		expect(build()).toEqual({ processors: 8, memoryMib: 32_768 });
		// A host whose sandboxes take one processor each starts every agent with one, whatever was saved.
		let single = resourcePool({
			host: HOST,
			saved: { planner: { processors: 4, memoryMib: 8192 } },
			available: () => 64 * GIB,
		});
		expect(single.admitNow("planner")!.size).toEqual({ processors: 1, memoryMib: 8192 });
	});

	test("an agent keeps the size it was let in with when its size or the limits are lowered after", () => {
		let { cap, last } = recorder({ used: () => 0 });
		let pool = resourcePool({
			host: { ...HOST, multiVcpu: true },
			saved: { memoryMib: 40_960, planner: { processors: 8, memoryMib: 32_768 } },
			cap,
			available: () => 64 * GIB,
		});
		let first = pool.admitNow("planner")!;
		first.booted();
		pool.update({ memoryMib: 8192, planner: { processors: 8, memoryMib: 32_768 } });
		let second = pool.admitNow("planner")!;
		expect([first.size, second.size]).toEqual([
			{ processors: 8, memoryMib: 32_768 },
			{ processors: 8, memoryMib: 7168 },
		]);
		// memory.max still holds the first beside what running it costs, as before sizes.
		expect(last()).toEqual([40, undefined]);
		first.ended();
		expect(last()).toEqual([8, undefined]);
	});

	test("where its sandboxes take more than one, an agent gets the most processors of 1, 2, 4 and 8 the CPU limit allows", () => {
		let pool = resourcePool({
			host: { ...HOST, multiVcpu: true },
			available: () => 64 * GIB,
		});
		let vcpus = (cpus: number) => {
			pool.update({ cpus });
			let admitted = pool.admitNow("build")!;
			admitted.ended();
			return admitted.size.processors;
		};
		expect([1, 2, 3, 5, 7, 8, 12].map(vcpus)).toEqual([1, 2, 2, 4, 4, 8, 8]);
		expect(pool.headers()["chopin-connector-multi-vcpu"]).toBe("1");
	});

	test("an agent boots with the limits in force as it was let in, whatever is saved after", () => {
		let pool = resourcePool({
			host: HOST,
			saved: { memoryMib: 8192 },
			available: () => 64 * GIB,
		});
		let before = pool.admitNow("build")!;
		pool.update({ memoryMib: 4096 });
		let after = pool.admitNow("build")!;
		expect([before.size.memoryMib, after.size.memoryMib]).toEqual([7168, 3072]);
	});

	test("the limits Chopin answered with are kept once each time they change, and none means the defaults again", () => {
		let kept: unknown[] = [];
		let pool = resourcePool({ host: HOST, saved: { cpus: 4 }, keep: saved => kept.push(saved) });
		pool.update({ cpus: 4 });
		pool.update({ cpus: 2 });
		pool.update({ cpus: 2 });
		pool.update({ cpus: 2, build: { processors: 1, memoryMib: 2048 } });
		pool.update({ cpus: 2, build: { processors: 1, memoryMib: 2048 } });
		pool.update({});
		expect(kept).toEqual([{ cpus: 2 }, { cpus: 2, build: { processors: 1, memoryMib: 2048 } }, {}]);
		expect(pool.limits()).toEqual({ cpus: 12, memoryMib: 59_392 });
	});
});

describe("letting launches into the pool", () => {
	test("launches at once never take the same room: each counts the boots before it, and the rest wait in the order they came", async () => {
		let used = 0;
		let { cap } = recorder({ used: () => used });
		let pool = resourcePool({
			host: HOST,
			saved: { memoryMib: 4096 },
			cap,
			available: () => 64 * GIB,
			pollMs: 60_000,
		});
		let order: string[] = [];
		let admissions = new Map<string, Admission>();
		let launches = ["a", "b", "c", "d", "e", "f"].map(name =>
			pool.admit({ kind: "build" }).then(admission => {
				order.push(name);
				admissions.set(name, admission);
			})
		);
		await Bun.sleep(0);
		// 4 GiB holds four boots of about 1 GiB each.
		expect(order).toEqual(["a", "b", "c", "d"]);
		expect(pool.waiting()).toBe(2);
		// Two boot: what they take is in the pool's use now instead.
		used = 2;
		admissions.get("a")!.booted();
		admissions.get("b")!.booted();
		await Bun.sleep(0);
		expect(order).toHaveLength(4);
		// One exits and gives its room back: the first that waited is let in, and only it.
		used = 1;
		admissions.get("a")!.ended();
		await Bun.sleep(0);
		expect(order).toEqual(["a", "b", "c", "d", "e"]);
		used = 0;
		admissions.get("b")!.ended();
		await Promise.all(launches);
		expect(order).toEqual(["a", "b", "c", "d", "e", "f"]);
		expect(pool.waiting()).toBe(0);
	});

	test("a launch waits while the host has too little memory available, and is let in once it has, with no agent's boot or exit to say so", async () => {
		let available = GIB / 2;
		let pool = resourcePool({ host: HOST, available: () => available, pollMs: 10 });
		expect(pool.admitNow("build")).toBeUndefined();
		let waiting = pool.admit({ kind: "build" });
		await Bun.sleep(30);
		expect(await settled(waiting)).toBe(false);
		available = 2 * GIB;
		let admitted = await waiting;
		expect(admitted.size.memoryMib).toBe(16_384);
		expect(pool.waiting()).toBe(0);
	});

	test("a launch stopped while it waits leaves the line at once, and the one behind it is let in when there is room", async () => {
		let available = 0;
		let pool = resourcePool({ host: HOST, available: () => available, pollMs: 10 });
		let stop = new AbortController();
		let first = pool.admit({ kind: "build", signal: stop.signal });
		let second = pool.admit({ kind: "build" });
		stop.abort(new Error("stopped"));
		expect(first).rejects.toThrow("stopped");
		expect(pool.waiting()).toBe(1);
		available = GIB;
		await second;
		expect(pool.waiting()).toBe(0);
	});

	test("a launch with no room for its wait's length ends, saying the memory limit and the agents that fill it, and who waits is heard each time it changes", async () => {
		let used = 0;
		let { cap } = recorder({ used: () => used });
		let heard: string[][] = [];
		let pool = resourcePool({
			host: HOST,
			saved: { memoryMib: 8192 },
			cap,
			available: () => 64 * GIB,
			pollMs: 5,
			waitMs: 40,
			waiting: launches => heard.push(launches.map(launch => launch.what)),
		});
		pool.admitNow("planner", "the Planner of https://chopin.example/d/1")!.booted();
		pool.admitNow("build", "the build run-1")!.booted();
		used = 7.5;
		let waiting = pool.admit({ kind: "build", what: "the investigation run-2" });
		expect(heard).toEqual([["the investigation run-2"]]);
		expect(pool.memory().waiting).toBe(1);
		await expect(waiting).rejects.toThrow(
			"Not run: for 1 minute this machine had no room for another agent: 2 agents (the Planner of https://chopin.example/d/1, the build run-1) use 7.5 GiB of its 8 GiB memory limit. Raise the limit on its page in Chopin, or stop one of its agents.",
		);
		expect(heard).toEqual([["the investigation run-2"], []]);
		expect(pool.waiting()).toBe(0);
	});

	test("a launch whose room came since the pool last looked is let in at its deadline, not ended", async () => {
		// The clock moves only as the test moves it, so the room comes before the deadline.
		jest.useFakeTimers();
		try {
			let available = 0;
			let pool = resourcePool({
				host: HOST,
				available: () => available,
				// Nothing looks again before the deadline but the deadline itself.
				pollMs: 60_000,
				waitMs: 30,
			});
			let waiting = pool.admit({
				kind: "planner",
				what: "the Planner of https://chopin.example/d/3",
			});
			await pass(10);
			available = 2 * GIB;
			await pass(20);
			let admitted = await waiting;
			expect(admitted.size.memoryMib).toBe(16_384);
			expect(pool.waiting()).toBe(0);
		} finally {
			jest.useRealTimers();
		}
	});

	test("where nothing reads what the pool uses, a launch that waited too long says what the host has left", async () => {
		let pool = resourcePool({
			host: HOST,
			available: () => GIB / 2,
			pollMs: 5,
			waitMs: 20,
		});
		await expect(pool.admit({ kind: "planner", what: "the Planner of https://chopin.example/d/2" }))
			.rejects
			.toThrow(
				"Not run: for 1 minute this machine had no room for another agent: it has only 0.5 GiB of memory available, with none of chopin's agents running in its 58 GiB memory limit. Free some of its memory.",
			);
	});

	test("a pool with no launch in it lets one in whatever the kernel still counts of the agents that left, at the smallest limit too", () => {
		let used = 1.2;
		let { cap } = recorder({ used: () => used });
		let pool = resourcePool({
			host: HOST,
			saved: { memoryMib: 1024 },
			cap,
			available: () => 64 * GIB,
		});
		expect(pool.limits().memoryMib).toBe(2048);
		let only = pool.admitNow("build")!;
		expect(only).toBeDefined();
		expect(only.size.memoryMib).toBe(1024);
		// One agent fills a 2 GiB pool.
		expect(pool.admitNow("build")).toBeUndefined();
		only.ended();
		expect(pool.admitNow("build")).toBeDefined();
	});

	test("an agent's room is the memory limit less what the pool uses, or the host's memory available where that is less", () => {
		let used = 3;
		let available = 64 * GIB;
		let { cap } = recorder({ used: () => used });
		let pool = resourcePool({
			host: HOST,
			saved: { memoryMib: 4096 },
			cap,
			available: () => available,
		});
		pool.admitNow("build")!.booted();
		expect(pool.memory()).toEqual({ total: 4 * GIB, available: GIB, waiting: 0 });
		available = GIB / 2;
		expect(pool.memory().available).toBe(GIB / 2);
		expect(pool.admitNow("build")).toBeUndefined();
	});
});

describe("holding the pool to its limits", () => {
	test("a raise applies at once; a lower limit waits for the agents let in before it to exit, and never drops below what the pool uses", () => {
		let used = 0;
		let { cap, last } = recorder({ used: () => used });
		let pool = resourcePool({
			host: HOST,
			saved: { cpus: 8, memoryMib: 8192 },
			cap,
			available: () => 64 * GIB,
		});
		expect(last()).toEqual([8, 8]);
		let first = pool.admitNow("build")!;
		first.booted();
		used = 1;
		pool.update({ cpus: 4, memoryMib: 4096 });
		// The agent running keeps the pool it was let in to.
		expect(last()).toEqual([8, 8]);
		expect(pool.applied()).toMatchObject({ cpus: 4, memoryMib: 4096, capped: true });
		// One let in under the lower limit grows past it, as the cap allowed.
		let second = pool.admitNow("build")!;
		second.booted();
		used = 6;
		expect(pool.admitNow("build")).toBeUndefined();
		// What an agent used is free by the time it has ended.
		used = 5;
		first.ended();
		expect(last()).toEqual([5, 4]);
		used = 0;
		second.ended();
		expect(last()).toEqual([4, 4]);
		pool.update({ cpus: 12, memoryMib: 16_384 });
		// Every processor is no CPU cap at all.
		expect(last()).toEqual([16, undefined]);
	});

	test("an agent keeps a raise it lived through, so a lower limit after it stops nobody", () => {
		let used = 0;
		let { cap, last } = recorder({ used: () => used });
		let pool = resourcePool({
			host: HOST,
			saved: { memoryMib: 2048 },
			cap,
			available: () => 64 * GIB,
		});
		let running = pool.admitNow("build")!;
		running.booted();
		pool.update({ memoryMib: 3072 });
		used = 2.5;
		pool.update({ memoryMib: 2048 });
		expect(last()![0]).toBe(3);
		// The pool is fuller than the limit now: nothing more is let in.
		expect(pool.admitNow("build")).toBeUndefined();
		used = 0;
		running.ended();
		expect(last()![0]).toBe(2);
		expect(pool.admitNow("build")).toBeDefined();
	});

	test("where what the pool uses can't be read, a lower limit waits until no agent is left", () => {
		let { cap, last } = recorder({ used: () => undefined });
		let pool = resourcePool({
			host: HOST,
			saved: { memoryMib: 8192 },
			cap,
			available: () => 64 * GIB,
		});
		let first = pool.admitNow("build")!;
		let second = pool.admitNow("build")!;
		pool.update({ memoryMib: 4096 });
		first.ended();
		// The second was let in under 8 GiB too.
		expect(last()![0]).toBe(8);
		let third = pool.admitNow("build")!;
		second.ended();
		// The third was let in under 4 GiB, but may use more of what the cap left it.
		expect(last()![0]).toBe(8);
		third.ended();
		expect(last()![0]).toBe(4);
	});

	test("a CPU limit below every processor is held only where the cap has the CPU controller", () => {
		let { cap } = recorder({ cpu: false, used: () => 0 });
		let pool = resourcePool({ host: HOST, cap });
		expect(pool.applied().capped).toBe(true);
		pool.update({ cpus: 6 });
		expect(pool.applied()).toMatchObject({ capped: false, uncapped: "no-cpu-controller" });
		expect(pool.headers()["chopin-connector-resources"]).toBe(
			"6,59392,0,1,16384,no-cpu-controller",
		);
		expect(resourcesWords(pool)).toBe(
			"Each agent boots with 1 vCPU and 16 GiB and up to 3 builds run at once, but agents aren't held to 6 of 12 CPUs and 58 GiB of 64 GiB together: systemd gives chopin's service no CPU controller.",
		);
	});

	test("a cap that can't be set is said once, nothing is let in past the cap really set, and the pool reports nothing holds it until it can be set again", () => {
		let failures: unknown[] = [];
		let refusing = false;
		let used = 0;
		let cap: PoolCap = {
			cpu: true,
			join: { procs: "/procs" },
			set() {
				if (refusing) throw new Error("EACCES");
			},
			used: () => used,
		};
		let pool = resourcePool({
			host: HOST,
			saved: { memoryMib: 2048 },
			cap,
			available: () => 64 * GIB,
			failed: error => failures.push((error as Error).message),
		});
		expect(pool.applied().capped).toBe(true);
		pool.admitNow("build")!.booted();
		used = GIB / 2;
		refusing = true;
		pool.update({ memoryMib: 8192 });
		pool.update({ memoryMib: 16_384 });
		expect(failures).toEqual(["EACCES"]);
		expect(pool.applied()).toMatchObject({ capped: false, uncapped: "cap-failed" });
		// The cgroup still holds the pool to 2 GiB, which one more agent's boot fills.
		expect(pool.admitNow("build")).toBeDefined();
		expect(pool.admitNow("build")).toBeUndefined();
		refusing = false;
		pool.update({ memoryMib: 8192 });
		expect(pool.applied().capped).toBe(true);
		expect(pool.applied().uncapped).toBeUndefined();
		expect(pool.admitNow("build")).toBeDefined();
	});

	test("after a raise the cap couldn't take, an agent is sized to the cap really set, as the gate counts it", () => {
		let refusing = false;
		let cap: PoolCap = {
			cpu: true,
			join: { procs: "/procs" },
			set() {
				if (refusing) throw new Error("EACCES");
			},
			used: () => 0,
		};
		let pool = resourcePool({
			host: HOST,
			saved: { memoryMib: 2048 },
			cap,
			available: () => 64 * GIB,
			failed: () => {},
		});
		refusing = true;
		pool.update({ memoryMib: 8192 });
		// memory.max is still 2 GiB: its agent boots with 1 GiB, beside what running it costs.
		expect(pool.admitNow("build")!.size.memoryMib).toBe(1024);
		expect(pool.applied()).toMatchObject({ memoryMib: 8192, agentMemoryMib: 1024 });
		refusing = false;
		pool.update({ memoryMib: 4096 });
		expect(pool.admitNow("build")!.size.memoryMib).toBe(3072);
	});

	test("chopin says what holds its agents, and how to have them held where nothing does", () => {
		let pool = resourcePool({ host: HOST, saved: { cpus: 4 }, cap: recorder().cap });
		expect(resourcesWords(pool)).toBe(
			"Agents share at most 4 of 12 CPUs and 58 GiB of 64 GiB; each boots with 1 vCPU and 16 GiB; up to 3 builds run at once.",
		);
		let apart = resourcePool({
			host: HOST,
			saved: { cpus: 4, build: { processors: 1, memoryMib: 4096 } },
			cap: recorder().cap,
		});
		expect(resourcesWords(apart)).toBe(
			"Agents share at most 4 of 12 CPUs and 58 GiB of 64 GiB; each Planner boots with 1 vCPU and 16 GiB and each build with 1 vCPU and 4 GiB; up to 4 builds run at once.",
		);
		let terminal = resourcePool({ host: HOST, uncapped: "not-service" });
		expect(terminal.headers()["chopin-connector-resources"]).toBe("12,59392,0,1,16384,not-service");
		expect(resourcesWords(terminal)).toBe(
			"Each agent boots with 1 vCPU and 16 GiB and up to 3 builds run at once, but agents aren't held to 12 of 12 CPUs and 58 GiB of 64 GiB together: chopin doesn't run as its background service. To hold them to it, run chopin as its service: chopin connect --install-service.",
		);
		let one = resourcePool({ host: HOST, saved: { builds: 1 }, cap: recorder().cap });
		expect(resourcesWords(one)).toBe(
			"Agents share at most 12 of 12 CPUs and 58 GiB of 64 GiB; each boots with 1 vCPU and 16 GiB; one build runs at a time.",
		);
		expect(resourcesWords(resourcePool({ host: HOST, uncapped: "old-service" }))).toContain(
			"together: chopin's service was installed by an older chopin, without Delegate=yes. To hold them to it, run chopin as its service: chopin connect --install-service.",
		);
		// `connect --install-service` is installing that service: it doesn't tell its person to run itself.
		expect(resourcesWords(terminal, undefined, { installing: true })).toEndWith(
			"together: chopin doesn't run as its background service. The service this command installs holds them to it.",
		);
		expect(
			resourcesWords(resourcePool({ host: HOST, uncapped: "cgroup-failed" }), "EACCES"),
		).toContain("together: chopin couldn't make its agents' cgroup (EACCES).");
	});
});

describe("the limits Chopin last said were saved", () => {
	test("are kept for each server, read at the next start, and none or a damaged file is the defaults", async () => {
		let base = mkdtempSync(join(tmpdir(), "chopin-resources-"));
		try {
			expect(await savedLimits(base, "https://chopin.example")).toEqual({});
			await keepLimits(base, "https://chopin.example", { cpus: 4, memoryMib: 8192 });
			await keepLimits(base, "https://other.example", {
				cpus: 2,
				planner: { processors: 2, memoryMib: 4096 },
			});
			expect(await savedLimits(base, "https://chopin.example")).toEqual({
				cpus: 4,
				memoryMib: 8192,
			});
			expect(await savedLimits(base, "https://other.example")).toEqual({
				cpus: 2,
				planner: { processors: 2, memoryMib: 4096 },
			});
			writeFileSync(join(base, "resources.json"), "{");
			expect(await savedLimits(base, "https://chopin.example")).toEqual({});
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});
});

const UNIT = "/user.slice/user-1000.slice/user@1000.service/app.slice/chopin.service";
const ROOT = "/sys/fs/cgroup";
const DIR = posix.join(ROOT, UNIT);

/**
 * A cgroup v2 tree as the kernel keeps it: writing a process into a `cgroup.procs` moves it there,
 * and a cgroup with a process of its own can't hand its children controllers. `forked` are started
 * in the unit's cgroup while the first processes move, as the connector's children may be.
 */
function cgroupTree(
	tree: Record<string, string>,
	forked: string[] = [],
	failing = new Set<string>(),
) {
	let files = new Map(Object.entries(tree));
	let writes: Array<[string, string]> = [];
	let removed: string[] = [];
	let fs: CgroupFiles = {
		read(path) {
			let value = files.get(path);
			if (value === undefined) throw new Error(`ENOENT: ${path}`);
			return value;
		},
		write(path, value) {
			writes.push([path, value]);
			if (failing.has(posix.basename(path))) throw new Error(`EACCES: ${path}`);
			if (path.endsWith("/cgroup.procs")) {
				for (let [name, content] of files) {
					if (name.endsWith("/cgroup.procs")) {
						files.set(name, content.split("\n").filter(pid => pid && pid !== value).join("\n"));
					}
				}
				files.set(path, [files.get(path), value].filter(Boolean).join("\n"));
				return;
			}
			if (path.endsWith("/cgroup.subtree_control")) {
				let procs = `${posix.dirname(path)}/cgroup.procs`;
				let more = forked.splice(0);
				if (more.length) files.set(procs, [files.get(procs), ...more].filter(Boolean).join("\n"));
				if (files.get(procs)) throw new Error("EBUSY: Device or resource busy");
			}
			files.set(path, value);
		},
		mkdir(path) {
			if (!files.has(`${path}/cgroup.procs`)) files.set(`${path}/cgroup.procs`, "");
		},
		rmdir(path) {
			// A cgroup with a process in it can't go.
			if (files.get(`${path}/cgroup.procs`)) throw new Error("EBUSY: Device or resource busy");
			for (let name of files.keys()) if (name.startsWith(`${path}/`)) files.delete(name);
			removed.push(path);
		},
	};
	return { fs, files, writes, removed };
}

describe("a pool machine's service that can't hold its agents to the machine's limits, on Linux", () => {
	let refusal = (uncapped: UncappedReason | undefined, detail?: string) =>
		capRefusal({ platform: "linux", service: true, uncapped, detail });

	test("takes no work, saying why and how to fix it, where its agents' cgroup or its first limits couldn't be set", () => {
		let refused = refusal("cgroup-failed", "EACCES: permission denied");
		expect(refused && unsupportedWords(refused)).toEqual([
			"This pool machine can't take Chopin's work: its service runs every agent within the machine's limits, and can't set them here. chopin couldn't make its agents' cgroup (EACCES: permission denied).",
			"Fix: Check that chopin's service owns its cgroup (Delegate=yes) and can write to it, then start the service again.",
		]);
		for (
			let reason of ["old-service", "no-cgroup-v2", "no-memory-controller", "cap-failed"] as const
		) {
			expect({ reason, refused: refusal(reason)?.supported }).toEqual({ reason, refused: false });
		}
	});

	test("chopin asked to run as its service anywhere but its own unit takes no work, while a terminal's connect runs its agents as they come", () => {
		let started = (cgroup: string, service: boolean) => {
			let { fs } = cgroupTree({ "/proc/self/cgroup": `0::${cgroup}\n` });
			let cap = cgroupCap({ service, files: fs, root: ROOT, delegated: () => true });
			if (!("reason" in cap)) throw new Error("capped");
			return capRefusal({ platform: "linux", service, uncapped: cap.reason, detail: cap.detail });
		};
		let user = "/user.slice/user-1000.slice/user@1000.service/app.slice";
		let refused = started(`${user}/pool-boot.service`, true);
		expect(refused && unsupportedWords(refused)).toEqual([
			"This pool machine can't take Chopin's work: its service runs every agent within the machine's limits, and can't set them here. chopin doesn't run as its background service (it runs in pool-boot.service, not in its own unit chopin.service).",
			"Fix: Run chopin as its own service: chopin connect --install-service installs and starts it.",
		]);
		// Another user service, a system service, or a terminal's session: none is chopin's own unit.
		for (
			let cgroup of [
				"/system.slice/chopin-pool.service",
				"/user.slice/user-1000.slice/session-4.scope",
			]
		) {
			expect({ cgroup, refused: started(cgroup, true)?.supported }).toEqual({
				cgroup,
				refused: false,
			});
		}
		expect(started(`${user}/pool-boot.service`, false)).toBeUndefined();
	});

	test("a missing CPU controller, a capped pool and Windows take work as before", () => {
		expect(refusal("no-cpu-controller")).toBeUndefined();
		expect(refusal(undefined)).toBeUndefined();
		expect(capRefusal({ platform: "win32", service: true, uncapped: "cap-failed" }))
			.toBeUndefined();
	});
});

describe("one cgroup for the pool, on Linux", () => {
	let tree = (controllers = "cpu memory pids", own = UNIT) => ({
		"/proc/self/cgroup": `0::${own}\n`,
		[`${DIR}/cgroup.controllers`]: controllers,
		[`${DIR}/cgroup.procs`]: own === UNIT ? "4242\n4250\n" : "",
	});

	test("chopin's service, with its cgroup delegated, moves into a leaf of its own and holds its agents in another", () => {
		let { fs, files, writes } = cgroupTree(tree(), ["4260"]);
		let delegated: string[] = [];
		let cap = cgroupCap({
			service: true,
			files: fs,
			root: ROOT,
			delegated: unit => delegated.push(unit) > 0,
		});
		if ("reason" in cap) throw new Error(cap.reason);
		expect(delegated).toEqual(["chopin.service"]);
		// Its own processes, and one it started meanwhile, are in its leaf, and none in the unit's.
		expect(files.get(`${DIR}/connector/cgroup.procs`)).toBe("4242\n4250\n4260");
		expect(files.get(`${DIR}/cgroup.procs`)).toBe("");
		expect(files.get(`${DIR}/cgroup.subtree_control`)).toBe("+memory +cpu");
		// Each launch has a share of its own inside the agents' cgroup; one that couldn't be given one
		// joins `launches`.
		expect(files.get(`${DIR}/agents/cgroup.subtree_control`)).toBe("+memory +cpu");
		expect(cap.join).toEqual({ procs: `${DIR}/agents/launches/cgroup.procs` });
		writes.length = 0;
		cap.set(8 * GIB, 4);
		cap.set(16 * GIB, undefined);
		// The limit itself is the backstop, and nothing throttles the agents below it.
		expect(writes).toEqual([
			[`${DIR}/agents/memory.max`, String(8 * GIB)],
			[`${DIR}/agents/cpu.max`, "400000 100000"],
			[`${DIR}/agents/memory.max`, String(16 * GIB)],
			[`${DIR}/agents/cpu.max`, "max 100000"],
		]);
		// What its agents use leaves out the file cache the kernel takes back as it fills.
		files.set(`${DIR}/agents/memory.current`, String(3 * GIB));
		files.set(
			`${DIR}/agents/memory.stat`,
			`anon ${GIB}\nfile ${2 * GIB}\nactive_file ${GIB / 2}\ninactive_file ${GIB}\nshmem ${
				GIB / 2
			}\n`,
		);
		expect(cap.used()).toBe(1.5 * GIB);
	});

	test("a service systemd started in its leaf already (DelegateSubgroup=) has nothing to move", () => {
		let { fs, files } = cgroupTree(tree(undefined, `${UNIT}/connector`));
		let cap = cgroupCap({ service: true, files: fs, root: ROOT, delegated: () => true });
		if ("reason" in cap) throw new Error(cap.reason);
		expect(files.get(`${DIR}/cgroup.subtree_control`)).toBe("+memory +cpu");
		expect(cap.join).toEqual({ procs: `${DIR}/agents/launches/cgroup.procs` });
	});

	test("without the CPU controller it holds only the memory", () => {
		let { fs, files, writes } = cgroupTree(tree("memory pids"));
		let cap = cgroupCap({ service: true, files: fs, root: ROOT, delegated: () => true });
		if ("reason" in cap) throw new Error(cap.reason);
		expect(cap.cpu).toBe(false);
		expect(files.get(`${DIR}/cgroup.subtree_control`)).toBe("+memory");
		writes.length = 0;
		cap.set(GIB, 2);
		expect(writes).toEqual([[`${DIR}/agents/memory.max`, String(GIB)]]);
	});

	test("only chopin's own delegated service's cgroup is divided; anything else is left alone, saying why", () => {
		let cases: Array<
			[string, Record<string, string>, Parameters<typeof cgroupCap>[0], UncappedReason]
		> = [
			[
				"a terminal's connect",
				{ ...tree(), "/proc/self/cgroup": "0::/user.slice/user-1000.slice/session-4.scope\n" },
				{ service: true, delegated: () => true },
				"not-service",
			],
			[
				"another delegated service that runs chopin",
				{
					...tree(),
					"/proc/self/cgroup": "0::/user.slice/user-1000.slice/user@1000.service/app.slice/"
						+ "builds.service\n",
				},
				{ service: true, delegated: () => true },
				"not-service",
			],
			["chopin's unit, but not as its service", tree(), { delegated: () => true }, "not-service"],
			["a service installed before Delegate=yes", tree(), {
				service: true,
				delegated: () => false,
			}, "old-service"],
			[
				"cgroup v1",
				{ ...tree(), "/proc/self/cgroup": "12:memory:/user.slice\n" },
				{ service: true, delegated: () => true },
				"no-cgroup-v2",
			],
			["no memory controller", tree("cpu pids"), {
				service: true,
				delegated: () => true,
			}, "no-memory-controller"],
		];
		for (let [name, files, options, reason] of cases) {
			let each = cgroupTree(files);
			expect([name, cgroupCap({ ...options, files: each.fs, root: ROOT })]).toEqual([
				name,
				expect.objectContaining({ reason }),
			]);
			expect(each.writes).toEqual([]);
		}
	});
});

describe("each launch's own share of the pool, on Linux", () => {
	let tree = {
		"/proc/self/cgroup": `0::${UNIT}\n`,
		[`${DIR}/cgroup.controllers`]: "cpu memory pids",
		[`${DIR}/cgroup.procs`]: "4242\n",
	};
	let capOf = (fs: CgroupFiles) => {
		let cap = cgroupCap({ service: true, files: fs, root: ROOT, delegated: () => true });
		if ("reason" in cap) throw new Error(cap.reason);
		return cap;
	};
	let child = (procs: string) => posix.dirname(procs);

	test("a Planner joins a cgroup of its own with a memory floor and a higher CPU weight", () => {
		let { fs, files } = cgroupTree(tree);
		let cap = capOf(fs);
		expect(files.get(`${DIR}/agents/cgroup.subtree_control`)).toBe("+memory +cpu");
		cap.set(28 * GIB, undefined);
		let planner = cap.share!("planner")!;
		expect(planner.procs).toMatch(new RegExp(`^${DIR}/agents/planner-[0-9a-f]{12}/cgroup.procs$`));
		expect(planner.oomScoreAdj).toBeUndefined();
		expect(files.get(`${child(planner.procs)}/memory.low`)).toBe(String(4 * GIB));
		expect(files.get(`${child(planner.procs)}/cpu.weight`)).toBe("200");
		expect(cap.shared!()).toBe(true);
		// Its floor is a quarter of a smaller limit, and follows the limit as it changes.
		cap.set(8 * GIB, undefined);
		expect(files.get(`${child(planner.procs)}/memory.low`)).toBe(String(2 * GIB));
	});

	test("a build joins a cgroup the kernel ends whole, and its processes are the kernel's first choice when memory runs out", () => {
		let { fs, files } = cgroupTree(tree);
		let cap = capOf(fs);
		cap.set(28 * GIB, undefined);
		let build = cap.share!("build")!;
		expect(build.procs).toMatch(new RegExp(`^${DIR}/agents/build-[0-9a-f]{12}/cgroup.procs$`));
		expect(files.get(`${child(build.procs)}/memory.oom.group`)).toBe("1");
		expect(files.get(`${child(build.procs)}/cpu.weight`)).toBe("100");
		expect(build.oomScoreAdj).toBe(1000);
		expect(files.has(`${child(build.procs)}/memory.low`)).toBe(false);
		expect(build.pin).toBeUndefined();
	});

	test("where the pool image's helper pins a build's score, a build's share asks it, and a Planner's never does", async () => {
		let { fs } = cgroupTree(tree);
		let pinned: Array<[number, number]> = [];
		let cap = cgroupCap({
			service: true,
			files: fs,
			root: ROOT,
			delegated: () => true,
			pin: async (pid, startTime) => void pinned.push([pid, startTime]),
		});
		if ("reason" in cap) throw new Error(cap.reason);
		expect(cap.share!("planner")!.pin).toBeUndefined();
		await cap.share!("build")!.pin!(5150, 123456);
		expect(pinned).toEqual([[5150, 123456]]);
	});

	test("a build the kernel ended for memory says so once its processes are gone, and its cgroup goes", () => {
		let { fs, files, removed } = cgroupTree(tree);
		let cap = capOf(fs);
		let killed = cap.share!("build")!;
		let fine = cap.share!("build")!;
		files.set(
			`${child(killed.procs)}/memory.events`,
			"low 0\nhigh 0\nmax 7\noom 1\noom_kill 0\noom_group_kill 1\n",
		);
		files.set(
			`${child(fine.procs)}/memory.events`,
			"low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n",
		);
		expect(killed.ended()).toEqual({ outOfMemory: true });
		expect(fine.ended()).toEqual({ outOfMemory: false });
		expect(removed).toEqual([child(killed.procs), child(fine.procs)]);
		// One whose last process is still going goes once it has.
		let slow = cap.share!("build")!;
		files.set(`${child(slow.procs)}/memory.events`, "oom_kill 2\n");
		files.set(slow.procs, "5150");
		expect(slow.ended()).toEqual({ outOfMemory: true });
		expect(removed).not.toContain(child(slow.procs));
		files.set(slow.procs, "");
		cap.share!("planner");
		expect(removed).toContain(child(slow.procs));
	});

	test("a launch whose own cgroup can't be set up joins the pool without one, and the pool no longer says each has its own until it ends", () => {
		let { fs, files } = cgroupTree(tree, [], new Set(["memory.oom.group"]));
		let cap = capOf(fs);
		let build = cap.share!("build")!;
		expect(build.procs).toBe(`${DIR}/agents/launches/cgroup.procs`);
		expect(build.oomScoreAdj).toBeUndefined();
		expect(cap.shared!()).toBe(false);
		// The cgroup it was given went.
		expect([...files.keys()].some(name => /\/agents\/build-/.test(name))).toBe(false);
		expect(build.ended()).toEqual({ outOfMemory: false });
		expect(cap.shared!()).toBe(true);
	});

	test("a launch with no share of its own that ends leaving a process behind keeps the pool from saying each has its own until a read finds that cgroup empty, and Chopin hears it then", () => {
		jest.useFakeTimers();
		let { fs, files } = cgroupTree(tree, [], new Set(["memory.oom.group"]));
		let changes = 0;
		let cap = cgroupCap({
			service: true,
			files: fs,
			root: ROOT,
			delegated: () => true,
			sharesChanged: () => changes++,
		});
		try {
			if ("reason" in cap) throw new Error(cap.reason);
			let build = cap.share!("build")!;
			expect(changes).toBe(1);
			// Its launcher exits, leaving a process it started in the cgroup with no share of its own.
			files.set(`${DIR}/agents/launches/cgroup.procs`, "5150\n");
			expect(build.ended()).toEqual({ outOfMemory: false });
			expect(cap.shared!()).toBe(false);
			expect(cap.unshared!()).toStartWith("a launch's own share couldn't be set up (EACCES: ");
			// Then the cgroup can't be read: that says nothing.
			files.delete(`${DIR}/agents/launches/cgroup.procs`);
			jest.advanceTimersByTime(ADMIT_POLL_MS);
			expect(cap.shared!()).toBe(false);
			expect(changes).toBe(1);
			// A read finds it empty.
			files.set(`${DIR}/agents/launches/cgroup.procs`, "");
			jest.advanceTimersByTime(ADMIT_POLL_MS);
			expect(cap.shared!()).toBe(true);
			expect(cap.unshared!()).toBeUndefined();
			expect(changes).toBe(2);
		} finally {
			if (!("reason" in cap)) cap.close?.();
			jest.useRealTimers();
		}
	});

	test("chopin says each launch has its own share, with the Planner's floor, or why one hasn't", () => {
		let { fs } = cgroupTree(tree, [], new Set(["memory.oom.group"]));
		let cap = capOf(fs);
		let pool = resourcePool({
			host: { processors: 8, memoryMib: 32_768, multiVcpu: true },
			saved: { memoryMib: 28_672 },
			cap,
		});
		expect(resourcesWords(pool)).toEndWith(
			"one build runs at a time. Each launch has its own share of it: a Planner's first 4 GiB are reclaimed last, and a build is stopped first if memory runs out, unless it lowers its own out-of-memory score.",
		);
		let build = pool.share!("build")!;
		expect(resourcesWords(pool)).toContain(
			"one build runs at a time. Launches have no share of their own in it now, so a build isn't stopped before its Planner if memory runs out: a launch's own share couldn't be set up (EACCES: ",
		);
		build.ended();
		// On a smaller machine the floor is a quarter of the limit.
		expect(sharesWords({ own: true }, 6144)).toBe(
			" Each launch has its own share of it: a Planner's first 1.5 GiB are reclaimed last, and a build is stopped first if memory runs out, unless it lowers its own out-of-memory score.",
		);
		// On Windows the session helper's job limits keep the floor, which no launch can change.
		expect(sharesWords({ own: true }, 28_672, "win32")).toBe(
			" Each launch has its own share of it: builds leave room for a Planner's floor of 4 GiB, and a build is stopped first if memory runs out.",
		);
		// Where the pool image's helper pins each build's score, no build can lower it.
		expect(sharesWords({ own: true, pinned: true }, 6144, "linux")).toBe(
			" Each launch has its own share of it: a Planner's first 1.5 GiB are reclaimed last, and a build is stopped first if memory runs out.",
		);
	});

	test("Chopin hears the pool shares its budget only while every launch has its own share, and not while one runs without", () => {
		let { fs } = cgroupTree(tree, [], new Set(["memory.oom.group"]));
		let cap = capOf(fs);
		let pool = resourcePool({ host: { processors: 8, memoryMib: 32_768, multiVcpu: true }, cap });
		expect(pool.applied().sharedBudget).toBe(true);
		expect(pool.headers()[CONNECTOR_SHARED_BUDGET_HEADER]).toBe("1");
		// A build whose own share couldn't be set up runs without one, and Chopin hears it at once.
		let build = pool.share!("build")!;
		expect(pool.applied().sharedBudget).toBeUndefined();
		expect(pool.headers()).not.toHaveProperty(CONNECTOR_SHARED_BUDGET_HEADER);
		build.ended();
		expect(pool.headers()[CONNECTOR_SHARED_BUDGET_HEADER]).toBe("1");
	});

	test("a restarted chopin says each launch has its own share only once the launches an earlier one left without one have gone, and Chopin hears it then", () => {
		jest.useFakeTimers();
		let left = { ...tree, [`${DIR}/agents/launches/cgroup.procs`]: "5150\n" };
		let { fs, files } = cgroupTree(left);
		let changes = 0;
		let cap = cgroupCap({
			service: true,
			files: fs,
			root: ROOT,
			delegated: () => true,
			sharesChanged: () => changes++,
		});
		try {
			if ("reason" in cap) throw new Error(cap.reason);
			let pool = resourcePool({ host: { processors: 8, memoryMib: 32_768, multiVcpu: true }, cap });
			expect(cap.shared!()).toBe(false);
			expect(cap.unshared!()).toBe(
				"a launch an earlier chopin started still runs without a share of its own",
			);
			expect(pool.headers()).not.toHaveProperty(CONNECTOR_SHARED_BUDGET_HEADER);
			// Its own launches have their shares meanwhile.
			expect(cap.share!("build")!.procs).toMatch(/\/agents\/build-[0-9a-f]{12}\/cgroup.procs$/);
			jest.advanceTimersByTime(ADMIT_POLL_MS);
			expect(changes).toBe(0);
			expect(cap.shared!()).toBe(false);
			// Its first process ends, leaving one it started; then the cgroup can't be read.
			files.set(`${DIR}/agents/launches/cgroup.procs`, "5151\n");
			jest.advanceTimersByTime(ADMIT_POLL_MS);
			expect(cap.shared!()).toBe(false);
			files.delete(`${DIR}/agents/launches/cgroup.procs`);
			jest.advanceTimersByTime(ADMIT_POLL_MS);
			expect(cap.shared!()).toBe(false);
			expect(changes).toBe(0);
			// A read finds it empty: the earlier chopin's launches have all ended.
			files.set(`${DIR}/agents/launches/cgroup.procs`, "");
			jest.advanceTimersByTime(ADMIT_POLL_MS);
			expect(changes).toBe(1);
			expect(cap.shared!()).toBe(true);
			expect(cap.unshared!()).toBeUndefined();
			expect(pool.headers()[CONNECTOR_SHARED_BUDGET_HEADER]).toBe("1");
		} finally {
			if (!("reason" in cap)) cap.close?.();
			jest.useRealTimers();
		}
	});

	test("a pool whose agents' cgroup can't hand its controllers on holds every launch together as before, and says none has its own", () => {
		let busy = { ...tree, [`${DIR}/agents/cgroup.procs`]: "5150\n" };
		let { fs } = cgroupTree(busy);
		let cap = capOf(fs);
		expect(cap.join).toEqual({ procs: `${DIR}/agents/cgroup.procs` });
		expect(cap.share).toBeUndefined();
		expect(cap.shared!()).toBe(false);
	});
});

describe("the session helper's jobs for the pool, on Windows", () => {
	test("the helper is told the limits, and again while chopin runs, and says what the launches use", async () => {
		jest.useFakeTimers();
		try {
			let eight = { appId: "chopin-0a1b2c3d", memoryMib: 8192, cpus: 4, sharedBudget: true };
			let sixteen = { appId: "chopin-0a1b2c3d", memoryMib: 16_384, sharedBudget: true };
			let told: Array<{ appId: string; memoryMib: number; cpus?: number }> = [];
			let used = 0;
			let cap = windowsCap("chopin-0a1b2c3d", {
				helper: {
					async pool(request) {
						told.push(request);
						return { memoryUsed: used, launches: 1, sharedBudget: true };
					},
				},
				everyMs: 20,
			});
			expect(cap.used()).toBeUndefined();
			cap.set(8 * GIB, 4);
			await pass(1);
			expect(told).toEqual([eight]);
			expect(cap.used()).toBe(0);
			// Every processor is no CPU limit; and a helper that started again is told again.
			used = 3 * GIB;
			cap.set(16 * GIB);
			await pass(1);
			expect(told).toEqual([eight, sixteen]);
			expect(cap.used()).toBe(3 * GIB);
			await pass(17);
			expect(told).toEqual([eight, sixteen]);
			await pass(1);
			expect(told).toEqual([eight, sixteen, sixteen]);
			await pass(20);
			expect(told).toEqual([eight, sixteen, sixteen, sixteen]);
			cap.close?.();
			await pass(40);
			expect(told).toHaveLength(4);
		} finally {
			jest.useRealTimers();
		}
	});

	test("limits set while the helper is still being told the last ones reach it after them, the newest last", async () => {
		let told: number[] = [];
		let answer: (() => void) | undefined;
		let cap = windowsCap("chopin-0a1b2c3d", {
			helper: {
				pool(request) {
					told.push(request.memoryMib);
					return new Promise(resolve =>
						answer = () => resolve({ memoryUsed: 0, launches: 0, sharedBudget: true })
					);
				},
			},
			everyMs: 60_000,
		});
		cap.set(8 * GIB);
		cap.set(6 * GIB);
		cap.set(4 * GIB);
		await Bun.sleep(0);
		expect(told).toEqual([8192]);
		answer!();
		await Bun.sleep(0);
		expect(told).toEqual([8192, 4096]);
	});

	test("a helper that refused the limits is said to at once, and the next time they are set", async () => {
		let refusing = true;
		let heard: unknown[] = [];
		let cap = windowsCap("chopin-0a1b2c3d", {
			helper: {
				async pool() {
					if (refusing) throw new Error("The session helper isn't running.");
					return { memoryUsed: GIB, launches: 1, sharedBudget: true };
				},
			},
			everyMs: 60_000,
			failed: error => heard.push(error),
		});
		cap.set(8 * GIB);
		await Bun.sleep(0);
		expect(cap.used()).toBeUndefined();
		expect(heard.map(String)).toEqual(["Error: The session helper isn't running."]);
		refusing = false;
		expect(() => cap.set(8 * GIB)).toThrow("The session helper isn't running.");
		await Bun.sleep(0);
		expect(cap.used()).toBe(GIB);
		expect(() => cap.set(8 * GIB)).not.toThrow();
		expect(heard).toHaveLength(1);
		cap.close?.();
	});

	test("the launches share the pool as one budget only while the helper says it holds every one so", async () => {
		let answers: boolean[] = [];
		let refuse: Error | undefined;
		let changes = 0;
		let cap = windowsCap("chopin-0a1b2c3d", {
			helper: {
				async pool() {
					if (refuse) throw refuse;
					return { memoryUsed: 0, launches: 1, sharedBudget: answers.shift() ?? true };
				},
			},
			everyMs: 60_000,
			sharesChanged: () => changes++,
		});
		// Not before it has answered.
		expect([cap.shared!(), cap.unshared!()]).toEqual([
			false,
			"the session helper hasn't answered yet",
		]);
		cap.set(8 * GIB);
		await Bun.sleep(0);
		expect([cap.shared!(), cap.unshared!(), changes]).toEqual([true, undefined, 1]);
		// A launch it holds without knowing what it is: not shared, said why.
		answers.push(false);
		cap.set(8 * GIB);
		await Bun.sleep(0);
		expect([cap.shared!(), changes]).toEqual([false, 2]);
		expect(cap.unshared!()).toContain(
			"a launch started before the session helper held them under one budget",
		);
		// A helper that can't be told drops it at once.
		cap.set(8 * GIB);
		await Bun.sleep(0);
		expect(cap.shared!()).toBe(true);
		refuse = new Error("The session helper isn't running.");
		expect(() => cap.set(8 * GIB)).not.toThrow();
		await Bun.sleep(0);
		expect([cap.shared!(), changes]).toEqual([false, 4]);
		expect(cap.unshared!()).toContain("The session helper isn't running.");
		cap.close?.();
	});

	test("an older helper that refuses to share the pool's budget is told the limits again without, and never asked again", async () => {
		let told: Array<Record<string, unknown>> = [];
		let failed: unknown[] = [];
		let cap = windowsCap("chopin-0a1b2c3d", {
			helper: {
				async pool(request) {
					told.push(request);
					if (request.sharedBudget) {
						throw new HelperRefused("malformed", "The request isn't one the helper reads.");
					}
					return { memoryUsed: GIB, launches: 1, sharedBudget: false };
				},
			},
			everyMs: 60_000,
			failed: error => failed.push(error),
		});
		cap.set(8 * GIB);
		await Bun.sleep(0);
		cap.set(8 * GIB);
		await Bun.sleep(0);
		let limits = { appId: "chopin-0a1b2c3d", memoryMib: 8192 };
		expect(told).toEqual([{ ...limits, sharedBudget: true }, limits, limits]);
		expect([cap.used(), cap.shared!(), failed]).toEqual([GIB, false, []]);
		expect(cap.unshared!()).toContain("older than one that holds them under one budget");
		// So Chopin hears nothing of a shared budget from this machine.
		let pool = resourcePool({ host: HOST, cap });
		expect(pool.applied().sharedBudget).toBeUndefined();
		expect(pool.shares!()).toEqual({ own: false, why: cap.unshared!() });
		cap.close?.();
	});
});
