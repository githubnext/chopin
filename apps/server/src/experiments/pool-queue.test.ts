import { describe, expect, test } from "bun:test";
import { lacking } from "./needs";
import { PoolQueue } from "./pool-queue";
import type { Caps } from "./fair-share";
import type { PoolItem } from "./pool-queue";

/**
 * Pool machines that each run `runs` runs and `planners` Planners at once and have `has`
 * (os:linux unless said), with everyone under `caps` (none unless said).
 */
function pool(
	sizes: Record<string, { runs: number; planners: number; has?: string[] }>,
	caps: Caps = {},
) {
	let down = new Set<string>();
	let queue = new PoolQueue({
		room: (machineId, item, admitted) =>
			admitted.filter(value => value.kind === item.kind).length
				< (item.kind === "run" ? sizes[machineId]!.runs : sizes[machineId]!.planners),
		live: machineId => machineId in sizes && !down.has(machineId),
		takes: (machineId, item) => !lacking(sizes[machineId]?.has ?? ["os:linux"], item.needs).length,
	}, () => caps);
	return { queue, down };
}

/** The caps an operator might set: one Planner and two runs each. */
const CAPPED: Caps = { planners: 1, runs: 2 };

let run = (userId: string, at: number, id = `${userId}-${at}`, needs = ["os:linux"]): PoolItem => ({
	id,
	kind: "run",
	userId,
	documentId: `doc-${id}`,
	repositoryId: "repo",
	at,
	needs,
});
let planner = (userId: string, at: number, affinity?: string): PoolItem => ({
	id: `planner:doc-${userId}-${at}`,
	kind: "planner",
	userId,
	documentId: `doc-${userId}-${at}`,
	repositoryId: "repo",
	at,
	needs: ["os:linux"],
	...(affinity ? { affinity } : {}),
});

