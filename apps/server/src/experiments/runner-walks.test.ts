import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_FEATURES } from "@chopin/agent-link";
import { POOL_CHOICE } from "@chopin/protocol/connector";
import { poolServer } from "../testing/pool-runners";
import {
	POOL_RUNNER_MAX_LIFE_MS,
	POOL_RUNNER_MAXLIFE_SAVE_MS,
	POOL_RUNNER_RECOVERY_MS,
	POOL_RUNNER_RELEASE_MS,
	POOL_RUNNER_START_DEADLINE_MS,
	POOL_RUNNER_SWITCH_SAVE_MS,
	POOL_RUNNER_UNSAVED_MS,
} from "./runner-machine";
/** How long a closing runner's Planner has to save its last turn, by why it closes. */
const saveBound = (why: string | undefined) =>
	why === "os-switch" ? POOL_RUNNER_SWITCH_SAVE_MS : POOL_RUNNER_MAXLIFE_SAVE_MS;

/**
 * PoolRunner.tla random walks (config Integ: one document and its Planner, Linux L1 and L2, Windows W1, an OS
 * switch, a VM lost, a server restart, max life and release) driven through the REAL server: pool connectors that
 * pair and poll, the Planner's link, the documents' needs route, a fake clock, a restart of the server mid-walk.
 * After every model step the server's runner state for each VM must be the model's, and storage must agree.
 *
 * The walks (`runner-walks.jsonl`, one a line) are some of the model's, chosen so that together they
 * take every action, and most pairs of actions in a row, of each of its walk sets: VMs that connect
 * as they are made (Integ), an OS switch (IntegOs), pairing, connecting and claiming in stages
 * (IntegStages, IntegStagesL, one of them also with the connector's first poll after a restart
 * coming first, `race`), every entry point (IntegAll), builds (IntegBuild), Planners that never
 * start and the backoff after two (IntegStuck, IntegCap), and the model's
 * witnesses, each fault point firing (`force`). Each step keeps only what of the model's state
 * changed, and only the parts checked here.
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
	force?: true;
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
const FAULTS = true;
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
	const queued = Object.values(a.st).some(v => v === "queued");
	const o = a.os.d1;
	const fresh = (r: string) =>
		a.vm[r] === "up" && a.state[r] === "spare" && !a.draining[r] && !a.cdrain?.[r]
		&& a.size[r] === a.preset[OS_OF[r]];
	const coming =
		rids.filter(r => OS_OF[r] === o && ((a.vm[r] === "booting" && !a.draining[r]) || fresh(r)))
			.length;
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
		/** Every fault point fires, and every refused input is tried (the model's short witnesses). */
		const FORCE = !!walk.force;
		it(`walk ${file}${walk.race ? ", the connector's first poll first after the restart" : ""}`, async () => {
			const steps = stepsOf(walk);
			// Stages: VMs pair, then connect; a Planner is claimed (its VM told to run it), then attaches.
			const stages = steps.some(x =>
				x.action === "Connect" || x.action === "Started"
				|| Object.values(x.state.vm ?? {}).includes("booting") || (x.state.wl?.length ?? 0) > 0
			);
			// Fault points: before a settle, storage may refuse a spend and the end of a launch copy may fail;
			// the settle is then tried again with storage back (the model's outbox: a failed write is no step).
			const faults = { spend: false, withdrawn: false, drainWrite: false, lostPool: false };
			const seededRnd = seeded(file);
			const rnd = () => FORCE ? 0 : seededRnd();
			const env = await poolServer({
				failSpend: () => faults.spend,
				failWithdrawn: () => faults.withdrawn,
				failDrainWrite: () => faults.drainWrite,
				failLostPool: () => faults.lostPool,
			});
			/** The document's build b1, as the build service holds it: each request a new build id. */
			let buildNo = 0;
			const buildId = () => `b1-${buildNo}`;
			/** The Planner's turns over its link: the server's session there, the turn running or last ended. */
			const planner: { link?: any; serverLink?: any; session?: any; turn?: string; handle?: any } =
				{};
			const attach = async (vm: any) => {
				const link = await vm.backend(AGENT_FEATURES.portableIdle);
				await link.next("attached");
				planner.link = link;
				planner.serverLink = env.server.links.at(-1);
				planner.session = undefined;
				planner.turn = undefined;
				return link;
			};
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
						// The drain mark: memory and storage agree once a step is done (storage first).
						const stored = await env.storage.machines.get(vm.id);
						if (
							stored && !stored.revokedAt && typeof s.draining === "boolean"
							&& s.draining !== !!stored.drainingAt
						) {
							diverged.push(
								`step ${stepNo} (${action}${when}): ${rid}'s drain mark is ${s.draining} in memory, ${!!stored
									.drainingAt} in storage (DrainAgrees)`,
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
				/**
				 * Refused inputs (the model has no step for them): retire or drain asked of a live runner answers 409 and
				 * changes nothing, in memory or storage.
				 */
				const probeRefused = async (when: string) => {
					for (const [rid, vm] of Object.entries(vms)) {
						if (!FAULTS || prev === undefined) continue;
						const a = cur;
						if (
							a.srv === "loading" || a.vm[rid] !== "up"
							|| !["open", "closing"].includes(a.state[rid])
						) continue;
						if (rnd() >= 0.25) continue;
						// (Its route settles first: settle now, so what changes after is the request's own doing. And only
						// where the server has it live too: it may be ahead, spent by a stop and spend it merged.)
						await env.req("GET", "/api/pool/demand", { login: "member" });
						if (!["open", "closing"].includes(env.runtime.runnerState(vm.id).vm)) continue;
						const look = () => {
							const x = env.runtime.runnerState(vm.id);
							return JSON.stringify({
								vm: x.vm,
								lease: x.lease?.key,
								draining: !!x.draining,
								gone: x.gone,
							});
						};
						const before = look();
						const stored = JSON.stringify(await env.storage.machines.get(vm.id));
						const verb = rnd() < 0.5 ? "retire" : "drain";
						const res = await env.req("POST", `/api/pool/machines/${vm.id}/${verb}`, {
							login: "member",
							body: {},
						});
						if (res.status !== 409) {
							diverged.push(
								`step ${stepNo}${when}: ${verb} of ${rid}, a live runner, answered ${res.status}, not 409`,
							);
						}
						if (look() !== before) {
							diverged.push(
								`step ${stepNo}${when}: a refused ${verb} of ${rid} changed its runner (${before} to ${look()})`,
							);
						}
						if (JSON.stringify(await env.storage.machines.get(vm.id)) !== stored) {
							diverged.push(`step ${stepNo}${when}: a refused ${verb} of ${rid} changed storage`);
						}
					}
				};
				// A settle without a poll (a poll would let that VM take queued work the model gives elsewhere).
				const settle = async (_r?: string) => {
					if (FAULTS && rnd() < 0.5) {
						const pick = rnd();
						faults.spend = pick < 0.67;
						faults.withdrawn = pick >= 0.33;
						faults.lostPool = rnd() < 0.3;
						await env.req("GET", "/api/pool/demand", { login: "member" }).catch(() => {});
						await always(
							`, with ${
								[
									faults.spend && "the spend",
									faults.withdrawn && "the copy end",
									faults.lostPool && "the lost hand-back",
								].filter(Boolean).join(" and ")
							} failing`,
						);
						faults.spend = faults.withdrawn = faults.lostPool = false;
					}
					await env.req("GET", "/api/pool/demand", { login: "member" });
				};
				let prev = steps[0].state;
				let cur = steps[0].state;
				/** The notes before a release the code merged with dropping unsaved work (the model drops it later). */
				let dropped: number | undefined;
				for (const step of steps.slice(1)) {
					stepNo = step.step;
					action = step.action;
					// A moment passes between steps (a VM that connected was seen after it was made).
					env.advance(1_000);
					const a = step.state;
					cur = a;
					const r = step.params.r;
					// A step's own storage writes may fail the first time (its spend, a copy's end, a hand-back): the
					// step runs with them failing, what must hold is checked, and a settle then retries them.
					const atOnce = ![
						"ScaleOut",
						"Connect",
						"Lease",
						"AdmitOpen",
						"Started",
						"Restart",
						"Loaded",
						"Init",
						"Forget",
						"TurnStart",
						"TurnEnd",
						"Flush",
						"Ask",
						"Undrain",
					].includes(step.action);
					const faulty = FAULTS && atOnce && rnd() < 0.3;
					if (faulty) {
						faults.spend = true;
						faults.withdrawn = rnd() < 0.3;
						faults.lostPool = true;
					}
					try {
						const act =
							(step.action === "Lease" || step.action === "AdmitOpen") && step.params.w === "b1"
								? `${step.action}B`
								: step.action;
						switch (act) {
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
								if (step.params.w === "b1") {
									env.builds.get(buildId())!.state = "running";
									await settle();
									break;
								}
								// A Planner claimed on a runner that closed before it attached is withdrawn there by the server
								// (the model starts it, then stops it at StopClosing).
								const server = env.runtime.runnerState(vms[a.at.p1].id).vm;
								if (
									a.state[a.at.p1] === "closing" && (server === "closing" || server === "spent")
								) {
									await vms[a.at.p1].backend(AGENT_FEATURES.portableIdle).catch(() => {});
									break;
								}
								await attach(vms[a.at.p1]);
								// The server's next tick observes it attached (idle, saved: it ran no turn yet).
								await env.req("GET", "/api/pool/demand", { login: "member" });
								break;
							}
							case "Stuck":
								// Its backend will never attach there: nothing happens.
								break;
							case "StartDeadline": {
								// Its start deadline passes, counted from its dispatch.
								const x = env.runtime.runnerState(vms[r!].id);
								const notes = env.notices.length;
								env.advance(
									Math.max(
										1_000,
										(x.startingSince ?? env.now()) + POOL_RUNNER_START_DEADLINE_MS - env.now()
											+ 1_000,
									),
								);
								await settle();
								if (env.notices.length === notes) {
									diverged.push(
										`step ${step.step} (StartDeadline): its people weren't told the Planner moved`,
									);
								}
								break;
							}
							case "Withdraw": {
								await settle();
								// One read back after a restart waits for its re-attach until the recovery time (R2): a clock the
								// model doesn't have.
								const x = vms[r!] && env.runtime.runnerState(vms[r!].id);
								if (x && x.planner === "starting" && x.restoredAt !== undefined) {
									env.advance(POOL_RUNNER_RECOVERY_MS + 1_000);
									await settle();
								}
								break;
							}
							case "ConnDrain": {
								// Its connector says it drains, on its next poll (with the Planners it runs there).
								vms[r!].setDraining(true);
								const runs = a.at.p1 === r && (a.st.p1 === "running" || a.st.p1 === "claimed")
									? [doc]
									: [];
								await vms[r!].poll(runs).catch(() => {});
								await settle();
								break;
							}
							case "ConnBack":
								vms[r!].setDraining(false);
								await vms[r!].restartConnector().catch(() => {});
								await settle();
								break;
							case "DrainBooting":
								expect(
									(await env.req("POST", `/api/pool/machines/${vms[r!].id}/drain`, {
										login: "member",
										body: {},
									})).status,
								).toBe(204);
								await settle();
								break;
							case "RemoveBooting":
								await env.req("POST", `/api/pool/machines/${vms[r!].id}/retire`, {
									login: "member",
									body: {},
								});
								delete vms[r!];
								break;
							case "DrainCall":
								await env.req("POST", `/api/pool/machines/${vms[r!].id}/drain`, {
									login: "member",
									body: {},
								});
								break;
							case "Undrain": {
								// Storage may refuse the mark's write: the undrain is then no step, and asked again.
								if (FAULTS && rnd() < 0.5) {
									faults.drainWrite = true;
									await env.req("DELETE", `/api/pool/machines/${vms[r!].id}/drain`, {
										login: "member",
									}).catch(() => {});
									faults.drainWrite = false;
									await always(", with the undrain's write failing");
								}
								await env.req("DELETE", `/api/pool/machines/${vms[r!].id}/drain`, {
									login: "member",
								});
								break;
							}
							case "Retire":
								expect(
									(await env.req("POST", `/api/pool/machines/${vms[r!].id}/retire`, {
										login: "member",
										body: {},
									})).status,
								).toBe(204);
								delete vms[r!];
								break;
							case "ScalerPick":
								break;
							case "TurnStart": {
								// (Without Turns in the model, an ask is taken with no turn run.)
								if (a.pstate.d1 !== "busy") break;
								// A turn runs on the attached Planner: its session starts once, then each turn is sent.
								if (!planner.session) {
									const started = planner.link.next("start").then((start: { session: string }) => {
										planner.link.send({ type: "started", session: start.session });
									});
									planner.session = await planner.serverLink.startSession("s1", {
										channelId: doc,
										isolated: false,
									});
									await started;
								}
								if (FORCE && vms[a.at.p1]) {
									// (Witnesses: the turn starts half an hour before its runner's max life.)
									const lease = env.runtime.runnerState(vms[a.at.p1].id).lease;
									if (lease) {
										env.advance(
											Math.max(0, lease.at + POOL_RUNNER_MAX_LIFE_MS - 30 * 60_000 - env.now()),
										);
									}
								}
								planner.handle = await planner.session.doPromptTurn({
									prompt: "edit",
									skills: [],
									tools: [],
									emit: () => {},
								});
								planner.handle?.done?.catch?.(() => {});
								planner.turn = (await planner.link.next("turn")).turn;
								break;
							}
							case "TurnEnd":
								// It ends with its files unsaved (the model's dirty).
								planner.link.send({
									type: "turn-end",
									session: "s1",
									turn: planner.turn,
									status: "finished",
								});
								await planner.handle?.done?.catch?.(() => {});
								planner.link.send({
									type: "flushed",
									session: "s1",
									turn: planner.turn,
									flushed: false,
									snapshot: null,
									omitted: [{ reason: "uncommitted", path: "a.ts", bytes: 12 }],
								});
								await Bun.sleep(5);
								break;
							case "Flush":
								planner.link.send({
									type: "flushed",
									session: "s1",
									turn: planner.turn,
									flushed: true,
									snapshot: null,
									omitted: [],
								});
								await Bun.sleep(5);
								break;
							case "StopUnflushed": {
								// Past the save bound for why it closes, what it hadn't saved is dropped, with a note.
								if (dropped !== undefined) {
									dropped = undefined;
									break;
								}
								const notes = env.notices.length;
								env.advance(saveBound(env.runtime.runnerState(vms[r!].id).closeWhy) + 1_000);
								await settle();
								if (env.notices.length === notes) {
									diverged.push(
										`step ${step.step} (StopUnflushed): unsaved work was dropped with no note`,
									);
								}
								break;
							}
							case "Lost":
								// A VM that left with nothing started there is waited for until its recovery time is up,
								// as it may only be changing connections: the model's Lost is the server's lapse then.
								env.advance(POOL_RUNNER_RECOVERY_MS + 1_000);
								await settle();
								break;
							case "EndCopyStep":
							case "SpendGone":
								await settle();
								break;
							case "Ask":
								// A turn asked of a Planner attached to a closing runner is held for the next one (the link's
								// turnHeld hook).
								if (prev.st.p1 === "running") await env.runtime.runnerTurnHeld(doc);
								await env.runtime.plannerUsed(doc, true, "U_member");
								// AskQueued: once asked, its Planner is in line, claimed or running, at once.
								if (stages && a.st.p1 === "queued" && !(await env.runtime.plannerStarting(doc))) {
									diverged.push(
										`step ${step.step} (Ask): the ask was dropped: its Planner is in no line (AskQueued)`,
									);
								}
								// The server's next tick (the scaler reads demand every few seconds).
								if (stages) await settle();
								break;
							case "RequestRun": {
								// A person asks for a build of the document on the pool: it waits in the pool's line.
								buildNo++;
								env.builds.set(buildId(), { state: "queued", connectionId: POOL_CHOICE });
								await env.runtime.pool.asked({
									id: buildId(),
									user: "U_member",
									repositoryId: env.channel.repositoryId,
									createdAt: new Date(env.now()).toISOString(),
								} as never, doc);
								break;
							}
							case "LeaseB":
							case "AdmitOpenB":
								// The VM the model gives the build polls for work: the line admits it there.
								await vms[r!].pollWork().catch(() => {});
								if (env.builds.get(buildId())?.connectionId === POOL_CHOICE) {
									diverged.push(
										`step ${step.step} (${step.action}): the build wasn't admitted to ${r}`,
									);
								}
								break;
							case "End":
								env.builds.get(buildId())!.state = "done";
								await env.runtime.buildEnded?.(doc);
								await settle();
								break;
							case "ReportLost":
								await settle();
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
							case "Age": {
								// (Its runner is read once the server has read storage's: the model may age it while loading.)
								await env.runtime.runnersRead();
								// Just past max life from its lease. A Planner idle with unsaved files that long is past its 4 h
								// unsaved bound too: the code may drop that work in the same step, with a note (the model's
								// StopUnflushed, merged).
								const lease = env.runtime.runnerState(vms[r!].id).lease;
								env.advance(
									Math.max(
										1_000,
										(lease?.at ?? env.now()) + POOL_RUNNER_MAX_LIFE_MS - env.now() + 1_000,
									),
								);
								const idle = env.runtime.runnerState(vms[r!].id).idleSince;
								if (
									prev.pstate.d1 === "dirty" && prev.at.p1 === r && idle !== undefined
									&& env.now() - idle >= POOL_RUNNER_UNSAVED_MS
								) dropped = env.notices.length;
								// A message for its Planner arrives before any settle (a turn asked: the link's turnHeld).
								if (a.at.p1 === r && a.st.p1 === "running") {
									await env.runtime.runnerTurnHeld(doc);
									await Bun.sleep(30);
								}
								await settle(r);
								break;
							}
							case "Release":
								// The idle wait counts from when the server saw the runner quiet; a Planner idle with unsaved
								// files is released only after the longer unsaved bound (4 h), which is that open runner's save
								// bound too: the code closes the runner and drops the work at once, with a note (the model's
								// Release, then its StopUnflushed).
								if (prev.pstate.d1 === "dirty" && prev.at.p1 === r) dropped = env.notices.length;
								await settle(r);
								env.advance(
									(prev.pstate.d1 === "dirty" && prev.at.p1 === r
										? POOL_RUNNER_UNSAVED_MS
										: POOL_RUNNER_RELEASE_MS) + 1_000,
								);
								await settle(r);
								break;
							case "Loaded": {
								await settle();
								// The Planner that ran on a runner before the restart re-attaches over its link.
								const host = a.at.p1;
								const live = env.server.attachments.holding(doc);
								if (
									host && host !== "none" && a.st.p1 === "running" && vms[host]
									&& a.vm[host] === "up"
									// (Not one that attached since the restart: its link is this process's already.)
									&& !(live?.attached && live.machineId === vms[host].id)
									// (Nor one whose unsaved files the code dropped already, with its runner's release.)
									&& dropped === undefined
								) {
									// Unless the server has already stopped it: an idle, saved Planner on a closing runner
									// is stopped at once (the model's StopClosing, which comes next there).
									// (Only one saved: one with unsaved files keeps its save bound.)
									const server = env.runtime.runnerState(vms[host].id).vm;
									if (
										a.state[host] === "closing" && a.pstate.d1 === "clean"
										&& (server === "closing" || server === "spent")
									) {
										await vms[host].backend(AGENT_FEATURES.portableIdle).catch(() => {});
									} else {
										await attach(vms[host]);
										// Its client says what it hadn't saved: its last turn's files, as they were.
										if (a.pstate.d1 === "dirty") {
											planner.link.send({
												type: "flushed",
												session: "s1",
												turn: planner.turn ?? "t-before",
												flushed: false,
												snapshot: null,
												omitted: [{ reason: "uncommitted", path: "a.ts", bytes: 12 }],
											});
											await Bun.sleep(5);
										}
									}
									await settle();
								}
								break;
							}
							case "StopClosing":
								await settle();
								break;
							case "SpendClosing":
								await settle();
								// Read back after a restart, a runner is spent only after the recovery time (R1: what still runs
								// there is adopted first): a clock the model doesn't have.
								if (vms[r!] && env.runtime.runnerState(vms[r!].id).vm !== "spent") {
									env.advance(POOL_RUNNER_RECOVERY_MS + 1_000);
									await settle();
								}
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
								// A deploy's hand-over or a crash; with or without slow reads at startup (seeded per walk).
								await env.restart(
									FAULTS && rnd() < 0.5 ? "crash" : "handover",
									FAULTS && rnd() < 0.5 ? 250 : 0,
								);
								// The build service's sweep hands the new process its builds: one waiting keeps its place, one
								// on a pool machine counts there (`pool.waiting`, `pool.running`).
								for (const [id, b] of env.builds) {
									const request = {
										id,
										user: "U_member",
										repositoryId: env.channel.repositoryId,
										createdAt: new Date(env.now()).toISOString(),
										machineId: (b as any).machineId,
									};
									if (b.state === "queued" && b.connectionId === POOL_CHOICE) {
										await env.runtime.pool.waiting(request as never, doc);
									} else if (b.state === "queued" || b.state === "running") {
										await env.runtime.pool.running(request as never, doc);
									}
								}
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
					} catch (error) {
						if (!faulty) throw error;
					}
					if (faulty) {
						await always(
							`, with the step's own ${faults.withdrawn ? "copy end and " : ""}spend failing`,
						);
						await probeRefused(` (${action}, its spend failing)`);
						faults.spend = faults.withdrawn = faults.lostPool = false;
						await settle();
					}
					await probeRefused("");
					// R: a build whose VM went is put back in line or reported, never left on the machine that went.
					if (a.st.b1 !== undefined && buildNo > 0) {
						const b = env.builds.get(buildId())!;
						if (
							a.st.b1 === "queued" && ["claimed", "running"].includes(prev.st.b1)
							&& b.connectionId !== POOL_CHOICE && b.state !== "lost"
						) {
							diverged.push(
								`step ${step.step} (${step.action}): the build is on a machine, not back in line (R)`,
							);
						}
						if (a.st.b1 === "reported" && b.state !== "lost" && b.connectionId !== POOL_CHOICE) {
							diverged.push(
								`step ${step.step} (${step.action}): the build lost with its VM was neither reported nor requeued (R)`,
							);
						}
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
					if (a.srv !== "loading" && !FORCE) {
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
					const onClosing = Object.keys(a.at).some(w =>
						a.at[w] !== "none" && (a.state[a.at[w]] === "closing" || a.vm[a.at[w]] !== "up")
					);
					if (stages && a.srv !== "loading" && !onClosing) {
						const shown = (await env.runtime.runnerStatus(doc))?.phase ?? "absent";
						const model = modelPhase(a);
						if (shown !== model) {
							diverged.push(
								`step ${step.step} (${step.action}): the document is ${shown} on the server, ${model} in the model`,
							);
						}
					}
					// A Planner mid-turn or with unsaved files keeps running where the model has it (no stop without the bound),
					// read after the demand read above, which settles.
					if (dropped !== undefined && !(a.st.p1 === "running" && a.pstate.d1 === "dirty")) {
						dropped = undefined;
					}
					if (
						dropped !== undefined && (action === "Release" || action === "Age")
						&& env.notices.length === dropped
						&& !env.server.attachments.holding(doc)?.attached
					) {
						diverged.push(`step ${step.step} (${action}): unsaved work was dropped with no note`);
					}
					if (
						stages && a.srv !== "loading" && a.st.p1 === "running" && a.pstate.d1 !== "clean"
						&& vms[a.at.p1] && dropped === undefined
					) {
						const held = env.server.attachments.holding(doc);
						if (!(held?.attached && held.machineId === vms[a.at.p1].id)) {
							diverged.push(
								`step ${step.step} (${step.action}): the Planner, ${
									a.pstate.d1 === "busy" ? "mid-turn" : "with unsaved files"
								}, was stopped on ${a.at.p1}`,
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
