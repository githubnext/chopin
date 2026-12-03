/**
 * The Decisions inbox: one open decision at a time on the document's raised sheet, with where it
 * was asked, the real Decision card, and the three that follow. Answers go through the inbox's own
 * route, so nothing here joins a document or starts a Planner; a saved answer moves on to the next
 * open card. A past decision shows the same way, to read: its card as its document shows it, with
 * the answer chosen and who settled it, and nothing to answer or step to. On a phone the inbox
 * takes the whole screen under the phone's top bar.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { QuestionnaireCard, SidecarCard } from "@chopin/editor";
import { PLANNER_NAME } from "@chopin/editor/people";
import { usePhone } from "@chopin/editor/pointer";
import { ChevronIcon, DecisionIcon } from "@chopin/icons";
import { MarkdownLine, plainInlineText, questionHeading } from "@chopin/question/react";
import { EmptyState, InlineNotice } from "@chopin/visuals";

import { historyAge, historyExact } from "../document-history";
import { PhoneHeader } from "../phone-header";
import { answerCard, cardDetail, pastDetail } from "./inbox-api";
import { useDecisionInboxHost } from "./inbox-context";
import { askedByName, cardKey, inboxView, nextAfter } from "./inbox-model";
import { decisionInDocumentPath, decisionPath, DECISIONS_PATH } from "./inbox-path";
import { InboxTransport } from "./inbox-transport";

import type { MouseEvent, ReactNode } from "react";
import type { Questionnaire } from "@chopin/dialect";
import type {
	DecisionCardValue,
	DecisionHistoryCard,
	DecisionHistoryDetail,
	DecisionInboxAnswered,
	DecisionInboxCard,
	DecisionInboxDetail,
	DecisionInboxRefusal,
} from "@chopin/protocol/decision-inbox";
import type { DecisionRoute } from "./inbox-path";

import "../phone-workspace.css";
import "./decisions.css";

/** Keys that type or pick inside a field; K and J step through the inbox everywhere else. */
const TYPING =
	"input:not([type=radio], [type=checkbox], [type=button], [type=submit]), textarea, select, [contenteditable]:not([contenteditable='false']), [role=menu], [role=listbox]";

type Detail =
	| { key: string; status: "loading" }
	| { key: string; status: "ready"; detail: DecisionInboxDetail }
	| { key: string; status: "missing" }
	| { key: string; status: "error" };

/**
 * The card's full record, read again whenever the list reads its document at a new revision or
 * someone starts or clears an unsaved answer on it.
 */
function useCardDetail(card: DecisionInboxCard | undefined, attempt: number): Detail | undefined {
	let read = useDecisionInboxHost()?.routes?.detail ?? cardDetail;
	let key = card ? cardKey(card) : undefined;
	let [detail, setDetail] = useState<Detail>();
	useEffect(() => {
		if (!card || !key) return;
		let controller = new AbortController();
		setDetail(current =>
			current?.key === key && current.status === "ready" ? current : {
				key,
				status: "loading",
			}
		);
		read(card.channelId, card.id, controller.signal).then(
			value =>
				setDetail(value ? { key, status: "ready", detail: value } : { key, status: "missing" }),
			() => {
				if (!controller.signal.aborted) {
					setDetail(current =>
						current?.key === key && current.status === "ready" ? current : {
							key,
							status: "error",
						}
					);
				}
			},
		);
		return () => controller.abort();
	}, [key, card?.channelRevision, card?.draft, attempt]);
	return detail?.key === key ? detail : undefined;
}

function askedLine(card: DecisionInboxCard | DecisionHistoryCard, now: Date): string {
	let who = askedByName(card, PLANNER_NAME);
	if (!card.askedAt) return `asked by ${who}`;
	let age = historyAge(card.askedAt, now);
	return `asked by ${who} ${
		age === "now" ? "just now" : /^\d+[mhdw]$/.test(age) ? `${age} ago` : `on ${age}`
	}`;
}

function StepButton(
	{ card, direction, onStep }: {
		card?: DecisionInboxCard;
		direction: "previous" | "next";
		onStep: (card: DecisionInboxCard) => void;
	},
) {
	let label = direction === "previous" ? "Previous decision" : "Next decision";
	return (
		<button
			aria-keyshortcuts={direction === "previous" ? "K" : "J"}
			aria-label={label}
			className="decisions-inbox-step btn btn-sm btn-ghost"
			data-tooltip={label}
			disabled={!card}
			onClick={() => card && onStep(card)}
			type="button"
		>
			<ChevronIcon
				aria-hidden="true"
				className={direction === "previous" ? "-rotate-90" : "rotate-90"}
			/>
			<kbd aria-hidden="true">{direction === "previous" ? "K" : "J"}</kbd>
		</button>
	);
}

