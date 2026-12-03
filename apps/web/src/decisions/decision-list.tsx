/**
 * The sidebar's Decisions mode: the switch between Projects and Decisions, the list's search, and
 * the list itself, the open decisions newest first under Today, Yesterday and Earlier and the past
 * ones under them. The Projects sidebar and the phone documents sheet draw the same parts.
 */

import { useId, useRef } from "react";
import { Count } from "@chopin/editor/count";
import { DECISION_SEARCH_LIMIT, DECISION_SEARCH_WORDS } from "@chopin/protocol/decision-inbox";
import { CheckIcon, DecisionIcon, DocumentIcon, SearchIcon } from "@chopin/icons";
import { plainInlineText } from "@chopin/question/react";

import { historyAge } from "../document-history";
import { decisionPath, pastDecisionPath } from "./inbox-path";
import {
	cardKey,
	dayGroups,
	filterCards,
	INBOX_ROWS_PAGE,
	projectCount,
	shownRows,
} from "./inbox-model";

import type { KeyboardEvent, MouseEvent, ReactNode } from "react";
import type { DecisionHistoryCard, DecisionInboxCard } from "@chopin/protocol/decision-inbox";
import type { DecisionHistory } from "./use-decision-history";
import type { DecisionInboxStatus } from "./use-decision-inbox";
import type { SidebarMode } from "./sidebar-mode";

import "./decisions.css";

/** Where the parts are drawn: the desktop sidebar, or the phone documents sheet. */
export type DecisionsPlacement = "sidebar" | "sheet";

/** What the sidebar and the documents sheet read and do in Decisions mode. */
export type SidebarDecisions = {
	/** Every open card, newest first: the switch counts these. */
	cards: readonly DecisionInboxCard[];
	/** The open card the inbox shows. */
	currentKey?: string;
	/** The past decision the inbox shows. */
	currentPastKey?: string;
	/** Past decisions, every one or those the search finds, none of them open. */
	history?: DecisionHistory;
	onPages: (pages: number) => void;
	onQuery: (query: string) => void;
	onRetry: () => void;
	/** An arrow key moved to the row that opens this address. */
	onStep: (path: string) => void;
	pages: number;
	query: string;
	status: DecisionInboxStatus;
	unseen: (card: DecisionInboxCard) => boolean;
};

/** The switch's count: the open cards, once the list has been read. */
export function switchCount(decisions: Pick<SidebarDecisions, "cards" | "status">) {
	return decisions.status === "ready" ? decisions.cards.length : undefined;
}

export function openDecisionsLabel(count: number): string {
	return `${count} open ${count === 1 ? "decision" : "decisions"}`;
}

/** The id of the switch's tab for a mode, which names the panel it shows. */
export function modeTabId(panel: string, mode: SidebarMode): string {
	return `${panel}-${mode}`;
}

/**
 * Projects or Decisions, as two tabs over the panel they show (`SidebarModePanel`): the selected
 * tab is the raised page surface, the arrow keys move the selection and only it is a Tab stop.
 * Decisions carries the number of open cards, the length of the list it shows.
 */
export function SidebarModeSwitch(
	{ count, mode, onMode, panel, placement = "sidebar", shortcuts }: {
		/** Open cards, once the list has been read. */
		count?: number;
		mode: SidebarMode;
		onMode: (mode: SidebarMode) => void;
		/** The id of the `SidebarModePanel` the tabs show. */
		panel: string;
		placement?: DecisionsPlacement;
		/** The registry's sequence that shows each mode, said in its tab's tooltip. */
		shortcuts?: Partial<Record<SidebarMode, string>>;
	},
) {
	let onKeyDown = (event: KeyboardEvent) => {
		if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
		event.preventDefault();
		let next: SidebarMode = mode === "projects" ? "decisions" : "projects";
		onMode(next);
		requestAnimationFrame(() => document.getElementById(modeTabId(panel, next))?.focus());
	};
	let tab = (value: SidebarMode, icon: ReactNode, label: string, trailing?: ReactNode) => {
		let shortcut = placement === "sidebar" ? shortcuts?.[value] : undefined;
		return (
			<button
				aria-controls={panel}
				aria-label={value === "decisions" && count !== undefined
					? `${label}, ${openDecisionsLabel(count)}`
					: undefined}
				aria-selected={mode === value}
				className="sidebar-mode-tab"
				data-sidebar-mode={value}
				data-tooltip={shortcut ? label : undefined}
				data-tooltip-shortcut={shortcut}
				id={modeTabId(panel, value)}
				onClick={() => mode !== value && onMode(value)}
				role="tab"
				tabIndex={mode === value ? 0 : -1}
				type="button"
			>
				{icon}
				<span>{label}</span>
				{trailing}
			</button>
		);
	};
	return (
		<div
			aria-label="Show in sidebar"
			className="sidebar-mode-switch"
			data-placement={placement}
			onKeyDown={onKeyDown}
			role="tablist"
		>
			{tab("projects", <DocumentIcon aria-hidden="true" size={14} />, "Projects")}
			{tab(
				"decisions",
				<DecisionIcon aria-hidden="true" size={14} />,
				"Decisions",
				count !== undefined && count > 0 && (
					<span aria-hidden="true" className="sidebar-mode-count">
						<Count typography="metadata">{count}</Count>
					</span>
				),
			)}
		</div>
	);
}

