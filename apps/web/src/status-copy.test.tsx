/**
 * The words people read about the Planner's state and the connection. They are plain: none of
 * Chopin's own terms (the Planner, attaching, detaching, holding, Decisions) and no `@chopin`,
 * only what happens to the machine and to the person's work. Every state, glyph and place that
 * says it is walked here, Build's reasons and refusals among them, so a new sentence cannot bring
 * one back.
 */
import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";

import { buildLook, draftRefusalCopy } from "./build-model";
import { SESSION_NOT_RUNNING, sessionReason } from "./session-status";
import { REFUSALS } from "@chopin/protocol/reasons";

import type { RefusalCode } from "@chopin/protocol/reasons";

/** Every reason a session refuses a request for. */
const REFUSAL_CODES = Object.keys(REFUSALS) as RefusalCode[];
import { BuildPlanButton } from "./build-plan-button";
import { RunnerPool } from "./experiments/runner-pool";
import { ChatComposer } from "./chat/composer";
import {
	ACCOUNTS_OUTDATED,
	ACCOUNTS_STATUS,
	LAST_KNOWN_OUTDATED,
	LAST_KNOWN_STATUS,
	MODELS_OUTDATED,
	UNAVAILABLE_STATUS,
} from "./chat/model-picker-state";
import { QuietNote } from "./chat/quiet-note";
import FixSteps from "./fix-steps";
import { machineFix } from "./machine-fix";
import { plannerForBanner } from "./chat/connection-phase";
import {
	destinationCue,
	PLANNER_UNAVAILABLE_NOTICE,
	REPLIES_OFF,
	repliesOffNotice,
} from "./chat/references";
import { Transcript } from "./chat/transcript";
import { destinationLabel } from "./workspace-navigation";
import { documentActivityLabel } from "./document-activity";
import { EvidencePopover } from "./conversation-plan/evidence-popover";
import {
	JOB_RETRY_FAILED,
	PlannerJobDiagnostics,
} from "./conversation-plan/planner-job-diagnostics";
import { plannerSentence, plannerStatus } from "./chat/planner-status";
import { ConnectionAnnouncement, ConnectionBannerView } from "./chat/connection-banner";
import {
	connectionSpeech,
	connectionStep,
	INITIAL_MEMORY,
	NOTHING_SPOKEN,
	OFFLINE_MESSAGE,
} from "./chat/connection-phase";
import type { ConnectionFacts } from "./chat/connection-phase";
import { failureView, sendFailureView } from "./chat/failure";
import { ErrorState } from "./chat/error-state";
import { AgentFace, PlanStatus } from "@chopin/editor";
import { INTERNAL, INTERNAL_IN_STATUS } from "@chopin/protocol/plain-words";

import type { ConversationPlan, Session } from "@chopin/protocol";
import type { ImplementationSnapshot } from "@chopin/protocol/implementation";
import type { PlannerStatus } from "./chat/planner-status";

const AT = "2026-11-04T18:29:00.000Z";

/** Every state the server reports a document's Planner in, including each way of failing. */
const STATES: Session.PlannerAttachment[] = [
	{ state: "attached", login: "mona" },
	{ state: "none" },
	{ state: "starting", login: "mona" },
	{ state: "starting", login: "mona", failure: { attempts: 1, reason: "exit 127", at: AT } },
	{ state: "starting", login: "mona", failure: { attempts: 5, reason: "no such file", at: AT } },
	{ state: "disconnected", login: "mona" },
	{ state: "held", login: "mona", until: AT },
];

/** The viewer's own machine, named, someone else's, known only by its owner's login, and not known yet. */
const MACHINES = ["Build box", undefined, null] as const;