describe("PoolQueue", () => {
	test("serves people in turn, each under their cap, and says where each item stands", () => {
		let { queue } = pool({ a: { runs: 4, planners: 0 } }, CAPPED);
		for (let at of [1, 2, 3, 4]) queue.enqueue(run("ann", at));
		queue.enqueue(run("bob", 5));
		expect(queue.enqueue(run("cat", 6))).toEqual({ position: 3 });
		expect(queue.position("ann-1")).toBe(1);
		expect(queue.position("bob-5")).toBe(2);
		expect(queue.position("ann-2")).toBe(4);
		let admitted = [];
		for (let item = queue.admit("a"); item; item = queue.admit("a")) admitted.push(item.id);
		// Ann's cap is two, so her third and fourth wait though the machine has room.
		expect(admitted).toEqual(["ann-1", "bob-5", "cat-6", "ann-2"]);
		expect(queue.position("ann-3")).toBe(1);
		queue.release("bob-5");
		expect(queue.admit("a")).toBeUndefined();
		queue.release("ann-1");
		expect(queue.admit("a")?.id).toBe("ann-3");
	});

	test("with no cap, admits everything that fits, and takes turns only once room runs out", () => {
		let { queue } = pool({ a: { runs: 4, planners: 0 } });
		for (let at of [1, 2, 3, 4, 5]) queue.enqueue(run("ann", at));
		queue.enqueue(run("bob", 6));
		let admitted = [];
		for (let item = queue.admit("a"); item; item = queue.admit("a")) admitted.push(item.id);
		// Everyone's first goes in turn; the room left goes to Ann's next, oldest first.
		expect(admitted).toEqual(["ann-1", "bob-6", "ann-2", "ann-3"]);
		expect(queue.position("ann-4")).toBe(1);
		// Cat asks now: she was never served, so the next room is hers, ahead of Ann's.
		queue.enqueue(run("cat", 7));
		expect(queue.position("cat-7")).toBe(1);
		queue.release("bob-6");
		expect(queue.admit("a")?.id).toBe("cat-7");
	});

	test("shows a person their cap holds back after everyone who can start", () => {
		let { queue } = pool({ a: { runs: 3, planners: 0 } }, { runs: 1 });
		queue.enqueue(run("ann", 1));
		expect(queue.admit("a")?.id).toBe("ann-1");
		queue.enqueue(run("bob", 2));
		expect(queue.admit("a")?.id).toBe("bob-2");
		queue.release("bob-2");
		// Ann was served longest ago, but she runs her cap already: Bob's goes first.
		queue.enqueue(run("ann", 3));
		queue.enqueue(run("bob", 4));
		expect(queue.position("bob-4")).toBe(1);
		expect(queue.position("ann-3")).toBe(2);
		expect(queue.admit("a")?.id).toBe("bob-4");
	});

	test("is idempotent on an item's id", () => {
		let { queue } = pool({ a: { runs: 1, planners: 0 } });
		queue.enqueue(run("ann", 1));
		queue.enqueue(run("ann", 1));
		expect(queue.waiting()).toHaveLength(1);
		queue.admit("a");
		expect(queue.enqueue(run("ann", 1))).toEqual({ position: undefined });
		expect(queue.waiting()).toHaveLength(0);
	});

	test("admits nothing to a machine that is gone or draining", () => {
		let { queue, down } = pool({ a: { runs: 1, planners: 1 } });
		queue.enqueue(run("ann", 1));
		down.add("a");
		expect(queue.admit("a")).toBeUndefined();
		down.delete("a");
		expect(queue.admit("a")?.id).toBe("ann-1");
	});

	test("an item admitted that no longer waits gives its person's turn back", () => {
		let { queue } = pool({ a: { runs: 1, planners: 0 } });
		queue.enqueue(run("bob", 1));
		expect(queue.admit("a")?.id).toBe("bob-1");
		queue.release("bob-1");
		// Ann's turn came, but hers had ended meanwhile: she keeps her turn, ahead of Bob, served.
		queue.enqueue(run("ann", 2));
		expect(queue.admit("a")?.id).toBe("ann-2");
		queue.unadmit("ann-2");
		queue.enqueue(run("bob", 3));
		queue.enqueue(run("ann", 4));
		expect(queue.position("ann-4")).toBe(1);
		expect(queue.admit("a")?.id).toBe("ann-4");
	});

	test("an idle Planner gives its room only to what admission would take next there", () => {
		let { queue } = pool({ a: { runs: 0, planners: 1 }, b: { runs: 0, planners: 1 } }, {
			planners: 1,
		});
		queue.enqueue(planner("ann", 1));
		queue.enqueue(planner("bob", 2));
		expect(queue.admit("a")?.id).toBe("planner:doc-ann-1");
		expect(queue.admit("b")?.id).toBe("planner:doc-bob-2");
		let idle = queue.admittedTo("a");
		// Bob runs his one Planner already: his next can't start, so Ann's idle one stays.
		queue.enqueue(planner("bob", 3));
		expect(queue.yieldFor("a", idle)).toBeUndefined();
		// Cat's can start once there is room: Ann's idle one gives it.
		queue.enqueue(planner("cat", 4));
		expect(queue.yieldFor("a", idle)?.id).toBe("planner:doc-ann-1");
		// Nothing gives way while what comes next fits already.
		queue.release("planner:doc-bob-2");
		expect(queue.yieldFor("b", queue.admittedTo("b"))).toBeUndefined();
	});

	test("caps Planners apart from runs, and fits each kind to the machine's room", () => {
		let { queue } = pool({ a: { runs: 1, planners: 2 } }, CAPPED);
		queue.enqueue(planner("ann", 1));
		queue.enqueue(planner("ann", 2));
		queue.enqueue(run("ann", 3));
		queue.enqueue(run("bob", 4));
		expect(queue.admit("a")?.id).toBe("planner:doc-ann-1");
		// Ann's one Planner is her cap; her run fits the machine's one run slot.
		expect(queue.admit("a")?.id).toBe("ann-3");
		expect(queue.admit("a")).toBeUndefined();
		expect(queue.running("ann", "planner")).toBe(1);
		expect(queue.position("planner:doc-ann-2")).toBe(1);
	});

	test("leaves a Planner for the machine that holds its disk while that one has room", () => {
		let { queue, down } = pool({ a: { runs: 0, planners: 1 }, b: { runs: 0, planners: 1 } });
		queue.enqueue(planner("ann", 1, "b"));
		expect(queue.admit("a")).toBeUndefined();
		expect(queue.admit("b")?.id).toBe("planner:doc-ann-1");
		expect(queue.machineOf("planner:doc-ann-1")).toBe("b");
		// With its machine gone, any machine takes it.
		queue.machineLost("b");
		down.add("b");
		queue.enqueue(planner("ann", 1, "b"));
		expect(queue.admit("a")?.id).toBe("planner:doc-ann-1");
	});

	test("goes only to a machine that has every capability an item needs", () => {
		let { queue } = pool({
			linux: { runs: 2, planners: 0 },
			windows: { runs: 2, planners: 0, has: ["os:windows", "arch:x64"] },
		});
		queue.enqueue(run("ann", 1, "ann-1", ["os:windows"]));
		queue.enqueue(run("bob", 2));
		expect(queue.admit("linux")?.id).toBe("bob-2");
		expect(queue.admit("linux")).toBeUndefined();
		expect(queue.admit("windows")?.id).toBe("ann-1");
	});

	test("an older item of a person's that only another machine can take holds no place on this one", () => {
		// p1 is plain; p2 has tool:verus, which runs one at a time.
		let { queue } = pool({
			p1: { runs: 1, planners: 0 },
			p2: { runs: 1, planners: 0, has: ["os:linux", "tool:verus"] },
		});
		let verus = ["os:linux", "tool:verus"];
		queue.enqueue(run("cat", 1, "cat-verus-1", verus));
		expect(queue.admit("p2")?.id).toBe("cat-verus-1");
		queue.enqueue(run("bob", 2, "bob-verus", verus));
		queue.enqueue(run("bob", 3, "bob-plain"));
		queue.enqueue(run("cat", 4, "cat-verus-2", verus));
		// p1 can never take bob's Verus build, so it holds no place there: bob's plain build runs now.
		expect(queue.admit("p1")?.id).toBe("bob-plain");
		// On p2, people still take turns: cat was served longer ago than bob, just served on p1.
		queue.release("cat-verus-1");
		expect(queue.admit("p2")?.id).toBe("cat-verus-2");
		queue.release("cat-verus-2");
		expect(queue.admit("p2")?.id).toBe("bob-verus");
	});

	test("an item a machine had no room for after all goes back at its place, with its turn", () => {
		let { queue } = pool({ a: { runs: 1, planners: 0 } });
		queue.enqueue(run("ann", 1));
		queue.enqueue(run("bob", 2));
		expect(queue.admit("a")?.id).toBe("ann-1");
		queue.requeue("ann-1");
		expect(queue.position("ann-1")).toBe(1);
		expect(queue.admit("a")?.id).toBe("ann-1");
	});

	test("an item given back goes ahead of one of the same person's asked for in the same millisecond", () => {
		let { queue } = pool({ a: { runs: 1, planners: 0 } });
		queue.enqueue(run("ann", 1, "first"));
		queue.enqueue(run("ann", 1, "second"));
		expect(queue.admit("a")?.id).toBe("first");
		queue.requeue("first");
		expect(queue.waiting().map(item => item.id)).toEqual(["first", "second"]);
	});

	test("a machine lost gives back what it was admitted, which goes back ahead of later work", () => {
		let { queue, down } = pool({ a: { runs: 1, planners: 0 }, b: { runs: 1, planners: 0 } });
		queue.enqueue(run("ann", 1));
		queue.enqueue(run("bob", 2));
		queue.admit("a");
		queue.enqueue(run("cat", 3));
		down.add("a");
		let lost = queue.machineLost("a");
		expect(lost.map(item => item.id)).toEqual(["ann-1"]);
		expect(queue.running("ann", "run")).toBe(0);
		for (let item of lost) queue.enqueue(item);
		expect(queue.waiting().map(item => item.id)).toEqual(["ann-1", "bob-2", "cat-3"]);
		expect(queue.admit("b")?.id).toBe("ann-1");
	});
});