/** Where the card on screen was asked: its project, its document and who asked it when. */
function CardContext(
	{ card, now }: { card: DecisionInboxCard | DecisionHistoryCard; now: Date },
) {
	return (
		<p className="decisions-inbox-context">
			<span className="decisions-inbox-project">{card.repositoryName}</span>
			{card.parent && <span className="decisions-inbox-parent">{card.parent.title}</span>}
			<a className="decisions-inbox-document link" href={card.path}>{card.documentTitle}</a>
			<span
				className="decisions-inbox-asked"
				data-tooltip={card.askedAt ? historyExact(card.askedAt, now) : undefined}
			>
				{askedLine(card, now)}
			</span>
		</p>
	);
}

function UpNext(
	{ cards, now, onOpen }: {
		cards: readonly DecisionInboxCard[];
		now: Date;
		onOpen: (card: DecisionInboxCard) => (event: MouseEvent<HTMLAnchorElement>) => void;
	},
) {
	if (cards.length === 0) return null;
	return (
		<div className="decisions-inbox-up-next">
			<h3>Up next</h3>
			<ul>
				{cards.map(card => (
					<li key={cardKey(card)}>
						<a href={decisionPath(card)} onClick={onOpen(card)}>
							<span className="decisions-inbox-up-next-title">{plainInlineText(card.title)}</span>
							<span className="decisions-inbox-up-next-document">{card.documentTitle}</span>
							<span className="decisions-inbox-up-next-age">
								{card.askedAt ? historyAge(card.askedAt, now) : ""}
							</span>
						</a>
					</li>
				))}
			</ul>
			<p>Saving an answer moves on to the next one.</p>
		</div>
	);
}

/** The Decision card itself, answered through the inbox. */
type Settled = (
	card: DecisionInboxCard,
	result: DecisionInboxAnswered | DecisionInboxRefusal | undefined,
) => void;

/** How long a card its read could not find waits before it is read once more. */
const RECHECK_MS = 2_000;

function InboxCard(
	{ card, onMissing, onSending, onSettled, onUnfound, self }: {
		card: DecisionInboxCard;
		/** The card could not be read as open: the list reads its document again. */
		onMissing: () => void;
		/** Read once more, the card still could not be found. */
		onUnfound: () => void;
		onSending: (card: DecisionInboxCard) => void;
		onSettled: Settled;
		self: string;
	},
) {
	let [attempt, setAttempt] = useState(0);
	let detail = useCardDetail(card, attempt);
	let answer = useDecisionInboxHost()?.routes?.answer ?? answerCard;
	let latest = useRef({ card, onMissing, onSending, onSettled, onUnfound });
	latest.current = { card, onMissing, onSending, onSettled, onUnfound };
	let transports = useRef(new Map<string, InboxTransport>());
	let key = cardKey(card);
	let transport: InboxTransport | undefined;
	if (detail?.status === "ready") {
		transport = transports.current.get(key);
		if (!transport) {
			transport = new InboxTransport(
				detail.detail,
				value => answer(card.channelId, card.id, value),
				result => {
					// A refusal that leaves the card open is read again: its revision or draft moved.
					if (result && !result.ok && result.code !== "already-settled") {
						setAttempt(value => value + 1);
					}
					latest.current.onSettled(latest.current.card, result);
				},
				() => latest.current.onSending(latest.current.card),
			);
			transports.current.set(key, transport);
		}
	}
	// A card the list holds that its read cannot find: the list reads its document again and the
	// card is read once more; still missing, the inbox says so rather than wait on it.
	let misses = useRef(0);
	useEffect(() => {
		if (detail?.status === "ready") {
			misses.current = 0;
			transports.current.get(key)?.refresh(detail.detail);
		}
		if (detail?.status !== "missing") return;
		misses.current++;
		if (misses.current > 1) return latest.current.onUnfound();
		latest.current.onMissing();
		let timer = window.setTimeout(() => setAttempt(value => value + 1), RECHECK_MS);
		return () => window.clearTimeout(timer);
	}, [detail, key]);

	if (!detail || detail.status === "loading") {
		return (
			<div className="decisions-inbox-card" data-loading="">
				<p className="decisions-inbox-card-status" role="status">Loading decision…</p>
			</div>
		);
	}
	if (detail.status === "error") {
		return (
			<div className="decisions-inbox-card">
				<InlineNotice
					actions={
						<button
							className="btn btn-sm btn-outline-danger"
							onClick={() => setAttempt(value => value + 1)}
							type="button"
						>
							Try again
						</button>
					}
					message="Couldn't load this decision."
					tone="danger"
				/>
			</div>
		);
	}
	if (detail.status === "missing") {
		return (
			<div className="decisions-inbox-card">
				<p className="decisions-inbox-card-status" role="status">Checking this decision…</p>
			</div>
		);
	}
	let note = !card.canAnswer
		? `Only people who can push to ${card.repositoryOwner}/${card.repositoryName} can answer it.`
		: card.draft
		? "Someone is answering this in its document. Finish it there with them."
		: undefined;
	return (
		<div className="decisions-inbox-card" data-inbox-card={key} tabIndex={-1}>
			{note && <p className="decisions-inbox-card-note">{note}</p>}
			<QuestionnaireCard
				answerOnly
				canEdit={card.canAnswer && !card.draft}
				connected
				meta={detail.detail.meta}
				planner={false}
				presentation="list"
				self={self}
				value={detail.detail.value as Questionnaire}
				wire={transport}
			/>
		</div>
	);
}

