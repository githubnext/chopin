import { afterEach, expect, test } from "bun:test";
import { startAiRelay } from "./ai-relay";
import type { AiRelay } from "./ai-relay";
import { HOST_NAME } from "./sandbox-policy";
import { startProxy } from "./sandbox-proxy";

const LAUNCH = "chopin_launch_relayed";

let stops: Array<() => unknown> = [];
afterEach(async () => {
	for (let stop of stops.splice(0)) await stop();
});

type Seen = { path: string; headers: Record<string, string>; body: string };

/** Chopin's credential proxy as a relay meets it: it records each request it is sent. */
function chopin(
	answer: (path: string) => Response | Promise<Response> = () => Response.json({ ok: true }),
) {
	let seen: Seen[] = [];
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			let url = new URL(request.url);
			let path = `${url.pathname}${url.search}`;
			seen.push({ path, headers: Object.fromEntries(request.headers), body: await request.text() });
			return answer(path);
		},
	});
	stops.push(() => server.stop(true));
	return { origin: `http://127.0.0.1:${server.port}`, seen };
}

function relay(): AiRelay {
	let started = startAiRelay();
	stops.push(() => started.close());
	return started;
}

function grants(origin: string) {
	return [
		{
			provider: "openai" as const,
			baseUrl: `${origin}/api/v1/ai/openai/v1`,
			placeholder: "chopin_ai_openai",
			keyVariable: "OPENAI_API_KEY",
		},
		{
			provider: "anthropic" as const,
			baseUrl: `${origin}/api/v1/ai/anthropic`,
			placeholder: "chopin_ai_anthropic",
			keyVariable: "ANTHROPIC_API_KEY",
		},
	];
}

test("relays a provider's request to its base URL on Chopin, adding the launch's credential the agent never had", async () => {
	let upstream = chopin(() => new Response("data: hi\n\n", { headers: { "x-request-id": "r1" } }));
	let relayed = relay().open(LAUNCH, grants(upstream.origin));
	let answer = await fetch(`${relayed.baseUrls.openai}/chat/completions?stream=1`, {
		method: "POST",
		headers: {
			authorization: "Bearer chopin_ai_openai",
			"content-type": "application/json",
			// An agent that tries to name a launch is not believed.
			"x-chopin-launch": "chopin_launch_forged",
		},
		body: JSON.stringify({ model: "m" }),
	});
	expect(answer.status).toBe(200);
	expect(answer.headers.get("x-request-id")).toBe("r1");
	expect(await answer.text()).toBe("data: hi\n\n");
	expect(upstream.seen).toHaveLength(1);
	let [sent] = upstream.seen;
	expect(sent!.path).toBe("/api/v1/ai/openai/v1/chat/completions?stream=1");
	expect(sent!.headers.authorization).toBe("Bearer chopin_ai_openai");
	expect(sent!.headers["x-chopin-launch"]).toBe(LAUNCH);
	expect(sent!.body).toBe(JSON.stringify({ model: "m" }));
	expect(relayed.baseUrls.anthropic).toStartWith("http://127.0.0.1:");
	expect(relayed.baseUrls.anthropic).not.toContain(LAUNCH);
});

test("a microVM's agent is handed the relay at the host's name in its guest, and reaches it there through the proxy", async () => {
	let upstream = chopin();
	let started = startAiRelay({ reachedAs: HOST_NAME });
	stops.push(() => started.close());
	let proxy = await startProxy({ hosts: [started.host] });
	stops.push(() => proxy.close());
	let relayed = started.open(LAUNCH, grants(upstream.origin));
	expect(started.host).toStartWith("127.0.0.1:");
	expect(relayed.baseUrls.openai).toStartWith(
		`http://host.chopin.internal:${started.host.split(":")[1]}/`,
	);
	expect(relayed.catalogUrl).toStartWith("http://host.chopin.internal:");
	let answer = await fetch(`${relayed.baseUrls.openai}/models`, {
		headers: { authorization: "Bearer chopin_ai_openai" },
		proxy: proxy.url,
	});
	expect(answer.status).toBe(200);
	expect(upstream.seen.map(seen => seen.path)).toEqual(["/api/v1/ai/openai/v1/models"]);
	// The guest's own loopback is never the host's, by the old name or any other.
	let own = await fetch(relayed.baseUrls.openai!.replace("host.chopin.internal", "127.0.0.1"), {
		headers: { authorization: "Bearer chopin_ai_openai" },
		proxy: proxy.url,
	});
	expect(own.status).toBe(403);
	expect(upstream.seen).toHaveLength(1);
});

