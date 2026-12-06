import { useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";

import { PLANNER_NAME, usePopoverDismissal } from "@chopin/editor";
import { ImagePlace } from "@chopin/editor/image-place";
import { ArrowLeftIcon, CloseIcon } from "@chopin/icons";
import { formatForkedClock, isReplyEntry, replyCountLabel } from "@chopin/protocol/threads";

import { WireLost, WireRefusal } from "../../wire";
import { asksChopinKey, withChopinMention } from "../ask-chopin";
import { ErrorState } from "../error-state";
import { useNowUntil } from "../../now-until";
import {
	AI_ACCOUNTS_LINK,
	failureBanner,
	failureWait,
	refusedRetryView,
	retryRefusal,
	sendFailureView,
	withoutFailure,
} from "../failure";
import { keepFormatPreference, readFormatPreference } from "../format-preference";
import { useDocumentPeople } from "../document-people";
import { MentionLogins } from "../message-mentions";
import { MentionPicker } from "../mention-picker";
import { navigateTo } from "../navigate";
import { QuietNote } from "../quiet-note";
import { typingFrame, TypingReporter } from "../typing";
import { pointerGroups, useMentionSources } from "../mention-sources";
import {
	chatAuthors,
	filterMentions,
	insertMention,
	mentionCandidates,
	mentionKeyAction,
	mentionTrigger,
	mentionTriggerKey,
} from "../mentions";
import {
	referenceMenuShown,
	referenceOptionId,
	ReferencePicker,
	referencePickerKeyAction,
	referenceRows,
	useReferencePicker,
} from "../reference-picker";
import {
	acknowledgeDraft,
	insertPointer,
	insertReference,
	MAX_REFERENCES,
	prepareDraftSubmission,
	reconcileReferenceDrafts,
	referenceTrigger,
	referenceTriggerKey,
	repliesOffNotice,
	reviseComposerDraft,
	sendFailure,
} from "../references";
import { ThreadRoot, Transcript } from "../transcript";
import { queuedActions } from "../queued-actions";
import { offersStop, progressOf, shownWork } from "../transcript-state";
import { ThreadComposerBoundary } from "./composer-boundary";
import { useThreadReactions } from "./thread-reactions";
import "./thread-panel.css";

import type { Chat as Wire } from "@chopin/protocol";
import type { Wire as Socket } from "../../wire";
import type { ComposerNotice } from "../composer";
import type { DraftInputHandle } from "../draft-input";
import type { ReferenceRow } from "../reference-picker";
import type { PointerOption } from "../mention-sources";
import type { MentionCandidate } from "../mentions";
import type { ComposerDraft, ReferenceTarget, SendFailure } from "../references";
import type { RetryRefusal } from "../failure";
import type { PlannerPlace } from "../model-picker-state";
import type { TranscriptDecisions } from "../transcript";
import type { ComposerModel } from "../use-model-choice";
import type { ThreadViewState } from "./thread-model";

export type ThreadPanelProps = {
	view: ThreadViewState;
	/** The root as Chat holds it now, its reactions included; the view's own until Chat has it. */
	root?: Wire.Entry;
	summaryCount?: number;
	sheet: boolean;
	agent: boolean;
	/** Whether this person is alone in the document, so that a reply goes to chopin. */
	alone?: boolean;
	offline: boolean;
	connected: boolean;
	/**
	 * Where the document's Planner is, as the room last said: once it is attached again, a reply its
	 * machine's dropped connection cut off may be asked again.
	 */
	plannerPlace?: PlannerPlace;
	/** The failed replies' messages this browser's account sent, as the server tells it (`failureBanner`). */
	yours?: ReadonlySet<string>;
	readonly: boolean;
	archived: boolean;
	handle: string;
	people: readonly string[];
	focus?: string;
	room: string;
	repository: { id: string; owner: string; name: string };
	referencesEnabled: boolean;
	sendAcknowledgements: boolean;
	modelControl?: ComposerModel;
	modelNotice?: ComposerNotice;
	decisions?: TranscriptDecisions;
	onAlsoToChatChange: (checked: boolean) => void;
	onClose: (options?: { restoreFocus?: boolean }) => void;
	/** Stops the thread's turn: Chat draws what arrived first, then sends it. */
	onStop: () => void;
	/** Who else is writing in this thread (`typingWords`), under its composer. */
	typing?: string;
	wire?: Socket;
};

export function ThreadPanel(
	{
		view,
		root: liveRoot,
		summaryCount,
		sheet,
		agent,
		alone,
		offline,
		connected,
		plannerPlace,
		yours,
		readonly,
		archived,
		handle,
		people,
		focus,
		room,
		repository,
		referencesEnabled,
		sendAcknowledgements,
		modelControl,
		modelNotice,
		decisions,
		onAlsoToChatChange,
		onClose,
		onStop,
		typing,
		wire,
	}: ThreadPanelProps,
) {
	let panelRef = useRef<HTMLElement>(null);
	let composerRoot = useRef<HTMLDivElement>(null);
	let textarea = useRef<DraftInputHandle>(null);
	let [draft, setDraft] = useState<ComposerDraft>({ text: "", references: [] });
	let draftRef = useRef(draft);
	draftRef.current = draft;
	let [selection, setSelection] = useState({ start: 0, end: 0 });
	let [dismissedPicker, setDismissedPicker] = useState<string>();
	let [mentionCursor, setMentionCursor] = useState<{ key?: string; index: number }>({ index: 0 });
	let [historyKey, setHistoryKey] = useState(0);
	let [submitting, setSubmitting] = useState(false);
	let [sendError, setSendError] = useState<SendFailure & { code?: string }>();
	// The failure notice a Retry was pressed for, and the server's words when it refused one.
	let [retried, setRetried] = useState<{ entry: string; refusal?: RetryRefusal }>();
	// chopin's ephemeral row: a reply to it refused for want of an AI account, said to this person
	// alone, with the words kept in the draft.
	let [note, setNote] = useState<{ text: string; ts: number }>();
	let bannerId = useId();
	let [formatting, setFormatting] = useState(() => readFormatPreference(handle));
	let pendingCaret = useRef<number | { start: number; end: number } | undefined>(undefined);
	let submission = useRef<object | undefined>(undefined);
	let pickerId = useId();
	let mentionPickerId = useId();
	let headingId = useId();

	useEffect(() => {
		if (readonly || archived) return;
		let frame = requestAnimationFrame(() => textarea.current?.focus());
		return () => cancelAnimationFrame(frame);
	}, [view.rootId, readonly, archived]);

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

	let draftable = !readonly && !archived;
	let composerReady = connected && !readonly && !archived;
	let reporter = useRef<TypingReporter | undefined>(undefined);
	useEffect(() => {
		if (!wire || !composerReady) return;
		let thread = view.rootId;
		let lease = new TypingReporter(report => {
			let frame = typingFrame(report, wire.serverNow());
			if (frame && wire.connected) wire.send("chat:typing", { ...frame, thread });
		});
		reporter.current = lease;
		return () => {
			lease.stop();
			if (reporter.current === lease) reporter.current = undefined;
		};
	}, [wire, composerReady, view.rootId]);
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
	let authors = chatAuthors([
		...(view.root ? [view.root] : []),
		...view.transcript.entries,
	]);
	let mention = detected ? undefined : typedMention;
	let mentionKey = mention ? mentionTriggerKey(mention) : undefined;
	let freeMention = mention
			&& !draft.references.some(reference =>
				reference.start < mention.end && reference.end > mention.start
			)
		? mention
		: undefined;
	let readers = useDocumentPeople(room, !!freeMention);
	let chatLogins = useContext(MentionLogins);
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

	usePopoverDismissal(
		mentionOpen || pickerOpen,
		target =>
			composerRoot.current?.contains(target)
			&& !!(target as Element).closest?.(
				"[contenteditable], [data-chat-mention-picker], [data-chat-reference-picker]",
			),
		() => setDismissedPicker(mentionOpen ? mentionKey : triggerKey),
	);

	let toggleFormatting = () => {
		keepFormatPreference(handle, !formatting);
		setFormatting(on => !on);
	};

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

	// The sparkle button and Command+J write `@chopin` into the words, as Chat's composer does.
	let askChopin = (atCaret: boolean) => {
		if (!draftable || submitting || !agent) return;
		let current = draftRef.current;
		let next = withChopinMention(
			current.text,
			current.references,
			atCaret ? selection.start : undefined,
		);
		setDraft(reviseComposerDraft(current, next.text, next.references));
		setSelection({ start: next.caret, end: next.caret });
		setSendError(undefined);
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

	let clearSubmittedDraft = (submitted: ComposerDraft) => {
		if (draftRef.current !== submitted) return;
		let cleared = acknowledgeDraft(submitted, submitted);
		draftRef.current = cleared;
		setDraft(cleared);
		setSelection({ start: 0, end: 0 });
		setDismissedPicker(undefined);
		setHistoryKey(current => current + 1);
		if (view.alsoToChat) onAlsoToChatChange(false);
	};

	let submit = () => {
		if (submission.current || !draftable || !composerReady || !wire?.connected) return;
		reporter.current?.stop();
		let current = draftRef.current;
		if (!current.text.trim()) return;
		let submitted = prepareDraftSubmission(current, undefined, {
			planner: agent,
			referencesEnabled,
			focus,
		});
		if (!submitted) return;
		let payload: Omit<Wire.Send, "kind" | "ts"> = {
			...submitted.submission,
			thread: view.rootId,
			...(view.alsoToChat ? { alsoToChat: true } : {}),
		};
		let token = {};
		submission.current = token;
		draftRef.current = submitted;
		setDraft(submitted);
		setSubmitting(true);
		setSendError(undefined);

		if (!sendAcknowledgements) {
			wire.send("chat:send", payload);
			clearSubmittedDraft(submitted);
			submission.current = undefined;
			setSubmitting(false);
			requestAnimationFrame(() => textarea.current?.focus());
			return;
		}

		void wire.ask<Wire.Sent>("chat:send", payload).then(
			() => {
				clearSubmittedDraft(submitted);
				if (payload.to === "planner" || alone) setNote(undefined);
			},
			(error: unknown) => {
				if (error instanceof WireLost && error.restarting) return;
				let failure = sendFailure(error);
				if (error instanceof WireRefusal && error.code === "no-ai-account") {
					setNote({ text: failure.text, ts: Math.floor(Date.now() / 1000) });
					return;
				}
				setNote(undefined);
				setSendError({
					...failure,
					...(error instanceof WireRefusal && error.code ? { code: error.code } : {}),
				});
			},
		).finally(() => {
			if (submission.current !== token) return;
			submission.current = undefined;
			setSubmitting(false);
			requestAnimationFrame(() => textarea.current?.focus());
		});
	};

	let root = liveRoot ?? view.root;
	let replies = view.transcript.entries;
	let reactable = useMemo(() => root ? [root, ...replies] : replies, [root, replies]);
	let reactions = useThreadReactions(
		wire,
		view.rootId,
		connected && view.loaded,
		handle,
		reactable,
	);

	let live = connected && view.loaded;
	let { working: workingTurn, suspended: suspendedWork, settled: settledWork } = useMemo(
		() => progressOf(view.transcript, live, false),
		[view.transcript, live],
	);
	let completedWork = useMemo(
		() => shownWork(view.transcript, settledWork),
		[view.transcript.completedWork, view.transcript.entries, settledWork],
	);
	let replyCount = Math.max(
		summaryCount ?? 0,
		view.transcript.entries.filter(isReplyEntry).length,
	);
	let clocked = formatForkedClock(view.forkedAt);
	// A failed reply in the thread is told, and run again, as in Chat: by its sender's Retry, held
	// while the wait its model's provider asked for lasts and free as that wait ends.
	let now = useNowUntil(failureWait(view.transcript.entries));
	let failed = failureBanner(
		view.transcript.entries,
		view.transcript.turn,
		handle,
		now,
		plannerPlace,
		yours,
	);
	// One's own message waiting in this thread's line: changed or taken out in the thread, and one
	// that may not have been read sent again as a new reply to Chopin.
	let queue = useMemo(() =>
		wire
			? queuedActions(wire, text => {
				void wire.ask<Wire.Sent>("chat:send", {
					requestId: crypto.randomUUID(),
					text,
					to: "planner",
					references: [],
					thread: view.rootId,
				}).catch(() => {});
			}, view.rootId)
			: undefined, [wire, view.rootId]);
	let retryTurn = failed?.retry && failed.request && wire
		? () => {
			let entry = failed.entry;
			setRetried({ entry });
			wire.ask<Wire.Retried>("chat:retry", { message: failed.request, thread: view.rootId })
				.catch((error: Error) =>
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
	let failedView = failed
		&& refusedRetryView(failed, retried?.entry === failed.entry ? retried.refusal : undefined);
	let failureNode = failedView && !sendError
		? (
			<ErrorState
				detail={failedView.detail}
				id={bannerId}
				kind={failedView.kind}
				link={failedView.link}
				onRetry={retryTurn}
				retryDisabled={!composerReady || failedView.retryAt !== undefined}
				retrying={retried?.entry === failedView.entry && retried.refusal === undefined}
				title={failedView.title}
			/>
		)
		: undefined;
	let noteRow = useMemo(
		() =>
			note && {
				id: String(note.ts),
				ts: note.ts,
				row: (
					<QuietNote
						link={AI_ACCOUNTS_LINK}
						onNavigate={navigateTo}
						text={note.text}
						ts={note.ts}
					/>
				),
			},
		[note],
	);
	let sendErrView = sendError && !offline
		? sendFailureView(sendError, sendError.code)
		: undefined;
	let composerNotice: ComposerNotice | undefined = sendErrView
		? { tone: "error", text: sendErrView.title }
		: !agent
		? repliesOffNotice(offline)
		: modelNotice;

	// A thread's pictures are "in a thread in" the document, as Slack names a thread's files.
	let outer = useContext(ImagePlace);
	let place = outer && `a thread in ${outer}`;
	let lead = (
		<div className="thread-lead">
			<p className="thread-provenance" data-thread-provenance="">
				Forked from Chat at {clocked}. {PLANNER_NAME} remembers everything up to here.
			</p>
			{root && (
				<div data-thread-root-message={root.id}>
					<ImagePlace.Provider value={place}>
						<ThreadRoot
							entry={root}
							handle={handle}
							intents={reactions.intents}
							onReact={reactions.react}
							room={room}
						/>
					</ImagePlace.Provider>
				</div>
			)}
			{(replyCount > 0 || !!workingTurn) && (
				<div className="thread-replies-rule" data-thread-replies-rule="">
					<span>{replyCountLabel(Math.max(1, replyCount))}</span>
				</div>
			)}
		</div>
	);

	return (
		<section
			aria-labelledby={headingId}
			className="thread-panel"
			data-thread-panel={view.rootId}
			data-thread-sheet={sheet || undefined}
			onKeyDown={event => {
				if (event.key !== "Escape" || event.defaultPrevented) return;
				if (mentionOpen || pickerOpen) return;
				event.preventDefault();
				event.stopPropagation();
				onClose({ restoreFocus: true });
			}}
			ref={panelRef}
		>
			<header className="thread-panel-header">
				{sheet && (
					<button
						aria-label="Back to Chat"
						className="btn btn-icon btn-ghost shrink-0"
						data-tooltip="Back to Chat"
						onClick={() => onClose({ restoreFocus: true })}
						type="button"
					>
						<ArrowLeftIcon aria-hidden="true" />
					</button>
				)}
				<div className="thread-panel-titles">
					<h3 className="thread-panel-title m-0" id={headingId}>Thread</h3>
					<span className="thread-panel-subtitle">Chat</span>
				</div>
				{!sheet && (
					<button
						aria-label="Close thread"
						className="btn btn-icon btn-ghost shrink-0"
						data-tooltip="Close thread"
						onClick={() => onClose({ restoreFocus: true })}
						type="button"
					>
						<CloseIcon aria-hidden="true" />
					</button>
				)}
			</header>

			<ImagePlace.Provider value={place}>
				<Transcript
					label="Thread messages"
					active
					canEdit={composerReady}
					compacting={view.compacting}
					compactions={view.compactions}
					completedWork={completedWork}
					decisions={decisions}
					entries={withoutFailure(view.transcript.entries, failureNode ? failed?.entry : undefined)}
					handle={handle}
					lead={lead}
					live={connected && view.loaded}
					note={noteRow}
					onReact={reactions.react}
					queue={queue}
					reactionIntents={reactions.intents}
					room={room}
					suspendedWork={suspendedWork}
					working={workingTurn}
				/>
			</ImagePlace.Provider>

			<ThreadComposerBoundary
				agent={agent}
				alone={alone}
				alsoDisabled={!draftable || submitting}
				alsoToChat={view.alsoToChat}
				banner={failureNode ? { id: bannerId, node: failureNode } : undefined}
				chopin={agent ? { disabled: !draftable || submitting, onAsk: askChopin } : undefined}
				draftable={draftable}
				format={sheet
					? undefined
					: {
						shown: formatting,
						disabled: !composerReady || submitting,
						onToggle: toggleFormatting,
					}}
				input={{
					"aria-activedescendant": mentionOpen
						? referenceOptionId(mentionPickerId, mentionActive)
						: pickerOpen && activeRow
						? referenceOptionId(pickerId, rows.indexOf(activeRow))
						: undefined,
					"aria-controls": mentionOpen
						? mentionPickerId
						: pickerOpen
						? pickerId
						: undefined,
					"aria-expanded": pickerOpen || mentionOpen,
					resetKey: historyKey,
					references: draft.references,
					// Chat's logins (the readers among them) and this thread's own speakers.
					mentions: [
						...chatLogins,
						...mentionCandidates({ authors, people, readers, planner: agent, self: handle }).map(
							candidate => candidate.login,
						),
					],
					onChange: event => {
						let next = event.currentTarget.value;
						if (next !== draftRef.current.text) {
							if (next.trim()) reporter.current?.change();
							else reporter.current?.stop();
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
						setDismissedPicker(undefined);
						setSelection({
							start: event.currentTarget.selectionStart,
							end: event.currentTarget.selectionEnd,
						});
					},
					onKeyDown: event => {
						let composing = event.nativeEvent.isComposing || event.keyCode === 229;
						if (
							agent && draftable && !submitting && asksChopinKey({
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
							setMentionCursor({
								key: mentionKey,
								index: (mentionActive + 1) % mentionOptions.length,
							});
							event.preventDefault();
							return;
						}
						if (mentionAction === "previous") {
							setMentionCursor({
								key: mentionKey,
								index: (mentionActive - 1 + mentionOptions.length) % mentionOptions.length,
							});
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
					onBlur: () => reporter.current?.stop(),
					onSelect: event =>
						setSelection({
							start: event.currentTarget.selectionStart,
							end: event.currentTarget.selectionEnd,
						}),
					value: draft.text,
				}}
				inputRef={textarea}
				mention={{ disabled: !composerReady || submitting, onMention: () => startMention("@") }}
				model={modelControl}
				notice={composerNotice}
				onAlsoToChatChange={onAlsoToChatChange}
				onSubmit={submit}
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
						{mentionOpen && (
							<MentionPicker
								active={mentionActive}
								id={mentionPickerId}
								onActive={index => setMentionCursor({ key: mentionKey, index })}
								onSelect={chooseMention}
								options={mentionOptions}
							/>
						)}
					</>
				}
				references={referencesEnabled
					? {
						disabled: !composerReady || submitting,
						onMentionDocs: () => startMention("#"),
					}
					: undefined}
				rootRef={composerRoot}
				run={agent && offersStop(view.busy, view.transcript.turn, false)
					? {
						action: "stop",
						disabled: !composerReady,
						onClick: onStop,
					}
					: undefined}
				sendDisabled={!draftable || submitting || !draft.text.trim() || !composerReady}
				sending={submitting}
				typing={typing}
				unavailable={archived ? "archived" : readonly ? "readonly" : undefined}
			/>
		</section>
	);
}

export default ThreadPanel;