/** What the inbox shows: an open decision to answer, or a past one to read. */
export default function DecisionInboxPage(
	{ route, self }: { route: DecisionRoute; self: string },
) {
	return route.past && route.channelId && route.cardId
		? <PastDecision cardId={route.cardId} channelId={route.channelId} self={self} />
		: <OpenDecisions route={route} self={self} />;
}

function OpenDecisions({ route, self }: { route: DecisionRoute; self: string }) {
	let host = useDecisionInboxHost();
	let phone = usePhone();
	let scroller = useRef<HTMLDivElement>(null);
	let [announcement, setAnnouncement] = useState("");
	let [now, setNow] = useState(() => new Date());
	useEffect(() => {
		let timer = window.setInterval(() => setNow(new Date()), 60_000);
		return () => window.clearInterval(timer);
	}, []);
	let inbox = host?.inbox;
	let navigate = host?.navigate;
	let cards = inbox?.cards ?? [];
	let key = route.channelId && route.cardId ? `${route.channelId}/${route.cardId}` : undefined;

	// The list as it last held the card on screen, so a card that leaves it is told apart from one
	// that was never open, and the next card is chosen from where it stood.
	let held = useRef<{ key: string; cards: readonly DecisionInboxCard[] }>(undefined);
	if (key && cards.some(card => cardKey(card) === key)) held.current = { key, cards };
	let before = held.current && held.current.key === key ? held.current.cards : undefined;
	let [saving, setSaving] = useState<ReadonlySet<string>>(() => new Set());
	let [unfound, setUnfound] = useState<ReadonlySet<string>>(() => new Set());
	let view = inboxView({
		before,
		cards,
		key,
		saving: key !== undefined && saving.has(key),
		status: inbox?.status ?? "loading",
		unfound,
	});
	let sending = useCallback((card: DecisionInboxCard) => {
		setSaving(keys => new Set([...keys, cardKey(card)]));
	}, []);

	let open = useCallback((card: DecisionInboxCard, replace = false) => {
		navigate?.(decisionPath(card), { replace });
	}, [navigate]);
	let follow = (card: DecisionInboxCard) => (event: MouseEvent<HTMLAnchorElement>) => {
		if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
			return;
		}
		event.preventDefault();
		open(card);
	};

	useEffect(() => {
		if (view.kind === "first") open(view.card, true);
	}, [view.kind === "first" ? cardKey(view.card) : undefined]);

	let shown = view.kind === "card" ? view.card : undefined;
	useEffect(() => {
		if (shown) inbox?.seen(shown);
	}, [shown && `${cardKey(shown)}@${shown.generation}`]);
	useEffect(() => {
		scroller.current?.scrollTo({ top: 0 });
	}, [key]);

	let latest = useRef({ cards, key });
	latest.current = { cards, key };
	let focusCard = useRef(false);
	useEffect(() => {
		if (!focusCard.current || !shown) return;
		let card = scroller.current?.querySelector<HTMLElement>("[data-inbox-card]");
		if (!card) return;
		focusCard.current = false;
		card.focus({ preventScroll: true });
	});
	let settled = useCallback<Settled>(
		(card, result) => {
			if (!inbox) return;
			let saved = cardKey(card);
			setSaving(keys => {
				let next = new Set(keys);
				next.delete(saved);
				return next;
			});
			if (!result) return;
			if (!result.ok) {
				// Answered or closed first somewhere else: the list's next read takes it out.
				inbox.documentChanged(card.channelId);
				return;
			}
			// By the saved card's place in the order, so a list that already lost it still follows on.
			let next = nextAfter(latest.current.cards, card);
			inbox.saved(card, result.channelRevision);
			if (latest.current.key !== saved) return;
			setAnnouncement(
				next
					? `Saved. Next decision: ${plainInlineText(next.title)}`
					: "Saved. No open decisions are left.",
			);
			focusCard.current = true;
			navigate?.(next ? decisionPath(next) : DECISIONS_PATH, { replace: true });
		},
		[inbox, navigate],
	);

	let previous = view.kind === "card" ? cards[view.index - 1] : undefined;
	let next = view.kind === "card" ? cards[view.index + 1] : undefined;
	let latestSteps = useRef({ previous, next });
	latestSteps.current = { previous, next };
	useEffect(() => {
		let keyDown = (event: KeyboardEvent) => {
			if (
				event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey
				|| event.shiftKey
			) return;
			let target = event.target instanceof Element ? event.target : null;
			if (target?.closest(TYPING)) return;
			if (
				[...document.querySelectorAll("[aria-modal='true']")].some(modal =>
					!modal.closest("[inert]")
				)
			) return;
			let step = event.key === "k" || event.key === "K"
				? latestSteps.current.previous
				: event.key === "j" || event.key === "J"
				? latestSteps.current.next
				: undefined;
			if (event.key.toLowerCase() !== "k" && event.key.toLowerCase() !== "j") return;
			event.preventDefault();
			if (step) open(step, true);
		};
		window.addEventListener("keydown", keyDown);
		return () => window.removeEventListener("keydown", keyDown);
	}, [open]);

	let position = view.kind === "card" ? `${view.index + 1} of ${view.total}` : undefined;
	let actions = view.kind === "card" && (
		<div className="decisions-inbox-actions">
			<StepButton card={previous} direction="previous" onStep={card => open(card, true)} />
			<StepButton card={next} direction="next" onStep={card => open(card, true)} />
			{!phone && (
				<>
					<span aria-hidden="true" className="decisions-inbox-divider" />
					<a className="btn btn-sm btn-ghost" href={decisionInDocumentPath(view.card)}>
						Open in document
					</a>
				</>
			)}
		</div>
	);

	let nextLink = (next: DecisionInboxCard) => (
		<a
			className="btn btn-sm btn-primary"
			href={decisionPath(next)}
			onClick={event => {
				if (event.button !== 0 || event.metaKey || event.ctrlKey) return;
				event.preventDefault();
				open(next, true);
			}}
		>
			Next decision
		</a>
	);
	let body: ReactNode;
	switch (view.kind) {
		case "saving":
			body = (
				<div className="decisions-inbox-state">
					<EmptyState
						density="compact"
						description={<span role="status">Saving your answer…</span>}
						icon={DecisionIcon}
					/>
				</div>
			);
			break;
		case "loading":
		case "first":
			body = (
				<div className="decisions-inbox-state">
					<EmptyState
						density="compact"
						description={<span role="status">Loading decisions…</span>}
						icon={DecisionIcon}
					/>
				</div>
			);
			break;
		case "error":
			body = (
				<div className="decisions-inbox-state">
					<EmptyState
						action={
							<button
								className="btn btn-sm btn-secondary"
								onClick={() => inbox?.reload()}
								type="button"
							>
								Try again
							</button>
						}
						density="compact"
						description="Your open decisions couldn't be loaded."
						icon={DecisionIcon}
						title="Decisions unavailable"
					/>
				</div>
			);
			break;
		case "empty":
			body = (
				<div className="decisions-inbox-state">
					<EmptyState
						density="compact"
						description="Questions waiting on an answer in any of your projects appear here, newest first."
						icon={DecisionIcon}
						title="No open decisions"
					/>
				</div>
			);
			break;
		case "unfound":
			body = (
				<div className="decisions-inbox-state">
					<EmptyState
						action={view.next && nextLink(view.next)}
						density="compact"
						description="It may have been answered or closed, or its document is out of your reach."
						icon={DecisionIcon}
						title="This decision can't be found"
					/>
				</div>
			);
			break;
		case "gone":
			body = (
				<div className="decisions-inbox-state">
					<EmptyState
						action={view.next && nextLink(view.next)}
						density="compact"
						description={view.elsewhere
							? view.next
								? "Someone answered or closed it in its document."
								: "Someone answered or closed it in its document. No other decisions are open."
							: "It was answered or closed, or its document isn't one you can open."}
						icon={DecisionIcon}
						title={view.elsewhere ? "Answered elsewhere" : "This decision isn't open"}
					/>
				</div>
			);
			break;
		case "card":
			body = (
				<div className="decisions-inbox-column">
					{/* Names the card for the headings that lead into its questions. */}
					<h3 className="sr-only">{plainInlineText(view.card.title)}</h3>
					<CardContext card={view.card} now={now} />
					<InboxCard
						card={view.card}
						key={cardKey(view.card)}
						onMissing={() => inbox?.documentChanged(view.card.channelId)}
						onUnfound={() => setUnfound(keys => new Set([...keys, cardKey(view.card)]))}
						onSending={sending}
						onSettled={settled}
						self={self}
					/>
					{phone && (
						<a
							className="btn btn-md btn-secondary decisions-inbox-open"
							href={decisionInDocumentPath(view.card)}
						>
							Open in document
						</a>
					)}
					<UpNext cards={view.upNext} now={now} onOpen={follow} />
				</div>
			);
			break;
	}

	let live = (
		<p aria-live="polite" className="sr-only" role="status">
			{announcement}
		</p>
	);
	if (phone) {
		return (
			<div className="workspace-root decisions-inbox" data-phone="" data-workspace-phone="">
				<PhoneHeader label="Decisions" presentation={{ type: "document" }}>
					<div className="phone-top-bar-center">
						<div className="phone-top-bar-title">
							<h2 className="truncate">Decisions</h2>
						</div>
						{position && <div className="phone-top-bar-subtitle">{position}</div>}
					</div>
					<div className="phone-top-bar-slot">{actions}</div>
				</PhoneHeader>
				<div className="decisions-inbox-scroll" ref={scroller}>{body}</div>
				{live}
			</div>
		);
	}
	return (
		<div className="decisions-inbox">
			<div className="decisions-inbox-sheet">
				<div className="decisions-inbox-bar panel-header hairline-b">
					<h2 className="decisions-inbox-title">
						<DecisionIcon aria-hidden="true" />
						<span>Decisions</span>
						{position && <span className="decisions-inbox-position">{position}</span>}
					</h2>
					{actions}
				</div>
				<div className="decisions-inbox-scroll" ref={scroller}>{body}</div>
			</div>
			{live}
		</div>
	);
}