test("asks for the models.dev catalog with one of the launch's stand-ins", async () => {
	let upstream = chopin();
	let relayed = relay().open(LAUNCH, grants(upstream.origin));
	expect((await fetch(`${relayed.catalogUrl}/api.json`)).status).toBe(200);
	expect(upstream.seen[0]).toMatchObject({
		path: "/api/v1/ai/models.dev/api.json",
		headers: { authorization: "Bearer chopin_ai_openai", "x-chopin-launch": LAUNCH },
	});
});

test("reaches no provider it was not given, no launch it does not hold, and nothing once closed", async () => {
	let upstream = chopin();
	let started = relay();
	let relayed = started.open(LAUNCH, grants(upstream.origin).slice(0, 1));
	let base = relayed.baseUrls.openai!;
	let other = base.replace(/\/openai$/, "/github-copilot");
	expect((await fetch(`${other}/models`)).status).toBe(404);
	let unknown = base.replace(/\/[^/]+\/openai$/, "/not-a-launch/openai");
	expect((await fetch(`${unknown}/models`)).status).toBe(404);
	expect((await fetch(`${base}x/models`)).status).toBe(404);
	relayed.close();
	expect((await fetch(`${base}/models`)).status).toBe(404);
	expect(upstream.seen).toEqual([]);
});

/** A refusal as Chopin's proxy answers one. */
function refused(code: string) {
	return Response.json({ error: { message: code, type: "chopin_proxy", code } }, { status: 401 });
}

test("says once that the launch ended when Chopin's proxy refuses it and Chopin says so for its credential, and then refuses it itself", async () => {
	for (let code of ["launch-ended", "unknown-placeholder"]) {
		let upstream = chopin(path =>
			path === "/api/v1/ai/launch" ? Response.json({ state: "ended" }) : refused(code)
		);
		let ended = 0;
		let relayed = relay().open(LAUNCH, grants(upstream.origin), () => ended++);
		for (let attempt = 0; attempt < 2; attempt++) {
			let answer = await fetch(`${relayed.baseUrls.anthropic}/v1/messages`, {
				method: "POST",
				body: "{}",
			});
			expect(answer.status, code).toBe(401);
			expect(await answer.json(), code).toMatchObject({
				error: { code: attempt ? "launch-ended" : code },
			});
		}
		expect(ended, code).toBe(1);
		let asked = upstream.seen.filter(seen => seen.path === "/api/v1/ai/launch");
		expect(asked, code).toEqual([
			expect.objectContaining({ headers: expect.objectContaining({ "x-chopin-launch": LAUNCH }) }),
		]);
		// Once it knows, it sends Chopin nothing more for the launch.
		expect(upstream.seen.filter(seen => seen.path !== "/api/v1/ai/launch"), code).toHaveLength(1);
	}
});

test("a launch closed while Chopin is asked whether it ended tells its run nothing", async () => {
	let asked = Promise.withResolvers<void>();
	let answer = Promise.withResolvers<void>();
	let upstream = chopin(async path => {
		if (path !== "/api/v1/ai/launch") return refused("launch-ended");
		asked.resolve();
		await answer.promise;
		return Response.json({ state: "ended" });
	});
	let ended = 0;
	let relayed = relay().open(LAUNCH, grants(upstream.origin), () => ended++);
	let request = fetch(`${relayed.baseUrls.openai}/chat/completions`, {
		method: "POST",
		body: "{}",
	});
	await asked.promise;
	// The run has ended and given up its launch before Chopin answers.
	relayed.close();
	answer.resolve();
	await (await request).body?.cancel();
	expect(ended).toBe(0);
});

