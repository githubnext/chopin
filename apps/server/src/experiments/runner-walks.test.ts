import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_FEATURES } from "@chopin/agent-link";
import { poolServer } from "../testing/pool-runners";
import { POOL_RUNNER_MAX_LIFE_MS, POOL_RUNNER_RELEASE_MS } from "./routes";

/**
 * PoolRunner.tla random walks (config Integ: one document and its Planner, Linux L1 and L2, Windows W1, an OS
 * switch, a VM lost, a server restart, max life and release) driven through the REAL server: pool connectors that
 * pair and poll, the Planner's link, the documents' needs route, a fake clock, a restart of the server mid-walk.
 * After every model step the server's runner state for each VM must be the model's, and storage must agree.
 *
 * The walks (`runner-walks.jsonl`, one a line) are a few of the model's, chosen so that together
 * they take every action, and most pairs of actions in a row, that its walks take: with VMs that
 * connect as they are made (Integ), switching the document's OS (IntegOs), and pairing, connecting
 * and claiming in stages (IntegStages, IntegStagesL, one of them with the connector's first poll
 * after a restart coming before anything else, `race`). Each step keeps only what of the model's
 * state changed, and only the parts checked here.
 */
type Step = {
	step: number;
	action: string;
	params: Record<string, string>;
	state: Record<string, any>;
};
type Walk = {
	walk: string;
	race?: true;
	steps: Array<{ action: string; params?: Record<string, string>; changed: Record<string, any> }>;
};
const walks: Walk[] = readFileSync(join(import.meta.dir, "runner-walks.jsonl"), "utf8").trim()
	.split("\n").map(line => JSON.parse(line));
/** A walk's steps, each with the model's state after it, from what each step changed. */
function stepsOf(walk: Walk): Step[] {
	let state: Record<string, any> = {};
	return walk.steps.map(({ action, params, changed }, step) => {
		state = { ...state };
		for (let [key, value] of Object.entries(changed)) {
			let before = state[key];
			state[key] = value && typeof value === "object" && !Array.isArray(value) && before
				? { ...before, ...value }
				: value;
		}
		return { step, action, params: params ?? {}, state };
	});
}
/** A small seeded generator, so a walk's fault points are the same on every run. */
function seeded(text: string) {
	let h = 2166136261;
	for (const c of text) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
	return () => {
		h = Math.imul(h ^ (h >>> 15), 2246822507) ^ Math.imul(h ^ (h >>> 13), 3266489909);
		return ((h ^= h >>> 16) >>> 0) / 4294967296;
	};
}
const FAULTS = process.env.WALK_FAULTS !== "0";
const OS_OF: Record<string, string> = { L1: "L", L2: "L", W1: "W" };
/**
 * The document's phase as the model derives it (PoolRunner.tla `Phase`, the "fixed" variant), for one document d1
 * whose Planner is p1: ready once a launch began on its open runner; connecting with an open runner and none begun;
 * waiting or starting with work and no open runner, by whether a VM of its OS is coming (paired, or a fresh spare).
 */
function modelPhase(a: Record<string, any>): string {
	const rids = Object.keys(a.vm);
	const open = rids.filter(r => a.lease[r] === "d1" && a.state[r] === "open" && a.vm[r] === "up");
	const begun = open.some(r => a.begun[r]);
	const queued = a.st.p1 === "queued";
	const o = a.os.d1;
	const fresh = (r: string) =>
		a.vm[r] === "up" && a.state[r] === "spare" && !a.draining[r]
		&& a.size[r] === a.preset[OS_OF[r]];
	const coming = rids.filter(r => OS_OF[r] === o && (a.vm[r] === "booting" || fresh(r))).length;
	if (begun) return "ready";
	if (open.length) return "connecting";
	if (!queued) return "absent";
	return coming >= 1 ? "starting" : "waiting";
}
const CAPS: Record<string, string> = {
	L1: "os:linux,arch:x64,size:8",
	L2: "os:linux,arch:x64,size:8",
	W1: "os:windows,arch:x64,size:8",
};