/**
 * Pool machines run step by step, with a seeded random choice of which work ends, which machine
 * asks for work and who asks for more: every person under their cap with work waiting is admitted
 * within one admission per other person (F), nobody runs more than their cap, and no machine more
 * than its room (C).
 */
describe("fair share over time", () => {
	function random(seed: number) {
		let state = seed;
		return () => {
			state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
			return state / 2_147_483_648;
		};
	}

	let cases = [1, 7, 42, 1_234, 99_991].flatMap(seed =>
		[{}, CAPPED].map(caps => ({ seed, caps: caps as Caps }))
	);
	for (let { seed, caps } of cases) {
		test(`seed ${seed}, ${caps.runs ? "capped" : "no cap"}: everyone under their cap with work waiting runs`, () => {
			let next = random(seed);
			let people = ["ann", "bob", "cat", "dan", "eve"];
			let sizes = { a: { runs: 2, planners: 1 }, b: { runs: 1, planners: 1 } };
			let { queue } = pool(sizes, caps);
			let admissions = 0;
			/**
			 * For each person under their cap with work waiting, how many admissions there had been
			 * when they last started waiting so, or were last served.
			 */
			let since = new Map<string, number>();
			let eligible = (person: string) =>
				(caps.runs === undefined || queue.running(person, "run") < caps.runs)
				&& queue.waiting().some(item => item.userId === person);
			for (let step = 0; step < 2_000; step++) {
				// Someone asks for more; the busiest ask most.
				let asker = people[Math.floor(next() ** 2 * people.length)]!;
				queue.enqueue(run(asker, step));
				// Some running work ends.
				for (let machineId of ["a", "b"]) {
					let running = queue.admittedTo(machineId);
					if (running.length && next() < 0.4) {
						queue.release(running[Math.floor(next() * running.length)]!.id);
					}
				}
				// The machines ask for work in either order.
				for (let machineId of next() < 0.5 ? ["a", "b"] : ["b", "a"]) {
					for (let item = queue.admit(machineId); item; item = queue.admit(machineId)) {
						admissions++;
						since.delete(item.userId);
						expect(queue.running(item.userId, "run")).toBeLessThanOrEqual(caps.runs ?? Infinity);
					}
					expect(queue.admittedTo(machineId).length)
						.toBeLessThanOrEqual(sizes[machineId as "a" | "b"].runs);
				}
				for (let person of people) {
					if (!eligible(person)) since.delete(person);
					else if (!since.has(person)) since.set(person, admissions);
					// While a person may run, each admission goes to someone served more recently than
					// them until it's theirs: at most one per other person.
					else expect(admissions - since.get(person)!).toBeLessThanOrEqual(people.length - 1);
				}
			}
			expect(admissions).toBeGreaterThan(500);
		});
	}
});

