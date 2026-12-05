import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_VERSION } from "@chopin/agent-link";
import { plannerCredential } from "../../../connector/src/machine";
import { plannerTokenFile } from "../../../connector/src/planner-token";
import { rawLink } from "../testing/agent-link";
import { poolServer } from "../testing/pool-runners";

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (let cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

async function until(condition: () => boolean, withinMs = 3_000) {
	for (let deadline = Date.now() + withinMs; Date.now() < deadline; await Bun.sleep(10)) {
		if (condition()) return;
	}
	throw new Error("timed out");
}

/** A pool server whose routes a connector reaches over HTTP, as it reaches Chopin. */
async function pool() {
	let env = await poolServer();
	cleanups.push(() => env.cleanup());
	let http = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			let token = request.headers.get("authorization")?.replace(/^Bearer /, "");
			let text = await request.text();
			return env.req(request.method, new URL(request.url).pathname, {
				...(token ? { token } : {}),
				...(text ? { body: JSON.parse(text) } : {}),
			});
		},
	});
	cleanups.push(() => http.stop(true));
	let folder = await mkdtemp(join(tmpdir(), "planner-renewal-"));
	cleanups.push(() => rm(folder, { recursive: true, force: true }));
	return { env, url: `http://127.0.0.1:${http.port}`, folder };
}

describe("a pool machine renewing its Planner's credential", () => {
	it("keeps the Planner and its running turn when it names the document by the address Chopin told it, as chopin 0.0.68 and before do", async () => {
		let { env, url, folder } = await pool();
		let document = env.channel.id;
		let vm = await env.connectPool("pool-1");
		await env.runtime.plannerAsked(document, "chat-retry", "U_member");
		let [planner] = (await vm.poll([])).planners as Array<{ id: string; url: string }>;
		expect(planner!.id).toBe(document);
		// The connector launches the backend with a credential asked for by the document's id.
		let credential = await plannerCredential(url, vm.token, planner!.id);
		let link = await rawLink(env.server.url, credential.token);
		cleanups.push(() => link.socket.close());
		link.send({ type: "attach", version: AGENT_VERSION, document });
		await link.next("attached");
		await vm.poll([document]);
		let started = link.next("start").then(start => {
			link.send({ type: "started", session: start.session });
		});
		let session = await env.server.links.at(-1)!.startSession("planner-session", {
			channelId: document,
			isolated: false,
		});
		cleanups.push(() => session.doDestroy?.());
		await started;
		let control = Promise.resolve(
			session.doPromptTurn({ prompt: "outline the plan", skills: [], tools: [], emit: () => {} }),
		);
		let { turn: id } = await link.next("turn");
		// How the turn ends: as its client says, or as the server ends it.
		let turn = (await control).done.then(() => "finished", (error: Error) => error.message);
		// Its credential is renewed at once, named by the address the poll gave, and the connector
		// stops the backend if the renewal says to, as it does with a launch's signal.
		let tokens = await plannerTokenFile({
			url,
			machine: vm.token,
			document: planner!.url,
			file: join(folder, "planner"),
			first: credential,
			renewBeforeMs: 60 * 60_000,
			floorMs: 0,
		});
		cleanups.push(() => tokens?.stop());
		tokens!.ended.addEventListener("abort", () => link.socket.close());
		await until(() => tokens!.secrets().length >= 2 || tokens!.ended.aborted);
		await Bun.sleep(50);
		if (link.socket.readyState === WebSocket.OPEN) {
			link.send({ type: "turn-end", session: "planner-session", turn: id, status: "finished" });
		}
		expect(await turn).toBe("finished");
		expect(tokens!.ended.aborted).toBe(false);
		expect(env.server.attachments.holding(document)?.machineId).toBe(vm.id);
	});

	it("finds a document by its address only for a Planner Chopin runs on that machine", async () => {
		let { env } = await pool();
		let document = env.channel.id;
		let vm = await env.connectPool("pool-1");
		await env.runtime.plannerAsked(document, "chat-retry", "U_member");
		let [planner] = (await vm.poll([])).planners as Array<{ id: string; url: string }>;
		let other = await env.connectPool("pool-2");
		await other.pollWork();
		let ask = async (machine: { token: string }, named: string) => {
			let answer = await env.req("POST", "/api/connector/planner", {
				token: machine.token,
				body: { document: named },
			});
			return { status: answer.status, body: await answer.json() };
		};
		let nowhere = new URL("/documents/octo-org/score/no-such-document", planner!.url).href;
		// Another machine is answered of its address as of one that names no document.
		expect(await ask(other, planner!.url)).toEqual(await ask(other, nowhere));
		expect((await ask(other, planner!.url)).status).toBe(404);
		expect((await ask(vm, planner!.url)).status).toBe(200);
		// Once Chopin takes the Planner from the machine (it drains), neither renews it there.
		vm.setDraining(true);
		expect(await vm.poll([document])).toMatchObject({ planners: [] });
		expect((await ask(vm, document)).status).toBe(409);
		expect((await ask(vm, planner!.url)).status).toBe(404);
	});
});
