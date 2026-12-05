import { expect, test } from "bun:test";
import { AGENT_FEATURES } from "@chopin/agent-link";
import { poolServer } from "../testing/pool-runners";

const RELEASE_MS = 5 * 60_000;

test(
	"a turn that never reaches its machine doesn't prevent idle release or report lost files",
	async () => {
		let env = await poolServer({ poolRunnerReleaseMs: RELEASE_MS });
		try {
			let doc = env.channel.id;
			let machine = await env.connectPool("pool-1");
			await env.runtime.plannerUsed(doc, true, "U_member");
			expect((await machine.poll([])).planners).toHaveLength(1);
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
			let record = env.storage.machines.plannerRecord.bind(env.storage.machines);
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
			link.socket.close();
			await link.closed;
			release.resolve();
			expect(await outcome).toMatch(/closed|connection/);
			expect(link.messages.some(message => message.type === "turn")).toBe(false);
			let next = await machine.backend(AGENT_FEATURES.portableIdle);
			await next.next("attached");
			for (let elapsed = 0; elapsed <= RELEASE_MS; elapsed += 15_000) {
				env.advance(15_000);
				await env.runtime.plannerUsed(doc);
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
