/** The shared chat, grouped for reading rather than event delivery. */

import {
	Fragment,
	lazy,
	memo,
	startTransition,
	Suspense,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import type { ReactNode } from "react";
import {
	DocumentIcon,
	MessageForwardIcon,
	MessageIcon,
	SignInIcon,
	WrenchIcon,
} from "@chopin/icons";
import { parseChildDocumentPath } from "@chopin/protocol/document-url";
import { clockTime } from "@chopin/protocol/provider-wait";

import { ChopinMark, Face, openCommentThread, PLANNER_NAME, useCardMeta } from "@chopin/editor";
import { EmptyState } from "@chopin/visuals";

import { deliveryOf, failureOf } from "./delivery";
import { MessageToolbar } from "./actions/message-toolbar";
import { ReactionPills, ReactionRefusal } from "./actions/reaction-pills";
import {
	DeliveryMark,
	FailedLine,
	QueuedEditor,
	QueuedMark,
	UnconfirmedLine,
} from "./message-delivery";
import { ChatImageDocument, MessageImages } from "./image";
import { messageMenuActions } from "./message-menu-actions";
import { ChatLink, MessageMarkdown } from "./markdown";
import { plainTextOf } from "./message-copy";
import { withIntents } from "./pending-reactions";
import { ownEmoji, reactionChanges, reactionCounts } from "./reactions";
import type { ReactionCounts } from "./reactions";
import { TurnImages } from "./turn-images";
import type { Intent } from "./pending-reactions";
import { MessageMarkers } from "../conversation-plan/markers";
import type { ExcerptCorrectionAction } from "../conversation-plan/analysis-overview";
import type { CardLink } from "../conversation-plan/links";
import { displayText, group, rowsOf, workAnnouncement, workPhase } from "./model";
import { makeGroupCache } from "./group-cache";
import {
	arrivals,
	arrivedInBulk,
	earlierRows,
	FIRST_MESSAGES,
	IDLE_WAIT_MS,
	lastHeld,
	newestRows,
	rowHolding,
} from "./newest-first";
import { movedOffers, slideOffset } from "./offer-motion";
import { WorkProgress } from "./work-progress";
import { useSteadyWork } from "./steady-work";
import type { ShownWork } from "./steady-work";
import { AppRow, ResearchAvatar, SpeakerHead } from "./speaker";
import { AgentAvatar } from "./presence";
import { messageSpeaker, researchSpeaker } from "./speakers";
import type { ToolbarActions } from "./actions/message-toolbar";
import { clearSourceHighlight, highlightSource } from "../conversation-plan/source";
import { OverlayScrollbar } from "./overlay-scrollbar";
import { scrollProgress } from "./scroll-progress";
import type { ChatDestination } from "../conversation-plan/source";

/** The files of a message are drawn by code that loads when a message first has some. */
let MessageFiles = lazy(() => import("./attachments/message-files"));

/** Message analysis is a development diagnostic; the browser suite builds it in too. */
const ANALYSIS = import.meta.env.DEV || import.meta.env.VITE_MESSAGE_ANALYSIS === "on";

import type { Chat, ConversationPlan } from "@chopin/protocol";
import type { CompletedWork, Group, Message, RowMarks, WorkingTurn } from "./model";
import type { Local } from "./chronology";
import type { OfferPlace } from "./offer-motion";
import type { CardMetaStore, QuestionnaireStore } from "@chopin/editor";
import type { Transport } from "@chopin/question/react";
import { ActivityLine, DecisionPrompt } from "./decision-entry";
import { ScopedChoicePrompt } from "./scoped-choice-entry";
import { ResearchOfferCard } from "./research-offer";
import type { ResearchOfferControls } from "./research-offer";
import { researchTranscript } from "./research-transcript";
import type { ResearchTranscriptItem } from "./research-transcript";
import { CompactingRow, CompactionDivider } from "./compaction/compaction-divider";
import { ThreadSummaryRow } from "./threads/thread-summary-row";

export type TranscriptThreads = {
	summaries: Record<string, Chat.ThreadSummary>;
	openRootId?: string;
	canStart: boolean;
	onOpen: (rootId: string) => void;
	/** Who is writing in a thread, by its root (`typingWords`), said on the root's row. */
	replying?: Record<string, string>;
};

type PlanMarkers = {
	decisions?: TranscriptDecisions;
	canEdit?: boolean;
	conversationPlanJobs?: ConversationPlan.Job[];
	onCardLink?: (link: CardLink) => void;
	onAddExcerpt?: (action: ExcerptCorrectionAction) => Promise<void>;
	onRetryAnalysis?: (
		messageId: string,
		actionId: string,
		lane?: "decision" | "research",
	) => Promise<void>;
	onRetryJob?: (jobId: string) => Promise<void>;
	sourceDestination?: ChatDestination;
	conversationPlan?: ConversationPlan.State;
	researchOffers?: ResearchOfferControls;
	threads?: TranscriptThreads;
};

export type TranscriptDecisions = {
	questions: QuestionnaireStore;
	meta: CardMetaStore;
	wire?: Transport;
	connected: boolean;
	canEdit: boolean;
	onOpenCard: (questionnaireId: string) => void;
};

let gutterFormat: Intl.DateTimeFormat | undefined;

/** What a row holds, each by the key the transcript tells arrivals apart by. */
function atomsOf(item: ResearchTranscriptItem): string[] {
	if (item.kind === "messages") return item.messages.map(message => message.id);
	if (item.kind === "research") return [`research:${item.offer.id}`];
	if (item.kind === "note") return [`note:${item.id}`];
	return [item.id];
}

/** How far above the top of the pane older messages are asked for: well before the reader gets there. */
const OLDER_MARGIN_PX = 1200;

/** The time a grouped message shows in the avatar's gutter: the hour and minute alone, as Slack's. */
function clock(ts: number): string {
	gutterFormat ??= new Intl.DateTimeFormat([], { hour: "numeric", minute: "2-digit" });
	return gutterFormat.format(new Date(ts * 1000))
		.replace(/\s*[^\d:.\s]+\.?\s*$/u, "").replace(/^\s*[^\d\s]+\.?\s*/u, "");
}

const READY = /^Research is ready\. \[Open the research document\]\((\/documents\/\S+)\)\.$/;

function readyChild(text: string): string | undefined {
	let path = READY.exec(text)?.[1];
	return path ? parseChildDocumentPath(path)?.childSlug : undefined;
}

/** A GitHub pull request link a build's line names as `[#12](url)`; nothing else is a link. */
const PULL_LINK = /\[#(\d+)\]\((https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\1)\)/g;

/** A code span in a system line, such as a file a session's notice names: drawn as code, never parsed. */
const CODE_SPAN = /`([^`\n]+)`/g;

type SystemPart = string | { number: string; url: string } | { code: string };

/** Words of a system line outside its code spans, with a build's pull request links drawn as links. */
function linkParts(text: string): SystemPart[] {
	let parts: SystemPart[] = [];
	let last = 0;
	for (let match of text.matchAll(PULL_LINK)) {
		if (match.index > last) parts.push(text.slice(last, match.index));
		parts.push({ number: match[1]!, url: match[2]! });
		last = match.index + match[0].length;
	}
	if (last < text.length) parts.push(text.slice(last));
	return parts;
}

/**
 * A system line's words: its code spans drawn as code, and a build's pull request links drawn as
 * links.
 */
export function systemParts(text: string): SystemPart[] {
	let parts: SystemPart[] = [];
	let last = 0;
	for (let match of text.matchAll(CODE_SPAN)) {
		if (match.index > last) parts.push(...linkParts(text.slice(last, match.index)));
		parts.push({ code: match[1]! });
		last = match.index + match[0].length;
	}
	if (last < text.length) parts.push(...linkParts(text.slice(last)));
	return parts;
}

/**
 * A system line's words outside its code spans as `displayText` shows them, keeping the spaces that
 * part them from the code beside them. A code span is shown as written.
 */
function shownWords(words: string): string {
	let [, before, middle, after] = /^(\s*)([\s\S]*?)(\s*)$/.exec(words)!;
	return middle ? `${before}${displayText(middle!)}${after}` : words;
}

function SystemEntry(
	{ enter, item }: { enter: boolean; item: Extract<Group, { kind: "system" }> },
) {
	let readyPath = READY.exec(item.text)?.[1];
	let linked = readyPath !== undefined && parseChildDocumentPath(readyPath) !== undefined;
	// A research child's own word, that it is ready or could not be completed, is the child speaking.
	if (linked || item.text.startsWith("Research could not be completed")) {
		return (
			<AppRow avatar={<ResearchAvatar />} enter={enter} speaker={researchSpeaker(item.ts)}>
				{linked
					? (
						<MessageMarkdown
							className="break-words text-base [overflow-wrap:anywhere]"
							source={item.text}
						/>
					)
					: (
						<p className="m-0 break-words text-base text-text-secondary [overflow-wrap:anywhere]">
							{displayText(item.text)}
						</p>
					)}
			</AppRow>
		);
	}
	return (
		<div
			className="flex items-start justify-start gap-3 text-left text-text-tertiary"
			data-chat-enter={enter || undefined}
			data-chat-system
		>
			<div className="mt-0.5 shrink-0">
				{/^Build (opened|updated|finished|stopped|failed|didn’t)\b/.test(item.text)
					? <WrenchIcon aria-hidden="true" size={16} />
					: <SignInIcon aria-hidden="true" size={16} />}
			</div>
			<p className="m-0 min-w-0 break-words text-sm [overflow-wrap:anywhere]">
				{systemParts(item.text).map((part, index) =>
					typeof part === "string"
						? shownWords(part)
						: "code" in part
						? <code className="inline-code" key={index}>{part.code}</code>
						: (
							<a
								className="link tabular-nums"
								href={part.url}
								key={index}
								rel="noreferrer"
								target="_blank"
							>
								#{part.number}
							</a>
						)
				)}
				{/* Work that failed on its model provider's wait says when it ends, on this reader's clock. */}
				{item.retryAt !== undefined && ` Try again at ${clockTime(item.retryAt, Date.now())}.`}
			</p>
		</div>
	);
}

/** A document the Planner created from this one, linking to it. */
function CreatedDocumentEntry(
	{ created, enter, text }: {
		created: NonNullable<Chat.Entry["document"]>;
		enter: boolean;
		text: string;
	},
) {
	let [before, after] = splitAround(displayText(text), created.title);
	return (
		<div
			className="flex items-start justify-start gap-3 text-left text-text-tertiary"
			data-chat-created-document={created.channelId}
			data-chat-enter={enter || undefined}
			data-chat-system
		>
			<div className="mt-0.5 shrink-0">
				<DocumentIcon aria-hidden="true" size={16} />
			</div>
			<p className="m-0 min-w-0 break-words text-sm [overflow-wrap:anywhere]">
				{before}
				<ChatLink className="link" href={created.path}>{created.title}</ChatLink>
				{after}
			</p>
		</div>
	);
}

/** The words of a line before and after the first `part`, or the whole line before it. */
function splitAround(text: string, part: string): [string, string] {
	let at = text.indexOf(part);
	return at < 0 ? [`${text} `, ""] : [text.slice(0, at), text.slice(at + part.length)];
}

/** A comment sent to Chopin: what it was about and what it said, linking back to the thread. */
function CommentSystemEntry(
	{ comment, enter, onOpenChild, room }: {
		room?: string;
		comment: NonNullable<Chat.Entry["comment"]>;
		enter: boolean;
		onOpenChild?: (channelId: string) => Promise<boolean>;
	},
) {
	// A thread in a child lives in that child's editor: open it, then ask for the thread once the
	// child has synced. Thread ids are unique, so only that editor answers.
	let open = () => {
		if (!comment.channelId) return openCommentThread(comment.thread, { channel: room });
		if (!onOpenChild) return;
		void onOpenChild(comment.channelId).then(ready => {
			if (ready) openCommentThread(comment.thread, { channel: comment.channelId });
		});
	};
	return (
		<button
			className="chat-comment-notice"
			data-chat-comment={comment.thread}
			data-chat-enter={enter || undefined}
			onClick={open}
			type="button"
		>
			<span className="chat-comment-notice-head">
				<MessageForwardIcon aria-hidden="true" className="icon-first-line" size={16} />
				<span>
					Comment on <span className="chat-comment-notice-title">“{comment.excerpt}”</span> sent to
					{" "}
					{PLANNER_NAME}
				</span>
			</span>
			<span className="chat-comment-notice-body">
				<span className="chat-comment-notice-mention">@{PLANNER_NAME}</span> {comment.note}
			</span>
		</button>
	);
}

function DecisionSystemEntry(
	{ conversationPlan, decisions, item, latest }: {
		conversationPlan?: ConversationPlan.State;
		decisions: TranscriptDecisions;
		item: Extract<Group, { kind: "system" }> & { decision: NonNullable<Chat.Entry["decision"]> };
		latest: boolean;
	},
) {
	let id = item.decision.questionnaireId;
	let values = useSyncExternalStore(
		decisions.questions.subscribe,
		decisions.questions.snapshot,
		decisions.questions.snapshot,
	);
	let value = values.find(entry => entry.id === id)?.value;
	let meta = useCardMeta(decisions.meta, id);
	let entry: Chat.Entry & { decision: NonNullable<Chat.Entry["decision"]> } = {
		id: item.id,
		author: { kind: "system" },
		text: item.text,
		ts: item.ts!,
		decision: item.decision,
	};
	let props = {
		entry,
		latest,
		value,
		meta,
		wire: decisions.wire,
		connected: decisions.connected,
		canEdit: decisions.canEdit,
		onOpenCard: decisions.onOpenCard,
	};

	if (entry.decision.kind === "scoped-choice") {
		return (
			<ScopedChoicePrompt
				canEdit={decisions.canEdit}
				connected={decisions.connected}
				decision={entry.decision}
				latest={latest}
				meta={meta}
				state={conversationPlan}
				value={value}
				wire={decisions.wire}
			/>
		);
	}
	return entry.decision.kind === "prompt"
		? <DecisionPrompt {...props} />
		: <ActivityLine {...props} />;
}

/** What one's own message waiting in line for the Planner can have done to it, until its turn starts. */
export type { QueuedActions } from "./queued-actions";
import type { QueuedActions } from "./queued-actions";

/** A leading @chopin is the Planner address; the prefix is drawn from `to`, so it is not shown twice. */
let LEADING_MENTION = /^\s*@chopin\b[^\S\n]*/i;

/**
 * Memoized: a group renders again when one of its messages changes, and its other messages, which
 * `makeGroupCache` hands back as the same objects, are not drawn again with it.
 */
let MessageBody = memo(function MessageBody(
	{
		enter,
		handle,
		headed,
		intents,
		message,
		onDelete,
		onReact,
		onRetry,
		queue,
		quietFailures,
		room,
		work,
		...markers
	}: {
		enter: boolean;
		handle: string;
		headed: boolean;
		intents: readonly Intent[];
		message: Message;
		onDelete: (id: string) => void;
		onReact?: (id: string, emoji: string, on: boolean) => void;
		onRetry: (id: string) => void;
		queue?: QueuedActions;
		quietFailures: boolean;
		room?: string;
		/** What the active turn's row says, on the message that holds it. */
		work?: ShownWork;
	} & PlanMarkers,
) {
	let host = useRef<HTMLDivElement>(null);
	// Open while one's own message waiting in line has its words changed, until it is saved.
	let [editing, setEditing] = useState(false);
	// Why the server would not take one's own waiting message out, until the next try.
	let [removeFailed, setRemoveFailed] = useState<string>();
	// After the words are saved or left, focus goes back to the message's own actions.
	let closeEditor = () => {
		setEditing(false);
		requestAnimationFrame(() =>
			(host.current?.querySelector<HTMLElement>('[aria-label="Message actions"]') ?? host.current)
				?.focus()
		);
	};
	let toPlanner = message.to === "planner" && message.author.kind === "member";
	let lead = toPlanner ? LEADING_MENTION.exec(message.text)?.[0].length ?? 0 : 0;
	let text = toPlanner ? message.text.slice(lead) : message.text;
	let references = lead
		? message.references?.filter(item => item.start >= lead)
			.map(item => ({ ...item, start: item.start - lead, end: item.end - lead }))
		: message.references;
	if (
		!toPlanner && !displayText(text) && message.author.kind === "member"
		&& !message.attachments?.length
	) text = `Ask ${PLANNER_NAME}`;
	// Only the sender sees that a message is still only in their browser, or that the server refused it.
	let own = message.author.kind === "member" && message.author.handle === handle;
	let delivery = own ? deliveryOf(message) : undefined;
	let threadSummary = markers.threads?.summaries[message.id];
	let threadReplying = markers.threads?.replying?.[message.id];
	let rootOpen = markers.threads?.openRootId === message.id;
	let threads = markers.threads;
	let canThread = !!threads
		&& (!!threadSummary || threads.canStart)
		&& !message.streaming && delivery === undefined;
	let menu = messageMenuActions(message, handle, quietFailures, !!markers.canEdit);
	let changeable = !!queue && menu.edit;
	let removable = !!queue && menu.cancel;
	// A message that started, or left the line, while it was open is no longer edited.
	if (editing && !changeable) setEditing(false);
	let actions = useRef<ToolbarActions>(null!);
	actions.current = {
		plain: () => plainTextOf(text, references, toPlanner ? "@chopin" : undefined),
		react: (emoji, on) => onReact?.(message.id, emoji, on),
		delete: () => onDelete(message.id),
		retry: () => onRetry(message.id),
		thread: () => threads?.onOpen(message.id),
		edit: () => setEditing(true),
		cancel: () => {
			setRemoveFailed(undefined);
			queue?.cancel(message.id, message.fromThread).catch((error: Error) =>
				setRemoveFailed(error.message || "The server turned it down.")
			);
		},
	};
	let shown = withIntents(message.reactions, intents, message.id, handle);
	let openPicker = useRef<() => void>(undefined);
	// What the pills last showed, so a pill that appears or a count that changes, and only that, moves.
	let drawnReactions = useRef<ReactionCounts | undefined>(undefined);
	let reactionMotion = reactionChanges(drawnReactions.current, shown.reactions);
	useEffect(() => {
		drawnReactions.current = reactionCounts(shown.reactions);
	});

	return (
		<ChatImageDocument value={room}>
			<MessageImages
				sender={{
					// The viewer names who sent it and how long ago, as Slack's does.
					name: messageSpeaker({ author: message.author }).name,
					...(message.ts === undefined ? {} : { ts: message.ts }),
					face: message.author.kind === "agent"
						? <ChopinMark circle />
						: <Face decorative handle={message.author.handle} size={36} titled={false} />,
				}}
			>
				<div
					className="chat-message-body relative"
					data-chat-enter={enter || undefined}
					data-chat-headed={headed || undefined}
					data-chat-source={markers.sourceDestination?.source.messageId === message.id || undefined}
					data-chat-message-id={message.id}
					data-chat-raw={message.text}
					data-thread-root-open={rootOpen || undefined}
					ref={host}
					data-chat-state={message.working
						? "working"
						: message.workDisconnected
						? "disconnected"
						: undefined}
				>
					{!headed && message.ts !== undefined && (
						<span aria-hidden="true" className="chat-gutter-time tabular-nums">
							{clock(message.ts)}
						</span>
					)}
					{(message.working || message.workDisconnected || !!message.tools?.length) && (
						<WorkProgress
							decisions={markers.decisions}
							active={!!message.working}
							disconnected={!!message.workDisconnected}
							fresh={!!work?.fresh}
							phase={work?.phase}
							tools={message.tools ?? []}
						/>
					)}
					{markers.sourceDestination?.source.messageId === message.id && (
						<span
							aria-hidden="true"
							className="chat-source-tint"
							key={markers.sourceDestination.token}
						/>
					)}
					{editing && queue && (
						<QueuedEditor
							onCancel={closeEditor}
							onSave={async words => {
								await queue.edit(message.id, words, message.fromThread);
								closeEditor();
							}}
							text={text}
						/>
					)}
					{!editing && (text || toPlanner) && (
						<div className="flex items-start gap-1">
							<div className="min-w-0 flex-1" data-chat-message-text>
								<MessageMarkdown
									className="break-words text-chat-body [overflow-wrap:anywhere]"
									mention={toPlanner ? "@chopin" : undefined}
									references={references}
									source={text}
									streaming={!!message.streaming}
								/>
								{message.streaming && <span className="ml-0.5">▍</span>}
							</div>
							{delivery && delivery !== "failed" && <DeliveryMark mark={delivery} />}
							{!delivery && message.queued && (
								<QueuedMark queued={message.queued} sent={message.ts} />
							)}
						</div>
					)}
					<TurnImages images={message.images} refused={message.refusedImages} />
					{!!message.attachments?.length && room && (
						<Suspense fallback={null}>
							<MessageFiles channelId={room} files={message.attachments} />
						</Suspense>
					)}
					{menu.retry && <FailedLine reason={failureOf(message)} />}
					{removeFailed && removable && (
						<p className="chat-queued-editor-error" role="alert">
							Couldn't remove it from the queue. {removeFailed}
						</p>
					)}
					{message.unconfirmed && !message.echo && (
						<UnconfirmedLine
							onSendAgain={own && queue ? () => queue.sendAgain(text) : undefined}
						/>
					)}
					{shown.reactions.length > 0 && (
						<ReactionPills
							counted={reactionMotion.counted}
							entered={reactionMotion.entered}
							handle={handle}
							onAdd={onReact ? () => openPicker.current?.() : undefined}
							onToggle={(emoji, on) => onReact?.(message.id, emoji, on)}
							pending={shown.pending}
							reactions={shown.reactions}
						/>
					)}
					{shown.refusal && <ReactionRefusal text={shown.refusal} />}
					{(threadSummary || threadReplying) && markers.threads && (
						<ThreadSummaryRow
							onOpen={markers.threads.onOpen}
							replying={threadReplying}
							rootId={message.id}
							summary={threadSummary}
						/>
					)}
					<MessageToolbar
						actions={actions}
						canCancel={removable}
						canDelete={menu.delete}
						canEdit={changeable && !editing}
						canRetry={menu.retry}
						host={host}
						markdown={message.text}
						openPicker={openPicker}
						reactable={!!onReact}
						reacted={ownEmoji(shown.reactions, handle)}
						thread={canThread ? message.id : undefined}
					/>
					{ANALYSIS && markers.onCardLink && markers.onRetryAnalysis && (
						<MessageMarkers
							canEdit={!!markers.canEdit}
							messageId={message.id}
							messageText={message.text}
							jobs={markers.conversationPlanJobs}
							onCard={markers.onCardLink}
							onAddExcerpt={markers.onAddExcerpt}
							onRetry={markers.onRetryAnalysis}
							onRetryJob={markers.onRetryJob}
							state={markers.conversationPlan}
						/>
					)}
				</div>
			</MessageImages>
		</ChatImageDocument>
	);
});

let MessageGroup = memo(function MessageGroup(
	{
		enter,
		entering,
		group: item,
		handle,
		intents,
		onDelete,
		onReact,
		onRetry,
		queue,
		quietFailures,
		room,
		work,
		...markers
	}: {
		/** The whole group entered; `entering` holds messages that joined it later. */
		room?: string;
		/** What the active turn's row says, for the group that holds it. */
		work?: ShownWork;
		enter: boolean;
		entering: ReadonlySet<string>;
		group: Extract<ResearchTranscriptItem, { kind: "messages" }>;
		handle: string;
		intents: readonly Intent[];
		onDelete: (id: string) => void;
		onReact?: (id: string, emoji: string, on: boolean) => void;
		onRetry: (id: string) => void;
		queue?: QueuedActions;
		quietFailures: boolean;
	} & PlanMarkers,
) {
	let first = item.messages[0]!;
	let active = item.messages.find(message => message.working);
	let speaker = messageSpeaker({
		author: item.author,
		ts: first.ts,
		activeTs: active?.ts,
	});

	return (
		<div
			className="flex gap-2"
			data-chat-enter={enter || undefined}
			data-chat-entry
			data-speaker-kind={speaker.kind}
		>
			<div className="w-9 shrink-0" data-chat-avatar="">
				{item.continued
					? null
					: item.author.kind === "agent"
					? <AgentAvatar />
					: <Face decorative handle={item.author.handle} size={36} titled={false} />}
			</div>
			<div
				className={`flex min-w-0 flex-1 flex-col gap-1 ${item.continued ? "" : "-mt-0.5"}`}
			>
				{!item.continued && <SpeakerHead speaker={speaker} />}
				{item.messages.map((message, index) => (
					<MessageBody
						headed={index === 0 && !item.continued}
						intents={intents}
						onReact={onReact}
						enter={entering.has(message.id)}
						decisions={markers.decisions}
						canEdit={markers.canEdit}
						conversationPlanJobs={markers.conversationPlanJobs}
						onCardLink={markers.onCardLink}
						onAddExcerpt={markers.onAddExcerpt}
						onRetryAnalysis={markers.onRetryAnalysis}
						onRetryJob={markers.onRetryJob}
						conversationPlan={markers.conversationPlan}
						researchOffers={markers.researchOffers}
						sourceDestination={markers.sourceDestination}
						threads={markers.threads}
						handle={handle}
						key={message.id}
						message={message}
						onDelete={onDelete}
						onRetry={onRetry}
						queue={queue}
						quietFailures={quietFailures}
						room={room}
						work={message.working ? work : undefined}
					/>
				))}
			</div>
		</div>
	);
});

let noop = () => {};
let NO_INTENTS: readonly Intent[] = [];
let NONE_ENTERING: ReadonlySet<string> = new Set();

/**
 * A thread's root at the head of its panel: the row Chat draws for it, with its toolbar and its
 * reactions, and no Reply in thread, since it is that thread.
 */
export function ThreadRoot(
	{ entry, handle, intents, onReact, room }: {
		entry: Chat.Entry;
		handle: string;
		intents: readonly Intent[];
		onReact: (id: string, emoji: string, on: boolean) => void;
		room: string;
	},
) {
	// The thread's own root is always drawn here, whatever it says.
	let item = useMemo(
		() => group([entry], undefined, [], undefined, [], { threads: new Set([entry.id]) })[0],
		[entry],
	);
	if (item?.kind !== "messages") return null;
	return (
		<MessageGroup
			enter={false}
			entering={NONE_ENTERING}
			group={item}
			handle={handle}
			intents={intents}
			onDelete={noop}
			onReact={onReact}
			onRetry={noop}
			quietFailures={false}
			room={room}
		/>
	);
}

/**
 * Memoized: Chat renders again with every key typed in its composer, and a long transcript is
 * hundreds of messages that the key does not change.
 */
type ReadingPlace = { id: string; top: number };

/** The message at the top of the pane, and how far below the pane's top it starts. */
function readingPlace(element: HTMLElement): ReadingPlace | undefined {
	let pane = element.getBoundingClientRect();
	if (!pane.height) return undefined;
	let hit = element.ownerDocument.elementFromPoint(pane.left + pane.width / 2, pane.top + 1);
	let row = hit?.closest<HTMLElement>("[data-chat-message-id]")
		?? [...element.querySelectorAll<HTMLElement>("[data-chat-message-id]")]
			.find(item => item.getBoundingClientRect().bottom > pane.top);
	let id = row?.dataset.chatMessageId;
	return row && id ? { id, top: row.getBoundingClientRect().top - pane.top } : undefined;
}

/** How far down the pane the message at `place` has moved since it was there, if it still is. */
function movedSince(element: HTMLElement, place: ReadingPlace): number | undefined {
	let row = element.querySelector(`[data-chat-message-id="${CSS.escape(place.id)}"]`);
	return row
		? row.getBoundingClientRect().top - element.getBoundingClientRect().top - place.top
		: undefined;
}

export let Transcript = memo(function Transcript(
	{
		active,
		canEdit,
		compacting,
		compactions,
		completedWork,
		conversationPlan,
		conversationPlanJobs,
		decisions,
		empty,
		researchOffers,
		emptyHint,
		entries,
		handle,
		lead,
		local,
		note,
		live,
		older = false,
		onOlder,
		settled,
		label = "Messages",
		onCardLink,
		onAddExcerpt,
		onOpenChild,
		room,
		onDelete = noop,
		onReact,
		reactionIntents = NO_INTENTS,
		onRetry = noop,
		queue,
		quietFailures = false,
		onRetryAnalysis,
		onRetryJob,
		sourceDestination,
		onSourceShown,
		suspendedWork,
		threads,
		working,
	}: {
		active: boolean;
		canEdit?: boolean;
		compacting?: boolean;
		compactions?: Chat.CompactionRecord[];
		completedWork?: CompletedWork[];
		conversationPlan?: ConversationPlan.State;
		conversationPlanJobs?: ConversationPlan.Job[];
		lead?: ReactNode;
		/** What only this browser has: messages still sending, and notices under a send. */
		local?: readonly Local[];
		/** chopin's ephemeral note to this person, drawn where its time puts it among the rest. */
		note?: { id: string; ts: number; row: ReactNode };
		threads?: TranscriptThreads;
		onCardLink?: (link: CardLink) => void;
		onAddExcerpt?: (action: ExcerptCorrectionAction) => Promise<void>;
		onOpenChild?: (channelId: string) => Promise<boolean>;
		room?: string;
		onRetryAnalysis?: (
			messageId: string,
			actionId: string,
			lane?: "decision" | "research",
		) => Promise<void>;
		onRetryJob?: (jobId: string) => Promise<void>;
		decisions?: TranscriptDecisions;
		empty?: string;
		emptyHint?: { planner: boolean; references: boolean; automatic?: boolean };
		researchOffers?: ResearchOfferControls;
		entries: Chat.Entry[];
		handle: string;
		/** False until the current connection's history has arrived. */
		live?: boolean;
		/** Chat holds older messages than these, which a page brings (`history-pages.ts`). */
		older?: boolean;
		/** Asked for more of them: the reader is near the top, with every row mounted. */
		onOlder?: () => void;
		/** How many asks for older messages are over, each applied or turned away (`useHistoryPages`). */
		settled?: number;
		/** What the messages are called as a region: a thread's are its own. */
		label?: string;
		/** Drop a message the server refused. */
		onDelete?: (id: string) => void;
		onReact?: (id: string, emoji: string, on: boolean) => void;
		reactionIntents?: readonly Intent[];
		/** Send a message that could not be sent again. */
		onRetry?: (id: string) => void;
		/** Change or take out one's own message waiting in line for the Planner. */
		queue?: QueuedActions;
		/** The page's connection banner shows: a message's "Couldn't send" gives way to it, and is back with the connection. */
		quietFailures?: boolean;
		suspendedWork?: CompletedWork;
		working?: WorkingTurn;
		sourceDestination?: ChatDestination;
		/** The message `sourceDestination` names is shown, scrolled to and marked. */
		onSourceShown?: (token: number) => void;
	},
) {
	let scroller = useRef<HTMLDivElement>(null);
	let stack = useRef<HTMLDivElement>(null);
	let pinned = useRef(true);
	// Growth follows only a reader resting on the last line, not one a few pixels up.
	let flush = useRef(true);
	// The reader is following the newest line: true from the last time they were near it until they
	// scroll up. Unlike `pinned` it does not give way when a row grows under them, which lengthens the
	// distance without their having moved.
	let follow = useRef(true);
	// How far along the pane the reader last was: the scroll timeline's progress, taken for the offset
	// and the height the frame has (the observer's range can be a layout behind just after Chat itself
	// scrolled to the newest line), and the top, for a browser with no scroll timelines and the scrolls
	// before the observer first answers. Each is compared only with its own kind.
	let scrolledTo = useRef<{ progress?: number; top: number }>({ top: 0 });
	// The message at the top of the pane as of the reader's last scroll near the top, a jump, or the
	// last commit or change of size near the top; and how far down the pane last was. Keeping the
	// reader's place scrolls by just the height put above them, which leaves every row below it where it
	// was in the pane, so a note stays good through it.
	let noted = useRef<ReadingPlace | undefined>(undefined);
	let lastTop = useRef(Infinity);
	// The messages are a stop for the keyboard while there is something to scroll, and while focused,
	// so focus is not dropped mid-read: an empty Chat leaves Tab going on to the composer. Coming to
	// them changes nothing, so it renders nothing. `scrollable` is how far they can scroll, from the
	// observer below.
	let [tabStop, setTabStop] = useState(false);
	let scrollable = useRef(0);
	// How far the transcript can scroll, from its resize observer, and how far it has, from its scroll
	// timeline; undefined until the observer has answered, or where there are no scroll timelines.
	let scrollRange = useRef<number>(undefined);
	let scrollProgressOf = useRef<() => number>(undefined);
	// Whether the pointer is on a message. The message it is on shows its toolbar, and a message with
	// the keyboard's focus gives way to it; the transcript says so to the stylesheet only while a
	// message has that focus, the one time it changes anything, since saying it restyles every message.
	let pointing = useRef(false);
	let markPointing = (element: HTMLElement) => {
		let focused = document.activeElement;
		let on = pointing.current && !!focused && element.contains(focused)
			&& !!focused.closest(".chat-message-body") && focused.matches(":focus-visible");
		if (element.hasAttribute("data-chat-pointing") !== on) {
			element.toggleAttribute("data-chat-pointing", on);
		}
	};
	// The animation frame in which the transcript next moves to its newest line.
	let pin = useRef(0);
	let previous = useRef<
		{
			groups: Set<string>;
			atoms: Set<string>;
			planned: boolean;
			keys: Map<string, string>;
			live: boolean;
		}
	>(undefined);
	let entered = useRef(new Set<string>());
	let places = useRef(new Map<string, OfferPlace>());
	let stamp = useRef(0);
	let offered = useRef(false);
	let sourceOwner = useRef({});
	let offers = researchOffers ? conversationPlan?.researchOffers : undefined;
	// The same rows while the transcript does not change, so a row already mounted is not rendered
	// again when older ones are mounted above it; and when it does change, the same objects for every
	// message and group that did not, so only the rows that changed render (`group-cache.ts`).
	let noteId = note?.id;
	let noteTs = note?.ts;
	// What a row draws besides its message: its thread, and the reactions this browser holds for it.
	// Kept as text, so the rows are grouped again only when one of these changes.
	let threadRoots = threads
		? [
			...new Set([
				...Object.keys(threads.summaries),
				...Object.keys(threads.replying ?? {}),
				...threads.openRootId === undefined ? [] : [threads.openRootId],
			]),
		].sort().join("\n")
		: "";
	let reacted = [...new Set(reactionIntents.map(intent => intent.id))].map(id => {
		let shown = withIntents(
			entries.find(item => item.id === id)?.reactions,
			reactionIntents,
			id,
			handle,
		);
		return `${id}\t${shown.reactions.length > 0 || !!shown.refusal}`;
	}).join("\n");
	let marks = useMemo<RowMarks>(() => ({
		threads: new Set(threadRoots ? threadRoots.split("\n") : []),
		reactions: new Map(
			reacted
				? reacted.split("\n").map(line => {
					let [id, shows] = line.split("\t");
					return [id!, shows === "true"];
				})
				: [],
		),
	}), [threadRoots, reacted]);
	let [groupCached] = useState(() => makeGroupCache());
	let { groups, rowOf } = useMemo(() => {
		let grouped = groupCached(entries, working, completedWork, suspendedWork, [
			...local ?? [],
			...noteId === undefined || noteTs === undefined
				? []
				: [{ kind: "note" as const, id: noteId, ts: noteTs }],
		], marks);
		let rows = rowsOf(entries, grouped);
		return { groups: researchTranscript(grouped, offers ?? [], rows), rowOf: rows };
	}, [
		groupCached,
		entries,
		working,
		completedWork,
		suspendedWork,
		offers,
		local,
		noteId,
		noteTs,
		marks,
	]);
	let messages = groups.flatMap(item => item.kind === "messages" ? item.messages : []);
	// A turn keeps one row from its placeholder through completion, so it enters once.
	let turns = new Map(
		[...completedWork ?? [], ...suspendedWork ? [suspendedWork] : []].map(work => [
			work.anchorId,
			work.turnId,
		]),
	);
	// A source jumped to is shown at its message's row, or the row before it if it draws none.
	let sourceRow = sourceDestination && rowOf.get(sourceDestination.source.messageId);
	let destination = useMemo(
		() =>
			sourceDestination && sourceRow && sourceRow !== sourceDestination.source.messageId
				? { ...sourceDestination, source: { ...sourceDestination.source, messageId: sourceRow } }
				: sourceDestination,
		[sourceDestination, sourceRow],
	);
	let before = previous.current;
	let used = new Set<string>();
	let keyed = groups.map(item => {
		if (item.kind === "research") return { item, key: `research:${item.offer.id}` };
		if (item.kind === "system") return { item, key: item.id };
		if (item.kind === "note") return { item, key: `note:${item.id}` };
		let first = item.messages[0]!;
		let turn = first.working ? working?.id : turns.get(first.id);
		if (turn) return { item, key: `turn:${turn}` };
		// A row keeps its key when older messages of its speaker join it above (a page), so it is not
		// mounted again under the reader.
		let kept = item.messages.map(message => before?.keys.get(message.id))
			.find(key => key?.startsWith("sent-") && !used.has(key));
		let key = kept ?? `sent-${first.id}`;
		while (used.has(key)) key += "'";
		used.add(key);
		return { item, key };
	});
	let rowAtoms = keyed.map(({ item }) => atomsOf(item));
	let flat = rowAtoms.flat();
	let atoms = new Set(flat);
	let entering = new Set(before ? flat.filter(atom => !before.atoms.has(atom)) : []);
	// What was held, and what is new above it (a page) and after it (said since), one render may
	// bring both.
	let heldUntil = before ? lastHeld(flat, before.atoms) : -1;
	let arrived = before ? arrivals(flat, before.atoms, entering) : { above: 0, after: atoms.size };
	// History, reconnects and document switches arrive in bulk; only live arrivals move. A history
	// comes in the very render that makes the transcript live, so only what comes once it already
	// was is an arrival: a history of a few messages is not news.
	let animate = !!live && !!before?.live && entering.size <= 3;
	// Marks stay for the row's lifetime: dropping one on the next render would cut its fade short.
	if (animate) {
		for (let { item, key } of keyed) {
			if (!before!.groups.has(key)) {
				if (item.kind !== "research" || before!.planned) entered.current.add(`row:${key}`);
			} else if (item.kind === "messages") {
				for (let message of item.messages) {
					if (entering.has(message.id)) entered.current.add(message.id);
				}
			}
		}
	}
	let enters = (key: string) => entered.current.has(`row:${key}`);
	// The oldest rows not mounted yet (`newest-first.ts`). A transcript that arrives in bulk mounts
	// its newest screenful with the document, and the rest in the steps below, once it has painted.
	let sizes = keyed.map(({ item }) => item.kind === "messages" ? item.messages.length : 1);
	// The first row mounted is found by the message it holds (`first`), so rows a page puts above it
	// leave every row mounted where it is: a page never unmounts a row.
	let [mounting, setMounting] = useState<{ bulk?: Chat.Entry[]; from: number; first?: string }>({
		from: 0,
	});
	let from = rowHolding(rowAtoms, mounting.first, mounting.from);
	// The row a link's message is drawn at (`destination`): one that draws nothing has none of its own.
	let target = destination?.source.messageId;
	// Set once for each arrival, from the render that finds it; a live message changes nothing.
	if (mounting.bulk !== entries && arrivedInBulk(arrived.after)) {
		// A history, a reconnect's or another document's, mounts its newest rows first.
		from = newestRows(sizes, FIRST_MESSAGES);
		setMounting({ bulk: entries, from, first: rowAtoms[from]?.[0] });
	} else if (mounting.bulk !== entries && arrived.above > 0) {
		// Older messages a page brought go above the rows mounted, which stay mounted and where the
		// reader sees them; the new rows mount in the steps below, down to a message a link waits for.
		from = rowHolding(rowAtoms, mounting.first ?? flat.find(atom => before!.atoms.has(atom)), from);
		// A screenful above it too, so it is shown in the middle of the pane, not at its very top.
		let linked = target === undefined ? -1 : rowAtoms.findIndex(row => row.includes(target));
		if (linked >= 0 && linked < from) {
			from = newestRows(sizes.slice(0, linked + 1), FIRST_MESSAGES);
		}
		setMounting({ bulk: entries, from, first: rowAtoms[from]?.[0] });
	}
	// Where the reader is, taken before rows are put above them (a step mounting older rows, or a page
	// whose messages join the first row), and kept after: the browser keeps it only while the pane is
	// scrolled away from its very top, and not at all at the top, where a page lands.
	// The place is read from the rows on screen, so it is kept only for the commit that follows them
	// (`commits` counts what is on screen): one read in a render that was dropped is not used later.
	let firstMounted = rowAtoms[from]?.[0];
	let shownFirst = useRef<string | undefined>(undefined);
	let commits = useRef(0);
	let place = useRef<(ReadingPlace & { commit: number }) | undefined>(undefined);
	if (
		active && scroller.current && place.current?.commit !== commits.current
		&& (arrived.above > 0
			|| (shownFirst.current !== undefined && firstMounted !== shownFirst.current))
	) {
		let read = readingPlace(scroller.current);
		place.current = read && { ...read, commit: commits.current };
	}
	useLayoutEffect(() => {
		shownFirst.current = firstMounted;
		let kept = place.current?.commit === commits.current ? place.current : undefined;
		place.current = undefined;
		commits.current++;
		let element = scroller.current;
		if (!kept || !element) return;
		let moved = movedSince(element, kept);
		if (moved === undefined || Math.abs(moved) < 1) return;
		element.scrollTop += moved;
		lastTop.current = element.scrollTop;
	});
	useEffect(() => {
		if (from === 0) return;
		let idle: number | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let step = () => {
			startTransition(() => {
				let next = earlierRows(sizes, from);
				setMounting(current => ({ ...current, from: next, first: rowAtoms[next]?.[0] }));
			});
		};
		// After the frame that paints what is mounted, and then when the page is idle, so a step
		// does not hold up what the reader does next. A browser without idle callbacks takes the
		// next task.
		let frame = requestAnimationFrame(() => {
			if (typeof requestIdleCallback === "function") {
				idle = requestIdleCallback(step, { timeout: IDLE_WAIT_MS });
			} else timer = setTimeout(step);
		});
		return () => {
			cancelAnimationFrame(frame);
			if (idle !== undefined) cancelIdleCallback(idle);
			clearTimeout(timer);
		};
		// `sizes` and `rowAtoms` are new with each render and read only for the rows above `from`,
		// which later messages do not change; a page above changes `from`.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [from]);
	let readySubscribe = useCallback(
		(listener: () => void) => researchOffers?.store.subscribe(listener) ?? (() => {}),
		[researchOffers?.store],
	);
	// A ready request linked from a visible offer card already says so there.
	let readySnapshot = () =>
		groups.flatMap(item => {
			if (item.kind !== "research") return [];
			let id = researchOffers?.links[item.offer.id]?.researchRequestId;
			let slug = id ? researchOffers?.store.get(id)?.child?.slug : undefined;
			return slug ? [slug] : [];
		}).join("\n");
	let readySlugs = useSyncExternalStore(readySubscribe, readySnapshot, readySnapshot);
	let announced = new Set(readySlugs ? readySlugs.split("\n") : []);
	let currentWork = messages.find(message => message.working);
	let reported = currentWork
		? workPhase(
			currentWork.tools ?? [],
			!!currentWork.workStreaming || !!currentWork.streaming,
			true,
			!!currentWork.workResponseSeen,
		)
		: undefined;
	// One settled phase for the row and for what a screen reader hears of it, so the two agree.
	let work = useSteadyWork(working && reported ? { turn: working.id, phase: reported } : undefined);
	let announcement = "";
	if (work) announcement = workAnnouncement(work.phase);
	else if (suspendedWork) {
		let hasDetails = !!messages.find(message => message.id === suspendedWork.anchorId)?.tools
			?.length;
		announcement = hasDetails
			? `${PLANNER_NAME} connection lost. Work details remain available.`
			: `${PLANNER_NAME} connection lost.`;
	} else if (completedWork?.length) {
		let anchorId = completedWork.at(-1)?.anchorId;
		let hasDetails = !!messages.find(message => message.id === anchorId)?.tools?.length;
		announcement = hasDetails
			? `${PLANNER_NAME} turn ended. Work details remain available.`
			: `${PLANNER_NAME} turn ended.`;
	}
	let latestPrompt = new Map<string, string>();
	let latestScoped = new Map<string, string>();
	for (let entry of entries) {
		if (entry.decision?.kind === "prompt") {
			latestPrompt.set(entry.decision.questionnaireId, entry.id);
		}
		if (entry.decision?.kind === "scoped-choice") {
			latestScoped.set(entry.decision.proposalId, entry.id);
		}
	}

	useLayoutEffect(() => {
		// Your own message always comes into view, wherever you had scrolled: one said now, after what
		// was held, not one of yours a page of older messages brought above.
		let position = new Map(flat.map((atom, index) => [atom, index]));
		if (
			messages.some(message =>
				entering.has(message.id) && message.author.kind === "member"
				&& message.author.handle === handle && (position.get(message.id) ?? -1) > heldUntil
			)
		) {
			pinned.current = true;
			follow.current = true;
		}
		// Rows that arrived behind a hidden Chat (the phone tab) are not news when it opens. Only a
		// row carrying a mark can be told apart from news, so with none the question is not asked: it
		// forces a layout, and this runs after every render.
		if (entered.current.size > 0 && (!active || !scroller.current?.getClientRects().length)) {
			entered.current.clear();
			for (let row of stack.current?.querySelectorAll("[data-chat-enter]") ?? []) {
				row.removeAttribute("data-chat-enter");
			}
		}
		let rows = new Set(keyed.map(entry => entry.key));
		previous.current = {
			groups: rows,
			atoms,
			planned: !!conversationPlan,
			keys: new Map(keyed.flatMap(({ key }, index) => rowAtoms[index]!.map(atom => [atom, key]))),
			live: !!live,
		};
		for (let mark of entered.current) {
			if (!atoms.has(mark) && !rows.has(mark.slice(4))) entered.current.delete(mark);
		}
	});

	// Where every offer card is painted now, content-relative so the reader's own scrolling is not
	// motion. Every read comes before the map is replaced.
	let stampOffers = useCallback(() => {
		let element = scroller.current;
		// A transcript that has never had an offer card has nothing to look for on every resize.
		if (!element || (!offered.current && places.current.size === 0)) return;
		let cards = [...element.querySelectorAll<HTMLElement>("[data-chat-placement]")];
		let top = element.getBoundingClientRect().top;
		let scrolled = element.scrollTop;
		places.current = new Map(
			cards.map(card => [card.dataset.chatOffer!, {
				at: card.dataset.chatPlacement!,
				top: card.getBoundingClientRect().top - top + scrolled,
			}]),
		);
	}, []);

	// An offer that follows a newer message slides from where it was last painted rather than
	// teleporting. Only a change of which card follows which message can start a slide, so that, and
	// nothing else, is what this waits for. Where the cards are painted is kept current by the
	// observer below and by the frame after each change.
	let offerPlacements = keyed.flatMap(({ item }) =>
		item.kind === "research"
			? [
				`${item.offer.id}@${
					item.offer.workflow?.placementMessageId ?? item.offer.source.messageId
				}`,
			]
			: []
	).join("\n");
	offered.current = offerPlacements !== "";
	useLayoutEffect(() => {
		let element = scroller.current;
		if (!element) return;
		// Which cards follow a different message is read from their attributes, before anything is
		// measured, and only those cards are measured and moved.
		let moved = movedOffers(
			[...element.querySelectorAll<HTMLElement>("[data-chat-placement]")].map(card => ({
				card,
				offer: card.dataset.chatOffer!,
				placement: card.dataset.chatPlacement!,
			})),
			places.current,
		);
		if (moved.length > 0 && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
			let scrolled = element.scrollTop;
			if (active && pinned.current) element.scrollTop = element.scrollHeight;
			// A running slide is cancelled so that the card is measured where it now is. Then every
			// read for every card, one layout in all, and only then the writes.
			for (let { card } of moved) for (let running of card.getAnimations()) running.cancel();
			let top = element.getBoundingClientRect().top;
			let slides: { card: HTMLElement; offset: number; duration: string; easing: string }[] = [];
			for (let { card, offer } of moved) {
				let offset = slideOffset(
					places.current.get(offer)!,
					scrolled,
					card.getBoundingClientRect().top - top,
				);
				if (Math.abs(offset) < 1) continue;
				let tokens = getComputedStyle(card);
				slides.push({
					card,
					offset,
					duration: tokens.getPropertyValue("--acc-expand").trim(),
					easing: tokens.getPropertyValue("--motion-move"),
				});
			}
			for (let { card, duration, easing, offset } of slides) {
				card.animate([{ transform: `translateY(${offset}px)` }, { transform: "none" }], {
					duration: parseFloat(duration) * (duration.endsWith("ms") ? 1 : 1000),
					easing,
				});
			}
		}
		stamp.current = requestAnimationFrame(stampOffers);
		return () => cancelAnimationFrame(stamp.current);
	}, [active, offerPlacements, stampOffers]);

	// A render that changes what is drawn (the rows, the work row, cards, the loader, a divider) may
	// grow a row, so it keeps a reader near the bottom on the newest line; one that changes nothing
	// drawn (a tab stop) moves nobody. Whether the reader is following is decided here, before the
	// render's growth can move them; the move waits for the animation frame. `scrollHeight` asks the
	// browser to lay the page out, and read in the commit that has just changed the transcript it made
	// the layout twice for a render that came after another in the same task: once for the read, once
	// for the frame. In the frame one render or twenty make it once, and the frame's own layout serves
	// it.
	useLayoutEffect(() => {
		if (!active || !follow.current) return;
		cancelAnimationFrame(pin.current);
		pin.current = requestAnimationFrame(() => {
			let element = scroller.current;
			if (element && follow.current) element.scrollTop = element.scrollHeight;
		});
	}, [
		active,
		groups,
		from,
		lead,
		older,
		reactionIntents,
		decisions,
		conversationPlan,
		conversationPlanJobs,
		compactions,
		compacting,
		empty,
		quietFailures,
	]);
	useEffect(() => () => cancelAnimationFrame(pin.current), []);

	// How far the transcript can scroll: its stack and its padding past what shows of it, from the
	// observer's entries, as the overlay scrollbar counts it, so a scroll step asks for no layout.
	// Whether the messages are a tab stop follows it. Near the top, a size that changed may have moved
	// the message noted there with no scroll (a row above it grown at the very top, where the browser
	// keeps no place), so it is noted again, as laid out now.
	useLayoutEffect(() => {
		let element = scroller.current;
		let inner = stack.current;
		if (!element || !inner) return;
		scrollProgressOf.current = scrollProgress(element);
		let shown: number | undefined;
		let padding = 0;
		let content: number | undefined;
		let observer = new ResizeObserver(entries => {
			for (let entry of entries) {
				let block = entry.borderBoxSize[0]?.blockSize ?? entry.contentRect.height;
				if (entry.target === element) {
					shown = block;
					padding = block - (entry.contentBoxSize[0]?.blockSize ?? entry.contentRect.height);
				} else content = block;
			}
			if (shown === undefined || content === undefined) return;
			scrollable.current = Math.max(0, Math.round(padding + content - shown));
			if (scrollProgressOf.current) scrollRange.current = scrollable.current;
			setTabStop(scrollable.current > 1 || element.ownerDocument.activeElement === element);
			if (noted.current && element.scrollTop <= OLDER_MARGIN_PX) {
				noted.current = readingPlace(element);
			}
		});
		observer.observe(element, { box: "border-box" });
		observer.observe(inner, { box: "border-box" });
		return () => {
			observer.disconnect();
			scrollRange.current = undefined;
			scrollProgressOf.current = undefined;
		};
	}, []);

	// Rows grow after they mount (streaming, work details, offer cards) and the pane resizes
	// (phone keyboard, composer, window); a reader at the bottom stays on the newest line.
	useLayoutEffect(() => {
		let element = scroller.current;
		if (!active || !element || !stack.current) return;
		let observer = new ResizeObserver(() => {
			if (flush.current) element.scrollTop = element.scrollHeight;
			// Layout is current here, so reading the cards forces nothing.
			stampOffers();
		});
		observer.observe(stack.current);
		observer.observe(element);
		return () => observer.disconnect();
	}, [active, stampOffers]);

	// Near the top of what is held, with every row mounted, the reader is shown older messages: asked
	// for again after each page, for as long as the reader stays near the top.
	let olderRow = useRef<HTMLParagraphElement>(null);
	let nearTop = useRef(false);
	let mountedAll = from === 0;
	// At most one page for each thing the reader does to go up (a scroll up of their own, a turn of the
	// wheel, a press, a touch, or a key that goes up from the very top): one that lands, its rows put
	// above the reader, does not ask for the next by itself. A page that brought nothing to draw is
	// not one, and a pane too short to scroll, where the reader can do nothing, asks.
	let armed = useRef(true);
	let askedFirst = useRef<string | undefined>(undefined);
	let olderNow = useRef(() => {});
	olderNow.current = () => {
		if (!nearTop.current || !mountedAll || !older) return;
		let element = scroller.current;
		if (!armed.current && element && element.scrollHeight > element.clientHeight + 1) return;
		// The observer says so a frame late: rows put above since may have taken the reader away.
		let row = olderRow.current?.getBoundingClientRect();
		let pane = element?.getBoundingClientRect();
		if (row && pane && row.bottom < pane.top - OLDER_MARGIN_PX) return;
		armed.current = false;
		askedFirst.current = flat[0];
		onOlder?.();
	};
	let reached = () => {
		armed.current = true;
		olderNow.current();
	};
	// A key that would go up, at the very top, where it scrolls nothing.
	let atTop = (key: string) => {
		if (!["Home", "PageUp", "ArrowUp"].includes(key)) return;
		if ((scroller.current?.scrollTop ?? 1) <= 1) reached();
	};
	useEffect(() => {
		let row = olderRow.current;
		let element = scroller.current;
		if (!older || !row || !element) return;
		let observer = new IntersectionObserver(found => {
			nearTop.current = found.some(item => item.isIntersecting);
			olderNow.current();
		}, { root: element, rootMargin: `${OLDER_MARGIN_PX}px 0px 0px 0px` });
		observer.observe(row);
		return () => {
			observer.disconnect();
			nearTop.current = false;
		};
	}, [older]);
	useEffect(() => olderNow.current(), [entries, mountedAll]);
	// A size React changes near the top (rows, cards, the work row, the loader) can move the message
	// noted there with no scroll, and a layout some task asks for can draw it before the observer
	// answers: it is noted again as each commit is laid out, so the next scroll event, the browser's
	// own included, compares against where it is now. Far from the top, or with no older page to read,
	// nothing is read.
	useLayoutEffect(() => {
		let element = scroller.current;
		if (older && element && noted.current && lastTop.current <= OLDER_MARGIN_PX) {
			noted.current = readingPlace(element);
		}
	});
	// An ask that brought nothing to draw (a page of messages that draw nothing, or a reply not
	// applied): the next is read as if the reader had asked again.
	useEffect(() => {
		let asked = askedFirst.current;
		askedFirst.current = undefined;
		if (asked !== undefined && flat[0] === asked) reached();
		// Once each ask is over (`settled`), against what was first when it was made.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [settled]);
	// A link's message held but drawing nothing, with no row before it held: the row it is shown at is
	// in an older page, read until it is here.
	let unplaced = !!sourceDestination && rowOf.get(sourceDestination.source.messageId) === null;
	useEffect(() => {
		if (active && unplaced && older) onOlder?.();
	}, [active, unplaced, older, entries, onOlder]);

	let targetRow = target === undefined ? -1 : rowAtoms.findIndex(row => row.includes(target));
	let targetMounted = targetRow >= 0 && targetRow >= from;
	useEffect(() => {
		if (!active || !destination) return;
		let message = Array.from(
			scroller.current?.querySelectorAll<HTMLElement>("[data-chat-message-id]") ?? [],
		)
			.find(element => element.dataset.chatMessageId === destination.source.messageId);
		if (!message) return;
		pinned.current = false;
		flush.current = false;
		follow.current = false;
		// The jump is not the reader going up: it reads no older page by itself.
		armed.current = false;
		cancelAnimationFrame(pin.current);
		message.scrollIntoView({ block: "center", inline: "nearest" });
		noted.current = scroller.current ? readingPlace(scroller.current) : undefined;
		lastTop.current = scroller.current?.scrollTop ?? Infinity;
		let exact = highlightSource(sourceOwner.current, message, destination.source);
		message.dataset.sourceExact = String(exact);
		onSourceShown?.(destination.token);
		return () => {
			clearSourceHighlight(sourceOwner.current);
			delete message.dataset.sourceExact;
		};
		// Again once the message's row is mounted (a page brought it, or the rows above the first
		// mounted reached it), and only then.
	}, [active, destination, targetMounted]);

	let view = (
		<div
			aria-label={label}
			className="chat-scroll flex min-h-0 min-w-0 flex-1 flex-col overflow-auto pt-3 text-left"
			data-chat-scroll=""
			data-focus-boundary=""
			ref={scroller}
			role="region"
			// Reachable by the keyboard while it scrolls, so its keys scroll it and go up to older pages.
			tabIndex={tabStop ? 0 : undefined}
			onPointerOver={event => {
				pointing.current = !!(event.target as Element).closest(
					".chat-message-body, [data-chat-head]",
				);
				markPointing(event.currentTarget);
			}}
			onPointerLeave={event => {
				pointing.current = false;
				markPointing(event.currentTarget);
			}}
			onFocus={event => markPointing(event.currentTarget)}
			onBlur={event => {
				markPointing(event.currentTarget);
				if (event.target === event.currentTarget) setTabStop(scrollable.current > 1);
			}}
			onScroll={event => {
				let element = event.currentTarget;
				// How far it can scroll comes from the resize observer and how far it has from the scroll
				// timeline, so a step under a resting pointer lays nothing out (`scroll-progress.ts`).
				let range = scrollRange.current;
				let progress = range === undefined ? undefined : scrollProgressOf.current?.();
				let top = progress === undefined ? element.scrollTop : progress * range!;
				let distance = progress === undefined
					? element.scrollHeight - top - element.clientHeight
					: range! - top;
				pinned.current = distance < 48;
				flush.current = distance <= 2;
				// Near the newest line is following it; moving up leaves it.
				let last = scrolledTo.current;
				let up = progress !== undefined && last.progress !== undefined
					? progress < last.progress
					: top < last.top;
				if (pinned.current) follow.current = true;
				else if (up) follow.current = false;
				scrolledTo.current = { progress, top };
				// Near the top, the reader's own way up may read a page: it moves the message at the top of
				// the pane down. The browser keeping their place as rows above are first drawn, a message
				// growing below, and Chat's own scrolls (a jump, after which it is noted again, and the place
				// kept, which leaves the rows where they were) move none.
				lastTop.current = top;
				if (top <= OLDER_MARGIN_PX) {
					let was = noted.current;
					noted.current = readingPlace(element);
					if (was && (movedSince(element, was) ?? 0) > 1) reached();
				}
			}}
		>
			<span
				aria-atomic="true"
				aria-live="polite"
				className="sr-only"
				data-chat-work-announcer
				role="status"
			>
				{announcement}
			</span>
			<div
				className={`relative flex min-h-full shrink-0 flex-col gap-4 ${
					lead ? "" : "[&>*:first-child]:mt-auto"
				}`}
				data-chat-led={lead ? "" : undefined}
				data-chat-stack
				ref={stack}
			>
				{lead}
				{older && (
					<p
						className="px-1 text-left text-sm text-text-tertiary"
						data-chat-older=""
						ref={olderRow}
					>
						Loading earlier messages…
					</p>
				)}
				{/* A compaction before every drawn row is drawn once the first message is here. */}
				{!older
					&& compactions?.filter(item =>
						!item.afterEntryId || rowOf.get(item.afterEntryId) === null
					).map(item => <CompactionDivider compaction={item} key={`compact:${item.id}`} />)}
				{empty && (
					<p
						className="px-1 text-left text-sm text-text-tertiary"
						data-chat-empty=""
					>
						{empty}
					</p>
				)}
				{keyed.slice(from).map(({ item, key }) => {
					let groupIds = item.kind === "messages"
						? new Set(item.messages.map(message => message.id))
						: new Set([item.kind === "system" ? item.id : ""]);
					let afterCompactions = compactions?.filter(compaction => {
						let row = compaction.afterEntryId && rowOf.get(compaction.afterEntryId);
						return !!row && groupIds.has(row);
					}) ?? [];
					let node = item.kind === "note"
						? note?.row
						: item.kind === "research"
						? (
							<div
								data-chat-enter={enters(key) || undefined}
								data-chat-offer={item.offer.id}
								data-chat-placement={item.offer.workflow?.placementMessageId
									?? item.offer.source.messageId}
							>
								<ResearchOfferCard controls={researchOffers!} offer={item.offer} />
							</div>
						)
						: item.kind === "system"
						? decisions && item.decision && item.ts !== undefined
							? (
								<DecisionSystemEntry
									conversationPlan={conversationPlan}
									decisions={decisions}
									item={item as Extract<Group, { kind: "system" }> & {
										decision: NonNullable<Chat.Entry["decision"]>;
									}}
									latest={item.decision.kind === "prompt"
										? latestPrompt.get(item.decision.questionnaireId) === item.id
										: item.decision.kind === "scoped-choice"
										? latestScoped.get(item.decision.proposalId) === item.id
										: true}
								/>
							)
							: item.comment
							? (
								<CommentSystemEntry
									comment={item.comment}
									enter={enters(key)}
									onOpenChild={onOpenChild}
									room={room}
								/>
							)
							: item.document
							? (
								<CreatedDocumentEntry
									created={item.document}
									enter={enters(key)}
									text={item.text}
								/>
							)
							: announced.has(readyChild(item.text) ?? "")
							? null
							: <SystemEntry enter={enters(key)} item={item} />
						: (
							<MessageGroup
								decisions={decisions}
								canEdit={canEdit}
								conversationPlanJobs={conversationPlanJobs}
								onCardLink={onCardLink}
								onAddExcerpt={onAddExcerpt}
								onRetryAnalysis={onRetryAnalysis}
								onRetryJob={onRetryJob}
								conversationPlan={conversationPlan}
								researchOffers={researchOffers}
								enter={enters(key)}
								entering={entered.current}
								group={item}
								handle={handle}
								onDelete={onDelete}
								intents={reactionIntents}
								onReact={onReact}
								onRetry={onRetry}
								queue={queue}
								quietFailures={quietFailures}
								room={room}
								sourceDestination={destination}
								threads={threads}
								work={currentWork && item.messages.includes(currentWork) ? work : undefined}
							/>
						);
					return (
						<Fragment key={key}>
							{node}
							{afterCompactions.map(compaction => (
								<CompactionDivider
									compaction={compaction}
									key={`compact:${compaction.id}`}
								/>
							))}
						</Fragment>
					);
				})}
				{compacting && <CompactingRow />}
				{/* With the stack's own gap, the last message ends 20px above the box, as Slack's clears its. */}
				<div className="h-1 shrink-0" />
				{emptyHint && (
					<div
						aria-hidden={groups.length > 0 || undefined}
						className={`pointer-events-none absolute inset-0 flex items-center justify-center px-6 transition-opacity motion-reduce:transition-none ${
							groups.length > 0 ? "opacity-0" : "opacity-100"
						}`}
						data-chat-empty=""
					>
						<EmptyState
							density="compact"
							icon={MessageIcon}
							measure="short"
							description={
								<>
									{emptyHint.automatic
										? `Talk it through with your collaborators and ${PLANNER_NAME}.`
										: "Talk it through with your collaborators."}
									{emptyHint.planner && !emptyHint.automatic && (
										<>
											{" "}Use <strong className="font-medium text-text-secondary">@</strong> to ask
											{" "}
											{PLANNER_NAME}
											{emptyHint.references ? ", or " : "."}
										</>
									)}
									{emptyHint.references && (
										<>
											{emptyHint.planner && !emptyHint.automatic ? "" : " Use "}
											<strong className="font-medium text-text-secondary">#</strong>{" "}
											to point at a document.
										</>
									)}
								</>
							}
						/>
					</div>
				)}
			</div>
		</div>
	);

	return (
		<div
			className="chat-scroll-host flex min-h-0 min-w-0 flex-1 flex-col"
			onWheel={reached}
			onKeyDown={event => atTop(event.key)}
			onPointerDown={reached}
			onTouchStart={reached}
		>
			{view}
			<OverlayScrollbar content={stack} scroller={scroller} />
		</div>
	);
});