test("the leak check flags every banned term in any form, and none of the plain words", () => {
	let leaks = [
		"Planner",
		"the planner is working",
		"Open your Planner",
		"attach",
		"Attach again",
		"attached",
		"attaching",
		"attachment",
		"reattach",
		"detach",
		"detached",
		"Detached from this document",
		"detaching",
		"held",
		"Held until 10:31 AM",
		"Decision",
		"decisions",
		"Open Decisions stay answerable",
		"@chopin",
		"Ask @Chopin",
	];
	for (let leak of leaks) expect(INTERNAL_IN_STATUS.test(leak), leak).toBe(true);
	// Decision and Decisions are the product's own word: only text about a machine and its connection
	// must not use them, so the pattern for everything else flags the other terms alone.
	let product = [
		"Decision",
		"decisions",
		"Open Decisions stay answerable",
		"Waiting on 2 Decisions",
	];
	for (let leak of leaks) {
		expect(INTERNAL.test(leak), leak).toBe(!product.includes(leak));
	}
	let plain = [
		"Connecting to Build box",
		"Can't connect to Build box",
		"Build box is offline. Your work is kept.",
		"Build box stepped away. Your work is kept until 10:31 AM.",
		"No machine is connected.",
		"This session has no agent client yet, so this message wasn't sent.",
		"This session's machine is offline. Build again once it's back.",
		"The shelled output was upheld",
		"Chopin",
	];
	for (let words of [...plain, ...product]) {
		expect(INTERNAL.test(words), words).toBe(false);
	}
	for (let words of plain) expect(INTERNAL_IN_STATUS.test(words), words).toBe(false);
});

function statuses(): PlannerStatus[] {
	return STATES.flatMap(planner =>
		MACHINES.flatMap(machine => [undefined, AT].map(seen => plannerStatus(planner, machine, seen)))
			.filter(Boolean) as PlannerStatus[]
	);
}

function decode(text: string): string {
	return text.replaceAll("&#x27;", "'").replaceAll("&amp;", "&");
}

/** What a person reads or hears from markup: its text, and the attributes that name or tip it. */
function words(markup: string): string[] {
	let attributes = [...markup.matchAll(/\b(?:aria-label|data-tooltip|title|alt)="([^"]*)"/g)]
		.map(match => decode(match[1]!));
	let text = markup.replace(/<[^>]*>/g, "\n").split("\n").map(line => decode(line.trim()))
		.filter(Boolean);
	return [...attributes, ...text];
}

/** Text about a machine and its connection: none of Chopin's own terms, Decisions included. */
function expectPlain(label: string, texts: readonly string[]): void {
	for (let text of texts) {
		expect(INTERNAL_IN_STATUS.test(text), `${label}: "${text}"`).toBe(false);
	}
}

/** Any other words a person reads: none of the Planner, attaching, holding or `@chopin`. */
function expectPlainWords(label: string, texts: readonly string[]): void {
	for (let text of texts) {
		expect(INTERNAL.test(text), `${label}: "${text}"`).toBe(false);
	}
}

const COMPOSER = {
	agent: true,
	draftable: true,
	onSubmit: () => {},
	sendDisabled: false,
	sending: false,
	input: {
		mentions: [],
		onChange: () => {},
		onSelect: () => {},
		references: [],
		resetKey: 0,
		value: "",
	},
};

test("every state's sentence and live-region word is plain", () => {
	let all = statuses();
	expect(all.length).toBeGreaterThanOrEqual(10);
	for (let status of all) {
		let sentence = plannerSentence(status);
		let texts = [
			sentence,
			told(status),
			...(status.kind === "cant-start" ? [status.title, status.detail] : [status.text]),
		];
		expectPlain(`${status.kind} ${sentence}`, texts);
		// Said once as entered, and every first telling is plain.
		expect(told(status)).toBe(sentence);
	}
});