/** What the switch shows: the projects or the decisions, named by the selected tab. */
export function SidebarModePanel(
	{ children, id, mode, placement = "sidebar" }: {
		children: ReactNode;
		id: string;
		mode: SidebarMode;
		placement?: DecisionsPlacement;
	},
) {
	return (
		<div
			aria-labelledby={modeTabId(id, mode)}
			className={placement === "sheet" ? "documents-sheet-panel" : undefined}
			id={id}
			role="tabpanel"
		>
			{children}
		</div>
	);
}

/**
 * The list's own search, a field apart from the documents' search (⌘K), which narrows the open
 * decisions and the past ones as it is typed, and finds past ones the list has not read yet.
 * Escape clears it.
 */
export function DecisionFilter(
	{ onQuery, query }: { onQuery: (query: string) => void; query: string },
) {
	return (
		<label className="decisions-filter">
			<SearchIcon aria-hidden="true" size={12} />
			<input
				aria-label="Search decisions"
				autoComplete="off"
				className="field"
				enterKeyHint="search"
				onChange={event => onQuery(event.target.value)}
				onKeyDown={event => {
					if (event.key !== "Escape" || !query) return;
					event.preventDefault();
					event.stopPropagation();
					onQuery("");
				}}
				placeholder="Search decisions"
				type="search"
				value={query}
			/>
		</label>
	);
}

function rowLabel(card: DecisionInboxCard, title: string, unseen: boolean): string {
	let parts = [title, `${card.repositoryName}, ${card.documentTitle}`];
	if (card.questions > 1) parts.push(`${card.questions} questions`);
	if (unseen) parts.push("not opened yet");
	return parts.join(". ");
}

const SETTLED: Record<DecisionHistoryCard["status"], string> = {
	answered: "Answered",
	discarded: "Discarded",
	cancelled: "Cancelled",
	expired: "Expired",
};

/** What became of a past decision: its answer, or how it closed without one. */
function pastOutcome(card: Pick<DecisionHistoryCard, "answer" | "status">): string {
	return card.status === "answered" && card.answer !== undefined
		? plainInlineText(card.answer)
		: SETTLED[card.status];
}

function pastLabel(card: DecisionHistoryCard, title: string): string {
	let outcome = card.status === "answered" && card.answer !== undefined
		? `Answered: ${pastOutcome(card)}`
		: SETTLED[card.status];
	let parts = [title, outcome, `${card.repositoryName}, ${card.documentTitle}`];
	if (card.questions > 1) parts.push(`${card.questions} questions`);
	return parts.join(". ");
}

/**
 * Past decisions under the open ones, newest asked first, a page at a time: every one, or those a
 * search found. Each says how it closed, with the answer chosen for an answered one, and opens in
 * the inbox to read.
 */
