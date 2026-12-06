import { expect, test } from "bun:test";
import { startSnapshotService } from "./snapshot-service";

const turn = { session: "planner-session", turn: "turn-1", kind: "turn" } as const;
const saved = {
	saved: true,
	generation: 5,
	snapshot: "snapshot-5",
	attestation: { v: 1 },
} as const;

function save(url: string, body: unknown = turn) {
	return fetch(`${url}save`, { method: "POST", body: JSON.stringify(body) });
}

async function ticket(request: Promise<Response>) {
	let response = await request;
	expect(response.status).toBe(200);
	let answer = await response.json() as { ticket?: string };
	expect(answer.ticket).toMatch(/^[A-Za-z0-9_-]+$/);
	return answer.ticket!;
}

async function result(url: string, ticket: string) {
	return await (await fetch(`${url}save/${ticket}`)).json();
}

test("only this launch can read its wake report or save its own files", async () => {
	let calls: unknown[] = [];
	let service = startSnapshotService({
		wake: { restored: "generation", generation: 4 },
		async save(request, captured) {
			calls.push(request);
			captured();
			return saved;
		},
	});
	try {
		expect((await save(new URL("/unrelated/", service.url).href)).status).toBe(404);
		expect(await (await fetch(`${service.url}wake`)).json()).toEqual({
			restored: "generation",
			generation: 4,
		});
		expect(calls).toEqual([]);
		let id = await ticket(save(service.url));
		expect(await ticket(save(service.url))).toBe(id);
		expect(await result(service.url, id)).toEqual(saved);
		expect(calls).toEqual([turn]);
	} finally {
		await service.close();
	}
});

test("a ticket is available after capture while uploads still run one at a time", async () => {
	let upload = Promise.withResolvers<void>();
	let started: string[] = [];
	let service = startSnapshotService({
		wake: { restored: "base" },
		async save(request, captured) {
			started.push(request.turn);
			captured();
			if (request.turn === "turn-1") await upload.promise;
			return saved;
		},
	});
	try {
		let first = await ticket(save(service.url));
		let second = save(service.url, { ...turn, turn: "turn-2" });
		expect(await ticket(save(service.url))).toBe(first);
		expect(started).toEqual(["turn-1"]);
		upload.resolve();
		let next = await ticket(second);
		expect(started).toEqual(["turn-1", "turn-2"]);
		expect(await result(service.url, next)).toEqual(saved);
	} finally {
		upload.resolve();
		await service.close();
	}
});

test("a refusal before capture gives no ticket and cannot select a storage URL", async () => {
	let called = 0;
	let service = startSnapshotService({
		wake: { restored: "base" },
		async save() {
			called++;
			return { saved: false, reason: "store-unavailable" };
		},
	});
	try {
		expect((await save(service.url, { ...turn, url: "https://example.test" })).status).toBe(400);
		expect(called).toBe(0);
		expect(await (await save(service.url)).json()).toEqual({
			saved: false,
			reason: "store-unavailable",
		});
		expect(called).toBe(1);
	} finally {
		await service.close();
	}
});

test("closing the service cancels a save and waits until its checkpoint is released", async () => {
	let abort = Promise.withResolvers<void>();
	let release = Promise.withResolvers<void>();
	let service = startSnapshotService({
		wake: { restored: "base" },
		async save(_request, captured, signal) {
			signal.addEventListener("abort", () => abort.resolve(), { once: true });
			captured();
			await release.promise;
			return { saved: false, reason: "stopped" };
		},
	});
	try {
		await ticket(save(service.url));
		let closed = false;
		let closing = service.close().then(() => closed = true);
		await abort.promise;
		expect(closed).toBe(false);
		release.resolve();
		await closing;
		expect(closed).toBe(true);
	} finally {
		release.resolve();
		await service.close();
	}
});

test("a save is told the service's own key, which a guest holds, so the saved files can't carry it", async () => {
	let told: string[][] = [];
	let service = startSnapshotService({
		wake: { restored: "base" },
		async save(_request, captured, _signal, secrets) {
			told.push([...secrets]);
			captured();
			return saved;
		},
	});
	try {
		await result(service.url, await ticket(save(service.url)));
		let key = new URL(service.url).pathname.split("/")[1]!;
		expect(key.length).toBeGreaterThanOrEqual(32);
		expect(told).toEqual([[key]]);
	} finally {
		await service.close();
	}
});