test("the machine's state is never drawn in Chat; its fix-it steps and quiet note say every state in plain words", () => {
	for (let status of statuses()) {
		for (let onRunner of [true, false]) {
			let view = connectionStep(INITIAL_MEMORY, {
				...WELL,
				planner: plannerForBanner(status, onRunner),
			}).view;
			// Nothing is drawn by the offline bar or the composer.
			expect(render(createElement(ConnectionBannerView, { onRetry: () => {}, view }))).toBe("");
		}
		let fix = machineFix(status);
		if (!fix) continue;
		expectPlain(
			`steps ${status.kind}`,
			words(render(createElement(FixSteps, { fix })))
				// The machine's own words are its own, shown as reported.
				.filter(text => !fix.details?.join("\n").includes(text)),
		);
		expectPlain(
			`note ${status.kind}`,
			words(render(createElement(QuietNote, { fix, text: "Message not sent." }))),
		);
	}
});

test("a lost connection, its action, its return and its one polite word are plain", () => {
	expect(OFFLINE_MESSAGE).toBe("You're offline. Your changes are kept.");
	let phases = [
		connectionStep(INITIAL_MEMORY, { ...WELL, socket: "lost", failures: 1 }),
		connectionStep(INITIAL_MEMORY, { ...WELL, socket: "lost", failures: 4 }),
		connectionStep(INITIAL_MEMORY, { ...WELL, synced: false }),
	];
	let lost = connectionStep(INITIAL_MEMORY, { ...WELL, socket: "lost", turn: "t", messages: 1 });
	phases.push(connectionStep(lost.memory, { ...WELL, turn: "t", messages: 3 }));
	phases.push(connectionStep(lost.memory, { ...WELL, turn: undefined, messages: 3 }));
	for (let { view } of phases) {
		if (view.phase === "online") continue;
		expectPlain(
			`the ${view.phase} banner`,
			words(render(createElement(ConnectionBannerView, { onRetry: () => {}, view }))),
		);
		let speech = connectionSpeech(NOTHING_SPOKEN, view);
		expectPlain(`the ${view.phase} word`, [
			speech?.said ?? "",
			...words(render(createElement(ConnectionAnnouncement, { spoken: speech?.said ?? "" }))),
		]);
	}
});

test("a failed reply says what happened in plain words, in the banner and as it is offered again", () => {
	for (let kind of ["error", "refused", "tool", "timed-out", "unreachable"] as const) {
		let view = failureView({ kind })!;
		expectPlain(
			`the ${kind} failure`,
			words(
				render(
					createElement(ErrorState, {
						kind: view.kind,
						onRetry: () => {},
						title: view.title,
					}),
				),
			),
		);
		expectPlain(
			`the retrying ${kind} failure`,
			words(
				render(createElement(ErrorState, { retrying: true, title: view.title })),
			),
		);
	}
	expectPlain("the machine link", [
		sendFailureView({ text: "Message not sent." }, "planner-not-attached").link!.label,
	]);
});