describe("PoolRunner walks through the real server", () => {
	for (const walk of walks) {
		const file = walk.walk;
		it(`walk ${file}${walk.race ? ", the connector's first poll first after the restart" : ""}`, async () => {
			const steps = stepsOf(walk);
			// Stages: VMs pair, then connect; a Planner is claimed (its VM told to run it), then attaches.
			const stages = steps.some(x => x.action === "Connect" || x.action === "Started");
			// Fault points: before a settle, storage may refuse a spend and the end of a launch copy may fail;
			// the settle is then tried again with storage back (the model's outbox: a failed write is no step).
			const faults = { spend: false, withdrawn: false };
			const rnd = seeded(file);
			const env = await poolServer({
				failSpend: () => faults.spend,
				failWithdrawn: () => faults.withdrawn,
			});
			const doc = env.channel.id;
			const vms: Record<string, any> = {};
			const diverged: string[] = [];
			try {
				let stepNo = 0;
				let action = "";
				/** What must hold at any moment, faults or none: storage agrees with memory, and nothing runs on a spent VM. */
				const always = async (when: string, loading = false) => {
					// The runners are read only once the server has read storage's (an accessor refuses before).
					if (loading) return;
					await env.runtime.runnersRead?.();
					for (const [rid, vm] of Object.entries(vms)) {
						const s = env.runtime.runnerState(vm.id);
						if (
							s.vm === "spent" && (await env.runtime.leasedRunner(vm.id))?.document !== undefined
						) {
							diverged.push(
								`step ${stepNo} (${action}${when}): ${rid} is spent in memory while storage still holds its lease (StoreAgrees)`,
							);
						}
						const held = env.server.attachments.holding(doc);
						if (s.vm === "spent" && held?.attached && held.machineId === vm.id) {
							diverged.push(
								`step ${stepNo} (${action}${when}): the Planner is attached on ${rid}, which is spent (T)`,
							);
						}
					}
				};
				// A settle without a poll (a poll would let that VM take queued work the model gives elsewhere).
				const settle = async (_r?: string) => {
					if (FAULTS && rnd() < 0.5) {
						const pick = rnd();
						faults.spend = pick < 0.67;
						faults.withdrawn = pick >= 0.33;
						await env.req("GET", "/api/pool/demand", { login: "member" }).catch(() => {});
						await always(
							`, with ${
								[faults.spend && "the spend", faults.withdrawn && "the copy end"].filter(Boolean)
									.join(" and ")
							} failing`,
						);
						faults.spend = faults.withdrawn = false;
					}
					await env.req("GET", "/api/pool/demand", { login: "member" });
				};
				let prev = steps[0].state;
				for (const step of steps.slice(1)) {
					stepNo = step.step;
					action = step.action;
					// A moment passes between steps (a VM that connected was seen after it was made).
					env.advance(1_000);
					const a = step.state;
					const r = step.params.r;
					switch (step.action) {
						case "ScaleOut":
							if (!stages) {
								vms[r!] = await env.connectPool(r!, CAPS[r!]);
								break;
							}
							vms[r!] = await env.pairPool(r!, CAPS[r!]);
							// The server's sweep (every 15 s) reads that a pool machine is paired. The document is in
							// use meanwhile if its Planner is (an idle one isn't asked for by this).
							if (a.st.p1 !== "idle") await env.runtime.plannerUsed(doc);
							await env.runtime.sweep();
							break;
						case "Connect":
							await vms[r!].connect();
							break;
						case "Started": {
							// A Planner claimed on a runner that closed before it attached is withdrawn there by the server
							// (the model starts it, then stops it at StopClosing).
							const server = env.runtime.runnerState(vms[a.at.p1].id).vm;
							if (a.state[a.at.p1] === "closing" && (server === "closing" || server === "spent")) {
								await vms[a.at.p1].backend(AGENT_FEATURES.portableIdle).catch(() => {});
								break;
							}
							const link = await vms[a.at.p1].backend(AGENT_FEATURES.portableIdle);
							await link.next("attached");
							break;
						}
						case "Lost":
						case "EndCopyStep":
						case "SpendGone":
							await settle();
							break;
						case "Ask":
							// A turn asked of a Planner attached to a closing runner is held for the next one (the link's
							// turnHeld hook).
							if (prev.st.p1 === "running") await env.runtime.runnerTurnHeld(doc);
							await env.runtime.plannerUsed(doc, true, "U_member");
							// The server's next tick (the scaler reads demand every few seconds) puts it in line.
							if (stages) await settle();
							break;
						case "Lease":
						case "AdmitOpen": {
							// The model's Planner waits in the line with a turn asked: its client asks again (a held turn
							// is retried) before the VM the model leases polls.
							await env.runtime.plannerUsed(doc, true, "U_member");
							const poll = await vms[r!].poll([]);
							expect(poll.planners?.map((p: { id: string }) => p.id)).toEqual([doc]);
							// With Stages the VM is only told to run it here; it attaches at Started.
							if (!stages) {
								const link = await vms[r!].backend(AGENT_FEATURES.portableIdle);
								await link.next("attached");
							}
							break;
						}
						case "Age":
							env.advance(POOL_RUNNER_MAX_LIFE_MS + 1_000);
							await settle(r);
							break;
						case "Release":
							// The idle wait counts from when the server saw the runner quiet.
							await settle(r);
							env.advance(POOL_RUNNER_RELEASE_MS + 1_000);
							await settle(r);
							break;
						case "Loaded": {
							await settle();
							// The Planner that ran on a runner before the restart re-attaches over its link.
							const host = a.at.p1;
							if (
								host && host !== "none" && a.st.p1 === "running" && vms[host] && a.vm[host] === "up"
							) {
								// Unless the server has already stopped it: an idle, saved Planner on a closing runner
								// is stopped at once (the model's StopClosing, which comes next there).
								const server = env.runtime.runnerState(vms[host].id).vm;
								if (a.state[host] === "closing" && (server === "closing" || server === "spent")) {
									await vms[host].backend(AGENT_FEATURES.portableIdle).catch(() => {});
								} else {
									const link = await vms[host].backend(AGENT_FEATURES.portableIdle);
									await link.next("attached");
								}
								await settle();
							}
							break;
						}
						case "StopClosing":
						case "SpendClosing":
							await settle();
							break;
						case "SwitchOs":
							await env.req("PUT", `/api/documents/${doc}/needs`, {
								login: "member",
								body: { os: step.params.o === "W" ? "windows" : "linux" },
							});
							await settle();
							break;
						case "Crash":
							// One that never connected is removed by the scaler that made it, as a failed boot is.
							if (vms[r!].connected === false) {
								await env.req("POST", `/api/pool/machines/${vms[r!].id}/drain`, {
									login: "member",
									body: {},
								});
								await env.req("POST", `/api/pool/machines/${vms[r!].id}/retire`, {
									login: "member",
									body: {},
								});
							} else await vms[r!].disconnect();
							break;
						case "Forget":
							delete vms[r!];
							break;
						case "Delete": {
							await env.req("POST", `/api/pool/machines/${vms[r!].id}/drain`, {
								login: "member",
								body: {},
							});
							await env.req("POST", `/api/pool/machines/${vms[r!].id}/retire`, {
								login: "member",
								body: {},
							});
							delete vms[r!];
							break;
						}
						case "Restart":
							await env.restart();
							// Only the VMs still there connect again (a crashed one, not yet forgotten, doesn't).
							for (const [rid, vm] of Object.entries(vms)) {
								if (vm.connected !== false && a.vm[rid] === "up") {
									await vm.reconnect().catch(() => {});
								}
							}
							// A turn the user had asked for is asked again by its client once the server is back; in a
							// `race` walk the connector's first poll comes first.
							const reask = async () => {
								if (a.pask.d1) await env.runtime.plannerUsed(doc, true, "U_member");
							};
							if (!walk.race) await reask();
							// The connector whose Planner ran on it before says so in its first poll.
							// (One told to run it and starting it, claimed in the model, runs it too.)
							if (
								(a.st.p1 === "running" || a.st.p1 === "claimed") && vms[a.at.p1]
								&& a.vm[a.at.p1] === "up"
							) {
								await vms[a.at.p1].poll([doc]);
							}
							if (walk.race) await reask();
							break;
					}
					// The person has the document open: its Planner's status is read, as the page does, which puts a
					// Planner asked for in line once some pool machine could take it.
					if (stages && a.st.p1 === "queued" && a.srv !== "loading") {
						await env.runtime.plannerStarting(doc);
					}
					await always("", a.srv === "loading");
					// The server's runner per VM against the model's (not while it is still reading them back).
					for (const [rid, vm] of Object.entries(vms)) {
						if (a.srv === "loading") break;
						await env.runtime.runnersRead?.();
						if (a.vm[rid] !== "up") continue;
						const s = env.runtime.runnerState(vm.id);
						const model = a.state[rid];
						const ok = s.vm === model || (s.vm === "spent" && model === "closing");
						if (!ok) {
							diverged.push(
								`step ${step.step} (${step.action}): ${rid} is ${s.vm} on the server, ${model} in the model`,
							);
						}
						const leased = await env.runtime.leasedRunner(vm.id);
						if (
							(model === "open" || model === "closing") && s.vm !== "spent"
							&& leased?.document !== doc
						) {
							diverged.push(
								`step ${step.step} (${step.action}): storage has ${rid} leased to ${leased?.document}, the model to ${
									a.lease[rid]
								}`,
							);
						}
					}
					// Demand (what the scaler reads) says the same of each VM: leased, closing or spent.
					if (a.srv !== "loading") {
						const demand = await (await env.req("GET", "/api/pool/demand", { login: "member" }))
							.json();
						for (const [rid, vm] of Object.entries(vms)) {
							if (a.vm[rid] !== "up") continue;
							const m = demand.machines.find((x: { id: string }) => x.id === vm.id);
							const shown = !m
								? "absent"
								: m.spent
								? "spent"
								: m.closing
								? "closing"
								: m.leased
								? "open"
								: "spare";
							const model = a.state[rid];
							if (!(shown === model || (shown === "spent" && model === "closing"))) {
								diverged.push(
									`step ${step.step} (${step.action}): demand shows ${rid} ${shown}, the model ${model}`,
								);
							}
						}
					}
					// The document's phase (what its people see) is the model's.
					// (Not while its Planner is on a closing runner: the server stops or withdraws it there first.)
					// (Nor while it is on a VM that went: the server puts it back in line at once, the model at Lost.)
					const onClosing = a.at.p1 !== "none"
						&& (a.state[a.at.p1] === "closing" || a.vm[a.at.p1] !== "up");
					if (stages && a.srv !== "loading" && !onClosing) {
						const shown = (await env.runtime.runnerStatus(doc))?.phase ?? "absent";
						const model = modelPhase(a);
						if (shown !== model) {
							diverged.push(
								`step ${step.step} (${step.action}): the document is ${shown} on the server, ${model} in the model`,
							);
						}
					}
					const live = a.srv === "loading" ? [] : Object.values(vms).filter(vm => {
						const s = env.runtime.runnerState(vm.id);
						return s.lease && s.vm !== "spent";
					});
					if (live.length > 1) {
						diverged.push(
							`step ${step.step}: ${live.length} live runners for the document (OneRunner)`,
						);
					}
					if (diverged.length) break;
					prev = a;
				}
				expect(diverged).toEqual([]);
			} finally {
				await env.cleanup();
			}
		});
	}
});