/**
 * Pool machines of which only one has tool:verus, and people asking for plain and Verus builds at
 * random: each person's builds start oldest first (a newer one never overtakes an older one some
 * machine can serve), nobody runs more than their cap, and once people stop asking, everything
 * that waited runs.
 */
describe("fair share with capabilities", () => {
	function random(seed: number) {
		let state = seed;
		return () => {
			state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
			return state / 2_147_483_648;
		};
	}

	for (let seed of [3, 11, 2_026]) {
		test(`seed ${seed}: oldest first per person among what competes for the same machines, and everything waiting runs`, () => {
			let next = random(seed);
			let people = ["ann", "bob", "cat", "dan"];
			let { queue } = pool({
				plain: { runs: 2, planners: 0 },
				verus: { runs: 1, planners: 0, has: ["os:linux", "tool:verus"] },
			}, CAPPED);
			let started = new Map<string, number[]>();
			let step = 0;
			let admitAll = () => {
				for (let machineId of next() < 0.5 ? ["plain", "verus"] : ["verus", "plain"]) {
					for (let item = queue.admit(machineId); item; item = queue.admit(machineId)) {
						// What competes for the same machines: a person's items that need the same.
						let key = `${item.userId}\n${item.needs.join()}`;
						started.set(key, [...started.get(key) ?? [], item.at]);
						expect(queue.running(item.userId, "run")).toBeLessThanOrEqual(2);
					}
				}
			};
			let finishSome = () => {
				for (let machineId of ["plain", "verus"]) {
					let running = queue.admittedTo(machineId);
					if (running.length && next() < 0.5) {
						queue.release(running[Math.floor(next() * running.length)]!.id);
					}
				}
			};
			for (; step < 600; step++) {
				let asker = people[Math.floor(next() * people.length)]!;
				let needs = next() < 0.3 ? ["os:linux", "tool:verus"] : ["os:linux"];
				queue.enqueue(run(asker, step, `${asker}-${step}`, needs));
				finishSome();
				admitAll();
			}
			// Nobody asks any more: everything that waits runs, as work ends.
			for (let rounds = 0; queue.waiting().length && rounds < 5_000; rounds++) {
				finishSome();
				admitAll();
			}
			expect(queue.waiting()).toEqual([]);
			for (let times of started.values()) {
				expect(times).toEqual(times.toSorted((a, b) => a - b));
			}
		});
	}

	test("tells the order admission takes what waits in, in turn by person, as one machine after another takes it", () => {
		let { queue } = pool({ a: { runs: 8, planners: 8 } });
		// Ann asked twice before Bob asked once: Bob goes second, ahead of Ann's second, which, asked
		// before either Planner, goes before them.
		queue.enqueue(run("ann", 1));
		queue.enqueue(run("ann", 2));
		queue.enqueue(run("bob", 3));
		queue.enqueue(planner("cat", 4));
		queue.enqueue(planner("ann", 5));
		let told = queue.admissionOrder().map(item => item.id);
		expect(told).toEqual(["ann-1", "bob-3", "ann-2", "planner:doc-cat-4", "planner:doc-ann-5"]);
		// What it said is what admission does, one item at a time.
		let admitted = [];
		for (let item = queue.admit("a"); item; item = queue.admit("a")) admitted.push(item.id);
		expect(admitted).toEqual(told);
		expect(queue.admissionOrder()).toEqual([]);
	});

	test("tells what a cap holds back after everything else, in the order it would go", () => {
		let { queue } = pool({ a: { runs: 8, planners: 8 } }, { runs: 1 });
		queue.enqueue(run("ann", 1));
		queue.admit("a");
		queue.enqueue(run("ann", 2));
		queue.enqueue(run("bob", 3));
		expect(queue.admissionOrder().map(item => item.id)).toEqual(["bob-3", "ann-2"]);
	});
});

