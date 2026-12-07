/** Connects durable conversation processing to the current authenticated Chat runtime. */
import { chopinWords } from "@chopin/protocol/agent-failure";
import * as Chat from "../chat/service";
import * as Plan from "../plan/service";
import * as Questions from "../questions/service";
import { broadcast } from "../wire";
import { cardEffects, mirrorCard, wakeCardMirror } from "./cards";
import { AUTHENTICATED, createJobContexts } from "./job-context";
import { PROMPT_FOR } from "./job-prompts";
import * as Jobs from "./jobs";
import { createPlannerJobs, interruptPlannerJobs } from "./planner-jobs";
import { createProcessor, type Dependencies, type Processor } from "./service";
import { interpretMessage } from "./interpret";
import { interpretResearch } from "./research-interpreter";
import { createResearchBriefCoordinator } from "./research-brief-coordinator";
import type { JobService } from "../jobs/service";
import type { Config } from "../config";
import type { Decide } from "./decisions";
import type { Server } from "bun";
import type { SocketData } from "../wire";
import type * as Rooms from "../rooms";
import { followupIntent } from "../questions/decision-followup";
import { decisionGeneration } from "../questions/card-actions";

type RuntimeDeps = {
	config: Pick<Config, "agent" | "conversationPlan">;
	/** The deployment's decisions boundary; required when conversation analysis runs. */
	decide?: Decide;
	server: () => Server<SocketData>;
	unavailable: (id: string) => boolean;
	/**
	 * Under `HARNESS=remote`, whether no machine has the document's Planner attached now. A job doesn't
	 * start while it hasn't: it waits for the machine.
	 */
	plannerAway?: (id: string) => boolean;
	interpret?: Dependencies["interpret"];
	researchInterpret?: Dependencies["researchInterpret"];
	researchJobs?: () => JobService | undefined;
	onError?: (error: unknown) => void;
};