test("the words for the states the user named are exactly theirs, with plain apostrophes", () => {
	let say = (planner: Session.PlannerAttachment) =>
		plannerSentence(plannerStatus(planner, "Build box")!);
	expect(say({ state: "starting", login: "mona" })).toBe("Starting on a machine");
	expect(
		say({ state: "starting", login: "mona", failure: { attempts: 3, reason: "x", at: AT } }),
	).toBe("This session can't start.");
	expect(say({ state: "disconnected", login: "mona" })).toBe(
		"This session's machine is offline. Your work is kept.",
	);
	expect(plannerSentence(plannerStatus({ state: "disconnected", login: "mona" }, "Build box", AT)!))
		.toMatch(/^This session's machine is offline, last seen .+\.$/);
	expect(say({ state: "none" })).toBe("No machine is running this session yet.");
	expect(say({ state: "held", login: "mona", until: AT })).toMatch(
		/^This session's machine stepped away\. Your work is kept until \d{1,2}:\d{2}/,
	);
	for (let status of statuses()) expect(plannerSentence(status)).not.toContain("\u2019");
});

test("a server whose agent is off says so in plain words, and says nothing of it while the page is offline", () => {
	let strip = repliesOffNotice(false)!;
	expect(strip.text).toBe(REPLIES_OFF);
	expectPlain("the strip and the notice after a send", [strip.text, PLANNER_UNAVAILABLE_NOTICE]);
	// And as the composer draws it, above the field.
	let markup = render(createElement(ChatComposer, { ...COMPOSER, agent: false, notice: strip }));
	let drawn = markup.slice(
		markup.indexOf("composer-notice-slot"),
		markup.indexOf("composer-surface"),
	);
	expect(drawn.length).toBeGreaterThan(0);
	expectPlain("drawn", words(drawn));
	// The page's connection banner is the one thing said about the connection.
	expect(repliesOffNotice(true)).toBeUndefined();
});

test("the busy labels, the agent's face and the composer's picker hints are plain", () => {
	let activities = [{ unread: 0, busy: false }, { unread: 3, busy: false }, {
		unread: 0,
		busy: true,
	}, { unread: 3, busy: true }];
	for (let destination of ["chat", "plan", "build"] as const) {
		for (let activity of activities) {
			for (let writing of [undefined, "writing", "unseen"] as const) {
				expectPlainWords(
					`the ${destination} tab`,
					[destinationLabel(destination, 2, activity, writing)],
				);
			}
		}
	}
	expectPlainWords(
		"the document tab",
		["writing", "unseen", undefined].map(state => documentActivityLabel(state as never)),
	);
	let working = render(createElement(PlanStatus, { busy: true, synced: true }));
	expect(working).toContain("chopin is working");
	expectPlainWords("the document's status", words(working));
	expectPlainWords("the agent's face", words(render(createElement(AgentFace, {}))));
	for (let text of ["", "should we ask about auth first?", "@chopin draft the auth section"]) {
		let cue = destinationCue(text, [], true);
		if (cue) expectPlainWords("a picker hint", [cue.text]);
	}
	// The model pill's words about the machine's list: machine status words, none of Chopin's own.
	expectPlain("the model pill's words", [
		...Object.values(LAST_KNOWN_STATUS),
		...Object.values(ACCOUNTS_STATUS),
		...Object.values(UNAVAILABLE_STATUS),
		MODELS_OUTDATED,
		ACCOUNTS_OUTDATED,
		LAST_KNOWN_OUTDATED,
	]);
	expect(destinationCue("should we ask about auth first?", [], true)?.text)
		.toBe("Sent to people here. Type @ to ask chopin");
	let empty = render(createElement(Transcript, {
		active: true,
		emptyHint: { planner: true, references: true },
		entries: [],
		handle: "ana",
	}));
	expect(empty).toContain("to ask chopin");
	expectPlainWords("the empty Chat", words(empty));
});

test("what a message's analysis, its evidence and a failed background job say is plain", () => {
	let rows = [{
		optionId: "sso",
		label: "Enterprise SSO",
		origin: "planner",
		supporters: [],
		opposers: [],
		items: [],
		rationale: "Enterprise customers expect SAML.",
		source: {
			author: { kind: "agent" },
			quote: "Enterprise customers expect SAML.",
			messageId: "m",
			start: 0,
			end: 1,
		},
	}];
	let evidence = render(createElement(EvidencePopover, { rows, onSource: () => {} } as never));
	expect(evidence).toContain("chopin suggested");
	expectPlainWords("the evidence", words(evidence));
	let jobs = render(createElement(PlannerJobDiagnostics, {
		canEdit: true,
		jobs: [{ id: "j", kind: "refine", status: "failed", reason: "x" }] as ConversationPlan.Job[],
		onRetryJob: async () => {},
	}));
	expectPlainWords("the background jobs", [...words(jobs), JOB_RETRY_FAILED]);
});

test("the Runners page speaks of runners, not of Planners", () => {
	let pool = render(createElement(RunnerPool, {
		onSaved: () => {},
		pool: {
			sizes: { linux: 8, windows: 8 },
			operator: true,
			counts: [{ os: "linux", runners: 2, spares: 1, waiting: 0 }],
		},
	}));
	expectPlain("the Runners page", words(pool));
});

/** A document with no tasks yet, so what is left to say about Build plan is why it must wait. */
const DRAFTING = {
	revision: 1,
	planRevision: 4,
	blockers: [],
	buildReady: true,
	lifecycle: { execution: { state: "idle" }, history: [] },
} as ImplementationSnapshot;

/** Every reason Build plan gives while no session drafts its tasks: the strip's words for each state. */
const WAITS = [
	{ kind: "idle" },
	{ kind: "away" },
	{ kind: "starting" },
	{ kind: "waiting", position: 2 },
	{ kind: "machine-coming", os: "linux" },
	{ kind: "no-machine", os: "windows" },
	{ kind: "unplaced" },
	{ kind: "failed-after-retries" },
	{ kind: "breaker-open" },
	{ kind: "reconnecting" },
].map(state => sessionReason(state as Parameters<typeof sessionReason>[0])!);

test("every reason Build plan waits and every refusal Build shows is plain, machine-first words", () => {
	let reasons: string[] = [];
	for (let planner of [true, false]) {
		for (let connected of [true, false]) {
			for (let hasContent of [true, false]) {
				for (let plannerWaits of [undefined, ...WAITS]) {
					let look = buildLook(DRAFTING, {
						state: { stage: "idle" },
						canEdit: true,
						connected,
						planner,
						plannerWaits,
						hasContent,
					});
					if ("blocked" in look && look.blocked) reasons.push(look.blocked);
				}
			}
		}
	}
	// Every reason the session gives is among them, so this is not vacuous.
	for (let wait of WAITS) expect(reasons).toContain(wait);
	expectPlain("Build plan's reasons", reasons);

	let refusals = [
		...REFUSAL_CODES.map(reason => ["anything", "planner-not-attached", reason] as const),
		["anything", "planner-not-attached", undefined],
		["accepted comments awaiting plan changes", undefined, undefined],
		["implementation is already active", undefined, undefined],
		["the queue is full", undefined, undefined],
		["the reply queue is full", undefined, undefined],
		["Planner is not running", undefined, undefined],
		["chopin is not running", undefined, undefined],
		["write access is needed", undefined, undefined],
		["this cannot be built", undefined, undefined],
	] as const;
	let shown = refusals.map(([message, code, reason]) => draftRefusalCopy(message, code, reason));
	expect(shown.filter(Boolean)).toHaveLength(refusals.length);
	expect(shown).toContain("This session's machine is offline. Build again once it's back.");
	expect(shown).toContain(`${SESSION_NOT_RUNNING}. Build again once it's running.`);
	expectPlain("Build's refusals", shown.filter(Boolean) as string[]);
});

test("Build plan says why it waits plainly, in the inert button's tooltip and description", () => {
	let plan = (blocked: string) =>
		render(
			createElement(BuildPlanButton, {
				build: { look: { kind: "plan", blocked }, press: () => {} } as never,
				canEdit: true,
				onHover: () => {},
				onOpen: () => {},
			}),
		);
	let waiting = plan("Waiting for a machine, 2nd in line");
	expect(waiting).toContain('aria-label="Build plan"');
	expect(decode(waiting)).toContain(`data-tooltip="Waiting for a machine, 2nd in line"`);
	let reconnect = plan("This session's machine is offline. Build again once it's back");
	expect(reconnect).toContain('aria-label="Build plan"');
	expect(decode(reconnect)).toContain(
		`data-tooltip="This session's machine is offline. Build again once it's back"`,
	);
	expectPlain("Build plan's tooltip", words(reconnect));
});

const WELL: ConnectionFacts = {
	socket: "up",
	failures: 0,
	retrying: undefined,
	synced: true,
	current: true,
	turn: undefined,
	messages: 0,
	planner: undefined,
};

/** What the live region says as a Planner state is entered from healthy. */
function told(status: ReturnType<typeof statuses>[number]): string {
	let { view } = connectionStep(INITIAL_MEMORY, { ...WELL, planner: status });
	return connectionSpeech(NOTHING_SPOKEN, view)?.said ?? "";
}
