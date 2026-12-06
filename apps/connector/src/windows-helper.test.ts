import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import type { Socket } from "node:net";
import { join } from "node:path";
import { HELPER_VERSION, helperTooOld, sessionHelper } from "./windows-helper";

/** A stand-in for the helper's pipe: each request line it hears, and the line it answers with. */
function pipe(answer: (request: Record<string, unknown>) => Record<string, unknown>) {
	let heard: Array<Record<string, unknown>> = [];
	let connect = () => {
		let socket = new EventEmitter() as EventEmitter & {
			write(line: string): void;
			destroy(): void;
		};
		socket.write = line => {
			let request = JSON.parse(line) as Record<string, unknown>;
			heard.push(request);
			queueMicrotask(() => socket.emit("data", `${JSON.stringify(answer(request))}\n`));
		};
		socket.destroy = () => {};
		queueMicrotask(() => socket.emit("connect"));
		return socket as unknown as Socket;
	};
	return { heard, helper: sessionHelper("pipe", connect) };
}

test("a launch's share goes with its attach, and the job the helper made for it comes back", async () => {
	let { heard, helper } = pipe(request =>
		request.memoryMib === undefined
			? { ok: true, compartment: 3 }
			: { ok: true, compartment: 4, job: "Global\\chopin-launch-0", launcher: "C:\\h.exe" }
	);
	let launch = { agentUserName: "E3-M6", appId: "chopin-0a1b2c3d", proxyPort: 53129, secret: "s" };
	expect(await helper.attach(launch)).toEqual({ compartment: 3 });
	expect(await helper.attach({ ...launch, memoryMib: 4096, cpus: 2 })).toEqual({
		compartment: 4,
		job: { name: "Global\\chopin-launch-0", launcher: "C:\\h.exe" },
	});
	expect(heard[1]).toEqual({ op: "attach", ...launch, memoryMib: 4096, cpus: 2 });
});

test("a launch given a share that the helper gave no job is refused, never run outside one", async () => {
	let { helper } = pipe(() => ({ ok: true, compartment: 4 }));
	await expect(
		helper.attach({
			agentUserName: "E3-M6",
			appId: "chopin-0a1b2c3d",
			proxyPort: 53129,
			secret: "s",
			memoryMib: 4096,
			cpus: 2,
		}),
	).rejects.toThrow("no job");
});

test("the pool's limits go to the helper, which says what its launches use", async () => {
	let { heard, helper } = pipe(() => ({ ok: true, memoryUsed: 5, launches: 2 }));
	expect(await helper.pool({ appId: "chopin-0a1b2c3d", memoryMib: 8192, cpus: 4 })).toEqual({
		memoryUsed: 5,
		launches: 2,
		sharedBudget: false,
	});
	expect(heard).toEqual([{ op: "pool", appId: "chopin-0a1b2c3d", memoryMib: 8192, cpus: 4 }]);
});

test("a pool may ask for one shared budget, which holds only where the helper says so", async () => {
	let { heard, helper } = pipe(request =>
		request.op === "pool"
			? { ok: true, memoryUsed: 5, launches: 2, sharedBudget: true }
			: { ok: true, compartment: 4, job: "Global\\chopin-launch-0", launcher: "C:\\h.exe" }
	);
	let pool = { appId: "chopin-0a1b2c3d", memoryMib: 28_672, sharedBudget: true } as const;
	expect((await helper.pool(pool)).sharedBudget).toBe(true);
	let launch = { agentUserName: "E3-M6", appId: "chopin-0a1b2c3d", proxyPort: 53129, secret: "s" };
	await helper.attach({ ...launch, memoryMib: 4096, cpus: 2, kind: "build" });
	expect(heard).toEqual([
		{ op: "pool", ...pool },
		{ op: "attach", ...launch, memoryMib: 4096, cpus: 2, kind: "build" },
	]);
});

test("a build the helper ended because its pool's memory was full is said apart from other ends", async () => {
	let { helper } = pipe(() => ({
		ok: true,
		version: "0.3.0",
		records: 2,
		leaving: [],
		ended: [
			{ agentUserName: "E3-M6", reason: "The DNS service restarted." },
			{ agentUserName: "K7-A8", reason: "Stopped for memory.", code: "out-of-memory" },
		],
	}));
	expect([...await helper.ended()]).toEqual([
		["E3-M6", { reason: "The DNS service restarted.", outOfMemory: false }],
		["K7-A8", { reason: "Stopped for memory.", outOfMemory: true }],
	]);
});

test("a helper older than the one that makes each launch's agent-desktop lock folder is too old, and this one's helper isn't", () => {
	let cargo = readFileSync(join(import.meta.dir, "../../session-helper/Cargo.toml"), "utf8");
	expect(helperTooOld(/^version = "(.*)"$/m.exec(cargo)![1]!)).toBe(false);
	expect(helperTooOld(HELPER_VERSION)).toBe(false);
	for (let version of ["0.1.0", "0.2.0", "0.3.0", "0.3.9", "unknown", "0.4", ""]) {
		expect(helperTooOld(version)).toBe(true);
	}
	for (let version of ["0.4.0", "0.4.1", "0.10.0", "1.0.0"]) {
		expect(helperTooOld(version)).toBe(false);
	}
});

test("a probe asks the helper to make a launch's network and delete it, and its refusal comes back in its words", async () => {
	let { heard, helper } = pipe(() => ({ ok: true }));
	await helper.probe();
	expect(heard).toEqual([{ op: "probe" }]);
	let refusing = pipe(() => ({
		ok: false,
		code: "network-unavailable",
		message: "Windows couldn't make a network of its own for a launch: HNS isn't running.",
	}));
	let refused = await refusing.helper.probe().then(() => undefined, (error: unknown) => error);
	expect(refused).toMatchObject({
		name: "HelperRefused",
		code: "network-unavailable",
		message: "Windows couldn't make a network of its own for a launch: HNS isn't running.",
	});
});
