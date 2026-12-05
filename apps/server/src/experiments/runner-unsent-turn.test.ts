import { expect, test } from "bun:test";
import { AGENT_FEATURES } from "@chopin/agent-link";
import { poolServer } from "../testing/pool-runners";

const RELEASE_MS = 5 * 60_000;

for (let scenario of ["link", "restart", "machine"] as const) {
	test(
		scenario === "restart"
			? "a restart after the first unsent turn still knows nothing was left unsaved"
			: scenario === "machine"
			? "losing the runner before sending a turn doesn't report files lost"
			: "a turn that never reaches its machine doesn't prevent idle release or report lost files",
		async () => {
			let env = await poolServer({ poolRunnerReleaseMs: RELEASE_MS });
			try {
				let doc = env.channel.id;
				let machine = await env.connectPool("pool-1");
				let record = env.storage.machines.plannerRecord.bind(env.storage.machines);
				if (scenario === "restart") env.storage.machines.plannerRecord = async () => false;
				await env.runtime.plannerAsked(doc, "chat-send", "U_member");
				expect((await machine.poll([])).planners).toHaveLength(1);
				env.storage.machines.plannerRecord = record;
				let link = await machine.backend(AGENT_FEATURES.portableIdle);
				await link.next("attached");
				await machine.poll([doc]);
				let started = link.next("start").then(start =>
					link.send({ type: "started", session: start.session })
				);
				let session = await env.server.links.at(-1)!.startSession("s1", {
					channelId: doc,
					isolated: false,
				});
				await started;
				let reached = Promise.withResolvers<void>();
				let release = Promise.withResolvers<void>();
				env.storage.machines.plannerRecord = async (...args) => {
					env.storage.machines.plannerRecord = record;
					reached.resolve();
					await release.promise;
					return record(...args);
				};
				let outcome = Promise.resolve(session.doPromptTurn({
					prompt: "Edit the notes",
					skills: [],
					tools: [],
					emit: () => {},
				})).then(handle => handle.done).catch((error: Error) => error.message);
				await reached.promise;
				if (scenario === "machine") {
					await machine.disconnect();
					await env.req("GET", "/api/pool/demand", { login: "member" });
				} else link.socket.close();
				await link.closed;
				release.resolve();
				expect(await outcome).toMatch(/closed|connection/);
				expect(link.messages.some(message => message.type === "turn")).toBe(false);
				if (scenario === "machine") {
					expect(env.runtime.runnerState(machine.id).closeWhy).toBe("gone");
					expect(env.notices).toEqual([]);
					return;
				}
				if (scenario === "restart") {
					await env.restart("crash");
					await env.runtime.runnersRead();
					expect(env.runtime.runnerState(machine.id)).toMatchObject({ saved: true });
					await machine.reconnect();
					env.advance(RELEASE_MS + 1_000);
					await env.req("GET", "/api/pool/demand", { login: "member" });
					expect(env.notices).toEqual([]);
					return;
				}
				let next = await machine.backend(AGENT_FEATURES.portableIdle);
				await next.next("attached");
				for (let elapsed = 0; elapsed <= RELEASE_MS; elapsed += 15_000) {
					env.advance(15_000);
					await env.runtime.plannerSeen(doc);
					await env.req("GET", "/api/pool/demand", { login: "member" });
					await machine.poll([doc]).catch(() => {});
				}
				expect(env.runtime.runnerState(machine.id).closeWhy).toBe("idle");
				expect(env.notices).toEqual([]);
			} finally {
				await env.cleanup();
			}
		},
		30_000,
	);
}