export function createConversationRuntime(deps: RuntimeDeps) {
	let admissions = new WeakMap<Plan.Plan, { id: string; context: Chat.Room }>();
	let admitting = new WeakMap<Plan.Plan, Promise<void>>();
	let processors = new WeakMap<Plan.Plan, Processor>();
	let jobs = new WeakMap<Plan.Plan, ReturnType<typeof createPlannerJobs>>();
	let briefs = new WeakMap<Plan.Plan, ReturnType<typeof createResearchBriefCoordinator>>();
	let listeners = new WeakMap<Plan.Plan, () => void>();
	let contexts = createJobContexts();
	let mirrors = new WeakMap<Plan.Plan, Promise<void>>();
	let stopping = new WeakMap<Plan.Plan, Promise<void>>();
	let followups = new WeakMap<Plan.Plan, Promise<void>>();
	let followupWake = new WeakSet<Plan.Plan>();
	/** How many times a machine attached the document's Planner (`machineAttached`). */
	let attaches = new WeakMap<Plan.Plan, number>();
	/**
	 * The documents whose jobs wait for a machine: a job's attempt found the machine away, and none has
	 * attached since that attempt began.
	 */
	let machineAway = new WeakSet<Plan.Plan>();
	let report = deps.onError ?? ((error: unknown) => console.error("[conversation-plan]", error));
	let decide: Decide = (request, options) =>
		deps.decide?.(request, options)
			?? Promise.reject(new Error("no decisions model is configured"));

	function stop(opened: Plan.Plan): Promise<void> {
		let existing = stopping.get(opened);
		if (existing) return existing;
		let processor = processors.get(opened);
		processor?.stop();
		processors.delete(opened);
		let coordinator = jobs.get(opened);
		coordinator?.stop();
		jobs.delete(opened);
		let brief = briefs.get(opened);
		brief?.stop();
		briefs.delete(opened);
		listeners.get(opened)?.();
		listeners.delete(opened);
		contexts.clear(opened);
		admissions.delete(opened);
		let mirroring = mirrors.get(opened);
		mirrors.delete(opened);
		let draining = Promise.all([
			processor?.idle(),
			coordinator?.idle(),
			brief?.idle(),
			mirroring,
			admitting.get(opened),
			followups.get(opened),
		])
			.then(() => {})
			.finally(() => {
				if (stopping.get(opened) === draining) stopping.delete(opened);
			});
		stopping.set(opened, draining);
		return draining;
	}

	function refreshBriefs(opened: Plan.Plan): void {
		briefs.get(opened)?.wake();
	}

	function wake(opened: Plan.Plan): void {
		admit(opened);
		drainFollowups(opened);
		if (!deps.unavailable(opened.id)) jobs.get(opened)?.wake();
		let processor = processors.get(opened);
		if (!processor) return;
		refreshBriefs(opened);
		mirrors.set(opened, wakeCardMirror(opened, processor).catch(report));
	}

	/** A machine attached the document's Planner: jobs that waited for one may run. */
	function machineAttached(opened: Plan.Plan): void {
		attaches.set(opened, (attaches.get(opened) ?? 0) + 1);
		machineAway.delete(opened);
		wake(opened);
	}

	function drainFollowups(opened: Plan.Plan): void {
		let coordinator = jobs.get(opened);
		if (!coordinator || deps.unavailable(opened.id)) return;
		if (followups.has(opened)) {
			followupWake.add(opened);
			return;
		}
		let task = (async () => {
			for (let effect of opened.conversationPlanPendingEffects) {
				if (effect.kind === "job" && effect.intent.kind === "decision-followup") {
					await coordinator.enqueue(effect.intent, effect.key);
				}
			}
		})().catch(report).finally(() => {
			followups.delete(opened);
			if (followupWake.delete(opened)) drainFollowups(opened);
		});
		followups.set(opened, task);
	}

	async function attach(
		room: Rooms.Room,
		opened: Plan.Plan,
		archived: boolean,
		researchAllowed = false,
	): Promise<void> {
		await stop(opened);
		// A child has no Chat, so nothing here may analyse, mirror into, or post to one.
		if (opened.parentChannelId) return;
		let server = deps.server();
		let active = () =>
			room.plan === opened && !room.closing && !archived
			&& !deps.unavailable(room.id);
		let announcer: Chat.Announcer = { chat: opened.chat, plan: opened, server, room: room.id };
		let processor: Processor | undefined;
		let waitsForMachine = () => machineAway.has(opened);
		let coordinator = archived || deps.unavailable(room.id) ? undefined : createPlannerJobs({
			plan: opened,
			exclusive: action => Plan.exclusive(opened, action),
			persist: () => Plan.persistExclusive(opened),
			runner: async (job, prompt, signal) => {
				if (!active()) {
					return { status: "skipped", reason: chopinWords("The document is unavailable.") };
				}
				if (job.kind === "decision-followup") {
					let record = opened.records.get(job.target);
					if (record && record.followUp?.appliedGeneration === decisionGeneration(record)) {
						return { status: "done", output: JSON.stringify({ id: job.target, replayed: true }) };
					}
				}
				if (!deps.config.agent) {
					return {
						status: job.threadId ? "failed" : "skipped",
						reason: chopinWords("The Planner is off (AGENT=off)."),
					};
				}
				let claim = contexts.claim(opened, job);
				if (!claim) {
					return {
						status: job.threadId ? "failed" : "skipped",
						reason: chopinWords(
							"No signed-in member is available to supply the Planner credential.",
						),
					};
				}
				let attachedBefore = attaches.get(opened) ?? 0;
				let outcome = await Chat.job(
					claim.context,
					job,
					prompt,
					claim.claimantSessionId,
					signal,
					contexts.payer(opened, job),
				);
				// Its machine was away: the document's jobs wait for a machine to attach, which no wake of
				// their own stands in for. One that attached while this attempt was under way already has.
				if (Chat.waitsForMachine(outcome) && (attaches.get(opened) ?? 0) === attachedBefore) {
					machineAway.add(opened);
				}
				return outcome;
			},
			prompt: job => PROMPT_FOR[job.kind]?.(opened, job),
			eligible: job =>
				job.kind === "heading" || job.kind === "decision-followup"
				|| !!deps.config.conversationPlan,
			ready: async job => {
				if (job.kind === "decision-followup") {
					let record = opened.records.get(job.target);
					if (
						!record || followupIntent(record)?.trigger !== job.trigger
						|| record.followUp?.appliedGeneration === decisionGeneration(record)
					) return true;
					if (!active() || !deps.config.agent || Plan.implementationActive(opened)) return false;
					if (deps.plannerAway?.(opened.id) || waitsForMachine()) return false;
					let claim = contexts.claim(opened, job);
					return !!claim && await Chat.jobReady(claim.context, undefined, job);
				}
				// A job runs on the document's Planner: while no machine has it, or none has attached since
				// a job's attempt found its machine away, the job waits. A machine attaching wakes it
				// (`machineAttached`), never a wake of the job's own.
				if (deps.plannerAway?.(opened.id) || waitsForMachine()) return false;
				if (job.kind !== "heading") return true;
				if (!active() || !deps.config.agent || Plan.implementationActive(opened)) return false;
				let claim = contexts.claim(opened, job);
				// A reply to what someone just said comes before the title: the heading waits until
				// the Planner has answered, or has decided not to.
				if (claim?.context.chat.initiative?.holds()) return false;
				return !!claim && await Chat.jobReady(claim.context, claim.claimantSessionId);
			},
			publishJobs: current =>
				broadcast(server, room.id, { kind: "conversation-plan:jobs", ts: 0, jobs: current }),
			publishMeta: id => Questions.announce(opened, server, room.id, id),
			activity: async (text, questionnaireId, label) => {
				await Chat.noticeExclusive(announcer, {
					text,
					decision: { questionnaireId, kind: "activity", ...(label ? { label } : {}) },
				});
			},
			onCapacityAvailable: () => {
				processor?.wake();
				drainFollowups(opened);
			},
			onError: report,
		});
		if (coordinator) jobs.set(opened, coordinator);
		let recover = () => {
			drainFollowups(opened);
			coordinator?.wake();
			briefs.get(opened)?.wake();
			processor?.wake();
			if (processor) mirrors.set(opened, mirrorCard(opened, processor).catch(report));
		};
		listeners.set(opened, Questions.listen(opened, recover));
		recover();
		if (!deps.config.conversationPlan) return;
		let researchJobs = researchAllowed ? deps.researchJobs?.() : undefined;
		let briefCoordinator = researchJobs
			? createResearchBriefCoordinator({
				plan: opened,
				jobs: researchJobs,
				active,
				exclusive: action => Plan.exclusive(opened, action),
				persist: () => Plan.persistExclusive(opened),
				publish: state =>
					broadcast(server, room.id, { kind: "conversation-plan:changed", ts: 0, state }),
				onError: report,
			})
			: undefined;
		if (briefCoordinator) briefs.set(opened, briefCoordinator);
		processor = createProcessor({
			plan: opened,
			exclusive: action => Plan.exclusive(opened, action),
			persist: () => Plan.persistExclusive(opened),
			publish: state =>
				broadcast(server, room.id, { kind: "conversation-plan:changed", ts: 0, state }),
			active,
			researchChanged: () => briefCoordinator?.wake(),
			researchPresence: event => broadcast(server, room.id, event),
			researchInterpret: researchAllowed
				? deps.researchInterpret
					?? ((input, signal) => interpretResearch(input, request => decide(request, { signal })))
				: undefined,
			interpret: deps.interpret ?? ((input, signal) =>
				interpretMessage({
					...input,
					ask: request => decide(request, { signal }),
				})),
			onError: report,
		});
		processors.set(opened, processor);
		processor.setEffects(
			cardEffects(
				opened,
				server,
				room.id,
				processor,
				coordinator
					? (intent, key) => coordinator.enqueue(intent, key)
					: undefined,
				announcer,
			),
		);
		recover();
	}

	// One latest unsaved admission per document. A save failure cannot reject an already
	// persisted Chat send; a later bind, message, or availability wake retries it.
	function admit(opened: Plan.Plan): void {
		if (admitting.has(opened)) return;
		let coordinator = jobs.get(opened);
		let admission = admissions.get(opened);
		if (!coordinator || !admission) return;
		let task = contexts.accept(
			opened,
			admission.id,
			admission.context,
			() => coordinator.enqueue({ kind: "heading", target: "document", trigger: admission.id }),
		).then(() => {
			if (admissions.get(opened) === admission) admissions.delete(opened);
		}).catch(report).finally(() => {
			admitting.delete(opened);
			if (admissions.get(opened) !== admission) admit(opened);
		});
		admitting.set(opened, task);
	}

	function bind(context: Chat.Room): Chat.Room {
		let opened = context.plan;
		let processor = processors.get(opened);
		if (jobs.has(opened)) {
			contexts.remember(opened, AUTHENTICATED, context);
			context.memberMessagePersisted = (entry, claimantSessionId, sender) => {
				if (!deps.config.agent || entry.author.kind !== "member") return;
				admissions.set(opened, {
					id: entry.id,
					context: { ...context, claimantSessionId, person: sender },
				});
				admit(opened);
			};
			context.initiativeSettled = () => wake(opened);
			wake(opened);
		}
		if (processor) {
			context.commitRoomMessage = entry =>
				contexts.accept(opened, entry.id, context, () => processor.accept(entry));
			context.roomMessagePublished = () => {
				processor.afterMessage();
				wake(opened);
			};
		}
		return context;
	}

	function interrupt(opened: Plan.Plan): Promise<boolean> {
		let server = deps.server();
		return interruptPlannerJobs({
			plan: opened,
			exclusive: action => Plan.exclusive(opened, action),
			persist: () => Plan.persistExclusive(opened, true),
			publishJobs: current =>
				broadcast(server, opened.id, { kind: "conversation-plan:jobs", ts: 0, jobs: current }),
			publishMeta: id => Questions.announce(opened, server, opened.id, id),
			onError: report,
		});
	}

	/**
	 * Stops the document's conversation work as `stop` does, for a process handing the document over:
	 * the Planner job it was running is settled as the next process would restore it
	 * (`Jobs.interruptRunning`), for the document's closing commit to write.
	 */
	async function handOver(opened: Plan.Plan): Promise<void> {
		await stop(opened);
		await Plan.exclusive(opened, async () => {
			opened.conversationPlanJobs = Jobs.interruptRunning(opened.conversationPlanJobs);
		});
	}

	return {
		attach,
		bind,
		wake,
		machineAttached,
		refreshBriefs,
		stop,
		handOver,
		interrupt,
		contexts,
		processor: (opened: Plan.Plan) => processors.get(opened),
		jobs: (opened: Plan.Plan) => jobs.get(opened),
	};
}