function PastRows(
	{ current, follow, found, history, now, searching }: {
		/** The past decision the inbox shows. */
		current?: string;
		follow: (channelId: string, path: string) => (event: MouseEvent<HTMLAnchorElement>) => void;
		/** The past decisions to list, narrowed by the search as typed. */
		found: readonly DecisionHistoryCard[];
		history: DecisionHistory;
		now: Date;
		searching: boolean;
	},
) {
	let headingId = useId();
	if (history.status === "idle") return null;
	if (found.length === 0 && history.status === "ready") return null;
	return (
		<div aria-labelledby={headingId} className="decision-rows-past" role="group">
			<h2 className="project-sidebar-projects-heading decision-rows-heading" id={headingId}>
				<span>Past decisions</span>
			</h2>
			{history.status === "over-limit" && (
				<p className="decision-rows-status" role="status">
					Past decisions are searched with up to {DECISION_SEARCH_WORDS} words and{" "}
					{DECISION_SEARCH_LIMIT} characters.
				</p>
			)}
			{history.status === "loading" && found.length === 0 && (
				<p className="decision-rows-status" data-loading="" role="status">
					{searching ? "Searching past decisions…" : "Loading past decisions…"}
				</p>
			)}
			{history.status === "error" && (
				<div className="decision-rows-status" role="status">
					<p>{searching ? "Couldn't search past decisions." : "Couldn't load past decisions."}</p>
					<button className="project-sidebar-load-more" onClick={history.onRetry} type="button">
						Try again
					</button>
				</div>
			)}
			{found.length > 0 && (
				<ul
					aria-busy={history.status === "loading" || undefined}
					className="decision-rows-list"
				>
					{found.map(card => {
						let key = cardKey(card);
						let title = plainInlineText(card.title);
						let answered = card.status === "answered" && card.answer !== undefined;
						let path = pastDecisionPath(card);
						return (
							<li key={key}>
								<a
									aria-current={key === current ? "page" : undefined}
									aria-label={pastLabel(card, title)}
									className="decision-row"
									data-decision-past={key}
									data-status={card.status}
									href={path}
									onClick={follow(card.channelId, path)}
								>
									<span aria-hidden="true" className="decision-row-mark" />
									<span className="decision-row-title">{title}</span>
									<span className="decision-row-age">
										{card.askedAt ? historyAge(card.askedAt, now) : ""}
									</span>
									<span className="decision-row-outcome">
										{answered && <CheckIcon aria-hidden="true" size={12} />}
										<span>{pastOutcome(card)}</span>
									</span>
									<span className="decision-row-place">
										<span className="decision-row-project">{card.repositoryName}</span>
										<span className="decision-row-document">{card.documentTitle}</span>
									</span>
									{card.questions > 1 && (
										<span className="decision-row-count">
											<Count appearance="quiet" typography="metadata">{card.questions}</Count>
										</span>
									)}
								</a>
							</li>
						);
					})}
				</ul>
			)}
			{history.more && history.status === "ready" && (
				<button
					aria-disabled={history.moreStatus === "loading" || undefined}
					className="decision-rows-more"
					onClick={history.onMore}
					type="button"
				>
					{history.moreStatus === "loading"
						? "Loading past decisions…"
						: history.moreStatus === "error"
						? "Couldn't load more. Try again"
						: "Show more past decisions"}
				</button>
			)}
		</div>
	);
}

/**
 * The open decisions, newest first, and the past decisions under them, narrowed alike by the
 * search. Arrow keys move along the rows and show each in the inbox, as K and J step through the
 * open ones there; a row opens its card on its own address, a past one to read.
 */
