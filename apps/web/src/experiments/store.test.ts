import { afterEach, expect, test } from "bun:test";
import { ExperimentStore } from "./store";

import type { InvestigationSummary } from "@chopin/experiment/records";

let original = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = original;
});

function summary(revision: number): InvestigationSummary {
	return {
		id: "investigation",
		brief: "Compare startup approaches",
		state: "requested",
		revision,
		requester: "ana",
		progress: "",
		createdAt: 0,
		decisionCount: 0,
	};
}

test("the list asked for again every few seconds is published only when it changed", async () => {
	let listed = [summary(1)];
	globalThis.fetch =
		(async () =>
			Response.json({ experiments: structuredClone(listed) })) as unknown as typeof fetch;
	let store = new ExperimentStore("document");
	let heard = 0;
	store.subscribe(() => heard++);
	await store.refresh();
	expect(heard).toBe(1);
	let held = store.items;
	// The same list in a new answer renders nothing again, and the page keeps the list it holds.
	await store.refresh();
	await store.refresh();
	expect(heard).toBe(1);
	expect(store.items).toBe(held);
	listed = [summary(2)];
	await store.refresh();
	expect(heard).toBe(2);
	expect(store.items[0]!.revision).toBe(2);
	// A failure is told once, and a good answer after it clears it.
	globalThis.fetch =
		(async () =>
			Response.json({ error: "unavailable" }, { status: 503 })) as unknown as typeof fetch;
	await store.refresh();
	await store.refresh();
	expect(heard).toBe(3);
	expect(store.error).toBe("unavailable");
	globalThis.fetch =
		(async () =>
			Response.json({ experiments: structuredClone(listed) })) as unknown as typeof fetch;
	await store.refresh();
	expect(heard).toBe(4);
	expect(store.error).toBe("");
});

test("running or retrying an investigation is told as an ask, and a refused run as its end", async () => {
	let refuse = false;
	globalThis.fetch = (async (_path: string, init?: RequestInit) => {
		if (init?.method !== "POST") return Response.json({ experiments: [summary(2)] });
		return refuse
			? Response.json({ error: "no-workspace" }, { status: 409 })
			: Response.json(summary(2));
	}) as unknown as typeof fetch;
	let store = new ExperimentStore("document");
	let heard: string[] = [];
	let stop = store.onRun((event, attempt) => heard.push(`${event} ${attempt}`));
	// Making the card, its state and its place are no ask of the machine.
	await store.action("", "", { id: "investigation", brief: "Compare startup approaches" });
	await store.action("investigation", "state", { view: "list", patch: {} });
	expect(heard).toEqual([]);
	await store.action("investigation", "run", {});
	await store.action("investigation", "retry", {});
	expect(heard).toEqual(["asked 1", "asked 2"]);
	refuse = true;
	await store.action("investigation", "run", {}).catch(() => {});
	expect(heard).toEqual(["asked 1", "asked 2", "asked 3", "refused 3"]);
	stop();
	await store.action("investigation", "run", {}).catch(() => {});
	expect(heard).toHaveLength(4);
});

test("two runs asked at once are told apart, so a refusal that comes last ends only its own run's ask", async () => {
	let answers = new Map<string, PromiseWithResolvers<Response>>();
	globalThis.fetch = (async (path: string, init?: RequestInit) => {
		if (init?.method !== "POST") return Response.json({ experiments: [summary(2)] });
		let answer = Promise.withResolvers<Response>();
		answers.set(String(path), answer);
		return answer.promise;
	}) as unknown as typeof fetch;
	let store = new ExperimentStore("document");
	let heard: string[] = [];
	store.onRun((event, attempt) => heard.push(`${event} ${attempt}`));
	let first = store.action("first", "run", {}).catch(() => {});
	let second = store.action("second", "run", {});
	expect(heard).toEqual(["asked 1", "asked 2"]);
	// The second run is taken and waits for a machine; the first is refused after it.
	answers.get("/api/documents/document/experiments/second/run")!.resolve(Response.json(summary(2)));
	await second;
	answers.get("/api/documents/document/experiments/first/run")!.resolve(
		Response.json({ error: "no-workspace" }, { status: 409 }),
	);
	await first;
	expect(heard).toEqual(["asked 1", "asked 2", "refused 1"]);
});