test("ends nothing for a provider's own refusal, or a stand-in its agent got wrong on a live launch", async () => {
	let upstream = chopin(path =>
		path === "/api/v1/ai/launch"
			? Response.json({ state: "live" })
			: path.startsWith("/api/v1/ai/openai")
			? Response.json({ error: { code: "invalid_api_key", message: "no" } }, { status: 401 })
			: refused("unknown-placeholder")
	);
	let ended = 0;
	let relayed = relay().open(LAUNCH, grants(upstream.origin), () => ended++);
	let provider = await fetch(`${relayed.baseUrls.openai}/chat/completions`, {
		method: "POST",
		body: "{}",
	});
	expect(provider.status).toBe(401);
	expect(upstream.seen.some(seen => seen.path === "/api/v1/ai/launch")).toBe(false);
	let wrong = await fetch(`${relayed.baseUrls.anthropic}/v1/messages`, {
		method: "POST",
		body: "{}",
	});
	expect(wrong.status).toBe(401);
	expect(upstream.seen.filter(seen => seen.path === "/api/v1/ai/launch")).toHaveLength(1);
	expect(ended).toBe(0);
});

test("takes an earlier Chopin's launch-ended at its word, and nothing else it can't confirm", async () => {
	for (let [code, expected] of [["launch-ended", 1], ["unknown-placeholder", 0]] as const) {
		let upstream = chopin(path =>
			path === "/api/v1/ai/launch" ? new Response("not found", { status: 404 }) : refused(code)
		);
		let ended = 0;
		let relayed = relay().open(LAUNCH, grants(upstream.origin), () => ended++);
		await fetch(`${relayed.baseUrls.anthropic}/v1/messages`, { method: "POST", body: "{}" });
		expect(ended, code).toBe(expected);
	}
});

test("after each renewal it sends the launch that replaced it, swapping the stand-ins the agent started with for the new ones", async () => {
	let upstream = chopin();
	let relayed = relay().open(LAUNCH, grants(upstream.origin));
	let renewed = (n: number) =>
		grants(upstream.origin).map(grant => ({ ...grant, placeholder: `${grant.placeholder}_${n}` }));
	for (let n of [1, 2]) {
		relayed.replace(`${LAUNCH}_${n}`, renewed(n));
		// The agent keeps sending the stand-ins it was started with, in a header and in the query.
		await fetch(`${relayed.baseUrls.openai}/chat/completions?key=chopin_ai_openai`, {
			method: "POST",
			headers: { authorization: "Bearer chopin_ai_openai" },
			body: "{}",
		});
		await fetch(`${relayed.baseUrls.anthropic}/v1/messages`, {
			method: "POST",
			headers: { "x-api-key": "chopin_ai_anthropic" },
			body: "{}",
		});
	}
	expect(upstream.seen.map(seen => [
		seen.path,
		seen.headers["x-chopin-launch"],
		seen.headers.authorization ?? seen.headers["x-api-key"],
	])).toEqual([
		[
			"/api/v1/ai/openai/v1/chat/completions?key=chopin_ai_openai_1",
			`${LAUNCH}_1`,
			"Bearer chopin_ai_openai_1",
		],
		["/api/v1/ai/anthropic/v1/messages", `${LAUNCH}_1`, "chopin_ai_anthropic_1"],
		[
			"/api/v1/ai/openai/v1/chat/completions?key=chopin_ai_openai_2",
			`${LAUNCH}_2`,
			"Bearer chopin_ai_openai_2",
		],
		["/api/v1/ai/anthropic/v1/messages", `${LAUNCH}_2`, "chopin_ai_anthropic_2"],
	]);
});