export function DecisionRows(
	{
		cards,
		currentKey,
		currentPastKey,
		history,
		id,
		now = new Date(),
		onOpen,
		onPages,
		onRetry,
		onStep,
		pages,
		placement = "sidebar",
		query,
		status,
		total,
		unseen,
	}: {
		/** The rows to show: the list, filtered by the search. */
		cards: readonly DecisionInboxCard[];
		currentKey?: string;
		currentPastKey?: string;
		/** Past decisions, every one or those the search finds; without it the list is open alone. */
		history?: DecisionHistory;
		id?: string;
		now?: Date;
		/**
		 * A plain press of a row, with its document and the address it opens; without it the link is
		 * followed as any other.
		 */
		onOpen?: (channelId: string, path: string) => void;
		onPages: (pages: number) => void;
		onRetry: () => void;
		/** An arrow key moved to the row that opens this address. */
		onStep?: (path: string) => void;
		pages: number;
		placement?: DecisionsPlacement;
		query: string;
		status: DecisionInboxStatus;
		/** Open cards before the search: what the heading counts. */
		total: number;
		unseen: (card: DecisionInboxCard) => boolean;
	},
) {
	let headingId = useId();
	let list = useRef<HTMLDivElement>(null);
	let currentIndex = cards.findIndex(card => cardKey(card) === currentKey);
	let shown = shownRows(cards.length, pages, currentIndex);
	let remaining = cards.length - shown;
	let searching = query.trim().length > 0;
	let follow = (channelId: string, path: string) => (event: MouseEvent<HTMLAnchorElement>) => {
		if (
			!onOpen || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey
			|| event.shiftKey || event.altKey
		) return;
		event.preventDefault();
		onOpen(channelId, path);
	};
	let onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
		if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
		let rows = [
			...list.current?.querySelectorAll<HTMLElement>("[data-decision-row], [data-decision-past]")
				?? [],
		];
		let at = rows.indexOf(document.activeElement as HTMLElement);
		if (at === -1) return;
		let next = rows[at + (event.key === "ArrowDown" ? 1 : -1)];
		event.preventDefault();
		if (!next) return;
		next.focus();
		let path = next.getAttribute("href");
		if (path) onStep?.(path);
	};
	let projects = projectCount(cards);
	let past = history ? filterCards(history.cards, query) : [];
	let heading = searching && total > 0
		? `${cards.length} of ${total} match`
		: !searching && total > 0
		? `${total} open in ${projects} ${projects === 1 ? "project" : "projects"}`
		: undefined;
	let nothing = searching && cards.length === 0 && past.length === 0
		&& (history ? history.status === "ready" : total > 0);
	return (
		<div
			className="decision-rows"
			data-placement={placement}
			id={id}
			onKeyDown={onKeyDown}
			ref={list}
		>
			{heading
				? (
					<h2 className="project-sidebar-projects-heading decision-rows-heading" id={headingId}>
						<span aria-live={searching ? "polite" : undefined}>{heading}</span>
					</h2>
				)
				: <h2 className="sr-only" id={headingId}>Open decisions</h2>}
			{status === "loading" && total === 0 && (
				<p className="decision-rows-status" data-loading="" role="status">Loading decisions…</p>
			)}
			{status === "error" && total === 0 && (
				<div className="decision-rows-status" role="status">
					<p>Couldn't load decisions.</p>
					<button className="project-sidebar-load-more" onClick={onRetry} type="button">
						Try again
					</button>
				</div>
			)}
			{status === "ready" && total === 0 && !searching && (
				<div className="decision-rows-empty">
					<p className="decision-rows-empty-title">No open decisions</p>
					<p>Questions waiting on an answer in any of your projects appear here, newest first.</p>
				</div>
			)}
			{nothing && <p className="decision-rows-empty">No decisions match “{query.trim()}”</p>}
			{shown > 0 && (
				<div aria-labelledby={headingId} role="group">
					{dayGroups(cards.slice(0, shown), now).map(group => (
						<div className="decision-rows-group" key={group.label}>
							<h3 className="decision-rows-day">{group.label}</h3>
							<ul className="decision-rows-list">
								{group.cards.map(card => {
									let key = cardKey(card);
									let current = key === currentKey;
									let isUnseen = unseen(card);
									let title = plainInlineText(card.title);
									return (
										<li key={key}>
											<a
												aria-current={current ? "page" : undefined}
												aria-label={rowLabel(card, title, isUnseen)}
												className="decision-row"
												data-decision-row={key}
												data-unseen={isUnseen || undefined}
												href={decisionPath(card)}
												onClick={follow(card.channelId, decisionPath(card))}
											>
												<span aria-hidden="true" className="decision-row-mark" />
												<span className="decision-row-title">{title}</span>
												<span className="decision-row-age">
													{card.askedAt ? historyAge(card.askedAt, now) : ""}
												</span>
												<span className="decision-row-place">
													<span className="decision-row-project">{card.repositoryName}</span>
													<span className="decision-row-document">{card.documentTitle}</span>
												</span>
												{card.questions > 1 && (
													<span className="decision-row-count">
														<Count appearance="quiet" typography="metadata">{card.questions}</Count>
													</span>
												)}
											</a>
										</li>
									);
								})}
							</ul>
						</div>
					))}
				</div>
			)}
			{remaining > 0 && (
				<button
					className="decision-rows-more"
					onClick={() => onPages(Math.ceil(shown / INBOX_ROWS_PAGE) + 1)}
					type="button"
				>
					Show {Math.min(INBOX_ROWS_PAGE, remaining)} more
				</button>
			)}
			{history && (
				<PastRows
					current={currentPastKey}
					follow={follow}
					found={past}
					history={history}
					now={now}
					searching={searching}
				/>
			)}
		</div>
	);
}