type PastRead =
	| { key: string; status: "loading" }
	| { key: string; status: "ready"; detail: DecisionHistoryDetail }
	| { key: string; status: "missing" }
	| { key: string; status: "error" };

/** A cancelled card has left its document: its questions, and who cancelled it. */
function CancelledCard({ value }: { value: DecisionCardValue }) {
	let by = value.by && value.by !== "system" ? value.by : undefined;
	return (
		<SidecarCard
			data-plan-sidecar-questionnaire={value.id}
			label={value.questions.length === 1 ? "Decision" : "Question"}
			settled
		>
			{value.questions.map(question => (
				<p className="decisions-past-question" key={question.id}>
					<MarkdownLine links={false} text={questionHeading(question.prompt)} />
				</p>
			))}
			<p className="decisions-past-outcome">
				{by ? `Cancelled by @${by}` : "Cancelled before anyone answered it."}
			</p>
		</SidecarCard>
	);
}

/**
 * A past decision, to read: its card as its document shows it settled, the answer chosen marked
 * and who settled it when, with nothing to answer, and nothing for K and J to step to. One opened
 * again since goes to its own address, where it is answered.
 */
function PastDecision(
	{ cardId, channelId, self }: { cardId: string; channelId: string; self: string },
) {
	let host = useDecisionInboxHost();
	let phone = usePhone();
	let read = host?.routes?.past ?? pastDetail;
	let scroller = useRef<HTMLDivElement>(null);
	let [now, setNow] = useState(() => new Date());
	useEffect(() => {
		let timer = window.setInterval(() => setNow(new Date()), 60_000);
		return () => window.clearInterval(timer);
	}, []);
	let key = cardKey({ channelId, id: cardId });
	let [attempt, setAttempt] = useState(0);
	let [found, setFound] = useState<PastRead>();
	useEffect(() => {
		let controller = new AbortController();
		setFound({ key, status: "loading" });
		scroller.current?.scrollTo({ top: 0 });
		read(channelId, cardId, controller.signal).then(
			detail => {
				if (controller.signal.aborted) return;
				setFound(detail ? { key, status: "ready", detail } : { key, status: "missing" });
				// Not settled any more, perhaps: its document's open cards are read again, and one
				// opened again goes to its open address.
				if (!detail) host?.inbox?.documentChanged(channelId);
			},
			() => {
				if (!controller.signal.aborted) setFound({ key, status: "error" });
			},
		);
		return () => controller.abort();
	}, [key, attempt]);
	let shown = found?.key === key ? found : undefined;

	let reopened = host?.inbox?.cards.find(card => cardKey(card) === key);
	useEffect(() => {
		if (reopened) host?.navigate(decisionPath(reopened), { replace: true });
	}, [reopened && key]);

	let card = shown?.status === "ready" ? shown.detail.card : undefined;
	let body: ReactNode;
	if (!shown || shown.status === "loading") {
		body = (
			<div className="decisions-inbox-column">
				<div className="decisions-inbox-card" data-loading="">
					<p className="decisions-inbox-card-status" role="status">Loading decision…</p>
				</div>
			</div>
		);
	} else if (shown.status === "error") {
		body = (
			<div className="decisions-inbox-column">
				<div className="decisions-inbox-card">
					<InlineNotice
						actions={
							<button
								className="btn btn-sm btn-outline-danger"
								onClick={() => setAttempt(value => value + 1)}
								type="button"
							>
								Try again
							</button>
						}
						message="Couldn't load this decision."
						tone="danger"
					/>
				</div>
			</div>
		);
	} else if (shown.status === "missing") {
		body = (
			<div className="decisions-inbox-state">
				<EmptyState
					density="compact"
					description="It may have been opened again, or its document is out of your reach."
					icon={DecisionIcon}
					title="This decision can't be found"
				/>
			</div>
		);
	} else {
		let { card: past, value, meta } = shown.detail;
		// Work on its write-up is its document's to show; here it is only read.
		let { writeup: _writeup, ...settled } = meta;
		body = (
			<div className="decisions-inbox-column">
				<h3 className="sr-only">{plainInlineText(past.title)}</h3>
				<CardContext card={past} now={now} />
				<div className="decisions-inbox-card" data-past-card={key} tabIndex={-1}>
					{past.status === "cancelled"
						? <CancelledCard value={value} />
						: (
							<QuestionnaireCard
								canEdit={false}
								meta={settled}
								planner={false}
								presentation="list"
								self={self}
								value={value as Questionnaire}
							/>
						)}
				</div>
				{phone && (
					<a
						className="btn btn-md btn-secondary decisions-inbox-open"
						href={decisionInDocumentPath(past)}
					>
						Open in document
					</a>
				)}
			</div>
		);
	}

	let actions = card && !phone && (
		<div className="decisions-inbox-actions">
			<a className="btn btn-sm btn-ghost" href={decisionInDocumentPath(card)}>Open in document</a>
		</div>
	);
	if (phone) {
		return (
			<div className="workspace-root decisions-inbox" data-phone="" data-workspace-phone="">
				<PhoneHeader label="Decisions" presentation={{ type: "document" }}>
					<div className="phone-top-bar-center">
						<div className="phone-top-bar-title">
							<h2 className="truncate">Decisions</h2>
						</div>
						<div className="phone-top-bar-subtitle">Past decision</div>
					</div>
				</PhoneHeader>
				<div className="decisions-inbox-scroll" ref={scroller}>{body}</div>
			</div>
		);
	}
	return (
		<div className="decisions-inbox">
			<div className="decisions-inbox-sheet">
				<div className="decisions-inbox-bar panel-header hairline-b">
					<h2 className="decisions-inbox-title">
						<DecisionIcon aria-hidden="true" />
						<span>Decisions</span>
						<span className="decisions-inbox-position">Past decision</span>
					</h2>
					{actions}
				</div>
				<div className="decisions-inbox-scroll" ref={scroller}>{body}</div>
			</div>
		</div>
	);
}