test("a launch past its deadline while the run renews it tells the agent to try again, and never ends the run", async () => {
	let upstream = chopin(path =>
		path === "/api/v1/ai/launch" ? Response.json({ state: "ended" }) : refused("launch-ended")
	);
	let ended = 0;
	let relayed = relay().open(LAUNCH, grants(upstream.origin), () => ended++, Date.now() - 1);
	let answer = await fetch(`${relayed.baseUrls.anthropic}/v1/messages`, {
		method: "POST",
		body: "{}",
	});
	expect(answer.status).toBe(503);
	expect(answer.headers.get("retry-after")).toBe("30");
	expect(await answer.json()).toMatchObject({
		error: { type: "chopin_proxy", code: "launch-renewing" },
	});
	// Nothing is sent with a launch past its deadline.
	expect(upstream.seen).toHaveLength(0);
	// A launch that reaches its deadline while a request is on its way is still being renewed.
	let soon = relay().open(LAUNCH, grants(upstream.origin), () => ended++, Date.now() + 150);
	let slow = chopin(async path => {
		await Bun.sleep(300);
		return path === "/api/v1/ai/launch"
			? Response.json({ state: "ended" })
			: refused("launch-ended");
	});
	soon.replace(LAUNCH, grants(slow.origin), Date.now() + 150);
	let late = await fetch(`${soon.baseUrls.openai}/chat/completions`, {
		method: "POST",
		body: "{}",
	});
	expect(late.status).toBe(503);
	expect(ended).toBe(0);
	// Once renewed, the agent's requests go through again.
	relayed.replace(`${LAUNCH}_next`, grants(chopin().origin), Date.now() + 60_000);
	let back = await fetch(`${relayed.baseUrls.openai}/chat/completions`, {
		method: "POST",
		body: "{}",
	});
	expect(back.status).toBe(200);
});

test("an end Chopin's clock reaches just before the connector's is the deadline, and only an end well before it ends the run", async () => {
	let upstream = chopin(path =>
		path === "/api/v1/ai/launch" ? Response.json({ state: "ended" }) : refused("launch-ended")
	);
	let ended = 0;
	// Chopin's clock runs a minute ahead: its deadline came while the connector's is still a minute off.
	let near = relay().open(LAUNCH, grants(upstream.origin), () => ended++, Date.now() + 60_000);
	let answer = await fetch(`${near.baseUrls.openai}/chat/completions`, {
		method: "POST",
		body: "{}",
	});
	expect(answer.status).toBe(503);
	expect(ended).toBe(0);
	// An end an hour before the deadline is a real end.
	let far = relay().open(LAUNCH, grants(upstream.origin), () => ended++, Date.now() + 3_600_000);
	let over = await fetch(`${far.baseUrls.openai}/chat/completions`, { method: "POST", body: "{}" });
	expect(over.status).toBe(401);
	expect(ended).toBe(1);
});

test("an end heard for a launch a renewal has since replaced tells the agent to try again, and never ends the run", async () => {
	// Chopin's answer about the launch the request used comes late, or the refusal itself does.
	for (let late of ["status", "refusal"] as const) {
		let release!: () => void;
		let gate = new Promise<void>(resolve => release = resolve);
		let upstream = chopin(async path => {
			if (path === "/api/v1/ai/launch") {
				if (late === "status") await gate;
				return Response.json({ state: "ended" });
			}
			if (late === "refusal") await gate;
			return refused("launch-ended");
		});
		let ended = 0;
		let relayed = relay().open(
			LAUNCH,
			grants(upstream.origin),
			() => ended++,
			Date.now() + 3_600_000,
		);
		let answer = fetch(`${relayed.baseUrls.openai}/chat/completions`, {
			method: "POST",
			body: "{}",
		});
		let waited = late === "status" ? "/api/v1/ai/launch" : "/api/v1/ai/openai/v1/chat/completions";
		while (!upstream.seen.some(seen => seen.path === waited)) await Bun.sleep(5);
		relayed.replace(`${LAUNCH}_next`, grants(upstream.origin), Date.now() + 3_600_000);
		release();
		let told = await answer;
		expect(told.status, late).toBe(503);
		expect(await told.json(), late).toMatchObject({ error: { code: "launch-renewing" } });
		expect(ended, late).toBe(0);
		// Only the launch the request used was asked about.
		expect(
			upstream.seen.filter(seen => seen.path === "/api/v1/ai/launch").map(seen =>
				seen.headers["x-chopin-launch"]
			),
			late,
		).toEqual(late === "status" ? [LAUNCH] : []);
	}
});