const item = (id: string, documentId: string, at: number, userId = "a"): PoolItem => ({
	id,
	kind: "run",
	userId,
	documentId,
	repositoryId: "r",
	at,
	needs: ["os:linux"],
});

test("a spare leases for a person's second document while their first document's build waits for room on its own runner", () => {
	// L1 is d1's runner (full); L2 is a spare. A spare takes only items whose document has no runner.
	let runnerOf: Record<string, string> = { d1: "L1" };
	let full = new Set(["L1"]);
	let queue = new PoolQueue({
		room: machineId => !full.has(machineId),
		live: () => true,
		takes: (machineId, entry) =>
			runnerOf[entry.documentId] ? runnerOf[entry.documentId] === machineId : machineId === "L2",
	});
	queue.enqueue(item("b1", "d1", 1)); // waits for room on L1
	queue.enqueue(item("b2", "d2", 2)); // d2 has no runner: any spare may lease
	expect(queue.admit("L2")?.id).toBe("b2");
});

// Documents: owner and OS. A document may already have a runner (full: its items wait for room there).
const DOCS = {
	d1: { user: "a", os: "linux" },
	d2: { user: "a", os: "linux" },
	d3: { user: "b", os: "linux" },
	d4: { user: "a", os: "windows" },
} as const;
type Doc = keyof typeof DOCS;

function* sequences(length: number, docs: Doc[]): Generator<Doc[]> {
	if (length === 0) {
		yield [];
		return;
	}
	for (let rest of sequences(length - 1, docs)) for (let d of docs) yield [...rest, d];
}

