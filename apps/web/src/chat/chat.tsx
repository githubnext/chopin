/**
 * The chat pane.
 *
 * Drives the agent, and shows what it is doing. The composer stays live while
 * a turn runs — a turn owns the plan, not the chat — and a message sent to the
 * agent meanwhile reaches the turn that is running, with its author's name on
 * it, so nobody is silenced because a colleague prompted first. Nothing is
 * held for later: a message the agent cannot take is refused, and says so.
 */

import {
	lazy,
	Suspense,
	useCallback,
	useContext,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useReducer,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";

import {
	connectionGrace,
	isDemoHandle,
	MAX_RESEARCH_BRIEF,
	useConnectionNotice,
	usePendingWork,
	usePopoverDismissal,
} from "@chopin/editor";
import { safeSessionStorage } from "@chopin/editor/browser-storage";
import { chatDraftKey } from "../demo-actor";
import { WireLost, WireRefusal } from "../wire";
import { noteEmojiUse } from "./actions/emoji-frequent";
import { dueNow, intentsReducer } from "./pending-reactions";
import {
	echoes,
	keepOutbox,
	nextToSend,
	outboxReducer,
	passing,
	refusalText,
	refusedByChopin,
	restoreOutbox,
} from "./delivery";
import { refusedWhileBusy } from "./assistant-ui/send-stop";
import type { DraftInputHandle } from "./draft-input";
import type { CSSProperties } from "react";
import { keepFormatPreference, readFormatPreference } from "./format-preference";
import { bannerSlot, slotTone } from "./banner-slot";
import { ConnectionBannerView } from "./connection-banner";
import type { ConnectionBanner, TranscriptFacts } from "./connection-banner";
import type { PlannerPresence } from "./planner-status";
import { refusedSentence } from "../machine-fix";
import type { MachineFix } from "../machine-fix";
import { silencesFailedSends } from "./connection-phase";
import { ErrorState } from "./error-state";
import { SessionStatusView } from "../session-status-view";
import { machineLight, useMachineLight } from "../machine-light";
import { useNowUntil } from "../now-until";
import { QuietNote } from "./quiet-note";
import { navigateTo } from "./navigate";
import { PlannerPresenceContext } from "./presence";
import { localRows } from "./chronology";
import {
	AI_ACCOUNTS_LINK,
	failureBanner,
	failureWait,
	refusedRetryView,
	retryRefusal,
	sendFailureView,
	withoutFailure,
} from "./failure";
import { typingFrame, TypingReporter } from "./typing";
import { PacingReporter } from "./pacing";
import { receiveTypists, threadsWithTypers, typersIn, typingWords } from "./typists";
import { TypingAnnouncer, TypingLine } from "./typing-line";
import { useSteadyCallback, useSteadyFields } from "./steady";
import { asksChopin, asksChopinKey, withChopinMention } from "./ask-chopin";
import { ChatComposer } from "./composer";
import type { ComposerNotice } from "./composer";

import { CommandPicker } from "./command-picker";
import {
	CHAT_COMMANDS,
	commandBrief,
	commandKeyAction,
	commandList,
	commandText,
	commandTrigger,
	commandTriggerKey,
	draftCommand,
	filterCommands,
} from "./commands";
import { MentionPicker } from "./mention-picker";
import { useDocumentPeople } from "./document-people";
import { MentionLogins } from "./message-mentions";
import { pointerGroups, useMentionSources } from "./mention-sources";
import type { PointerOption } from "./mention-sources";
import { modelReadsImages } from "@chopin/protocol/model-choice";
import { useFiles } from "./attachments/use-files";
import { dictationSource, useDictation } from "./dictation/use-dictation";
import { currentShortcutPlatform, shortcutLabel } from "../shortcuts";
import { composerModelNotice } from "./model-picker-state";
import { useModelChoice } from "./use-model-choice";
import {
	chatAuthors,
	filterMentions,
	insertMention,
	mentionCandidates,
	mentionKeyAction,
	mentionTrigger,
	mentionTriggerKey,
} from "./mentions";
import {
	referenceMenuShown,
	referenceOptionId,
	ReferencePicker,
	referencePickerKeyAction,
	referenceRows,
	useReferencePicker,
} from "./reference-picker";
import {
	acknowledgeDraft,
	addressesPlanner,
	insertCommand,
	insertPointer,
	insertReference,
	MAX_REFERENCES,
	PLANNER_UNAVAILABLE_NOTICE,
	prepareDraftSubmission,
	reconcileReferenceDrafts,
	referenceTrigger,
	referenceTriggerKey,
	repliesOffNotice,
	restoreDraftSubmission,
	reviseComposerDraft,
	runsCommand,
	sendFailure,
	shownSendFailure,
} from "./references";
import { BuildCard } from "./run-card";
import type { BuildRun } from "../build-model";
import { ResizeHandle } from "../resizable-pane";
import { WorkspaceThreadContext } from "../workspace";
import { THREAD_MIN } from "./threads/split-layout";
import { initialThreadsState, threadsReducer } from "./threads/thread-model";
import { LiveFrames } from "./live-frames";
import { Transcript } from "./transcript";
import { queuedActions } from "./queued-actions";
import { useHistoryPages } from "./history-pages";

let LazyThreadPanel = lazy(() => import("./threads/thread-panel"));
import {
	initialTranscript,
	offersStop,
	progressOf,
	shownWork,
	silentRestart,
	transcriptReducer,
} from "./transcript-state";
import type { QueuedActions, TranscriptDecisions } from "./transcript";
import type { TranscriptAction } from "./transcript-state";
import type { CardLink } from "../conversation-plan/links";
import type { ExcerptCorrectionAction } from "../conversation-plan/analysis-overview";
import type { ChatDestination } from "../conversation-plan/source";
import type { ResearchOfferControls } from "./research-offer";

import type { Chat as Wire, ConversationPlan, Session } from "@chopin/protocol";
import type { Repository } from "../api";
import type { ResearchLaunchBlock, ResearchLaunchResult } from "@chopin/editor";
import type { ChatCommand } from "./commands";
import type { ReferenceRow } from "./reference-picker";
import type { MentionCandidate } from "./mentions";
import type { ChatSendPayload, ComposerDraft, ReferenceTarget, SendFailure } from "./references";
import type { RetryRefusal } from "./failure";
import type { Wire as Socket } from "../wire";
import type { ComposerModel } from "./use-model-choice";
import type { PlannerPlace } from "./model-picker-state";
import type { Typists } from "./typists";
import type { RunnerOs } from "./os-chip";
import type { SessionStatus } from "../session-status";

export type ChatProps = {
	/** The child document open beside this Chat, sent with a Planner message as its focus. */
	focus?: string;
	/** Open a child document and settle once it has synced. */
	onOpenChild?: (channelId: string) => Promise<boolean>;
	wire: Socket | undefined;
	handle: string;
	connected: boolean;
	readonly?: boolean;
	archived?: boolean;
	referencesEnabled: boolean;
	/** The caps on the images and files a message may carry; absent where the server takes none. */
	attachments?: Session.AttachmentSettings;
	/**
	 * Set where the deployment turns recordings into words, naming who does it and the longest
	 * recording it takes; `null` until the server has said whether it does.
	 */
	transcription?: { provider: string; maxBytes: number } | null;
	repository: Pick<Repository, "id" | "name" | "owner">;
	room: string;
	sendAcknowledgements: boolean;
	/** People connected to this document, for `@` suggestions. */
	people?: readonly string[];
	/** Hosted mode keeps the shared chat while repository-scoped agent work is disabled. */
	agent?: boolean;
	/** The room's connection is lost, catching up or just back: the offline bar's to tell. */
	offline?: boolean;
	active?: boolean;
	/**
	 * `history` marks the transcript arriving, after which `busy` is known rather than assumed.
	 * `working` is whether that turn is one people watch: a quiet turn (`Chat.Turn.quiet`) is busy
	 * and not working.
	 */
	onActivity?: (
		event: { type: "message" | "working"; busy: boolean; working: boolean; history?: true },
	) => void;
	conversationPlan?: ConversationPlan.State;
	conversationPlanJobs?: ConversationPlan.Job[];
	onCardLink?: (link: CardLink) => void;
	onAddExcerpt?: (action: ExcerptCorrectionAction) => Promise<void>;
	onRetryAnalysis?: (
		messageId: string,
		actionId: string,
		lane?: "decision" | "research",
	) => Promise<void>;
	onRetryJob?: (jobId: string) => Promise<void>;
	decisions?: TranscriptDecisions;
	researchOffers?: ResearchOfferControls;
	sourceDestination?: ChatDestination;
	/** The message `sourceDestination` names is shown, scrolled to and marked. */
	onSourceShown?: (token: number) => void;
	/** The document's running build, which Chat shows in a card under its transcript. */
	build?: BuildRun;
	/** Where the document's session stands while its build waits for a machine. */
	placement?: SessionStatus;
	/** Opens Build, where the running build's tasks are. */
	onShowBuild?: () => void;
	/**
	 * Opens the document's research composer with this brief, when this
	 * document offers research, and says why when it cannot.
	 */
	onResearch?: (brief: string) => Promise<ResearchLaunchResult>;
	/** Focuses the research draft already open in the document. */
	onShowResearch?: () => void;
	/** Replaces the composer when this viewer cannot chat at all, such as in an archived document. */
	notice?: string;
	/** One calm line shown while the transcript has loaded and is still empty. */
	emptyNotice?: string;
	/**
	 * The page's connection state: its phase, and what Reconnect asks for. Chat draws the offline bar
	 * over its transcript when it is on screen; the page draws it at the document otherwise.
	 */
	banner?: ConnectionBanner;
	/**
	 * The document's machine as chopin's presence shows it, with the fix-it steps a refused message's
	 * How to fix unfolds.
	 */
	machine?: { presence?: PlannerPresence; fix?: MachineFix };
	/**
	 * Where the document's session runs: the strip on the composer (`status`, when there is something
	 * to say), with Retry for a session that couldn't start, which asks for it again without a
	 * message, and `onRefused`, told of a message refused because no machine holds the Planner.
	 */
	session?: {
		status?: SessionStatus;
		retryDisabled?: boolean;
		onRetry?: () => void;
		onRefused: () => void;
	};
	/**
	 * Where the document's Planner is, as the room last said, whether or not the machine is named
	 * yet: `starting` while the machine starts it (and has not said it can't), `attached` once it is
	 * there, `failed` where it can't start it, `held` while the machine stepped away, `away` while it
	 * is offline, `none` with no machine. The composer's model pill waits for its models, or says why it can't, meanwhile.
	 */
	plannerPlace?: PlannerPlace;
	/**
	 * Where the server runs a pool, the document's runner as the room last said (`session:runner`):
	 * its OS, which the composer's OS chip shows and `onChooseOs` changes until it is `fixed`, from
	 * the document's first message on, and `onNewDocument` starts a document on the other. `phase`
	 * is how far the machine its next launch uses has come, as the room said since the socket last
	 * connected, which the light on the composer's edge follows while the session strip says so.
	 */
	runner?: {
		os: RunnerOs;
		fixed: boolean;
		phase?: Session.Runner["phase"];
		/** The person asked for the machine from this page, so the light may show for it. */
		asked?: boolean;
		onChooseOs: (os: RunnerOs) => void;
		onNewDocument: (os: RunnerOs) => void;
	};
	/** What the transcript tells the banner: a reply running, its size, and whether it is current. */
	onTranscript?: (facts: TranscriptFacts) => void;
	/** Told when the person sends chopin a message: their own ask for the document's machine. */
	onAsk?: () => void;
	/** Told when the ask ends here: a refused send or a failed reply takes the strip's place. */
	onAskEnded?: () => void;
};

/** How long a message the server turned down for a passing trouble is left before it is sent again. */
const TROUBLE_RETRY_MS = 5_000;

/** A message that names someone other than chopin. */
const NAMES_SOMEONE = /(^|[^\w@])@(?!chopin\b)[\w-]/i;

function draftKey(room: string, handle: string): string {
	return chatDraftKey(room, isDemoHandle(handle) ? handle : undefined);
}

/** Holds an unsent message across a reload of this tab, or this page where storage is refused. */
function keepDraft(room: string, handle: string, draft: ComposerDraft): void {
	if (!draft.text.trim()) return safeSessionStorage.removeItem(draftKey(room, handle));
	safeSessionStorage.setItem(
		draftKey(room, handle),
		JSON.stringify({
			text: draft.text,
			references: draft.references,
			submission: draft.submission,
		}),
	);
}

/** The message a reload interrupted; anything malformed starts empty. */
function restoreDraft(room: string, handle: string): ComposerDraft {
	let empty = { text: "", references: [] };
	try {
		let raw = safeSessionStorage.getItem(draftKey(room, handle));
		if (!raw) return empty;
		let saved = JSON.parse(raw) as Partial<ComposerDraft>;
		if (typeof saved.text !== "string") return empty;
		let references = Array.isArray(saved.references)
				&& saved.references.every(reference =>
					typeof reference?.start === "number" && typeof reference.end === "number"
					&& reference.end <= saved.text!.length
				)
			? saved.references
			: [];
		let draft = { text: saved.text, references };
		let submission = restoreDraftSubmission(draft, saved.submission);
		if (!submission) return draft;
		// A send prepared for chopin by an earlier composer's chip did not name it in the words; it
		// comes back with the mention it went with, which is now what says who it is for.
		if (submission.to === "planner") {
			let named = withChopinMention(draft.text, draft.references);
			draft = { text: named.text, references: named.references };
		}
		return { ...draft, submission };
	} catch {
		return empty;
	}
}

/**
 * Whether the composer offers a document's saved points: to a writer, while it isn't archived, once
 * its Planner has started on Linux, the one OS whose Planners keep saved points.
 */
export function offersSavedPoints(
	runner: { os: RunnerOs; fixed: boolean } | undefined,
	readonly: boolean | undefined,
	archived: boolean | undefined,
) {
	return !!runner?.fixed && runner.os === "linux" && !readonly && !archived;
}

export function Chat(
	{
		active = true,
		agent = true,
		offline = false,
		focus,
		onOpenChild,
		readonly = false,
		archived = false,
		connected,
		handle,
		onActivity,
		conversationPlan,
		conversationPlanJobs,
		onCardLink,
		onAddExcerpt,
		onRetryAnalysis,
		onRetryJob,
		decisions,
		researchOffers,
		sourceDestination,
		onSourceShown,
		people = [],
		notice,
		emptyNotice,
		banner,
		machine,
		session,
		placement,
		plannerPlace,
		runner,
		onTranscript,
		onAsk,
		onAskEnded,
		build,
		onShowBuild,
		onResearch,
		onShowResearch,
		referencesEnabled,
		attachments,
		transcription,
		repository,
		room,
		sendAcknowledgements,
		wire,
	}: ChatProps,
) {
	let [transcript, applyTranscript] = useReducer(transcriptReducer, initialTranscript);
	let { entries, turn } = transcript;
	let [threadsState, applyThreads] = useReducer(threadsReducer, initialThreadsState);
	// Streamed text and tool reports wait for the next animation frame; anything else applied to the
	// transcript or the threads applies what waits first (`LiveFrames`).
	let [frames] = useState(
		() => new LiveFrames({ transcript: applyTranscript, threads: applyThreads }),
	);
	let { transcript: dispatchTranscript, threads: dispatchThreads } = frames;
	let workspaceThread = useContext(WorkspaceThreadContext);
	let entriesRef = useRef(entries);
	entriesRef.current = entries;
	let threadOpenerRef = useRef<HTMLElement | null>(null);
	let openRootRef = useRef(threadsState.openRootId);
	openRootRef.current = threadsState.openRootId;

	useEffect(() => {
		dispatchThreads({ kind: "reset" });
	}, [room]);

	/**
	 * The failed replies' messages this browser's account sent, as the server tells it alone; none
	 * from a server that tells none, which is read by the login (`failureBanner`).
	 */
	let [yours, setYours] = useState<ReadonlySet<string>>();
	let addYours = useCallback((requests: readonly string[] | undefined) => {
		if (requests?.length) setYours(before => new Set([...before ?? [], ...requests]));
	}, []);
	let closeThread = useCallback(
		(options?: { restoreFocus?: boolean }) => {
			let closingRoot = openRootRef.current;
			dispatchThreads({ kind: "close" });
			if (options?.restoreFocus && closingRoot) {
				let savedOpener = threadOpenerRef.current;
				requestAnimationFrame(() => {
					if (
						savedOpener?.isConnected
						&& !savedOpener.closest("[hidden], [inert]")
					) {
						savedOpener.focus({ preventScroll: true });
						return;
					}
					let selector = `[data-thread-summary="${
						CSS.escape(closingRoot)
					}"], [data-thread-trigger="${CSS.escape(closingRoot)}"]`;
					document.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
				});
			}
		},
		[],
	);

	let openThread = useCallback(
		(rootId: string) => {
			if (document.activeElement instanceof HTMLElement) {
				threadOpenerRef.current = document.activeElement;
			}
			let rootEntry = entriesRef.current.find(entry => entry.id === rootId);
			dispatchThreads({
				kind: "open",
				rootId,
				root: rootEntry,
				nowSeconds: Math.floor(Date.now() / 1000),
			});
			if (wire?.connected) {
				void wire.ask<Wire.ThreadOpened>("chat:thread", {
					rootId,
					create: !readonly && !archived,
				}).then(
					opened => {
						addYours(opened.yours);
						dispatchThreads({ kind: "opened", frame: opened });
					},
					() => {},
				);
			}
		},
		[wire, readonly, archived, addYours],
	);

	useEffect(() => {
		workspaceThread?.setThreadOpen(threadsState.openRootId !== undefined);
	}, [workspaceThread, threadsState.openRootId]);

	useEffect(() => {
		workspaceThread?.registerCloseThread(() => closeThread({ restoreFocus: true }));
		return () => workspaceThread?.registerCloseThread(undefined);
	}, [workspaceThread, closeThread]);
	// What was sent to the machine and the server has not shown back yet: shown at once as the
	// person's own, sent when the connection allows, and in order.
	let [outbox, dispatchOutbox] = useReducer(
		outboxReducer,
		undefined,
		() => restoreOutbox(room, handle),
	);
	let [intents, dispatchIntents] = useReducer(intentsReducer, []);
	let [tab] = useState(() => crypto.randomUUID());
	let sendingId = useRef<string | undefined>(undefined);
	let [flushed, setFlushed] = useState(0);
	let [unanswered, setUnanswered] = useState<Record<string, Wire.Entry>>({});
	let [busy, setBusy] = useState(false);
	let [participation, setParticipation] = useState<{
		room: string;
		wire: Socket;
		state: Wire.Participation | undefined;
	}>();
	let [participationKey, setParticipationKey] = useState(0);
	let typing = useRef<TypingReporter | undefined>(undefined);
	let pacing = useRef<PacingReporter | undefined>(undefined);
	let [typists, setTypists] = useState<Typists>();
	// What the document's agent can be set to run, and what everyone in the room has set it to.
	let {
		control: modelControl,
		saved: modelSaved,
		savedName: modelSavedName,
		unreadable: modelUnreadable,
		commands: agentCommands,
		pill: modelPill,
		refusal: modelRefusal,
	} = useModelChoice({
		wire,
		room,
		connected,
		enabled: agent && !readonly && !archived,
		place: plannerPlace,
	});
	// The pill from the moment the document opens: the machine's list, or the list from last time
	// marked as such, or the saved choice's words waiting in place while the machine starts the
	// Planner, or why it can't give its models. A pill with no list keeps one object while its words
	// stand, so the composer's transition stays stable.
	let still = modelPill && !("catalog" in modelPill) ? modelPill : undefined;
	let stillName = still?.name;
	let stillLevel = still?.level;
	let stillStatus = still && "status" in still ? still.status : undefined;
	let pillModel = useMemo<ComposerModel | undefined>(
		() =>
			modelPill && "catalog" in modelPill
				? modelPill
				: stillName === undefined
				? undefined
				: stillStatus === undefined
				? { pending: true, name: stillName, ...(stillLevel ? { level: stillLevel } : {}) }
				: {
					unavailable: true,
					name: stillName,
					...(stillLevel ? { level: stillLevel } : {}),
					status: stillStatus,
				},
		[modelPill, stillName, stillLevel, stillStatus],
	);
	// A refused or unreadable choice has its own notice. A fallback is shown only until the
	// transcript records it. One object while its words stand keeps the composer's transition stable.
	// A pick from the list from last time can be refused before the machine's list is in.
	let modelShown = !modelControl && modelRefusal
		? { tone: "warning" as const, text: modelRefusal }
		: composerModelNotice(modelControl, modelUnreadable, modelSaved, entries, modelSavedName);
	let modelWords = modelShown?.text;
	let modelTone = modelShown?.tone ?? "info";
	let modelNotice = useMemo<ComposerNotice | undefined>(
		() => modelWords ? { tone: modelTone, text: modelWords } : undefined,
		[modelWords, modelTone],
	);
	let [draft, setDraft] = useState<ComposerDraft>(() => restoreDraft(room, handle));
	let [submitting, setSubmitting] = useState(false);
	// A send pressed during a blip, made once the connection is back.
	let [held, setHeld] = useState(false);
	// A send pressed while files are still uploading, made once they have.
	let [awaiting, setAwaiting] = useState(false);
	let awaitingFiles = useRef(false);
	let sending = submitting || held || awaiting;
	let [sendError, setSendError] = useState<SendFailure & { code?: string; reason?: string }>();
	// chopin's ephemeral row: a message to it it could not take, said to this person alone.
	let [note, setNote] = useState<{ text: string; code: string; ts: number }>();
	let noteRefusal = (failure: SendFailure & { code?: string; reason?: string }) => {
		// A message refused is no ask: a start someone else asks for stays dark here.
		onAskEnded?.();
		// No machine will start the session, whatever the room has said of it yet.
		if (failure.reason === "no-machine") session?.onRefused();
		if (!refusedByChopin(failure.code)) return;
		setNote({ text: failure.text, code: failure.code, ts: Math.floor(Date.now() / 1000) });
	};
	let [researchBlock, setResearchBlock] = useState<ResearchLaunchBlock>();
	let researching = useRef(false);
	// Neither a research request the connection could not take nor a send it cut off outlives it.
	useEffect(() => {
		if (!connected) return;
		setResearchBlock(block => (block === "disconnected" ? undefined : block));
		setSendError(failure => failure?.lost ? undefined : failure);
	}, [connected]);
	let shownSend = shownSendFailure(sendError, connected, offline);
	let [selection, setSelection] = useState({ start: 0, end: 0 });
	let [dismissedPicker, setDismissedPicker] = useState<string>();
	let [mentionCursor, setMentionCursor] = useState<{ key?: string; index: number }>({ index: 0 });
	let [commandCursor, setCommandCursor] = useState<{ key?: string; index: number }>({ index: 0 });
	let textarea = useRef<DraftInputHandle>(null);
	let composerRoot = useRef<HTMLDivElement>(null);
	let [historyKey, setHistoryKey] = useState(0);
	let pendingCaret = useRef<number | { start: number; end: number } | undefined>(undefined);
	let submission = useRef<object | undefined>(undefined);
	let draftRef = useRef(draft);
	draftRef.current = draft;
	// A reload must not take an unsent message with it. Kept as it changes
	// rather than on unload, which a browser does not promise to announce.
	useEffect(() => keepDraft(room, handle, draft), [room, handle, draft]);
	useEffect(() => keepOutbox(room, handle, outbox), [room, handle, outbox]);
	let pickerId = useId();
	let mentionPickerId = useId();
	let commandPickerId = useId();
	let synchronized = useRef<Socket | undefined>(undefined);
	let activity = useRef(onActivity);
	let reportedBusy = useRef(false);
	let reportedWorking = useRef(false);
	activity.current = onActivity;
	// A socket opens before its fresh transcript arrives, and reconnects reuse
	// the same Wire. Only that transcript makes this composer current.
	if (!connected) synchronized.current = undefined;
	let transcriptReady = connected && synchronized.current === wire;
	// A message the server took, said before every one Chat holds, shows in its page once read.
	let low = transcript.low?.ts;
	useEffect(() => {
		if (low !== undefined && outbox.some(item => item.acknowledged && item.ts < low)) {
			dispatchOutbox({ kind: "older", before: low });
		}
	}, [low, outbox]);
	let reportTranscript = useRef(onTranscript);
	reportTranscript.current = onTranscript;
	useEffect(() => {
		// Messages that arrived, not those held: a page of older ones read meanwhile is no news.
		reportTranscript.current?.({
			turn: turn?.id,
			messages: transcript.arrived ?? 0,
			current: transcriptReady,
		});
	}, [turn?.id, transcript.arrived, transcriptReady]);
	// The document says when the connection is lost; Chat only holds back what it cannot send.
	let connectionNotice = useConnectionNotice(!connected, wire?.restarting);
	let quietRestart = useRef(false);
	quietRestart.current = silentRestart(
		quietRestart.current,
		!!wire?.restarting,
		transcriptReady,
		connectionNotice !== "none",
	);
	// The failure notice a Retry was pressed for, and the server's words when it refused one.
	let [retried, setRetried] = useState<{ entry: string; refusal?: RetryRefusal }>();
	// A reply whose model's provider asked to wait shows again as that wait ends, with Retry free.
	let now = useNowUntil(failureWait(entries));
	// A reply its machine's dropped connection cut off is told, with Retry, once the Planner is back.
	let failed = failureBanner(entries, turn, handle, now, plannerPlace, yours);
	let sendBanner = shownSend ? sendFailureView(shownSend, shownSend.code) : undefined;
	// Retry runs the same message's turn again: nothing new is sent, and the failed attempt leaves
	// the transcript for everyone (`chat:removed`) as the turn starts.
	let retryTurn = failed?.retry && failed.request && wire
		? () => {
			let entry = failed.entry;
			setRetried({ entry });
			wire.ask<Wire.Retried>("chat:retry", { message: failed.request }).catch((error: Error) =>
				setRetried(current =>
					current?.entry !== entry
						? current
						: error instanceof WireRefusal
						? { entry, refusal: retryRefusal(error) }
						: undefined
				)
			);
		}
		: undefined;
	let retrying = !!failed && retried?.entry === failed.entry && retried.refusal === undefined;
	let strip = session?.status;
	let failedView = failed
		&& refusedRetryView(failed, retried?.entry === failed.entry ? retried.refusal : undefined);
	// Only a banner that says why a send could not go gives a refused message's line its quiet;
	// a Planner's absence is another fact, and the message still says it was not sent.
	let quietFailures = !!banner && silencesFailedSends(banner.view);
	let composerReady = transcriptReady && !readonly && !archived;
	// What the composer and the empty transcript show. A restart is waited out in silence, and
	// nothing is to change on the page for it: until the fresh transcript is here they read as
	// they did, since the connection is the same Wire and what it last said is still true.
	let composerShown = (transcriptReady || quietRestart.current) && !readonly && !archived;
	let participationState = (transcriptReady || quietRestart.current) && participation?.room === room
			&& participation.wire === wire
		? participation.state
		: undefined;
	let typingEnabled = composerReady && active;
	let pacingEnabled = typingEnabled && !!agent && !!participationState?.enabled;
	// Alone in the document, everything this person sends goes to chopin, as the server decides it.
	let alone = !!agent && !!participationState?.enabled && !!participationState.alone;
	// A message to the machine is kept in the outbox, so it needs neither the connection nor the
	// machine to be there when it is sent. Only a server that acknowledges sends can be asked to.
	let outboxed = agent && sendAcknowledgements;
	// A draft never waits on the connection; only sending does.
	let draftable = !readonly && !archived;
	let commandDraft = runsCommand(draft.references);
	let askingChopin = asksChopin({
		agent: !!agent,
		text: draft.text,
		references: draft.references,
		submitted: draft.submission?.to,
	});
	let plannerBound = outboxed && askingChopin;
	let busyRefused = refusedWhileBusy(
		askingChopin || alone,
		sendError?.code,
		busy,
	);
	// An image goes where people read it, and to the Planner only if its model does.
	let imagesAllowed = !agent || !(askingChopin || alone)
		|| modelReadsImages(modelControl?.catalog, modelControl?.choice);
	let files = useFiles({ channelId: room, limits: attachments, imagesAllowed });
	let filesRef = useRef(files);
	filesRef.current = files;
	// Another set of files is another message: its request id is made again.
	let filesKey = files.files.map(file => file.sent?.id ?? "").join();
	let filesSeen = useRef(filesKey);
	useEffect(() => {
		if (filesSeen.current === filesKey) return;
		filesSeen.current = filesKey;
		setDraft(current =>
			current.submission ? { text: current.text, references: current.references } : current
		);
	}, [filesKey]);
	let submitAgain = useRef<() => void>(() => {});
	let selectionRef = useRef(selection);
	selectionRef.current = selection;
	// Speech becomes words in the draft at the caret: the draft is ordinary text and stays editable.
	let dictation = useDictation({
		source: useMemo(
			() =>
				typeof window === "undefined"
					? undefined
					: dictationSource(window, navigator.mediaDevices, transcription),
			[transcription === null, transcription?.provider, transcription?.maxBytes],
		),
		room,
		lang: typeof navigator === "undefined" ? "en-US" : navigator.language || "en-US",
		read: () => ({ text: draftRef.current.text, caret: selectionRef.current.start }),
		write: (text, caret, from) => {
			let revised = reviseComposerDraft(
				draftRef.current,
				text,
				reconcileReferenceDrafts(draftRef.current.text, text, draftRef.current.references, {
					start: from,
					end: from,
				}),
			);
			draftRef.current = revised;
			selectionRef.current = { start: caret, end: caret };
			setDraft(revised);
			setSelection({ start: caret, end: caret });
			setSendError(undefined);
			pendingCaret.current = caret;
		},
	});
	let dictationRef = useRef(dictation);
	dictationRef.current = dictation;
	// A composer that can no longer take words stops listening for them.
	useEffect(() => {
		if (!draftable) dictationRef.current?.stop();
	}, [draftable]);
	usePendingWork(
		!!draft.text.trim() || files.files.length > 0 || outbox.some(item => !item.acknowledged),
	);
	let quiet = quietRestart.current;
	let { working: workingTurn, suspended: suspendedWork, settled: settledWork } = useMemo(
		() => progressOf(transcript, transcriptReady, quiet),
		[transcript, transcriptReady, quiet],
	);
	let completedWork = useMemo(
		() => shownWork(transcript, settledWork),
		[transcript.completedWork, transcript.entries, settledWork],
	);
	// Chat's older entries, a page at a time: back to a message a decision cites, and as the reader
	// nears the top of what is held.
	let sourceTarget = sourceDestination?.source.messageId;
	let pages = useHistoryPages(
		wire,
		transcript,
		dispatchTranscript,
		transcriptReady,
		sourceTarget,
	);
	// `#` and `@` both open at the caret; the one typed nearer to it is the one being written.
	let hashed = referencesEnabled && composerReady && !submitting
		? referenceTrigger(draft.text, selection.start, selection.end)
		: undefined;
	let typedMention = composerReady && !submitting
		? mentionTrigger(draft.text, selection.start, selection.end)
		: undefined;
	let detected = hashed && !(typedMention && typedMention.start > hashed.start)
		? hashed
		: undefined;
	let trigger = detected
			&& !draft.references.some(reference =>
				reference.start < detected.end && reference.end > detected.start
			)
		? detected
		: undefined;
	let triggerKey = trigger ? referenceTriggerKey(trigger) : undefined;
	let pickerWanted = !submitting && trigger !== undefined && triggerKey !== dismissedPicker;
	let atReferenceLimit = draft.references.length >= MAX_REFERENCES;
	let picker = useReferencePicker(
		pickerWanted && !atReferenceLimit && referencesEnabled ? trigger : undefined,
		repository,
		room,
	);
	// This document's parts and files are asked for as the person types, beside the documents.
	let sources = useMentionSources(
		room,
		pickerWanted && !atReferenceLimit ? trigger!.query : undefined,
	);
	let pointers = atReferenceLimit
		? []
		: pointerGroups(sources).flatMap(group => group.options);
	let rows = referenceRows(pointers, picker.options);
	let pickerOpen = pickerWanted
		&& referenceMenuShown(
			trigger!.query,
			rows.length,
			atReferenceLimit || picker.status === "error",
		);
	let activeRow: ReferenceRow | undefined = rows.length === 0
		? undefined
		: rows[Math.min(picker.active, rows.length - 1)];
	let authors = chatAuthors(entries);
	let mention = detected ? undefined : typedMention;
	let mentionKey = mention ? mentionTriggerKey(mention) : undefined;
	let freeMention = mention
			&& !draft.references.some(reference =>
				reference.start < mention.end && reference.end > mention.start
			)
		? mention
		: undefined;
	// Someone named in a message who is neither here nor has spoken may still read the document, so
	// its readers are asked for once a message names anyone but chopin, as they are once `@` is typed.
	let threadEntries = threadsState.openRootId
		? threadsState.threads[threadsState.openRootId]?.transcript.entries
		: undefined;
	let namesSomeone = useMemo(
		() => [...entries, ...threadEntries ?? []].some(entry => NAMES_SOMEONE.test(entry.text)),
		[entries, threadEntries],
	);
	let readers = useDocumentPeople(room, !!freeMention || namesSomeone);
	let mentionable = [
		handle,
		...mentionCandidates({ authors, people, readers, planner: agent, self: handle }).map(
			candidate => candidate.login,
		),
	];
	let mentionableKey = mentionable.map(login => login.toLowerCase()).join("\0");
	let mentionLogins = useMemo(() => new Set(mentionableKey.split("\0")), [mentionableKey]);
	let mentionOptions = freeMention
		? filterMentions(
			mentionCandidates({ authors, people, readers, planner: agent, self: handle }),
			freeMention.query,
		)
		: [];
	let mentionOpen = mentionOptions.length > 0 && mentionKey !== dismissedPicker;
	let mentionActive = mentionCursor.key === mentionKey
		? Math.min(mentionCursor.index, mentionOptions.length - 1)
		: 0;
	let activeMention: MentionCandidate | undefined = mentionOpen
		? mentionOptions[mentionActive]
		: undefined;
	let command = composerReady && !submitting
		? commandTrigger(draft.text, selection.start, selection.end)
		: undefined;
	let commandKey = command ? commandTriggerKey(command) : undefined;
	// Chat's own commands, and the agent's for a person who can send to it.
	let commandPool = commandList(
		onResearch ? CHAT_COMMANDS : [],
		agent && composerReady ? agentCommands : undefined,
	);
	let commandOptions = command ? filterCommands(commandPool, command.query) : [];
	let commandOpen = commandOptions.length > 0 && commandKey !== dismissedPicker;
	let commandActive = commandCursor.key === commandKey
		? Math.min(commandCursor.index, commandOptions.length - 1)
		: 0;
	// Without research here, a `/research` draft is held with a notice rather than posted.
	let blockedCommand = !onResearch && !commandDraft && !!draftCommand(draft.text);
	// Escape keeps the draft and the composer's focus; only the picker closes.
	usePopoverDismissal(
		commandOpen || mentionOpen || pickerOpen,
		target =>
			composerRoot.current?.contains(target)
			&& !!(target as Element).closest?.(
				"[contenteditable], [data-chat-command-picker], [data-chat-mention-picker], [data-chat-reference-picker]",
			),
		() => setDismissedPicker(commandOpen ? commandKey : mentionOpen ? mentionKey : triggerKey),
	);

	useEffect(() => {
		if (!wire) return;
		// History seeds `seen`; only later message frames are arrivals. One the history's sequence
		// covers was said before it, in an older page than it held.
		let loaded = false;
		let seen = new Set<string>();
		let said: number | undefined;
		let responded: TranscriptAction = { kind: "responded" };

		// Streaming arrives as deltas against an entry already in the list, so
		// the reducer here has to be additive rather than replacing.
		let off = [
			wire.on<Wire.History>("chat:history", frame => {
				loaded = true;
				synchronized.current = wire;
				seen = new Set(frame.entries.map(entry => entry.id));
				said = frame.seq;
				dispatchTranscript({
					kind: "history",
					entries: frame.entries,
					turn: frame.turn,
					...(frame.seq === undefined ? {} : { seq: frame.seq }),
					...(frame.more ? { more: true } : {}),
				});
				dispatchOutbox({ kind: "history", ids: frame.entries.map(entry => entry.id) });
				setYours(frame.yours ? new Set(frame.yours) : undefined);
				dispatchIntents({ kind: "history", entries: frame.entries, handle });
				setBusy(frame.busy);
				reportedBusy.current = frame.busy;
				reportedWorking.current = frame.busy && !frame.turn?.quiet;
				setParticipation({ room, wire, state: frame.participation });
				setParticipationKey(current => current + 1);
				// History is not unread, but a turn already in progress still needs
				// a signal outside a closed Chat destination.
				activity.current?.({
					type: "working",
					busy: frame.busy,
					working: reportedWorking.current,
					history: true,
				});
			}),
			wire.on<Wire.Message>("chat:message", frame => {
				let earlier = said !== undefined && frame.entry.seq !== undefined
					&& frame.entry.seq <= said;
				if (loaded && !seen.has(frame.entry.id) && !earlier) {
					activity.current?.({
						type: "message",
						busy: reportedBusy.current,
						working: reportedWorking.current,
					});
				}
				seen.add(frame.entry.id);
				dispatchTranscript({ kind: "message", entry: frame.entry });
				dispatchOutbox({ kind: "seen", ids: [frame.entry.id] });
				if (frame.entry.author.kind === "agent" && frame.entry.text.trim()) {
					dispatchTranscript(responded);
				}
			}),
			wire.on<Wire.Yours>("chat:yours", frame => addYours(frame.requests)),
			wire.on<Wire.Removed>("chat:removed", frame => {
				dispatchTranscript({ kind: "removed", ids: frame.ids });
			}),
			wire.on<Wire.Reactions>("chat:reactions", frame => {
				let seq = frame.reactionsSeq === undefined ? {} : { reactionsSeq: frame.reactionsSeq };
				dispatchTranscript({ kind: "reactions", id: frame.id, reactions: frame.reactions, ...seq });
				// A thread open on a message older than the pages read shows them on its root too.
				dispatchThreads({
					kind: "root-reactions",
					id: frame.id,
					reactions: frame.reactions,
					...seq,
				});
				dispatchIntents({
					kind: "settle",
					id: frame.id,
					reactions: frame.reactions,
					handle,
					tab,
					...(frame.by !== undefined && frame.emoji !== undefined
						? { applied: { by: frame.by, emoji: frame.emoji, seq: frame.seq, tab: frame.tab } }
						: {}),
				});
			}),
			wire.on<Wire.Delta>("chat:delta", frame => frames.delta(frame)),
			wire.on<Wire.Tool>("chat:tool", frame => frames.tool(frame)),
			wire.on<Wire.State>("chat:state", frame => {
				let working = frame.busy && !frame.turn?.quiet;
				if (
					loaded
					&& (reportedBusy.current !== frame.busy || reportedWorking.current !== working)
				) {
					activity.current?.({ type: "working", busy: frame.busy, working });
				}
				reportedBusy.current = frame.busy;
				reportedWorking.current = working;
				setBusy(frame.busy);
				dispatchTranscript({ kind: "turn", turn: frame.turn });
			}),
			wire.on<Wire.ParticipationState>("chat:participation", frame => {
				if (!loaded || synchronized.current !== wire) return;
				setParticipation({
					room,
					wire,
					state: {
						enabled: frame.enabled,
						paused: frame.paused,
						...(frame.alone ? { alone: true } : {}),
					},
				});
			}),
			wire.on<Wire.ThreadSummaries>("chat:threads", frame => {
				dispatchThreads({ kind: "summaries", frame });
				if (openRootRef.current && wire.connected) {
					void wire.ask<Wire.ThreadOpened>("chat:thread", {
						rootId: openRootRef.current,
						create: false,
					}).then(
						opened => {
							addYours(opened.yours);
							dispatchThreads({ kind: "opened", frame: opened });
						},
						() => {},
					);
				}
			}),
			wire.on<Wire.ThreadSummaryUpdated>("chat:thread-summary", frame => {
				dispatchThreads({ kind: "summary", summary: frame.summary });
			}),
			wire.on<Wire.InThread>("chat:in-thread", frame => {
				if (
					loaded && frame.frame.kind === "chat:message"
					&& frame.frame.entry.author.kind !== "system"
				) {
					activity.current?.({
						type: "message",
						busy: reportedBusy.current,
						working: reportedWorking.current,
					});
				}
				frames.inThread(frame);
			}),
			wire.on<Wire.CompactionState>("chat:compaction", frame => {
				dispatchThreads({ kind: "top-compaction", frame });
			}),
		];

		return () => {
			for (let unsubscribe of off) unsubscribe();
			// What this socket sent is applied before the next socket's frames, and never after.
			frames.flush();
		};
	}, [wire, room]);

	useEffect(() => {
		setTypists(undefined);
		if (!wire) return;
		return wire.on<Wire.Typists>("chat:typists", frame => {
			setTypists(current => receiveTypists(current, frame));
		});
	}, [wire, room]);

	// What a closed connection was told of who is writing ends with it; the next one says again.
	useEffect(() => {
		if (!connected) setTypists(undefined);
	}, [connected]);

	useEffect(() => {
		if (!wire || !typingEnabled) return;
		let reporter = new TypingReporter(report => {
			let frame = typingFrame(report, wire.serverNow());
			if (frame && wire.connected) wire.send("chat:typing", frame);
		});
		typing.current = reporter;
		return () => {
			reporter.stop();
			if (typing.current === reporter) typing.current = undefined;
		};
	}, [wire, room, typingEnabled, participationKey]);

	useEffect(() => {
		if (!wire || !pacingEnabled) return;
		let reporter = new PacingReporter(active => {
			if (wire.connected) wire.send("chat:pacing", { active });
		});
		pacing.current = reporter;
		return () => {
			reporter.stop();
			if (pacing.current === reporter) pacing.current = undefined;
		};
	}, [wire, room, pacingEnabled, participationKey]);

	useLayoutEffect(() => {
		if (pendingCaret.current === undefined) return;
		let caret = pendingCaret.current;
		pendingCaret.current = undefined;
		textarea.current?.focus();
		textarea.current?.setSelectionRange(
			typeof caret === "number" ? caret : caret.start,
			typeof caret === "number" ? caret : caret.end,
		);
	});

	let restoreComposerFocus = () => {
		requestAnimationFrame(() => textarea.current?.focus());
	};
	let clearSubmittedDraft = (submitted: ComposerDraft) => {
		if (draftRef.current !== submitted) return;
		let cleared = acknowledgeDraft(submitted, submitted);
		draftRef.current = cleared;
		setDraft(cleared);
		setSelection({ start: 0, end: 0 });
		setDismissedPicker(undefined);
		setHistoryKey(current => current + 1);
	};

	/** `text` replaces a draft that is not yet the command, so Retry can reopen it. */
	let launchResearch = (brief: string, text?: string) => {
		if (!onResearch || researching.current) return;
		researching.current = true;
		setResearchBlock(undefined);
		setSendError(undefined);
		let started = draftRef.current;
		void onResearch(brief).then(result => {
			// The draft is cleared only once the document composer holds the brief.
			// Compare text: hiding the pane can re-emit an unchanged draft.
			if (draftRef.current.text !== started.text) return;
			let next = result.ok ? "" : text;
			if (next !== undefined) {
				let revised = reviseComposerDraft(started, next, []);
				draftRef.current = revised;
				setDraft(revised);
				setSelection({ start: next.length, end: next.length });
				setDismissedPicker(undefined);
				if (!result.ok) pendingCaret.current = next.length;
			}
			if (!result.ok) setResearchBlock(result.reason);
		}).finally(() => {
			researching.current = false;
		});
	};

	let submit = () => {
		if (submission.current || !draftable || awaitingFiles.current) return;
		typing.current?.stop();
		pacing.current?.stop();
		// What was being said is sent as it was shown, and listening ends.
		let spoken = dictationRef.current?.settle(draftRef.current.text);
		if (spoken && spoken.text !== draftRef.current.text) {
			let revised = reviseComposerDraft(
				draftRef.current,
				spoken.text,
				reconcileReferenceDrafts(draftRef.current.text, spoken.text, draftRef.current.references, {
					start: spoken.at,
					end: spoken.at,
				}),
			);
			draftRef.current = revised;
			setDraft(revised);
		}
		let current = draftRef.current;
		if (!runsCommand(current.references) && draftCommand(current.text)) {
			// `#` references stay in the brief as their visible titles.
			launchResearch(commandBrief(current.text));
			return;
		}
		let hasFiles = files.files.length > 0;
		if (!current.text.trim() && !hasFiles) return;
		if (hasFiles) {
			// A file that did not go is for the person to remove or send again, not to leave behind.
			if (files.failed > 0) return;
			if (files.uploading > 0) {
				// The message waits for its files and goes as it was pressed; if one fails it stays here.
				awaitingFiles.current = true;
				setAwaiting(true);
				void files.settled().then(result => {
					awaitingFiles.current = false;
					setAwaiting(false);
					if (result.ok) submitAgain.current();
				});
				return;
			}
		}
		let sentIds = files.ids();
		let sentFiles = files.sent();
		let withFiles = (payload: ChatSendPayload): ChatSendPayload =>
			sentIds.length ? { ...payload, attachments: sentIds } : payload;
		if (outboxed) {
			let outgoing = prepareDraftSubmission(current, undefined, {
				planner: agent,
				referencesEnabled,
				focus,
				files: hasFiles,
			});
			if (outgoing?.submission.to === "planner") {
				// In the Chat at once, and goes out by itself, in order, once there is a connection. It
				// says Sending until the server has it. A machine that is away, or a turn that cannot
				// take it, refuses it and puts the draft back so nothing typed is lost.
				setSendError(undefined);
				onAsk?.();
				dispatchOutbox({
					kind: "add",
					item: {
						payload: withFiles(outgoing.submission),
						handle,
						ts: Math.floor(Date.now() / 1000),
						draft: {
							text: outgoing.text,
							references: outgoing.references,
						},
						...(sentFiles.length ? { attachments: sentFiles } : {}),
					},
				});
				clearSubmittedDraft(current);
				files.clear();
				restoreComposerFocus();
				return;
			}
		}
		if (!composerReady || !wire?.connected) {
			// Inside the grace period nothing says the connection is down, so
			// the send waits for it rather than being refused.
			if (connectionNotice === "none") setHeld(true);
			return;
		}
		let submitted = prepareDraftSubmission(current, undefined, {
			planner: agent,
			referencesEnabled,
			focus,
			files: hasFiles,
		});
		if (!submitted) return;
		let payload = withFiles(submitted.submission);
		let token = {};
		submission.current = token;
		draftRef.current = submitted;
		setDraft(submitted);
		keepDraft(room, handle, submitted);
		setSubmitting(true);
		setSendError(undefined);
		if (agent && (addressesPlanner(payload) || alone)) onAsk?.();

		if (!agent && addressesPlanner(payload)) {
			setUnanswered(current => ({
				...current,
				[payload.requestId]: {
					id: `unanswered-${payload.requestId}`,
					author: { kind: "system" },
					text: PLANNER_UNAVAILABLE_NOTICE,
					ts: Math.floor(Date.now() / 1000),
				},
			}));
		}
		if (!sendAcknowledgements) {
			wire.send("chat:send", payload);
			clearSubmittedDraft(submitted);
			files.clear();
			submission.current = undefined;
			setSubmitting(false);
			restoreComposerFocus();
			return;
		}
		void wire.ask<Wire.Sent>("chat:send", payload).then(() => {
			clearSubmittedDraft(submitted);
			files.clear();
			// Alone, a message to the room went to chopin, which took it.
			if (payload.to === "planner" || alone) setNote(undefined);
		}, error => {
			// A restart cut the send off. The draft keeps its request id, so it is made again once
			// the server is back, and the server answers one it already holds with that message.
			if (error instanceof WireLost && error.restarting) setHeld(true);
			else {
				let failure = {
					...sendFailure(error),
					...(error instanceof WireRefusal && error.code ? { code: error.code } : {}),
					...(error instanceof WireRefusal && error.reason ? { reason: error.reason } : {}),
				};
				setSendError(failure);
				noteRefusal(failure);
			}
		}).finally(() => {
			if (submission.current !== token) return;
			submission.current = undefined;
			setSubmitting(false);
			restoreComposerFocus();
		});
	};

	submitAgain.current = submit;

	// The outbox goes out one message at a time, oldest first, once this connection's transcript is
	// here to say which of them the server already has. The request id makes a resend harmless.
	useEffect(() => {
		if (!wire || !transcriptReady || sendingId.current) return;
		let next = nextToSend(outbox);
		if (!next) return;
		let id = next.payload.requestId;
		sendingId.current = id;
		dispatchOutbox({ kind: "attempt", id });
		// Kept before it goes out, not after the next render: a reload in between must still know
		// that the server may hold it.
		keepOutbox(room, handle, outboxReducer(outbox, { kind: "attempt", id }));
		void wire.ask<Wire.Sent>("chat:send", next.payload).then(
			sent => {
				dispatchOutbox({ kind: "acknowledge", id, entryId: sent?.id });
				// chopin took a message, so what it said it could not take is over.
				if (next.payload.to === "planner") setNote(undefined);
			},
			error => {
				// A lost connection leaves it for the next one; only a final refusal is final. A passing
				// trouble is not a refusal of the message: it goes out again in a moment.
				if (!(error instanceof WireRefusal)) return;
				if (passing(error.code)) {
					dispatchOutbox({ kind: "trouble", id });
					setTimeout(() => dispatchOutbox({ kind: "recovered" }), TROUBLE_RETRY_MS);
				} else if (
					refusedByChopin(error.code)
					&& next.draft
					&& !draftRef.current.text.trim()
					&& filesRef.current.files.length === 0
				) {
					// Nothing is kept for later, and nothing new was typed: the words return to the draft,
					// with the refusal above the composer, ready to send again.
					let dropped = outboxReducer(outbox, { kind: "drop", id });
					dispatchOutbox({ kind: "drop", id });
					keepOutbox(room, handle, dropped);
					// Every message in the outbox asks chopin. One an earlier composer's chip sent did not
					// name it in its words, and comes back with the mention it went with.
					let named = withChopinMention(next.draft.text, next.draft.references);
					let restored: ComposerDraft = {
						text: named.text,
						references: named.references,
						submission: next.payload,
					};
					draftRef.current = restored;
					setDraft(restored);
					keepDraft(room, handle, restored);
					setSelection({ start: restored.text.length, end: restored.text.length });
					setDismissedPicker(undefined);
					setHistoryKey(current => current + 1);
					pendingCaret.current = restored.text.length;
					if (next.attachments?.length) filesRef.current.restore(next.attachments);
					let failure = {
						...sendFailure(error),
						...(error.code ? { code: error.code } : {}),
						...(error.reason ? { reason: error.reason } : {}),
					};
					setSendError(failure);
					noteRefusal(failure);
				} else {
					onAskEnded?.();
					dispatchOutbox({
						kind: "refuse",
						id,
						reason: refusalText(error.code, error.message, error.reason),
					});
				}
			},
		).finally(() => {
			if (sendingId.current === id) sendingId.current = undefined;
			setFlushed(count => count + 1);
		});
	}, [wire, transcriptReady, outbox, flushed, room, handle]);

	// A message the server refused is dropped from here: the server never kept it.
	let deleteMessage = useCallback((id: string) => dispatchOutbox({ kind: "drop", id }), []);
	let retryMessage = useCallback((id: string) => dispatchOutbox({ kind: "again", id }), []);
	// One's own message waiting in line for the Planner: its words change in place, or it leaves the
	// line, and the room hears of it from the server (the entry again, or `chat:removed`).
	let queueActions = useMemo<QueuedActions | undefined>(() =>
		wire
			? queuedActions(wire, text =>
				// A new message with the same words, through the outbox as any other.
				dispatchOutbox({
					kind: "add",
					item: {
						payload: { requestId: crypto.randomUUID(), text, to: "planner", references: [] },
						handle,
						ts: Math.floor(Date.now() / 1000),
					},
				}))
			: undefined, [wire, handle]);
	let savedIds = useMemo(() => new Set(entries.map(entry => entry.id)), [entries]);
	let latestEntries = useRef(entries);
	latestEntries.current = entries;
	useEffect(() => {
		if (!wire || !transcriptReady) return;
		for (let { id, emoji, on, seq } of dueNow(intents, savedIds)) {
			dispatchIntents({ kind: "sent", id, emoji, on, seq });
			void wire.ask<Wire.Reacted>("chat:react", { id, emoji, on, seq, tab }).then(
				() => {
					dispatchIntents({
						kind: "settle",
						id,
						answers: { emoji, on, seq },
						reactions: latestEntries.current.find(entry => entry.id === id)?.reactions,
						handle,
						tab,
					});
					dispatchIntents({ kind: "answered", id, emoji, on, seq });
				},
				error => {
					if (!(error instanceof WireRefusal)) return;
					// A refusal for a passing reason is not the server's word on the reaction; any other
					// is, and its message says what the server would take.
					if (passing(error.code)) dispatchIntents({ kind: "drop", id, emoji, on, seq });
					else {
						dispatchIntents({
							kind: "refuse",
							id,
							emoji,
							on,
							seq,
							text: refusalText(error.code, error.message, error.reason),
						});
					}
				},
			);
		}
	}, [wire, transcriptReady, intents, savedIds, handle, tab]);
	let outboxIds = outbox.map(item => item.entryId ?? item.payload.requestId).join("\n");
	useEffect(() => {
		if (!transcriptReady || intents.length === 0) return;
		let present = new Set([
			...savedIds,
			...outboxIds.split("\n"),
			...(workingTurn ? [workingTurn.id] : []),
		]);
		dispatchIntents({ kind: "prune", present });
	}, [transcriptReady, intents.length, savedIds, outboxIds, workingTurn?.id]);
	let reactionSeq = useRef(0);
	let reactTo = useCallback((id: string, emoji: string, on: boolean) => {
		if (on) noteEmojiUse(emoji);
		dispatchIntents({ kind: "ask", id, emoji, on, seq: ++reactionSeq.current });
	}, []);

	// Stop pressed during a blip is sent once it is over, or never.
	let heldControl = useRef<"chat:abort">(undefined);
	let control = (kind: "chat:abort") =>
		frames.stop(() => {
			if (wire?.connected) wire.send(kind);
			else heldControl.current = kind;
		});
	useEffect(() => {
		if (connectionNotice !== "none") heldControl.current = undefined;
		else if (connected && heldControl.current && wire?.connected) {
			wire.send(heldControl.current);
			heldControl.current = undefined;
		}
	});

	// Never held longer than the grace period, however the wait ends.
	useEffect(() => {
		if (!held) return;
		let timer = setTimeout(() => setHeld(false), connectionGrace(wire?.restarting));
		return () => clearTimeout(timer);
	}, [held]);
	useEffect(() => {
		if (!held) return;
		if (connectionNotice !== "none") {
			setHeld(false);
		} else if (composerReady && wire?.connected) {
			setHeld(false);
			submit();
		}
	});

	// The formatting toolbar above the draft, which each person turns on or off for themselves.
	let [formatting, setFormatting] = useState(() => readFormatPreference(handle));
	let toggleFormatting = () => {
		keepFormatPreference(handle, !formatting);
		setFormatting(on => !on);
	};
	// An `@` at the caret, which opens the mentions, or a `#`, which opens the documents and parts.
	let startMention = (marker: "#" | "@" = "@") => {
		let current = draftRef.current;
		let before = current.text.slice(0, selection.start);
		let lead = before && !/\s$/.test(before) ? ` ${marker}` : marker;
		let next = before + lead + current.text.slice(selection.end);
		let caret = before.length + lead.length;
		setDraft(
			reviseComposerDraft(
				current,
				next,
				reconcileReferenceDrafts(current.text, next, current.references, selection),
			),
		);
		setSelection({ start: caret, end: caret });
		setSendError(undefined);
		setDismissedPicker(undefined);
		pendingCaret.current = caret;
	};

	// The sparkle button and Command+J write `@chopin` into the words, at the caret when the field
	// has one, as if it were typed; a draft that already asks chopin only gets the caret after it.
	let askChopin = (atCaret: boolean) => {
		if (!draftable || sending || !agent) return;
		let current = draftRef.current;
		let next = withChopinMention(
			current.text,
			current.references,
			atCaret ? selection.start : undefined,
		);
		setDraft(reviseComposerDraft(current, next.text, next.references));
		setSelection({ start: next.caret, end: next.caret });
		setSendError(undefined);
		// The mention is written whole, so the `@` menu has nothing to offer for it.
		let written = mentionTrigger(next.text, next.caret);
		setDismissedPicker(written ? mentionTriggerKey(written) : undefined);
		pendingCaret.current = next.caret;
	};

	let chooseReference = (target: ReferenceTarget) => {
		if (!trigger) return;
		let next = insertReference(draft.text, draft.references, trigger, target);
		setDraft(current => reviseComposerDraft(current, next.text, next.references));
		setSelection({ start: next.caret, end: next.caret });
		setSendError(undefined);
		setDismissedPicker(undefined);
		pendingCaret.current = next.caret;
	};

	let chooseMention = (candidate: MentionCandidate) => {
		if (!freeMention) return;
		let next = insertMention(draft.text, freeMention, candidate);
		setDraft(current =>
			reviseComposerDraft(
				current,
				next.text,
				reconcileReferenceDrafts(
					current.text,
					next.text,
					current.references,
					{ start: freeMention.start, end: freeMention.end },
				),
			)
		);
		setSelection({ start: next.caret, end: next.caret });
		setSendError(undefined);
		setDismissedPicker(undefined);
		pendingCaret.current = next.caret;
	};

	/** A part of the document or a file becomes a chip, which the Planner receives as what it is. */
	let choosePointer = (option: PointerOption) => {
		if (!trigger) return;
		let next = insertPointer(draft.text, draft.references, trigger, option);
		setDraft(current => reviseComposerDraft(current, next.text, next.references));
		setSelection({ start: next.caret, end: next.caret });
		setSendError(undefined);
		setDismissedPicker(undefined);
		pendingCaret.current = next.caret;
	};

	let chooseRow = (row: ReferenceRow) =>
		row.type === "pointer" ? choosePointer(row.option) : chooseReference(row.target);

	let moveMention = (to: (index: number) => number) =>
		setMentionCursor({ key: mentionKey, index: to(mentionActive) });

	let chooseCommand = (choice: ChatCommand) => {
		if (choice.source === "chat") {
			launchResearch("", commandText(choice));
			return;
		}
		// The agent's command opens the draft as a chip, and the person goes on with its words.
		if (!command) return;
		let next = insertCommand(draft.text, draft.references, command, {
			name: choice.name,
			commandKind: choice.commandKind ?? "",
		});
		setDraft(current => reviseComposerDraft(current, next.text, next.references));
		setSelection({ start: next.caret, end: next.caret });
		setSendError(undefined);
		setDismissedPicker(undefined);
		pendingCaret.current = next.caret;
	};

	let researchCopy: Record<ResearchLaunchBlock, string> = {
		"too-long": `Briefs can be up to ${MAX_RESEARCH_BRIEF.toLocaleString("en-US")} characters`,
		drafting: "A research request is already being written in the document",
		"read-only": "This document is read-only",
		disconnected: "Reconnecting… try again in a moment",
		unavailable: "Research couldn’t open in the document",
	};

	let bannerId = useId();
	// A message chopin could not take is its ephemeral row in the transcript, not a banner.
	let slot = bannerSlot(
		banner?.view,
		!!sendBanner && !refusedByChopin(shownSend?.code),
		!!failed,
		!readonly && !archived,
		!!agent && !!strip,
	);
	// The light on the composer's edge: only while the strip it stands beside is drawn, so the words
	// say what the light shows, and out the moment the strip warns, fails or goes. A refused send or
	// a failed reply in the strip's place is a failure: the light goes out without the ready ring.
	// A refused send or a failed reply ends the ask, so a start someone else asks for stays dark here.
	let askFailed = !!runner?.asked && (slot.lead === "send" || slot.lead === "failure");
	useEffect(() => {
		if (askFailed) onAskEnded?.();
	}, [askFailed, onAskEnded]);
	let light = useMachineLight(
		machineLight({
			phase: runner?.phase,
			tone: slotTone(slot, strip),
			arrived: plannerPlace === "attached",
			connected,
			asked: !!runner?.asked,
		}),
	);
	let leadNode = slot.lead === "send" && sendBanner
		? (
			<ErrorState
				id={bannerId}
				kind={sendBanner.kind}
				link={sendBanner.link}
				onRetry={sendBanner.retry ? submit : undefined}
				retryDisabled={!composerReady || submitting}
				title={sendBanner.title}
			/>
		)
		: slot.lead === "failure" && failedView
		? (
			<ErrorState
				detail={failedView.detail}
				id={bannerId}
				kind={failedView.kind}
				link={failedView.link}
				onRetry={retryTurn}
				retryDisabled={!composerReady || failedView.retryAt !== undefined}
				retrying={retrying}
				title={failedView.title}
			/>
		)
		: slot.lead === "session" && strip
		? (
			<SessionStatusView
				density="strip"
				id={bannerId}
				onRetry={session?.onRetry}
				retryDisabled={!composerReady || session?.retryDisabled}
				status={strip}
			/>
		)
		: undefined;
	// The offline bar rests over the transcript's top edge, so nothing in it moves as it comes and goes.
	let offlineBarNode = banner
		? <ConnectionBannerView onRetry={banner.onRetry} view={banner.view} />
		: undefined;

	let openThreadView = threadsState.openRootId
		? threadsState.threads[threadsState.openRootId]
		: undefined;
	let threadSheet = !!workspaceThread
		&& (workspaceThread.phone || workspaceThread.mode !== "split");
	// chopin at work is its working row's to show; a line says so only where that is not drawn.
	let threadTyping = openThreadView
		? typingWords(typersIn(typists, {
			thread: openThreadView.rootId,
			viewer: handle,
			planner: !progressOf(
				openThreadView.transcript,
				transcriptReady && openThreadView.loaded,
				false,
			)
				.working,
		}))
		: "";
	let chatTyping = typingWords(typersIn(typists, { viewer: handle, planner: !workingTurn }));
	let chatTypers = typersIn(typists, { viewer: handle });
	let threadTypers = openThreadView
		? typersIn(typists, { thread: openThreadView.rootId, viewer: handle })
		: undefined;
	let threadPanelNode = openThreadView
		? (
			<Suspense fallback={null}>
				<LazyThreadPanel
					agent={!!agent}
					alone={alone}
					archived={archived}
					connected={transcriptReady}
					decisions={decisions}
					focus={focus}
					handle={handle}
					key={openThreadView.rootId}
					modelControl={pillModel}
					modelNotice={modelNotice}
					offline={offline}
					onAlsoToChatChange={value =>
						dispatchThreads({
							kind: "set-also-to-chat",
							rootId: openThreadView.rootId,
							value,
						})}
					onClose={closeThread}
					onStop={() =>
						frames.stop(() => wire?.send("chat:abort", { thread: openThreadView.rootId }))}
					people={people}
					plannerPlace={plannerPlace}
					readonly={readonly}
					root={entries.find(entry => entry.id === openThreadView.rootId)}
					yours={yours}
					referencesEnabled={referencesEnabled}
					repository={repository}
					room={room}
					sendAcknowledgements={sendAcknowledgements}
					sheet={threadSheet}
					summaryCount={threadsState.summaries[openThreadView.rootId]?.replyCount}
					typing={threadTyping}
					view={openThreadView}
					wire={wire}
				/>
			</Suspense>
		)
		: undefined;

	// Typing in the composer renders Chat again with each key; what the transcript is given is kept
	// the same object while it means the same thing, so that the transcript is not rendered with it.
	let hiddenFailure = slot.lead === "failure" ? failed?.entry : undefined;
	let shownEntries = useMemo(
		() => withoutFailure(entries, hiddenFailure),
		[entries, hiddenFailure],
	);
	let localEntries = useMemo(
		() => localRows(echoes(outbox), unanswered),
		[outbox, unanswered],
	);
	let canStartThread = !readonly && !archived && transcriptReady;
	// Who is writing in each thread, said on its row in Chat; never as Chat's own typing line. Kept
	// while the words are the same: every roster is a new snapshot, the viewer's own typing included,
	// and a new map here renders every message of the transcript again.
	let replying = useSteadyFields(useMemo(() => {
		let words: Record<string, string> = {};
		for (let [rootId, typers] of threadsWithTypers(typists, handle)) {
			words[rootId] = typingWords(typers, "replying");
		}
		return words;
	}, [typists, handle]));
	let transcriptThreads = useMemo(
		() => ({
			summaries: threadsState.summaries,
			openRootId: threadsState.openRootId,
			canStart: canStartThread,
			onOpen: openThread,
			replying,
		}),
		[threadsState.summaries, threadsState.openRootId, canStartThread, openThread, replying],
	);
	let hinted = !readonly && !archived;
	let automatic = participationState?.enabled;
	let emptyHint = useMemo(
		() => hinted ? { planner: !!agent, references: referencesEnabled, automatic } : undefined,
		[hinted, agent, referencesEnabled, automatic],
	);
	// What the room gives Chat is new with each of the room's renders; the transcript is given it
	// steady, so that it renders when what it shows changes and not with the room.
	let steadyDecisions = useSteadyFields(decisions);
	let steadyResearchOffers = useSteadyFields(researchOffers);
	let steadyCardLink = useSteadyCallback(onCardLink);
	let steadyAddExcerpt = useSteadyCallback(onAddExcerpt);
	let steadyOpenChild = useSteadyCallback(onOpenChild);
	let steadyRetryAnalysis = useSteadyCallback(onRetryAnalysis);
	let steadyRetryJob = useSteadyCallback(onRetryJob);
	// Where the machine has something to fix, chopin's row says so in one sentence, and How to fix
	// unfolds the rest; any other refusal is the server's own words.
	let noteFix = note?.code === "planner-not-attached" ? machine?.fix : undefined;
	let noteLink = note?.code === "no-ai-account" ? AI_ACCOUNTS_LINK : undefined;
	// The room builds the steps anew with each of its renders; the row is kept the same element while
	// they say the same, so the memoized transcript is not rendered again for it.
	let noteFixWords = noteFix ? JSON.stringify(noteFix) : "";
	let noteRow = useMemo(
		() =>
			note && {
				id: String(note.ts),
				ts: note.ts,
				row: (
					<QuietNote
						fix={noteFix}
						link={noteLink}
						onNavigate={navigateTo}
						text={noteFix ? refusedSentence(noteFix) : note.text}
						ts={note.ts}
					/>
				),
			},
		// oxlint-disable-next-line react-hooks/exhaustive-deps -- noteFix is compared by its words
		[note, noteFixWords],
	);
	let transcriptView = (
		<Transcript
			local={localEntries}
			note={noteRow}
			active={active}
			canEdit={composerShown}
			compacting={threadsState.topCompacting}
			compactions={threadsState.topCompactions}
			emptyHint={emptyHint}
			conversationPlanJobs={conversationPlanJobs}
			onCardLink={steadyCardLink}
			onAddExcerpt={steadyAddExcerpt}
			onOpenChild={steadyOpenChild}
			room={room}
			onRetryAnalysis={steadyRetryAnalysis}
			onRetryJob={steadyRetryJob}
			conversationPlan={conversationPlan}
			decisions={steadyDecisions}
			empty={transcriptReady && entries.length === 0 && outbox.length === 0
					&& !turn
				? emptyNotice
				: undefined}
			researchOffers={steadyResearchOffers}
			sourceDestination={sourceDestination}
			onSourceShown={onSourceShown}
			threads={transcriptThreads}
			entries={shownEntries}
			older={!!transcript.older}
			settled={pages.settled}
			onOlder={pages.older}
			onDelete={deleteMessage}
			onReact={reactTo}
			reactionIntents={intents}
			onRetry={retryMessage}
			queue={queueActions}
			quietFailures={quietFailures}
			completedWork={completedWork}
			suspendedWork={suspendedWork}
			handle={handle}
			live={transcriptReady}
			working={workingTurn}
		/>
	);
	let renderWithThread = (mainColumn: React.ReactNode) => (
		<PlannerPresenceContext.Provider value={machine?.presence}>
			<MentionLogins.Provider value={mentionLogins}>
				{renderSplit(mainColumn)}
			</MentionLogins.Provider>
		</PlannerPresenceContext.Provider>
	);
	let renderSplit = (mainColumn: React.ReactNode) => (
		<div className="chat-split-shell">
			<TypingAnnouncer chat={chatTypers} thread={threadPanelNode ? threadTypers : undefined} />
			<div className="chat-split-main">
				{mainColumn}
			</div>
			{threadPanelNode && !threadSheet && (
				<div
					className="chat-split-thread"
					data-thread-pane=""
					// The thread's width while Chat and the thread share the split; on the thread itself, so a
					// change of it restyles the thread and nothing else.
					style={workspaceThread?.threadWidth
						? { "--thread-width": `${workspaceThread.threadWidth}px` } as CSSProperties
						: undefined}
				>
					{workspaceThread && (
						<ResizeHandle
							label="Resize thread"
							max={workspaceThread.maximumThread}
							min={THREAD_MIN}
							onCommit={workspaceThread.onCommitThreadWidth}
							onRelease={() => workspaceThread.onShowThreadWidth(undefined)}
							onResize={workspaceThread.onResizeThreadWidth}
							onShow={workspaceThread.onShowThreadWidth}
							side="left"
							width={workspaceThread.threadWidth}
						/>
					)}
					{threadPanelNode}
				</div>
			)}
			{threadPanelNode && threadSheet && typeof document !== "undefined"
				&& createPortal(threadPanelNode, document.body)}
		</div>
	);
	if (notice) {
		return renderWithThread(
			<div className="chat-main relative flex h-full min-h-0 flex-col">
				{offlineBarNode && <div className="chat-offline-slot">{offlineBarNode}</div>}
				{transcriptView}
				<div className="chat-composer shrink-0">
					<p className="px-4 py-3 text-sm text-text-tertiary">{notice}</p>
					<TypingLine words={chatTyping} />
				</div>
			</div>,
		);
	}

	return renderWithThread(
		<div className="chat-main relative flex h-full min-h-0 flex-col">
			{offlineBarNode && <div className="chat-offline-slot">{offlineBarNode}</div>}
			{transcriptView}

			{build && (
				<div className="chat-runs flex shrink-0 flex-col px-2.5 pb-2" data-chat-runs="">
					<BuildCard build={build} onShowBuild={onShowBuild} placement={placement} />
				</div>
			)}

			<ChatComposer
				rootRef={composerRoot}
				inputRef={textarea}
				typing={chatTyping}
				agent={!!agent}
				alone={alone}
				model={pillModel}
				// A choice is sent over HTTP and heard back on the socket, so the chip waits only while the
				// page says the connection is gone, never through a deploy's hand-over.
				os={runner && !readonly && !archived
					? {
						os: runner.os,
						fixed: runner.fixed,
						disabled: connectionNotice !== "none",
						onChoose: runner.onChooseOs,
						onNewDocument: runner.onNewDocument,
					}
					: undefined}
				light={light}
				savedPoints={offersSavedPoints(runner, readonly, archived)
					? { document: room, disabled: connectionNotice !== "none" }
					: undefined}
				chopin={agent ? { disabled: !draftable || sending, onAsk: askChopin } : undefined}
				banner={leadNode
					? { id: bannerId, node: leadNode, invalid: slot.lead === "send" }
					: undefined}
				notice={slot.quietsNotices
					? undefined
					// Why dictation stopped without finishing, in the composer's own strip, until it is dismissed.
					: dictation?.failure
					? {
						tone: "warning",
						text: dictation.failure,
						action: { label: "Dismiss", onClick: dictation.dismiss },
					}
					: researchBlock && !(offline && researchBlock === "disconnected")
					? {
						tone: "info",
						text: researchCopy[researchBlock],
						action: researchBlock === "drafting"
							? onShowResearch && { label: "Go to it", onClick: onShowResearch }
							: researchBlock === "disconnected" || researchBlock === "unavailable"
							? { label: "Retry", onClick: submit }
							: undefined,
					}
					: blockedCommand
					? { tone: "info", text: "Research isn’t available in this document" }
					: !agent
					? repliesOffNotice(offline)
					: modelNotice}
				unavailable={archived ? "archived" : readonly ? "readonly" : undefined}
				references={referencesEnabled
					? {
						disabled: !composerShown || submitting,
						onMentionDocs: () => startMention("#"),
					}
					: undefined}
				format={{
					shown: formatting,
					disabled: !composerShown || submitting,
					onToggle: toggleFormatting,
				}}
				mention={{ disabled: !composerShown || submitting, onMention: () => startMention("@") }}
				files={attachments
					? {
						files: files.files,
						source: files.source,
						...(!imagesAllowed && agent
							? {
								imagesReason: "This model can't read images, so only text files can be sent to it.",
							}
							: {}),
						disabled: !draftable || sending,
						waiting: awaiting,
						onAdd: files.add,
						onRemove: files.remove,
						onRetry: files.retry,
					}
					: undefined}
				dictation={dictation
					? {
						active: dictation.active,
						phase: dictation.phase,
						seconds: dictation.seconds,
						announcement: dictation.announcement,
						disabled: !draftable || sending,
						onToggle: dictation.toggle,
						tooltip: `${dictation.active ? "Stop dictating" : "Dictate"} (${
							shortcutLabel("dictate", currentShortcutPlatform())
						})`,
					}
					: undefined}
				draftable={draftable}
				sending={sending}
				sendDisabled={!draftable || sending || (!draft.text.trim() && files.files.length === 0)
					|| files.failed > 0
					|| blockedCommand
					|| busyRefused
					|| (connectionNotice !== "none" && !draftCommand(draft.text) && !plannerBound)}
				onSubmit={submit}
				run={agent && offersStop(busy, transcript.turn, busyRefused)
					? {
						action: "stop",
						disabled: !composerReady && connectionNotice !== "none",
						refusedWhileBusy: busyRefused,
						onClick: () => control("chat:abort"),
					}
					: undefined}
				pickers={
					<>
						{pickerOpen && trigger && (
							<ReferencePicker
								active={Math.min(picker.active, Math.max(rows.length - 1, 0))}
								id={pickerId}
								onActive={picker.setActive}
								onSelect={chooseReference}
								onSelectPointer={choosePointer}
								pointers={pointers}
								state={atReferenceLimit
									? { status: "limit", options: [] }
									: picker}
							/>
						)}
						{commandOpen && (
							<CommandPicker
								active={commandActive}
								id={commandPickerId}
								onActive={index => setCommandCursor({ key: commandKey, index })}
								onSelect={chooseCommand}
								options={commandOptions}
							/>
						)}
						{mentionOpen && (
							<MentionPicker
								active={mentionActive}
								id={mentionPickerId}
								onActive={index => setMentionCursor({ key: mentionKey, index })}
								onSelect={chooseMention}
								options={mentionOptions}
								presence={machine?.presence}
							/>
						)}
					</>
				}
				input={{
					"aria-activedescendant": commandOpen
						? referenceOptionId(commandPickerId, commandActive)
						: mentionOpen
						? referenceOptionId(mentionPickerId, mentionActive)
						: pickerOpen && activeRow
						? referenceOptionId(pickerId, rows.indexOf(activeRow))
						: undefined,
					"aria-controls": commandOpen
						? commandPickerId
						: mentionOpen
						? mentionPickerId
						: pickerOpen
						? pickerId
						: undefined,
					"aria-expanded": commandOpen || pickerOpen || mentionOpen,
					resetKey: historyKey,
					references: draft.references,
					mentions: mentionable,
					onChange: event => {
						let next = event.currentTarget.value;
						if (next !== draftRef.current.text) {
							pacing.current?.change();
							if (next.trim()) typing.current?.change();
							else typing.current?.stop();
						}
						setDraft(current =>
							reviseComposerDraft(
								current,
								next,
								event.currentTarget.references
									?? reconcileReferenceDrafts(current.text, next, current.references),
							)
						);
						setSendError(undefined);
						setResearchBlock(undefined);
						setDismissedPicker(undefined);
						setSelection({
							start: event.currentTarget.selectionStart,
							end: event.currentTarget.selectionEnd,
						});
						dictation?.follow(event.currentTarget.selectionStart);
					},
					onBlur: () => {
						typing.current?.stop();
						pacing.current?.stop();
					},
					interim: dictation?.interim,
					onKeyDown: event => {
						let composing = event.nativeEvent.isComposing || event.keyCode === 229;
						if (
							agent && draftable && !sending && asksChopinKey({
								key: event.key,
								keyCode: event.keyCode,
								isComposing: event.nativeEvent.isComposing,
								shiftKey: event.shiftKey,
								altKey: event.altKey,
								ctrlKey: event.ctrlKey,
								metaKey: event.metaKey,
							})
						) {
							event.preventDefault();
							if (!event.repeat) askChopin(true);
							return;
						}
						let commandAction = commandOpen
							? commandKeyAction({
								key: event.key,
								keyCode: event.keyCode,
								isComposing: event.nativeEvent.isComposing,
								shiftKey: event.shiftKey,
								altKey: event.altKey,
								ctrlKey: event.ctrlKey,
								metaKey: event.metaKey,
							}, true)
							: undefined;
						if (commandAction === "next" || commandAction === "previous") {
							let step = commandAction === "next" ? 1 : -1;
							setCommandCursor({
								key: commandKey,
								index: (commandActive + step + commandOptions.length)
									% commandOptions.length,
							});
							event.preventDefault();
							return;
						}
						if (commandAction === "select") {
							chooseCommand(commandOptions[commandActive]!);
							event.preventDefault();
							return;
						}
						let mentionAction = mentionOpen
							? mentionKeyAction({
								key: event.key,
								keyCode: event.keyCode,
								isComposing: event.nativeEvent.isComposing,
								shiftKey: event.shiftKey,
								altKey: event.altKey,
								ctrlKey: event.ctrlKey,
								metaKey: event.metaKey,
							}, true)
							: undefined;
						if (mentionAction === "next") {
							moveMention(index => (index + 1) % mentionOptions.length);
							event.preventDefault();
							return;
						}
						if (mentionAction === "previous") {
							moveMention(index => (index - 1 + mentionOptions.length) % mentionOptions.length);
							event.preventDefault();
							return;
						}
						if (mentionAction === "select" && activeMention) {
							chooseMention(activeMention);
							event.preventDefault();
							return;
						}
						let action = pickerOpen
							? referencePickerKeyAction({
								key: event.key,
								keyCode: event.keyCode,
								isComposing: event.nativeEvent.isComposing,
								shiftKey: event.shiftKey,
								altKey: event.altKey,
								ctrlKey: event.ctrlKey,
								metaKey: event.metaKey,
							}, activeRow !== undefined)
							: undefined;
						if (action === "next") {
							picker.setActive(value => rows.length === 0 ? 0 : (value + 1) % rows.length);
							event.preventDefault();
							return;
						}
						if (action === "previous") {
							picker.setActive(value =>
								rows.length === 0 ? 0 : (value - 1 + rows.length) % rows.length
							);
							event.preventDefault();
							return;
						}
						if (action === "select" && activeRow) {
							chooseRow(activeRow);
							event.preventDefault();
							return;
						}
						// A Tab no menu took moves the focus on, and a menu it leaves stays shut.
						if (!composing && event.key === "Tab" && !event.shiftKey) {
							setDismissedPicker(mentionKey ?? triggerKey);
							return;
						}
						if (composing) return;
						if (event.key !== "Enter" || event.shiftKey) return;
						event.preventDefault();
						submit();
					},
					onSelect: event => {
						setSelection({
							start: event.currentTarget.selectionStart,
							end: event.currentTarget.selectionEnd,
						});
						dictation?.follow(event.currentTarget.selectionStart);
					},
					value: draft.text,
				}}
			/>
		</div>,
	);
}