test("documents lease Linux spares in the order runnerWaits tells them (admissionOrder)", () => {
	let mismatches: string[] = [];
	let docs = Object.keys(DOCS) as Doc[];
	for (let length = 1; length <= 4; length++) {
		for (let seq of sequences(length, docs)) {
			for (let withRunner of [[], ["d1"], ["d4"], ["d1", "d4"]] as Doc[][]) {
				let runnerOf = new Map<string, string>(withRunner.map(d => [d, `R-${d}`]));
				let spare = 0;
				let queue = new PoolQueue({
					room: machineId => !machineId.startsWith("R-"),
					live: () => true,
					takes: (machineId, item) => {
						let runner = runnerOf.get(item.documentId);
						if (runner) return runner === machineId;
						return machineId.startsWith(`S-${DOCS[item.documentId as Doc].os}`);
					},
				});
				seq.forEach((d, at) =>
					queue.enqueue({
						id: `i${at}`,
						kind: "run",
						userId: DOCS[d].user,
						documentId: d,
						repositoryId: "r",
						at,
						needs: [],
					})
				);
				// runnerWaits: the admission order, first item of each document with no live runner, Linux only.
				let told: string[] = [];
				for (let item of queue.admissionOrder()) {
					if (runnerOf.has(item.documentId) || told.includes(item.documentId)) continue;
					if (DOCS[item.documentId as Doc].os === "linux") told.push(item.documentId);
				}
				// What Linux spares actually lease, one fresh spare at a time.
				let leased: string[] = [];
				for (;;) {
					let machine = `S-linux-${spare++}`;
					let next = queue.admit(machine);
					if (!next) break;
					leased.push(next.documentId);
					runnerOf.set(next.documentId, `R-${next.documentId}`);
				}
				if (told.join() !== leased.join()) {
					mismatches.push(
						`line ${seq.join(",")} runners ${withRunner.join(",") || "-"}: told ${
							told.join(",") || "-"
						}, leased ${leased.join(",") || "-"}`,
					);
				}
			}
		}
	}
	expect(mismatches).toEqual([]);
});

test("a machine's idle item yields exactly when admission would take something there in its place (yieldFor)", () => {
	let mismatches: string[] = [];
	let docs = Object.keys(DOCS) as Doc[];
	let idle: PoolItem = {
		id: "planner:d0",
		kind: "planner",
		userId: "c",
		documentId: "d0",
		repositoryId: "r",
		at: -1,
		needs: [],
	};
	for (let length = 1; length <= 4; length++) {
		for (let seq of sequences(length, docs)) {
			for (let withRunner of [[], ["d1"], ["d4"], ["d1", "d3"]] as Doc[][]) {
				for (let busy of [false, true]) {
					// The Linux spare S holds the idle Planner, with room for one launch; a document with a
					// runner runs only there; "a" may run one build at a time, and with `busy` runs one.
					let line = () => {
						let queue = new PoolQueue({
							room: (_machineId, _entry, admitted) => admitted.length < 1,
							live: () => true,
							takes: (machineId, entry) => {
								if (entry.documentId === "d0") return machineId === "S-linux";
								let runner = withRunner.includes(entry.documentId as Doc);
								if (runner) return machineId === `R-${entry.documentId}`;
								return machineId === `S-${DOCS[entry.documentId as Doc].os}`;
							},
						}, userId => userId === "a" ? { planners: 1, runs: 1 } : { planners: 1, runs: 2 });
						queue.adopt(idle, "S-linux");
						if (busy) {
							queue.adopt({ ...item("busy", "d9", -2), userId: "a" }, "R-busy");
						}
						seq.forEach((d, at) => queue.enqueue(item(`i${at}`, d, at, DOCS[d].user)));
						return queue;
					};
					let yielded = line().yieldFor("S-linux", [idle]);
					let after = line();
					after.release(idle.id);
					let taken = after.admit("S-linux");
					if (!!yielded !== !!taken) {
						mismatches.push(
							`line ${seq.join(",")} runners ${withRunner.join(",") || "-"}${
								busy ? " busy" : ""
							}: ${yielded ? "yields" : "keeps"}, then admission takes ${
								taken?.documentId ?? "nothing"
							}`,
						);
					}
				}
			}
		}
	}
	expect(mismatches).toEqual([]);
});
