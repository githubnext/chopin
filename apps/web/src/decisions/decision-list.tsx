/**
 * The sidebar's Decisions mode: the switch between Projects and Decisions, the decisions search,
 * and the list itself, newest first under Today, Yesterday and Earlier. The Projects sidebar and
 * the phone documents sheet draw the same parts.
 */

import { useEffect, useId, useRef } from "react";
import { Count } from "@chopin/editor/count";
import { DecisionIcon, DocumentIcon, SearchIcon } from "@chopin/icons";
import { plainInlineText } from "@chopin/question/react";

import { historyAge } from "../document-history";
import { decisionPath } from "./inbox-path";
import { cardKey, dayGroups, INBOX_ROWS_PAGE, projectCount, shownRows } from "./inbox-model";

import type { KeyboardEvent, MouseEvent, ReactNode, Ref } from "react";
import type { DecisionInboxCard } from "@chopin/protocol/decision-inbox";
import type { DecisionInboxStatus } from "./use-decision-inbox";
import type { SidebarMode } from "./sidebar-mode";

import "./decisions.css";

/** Where the parts are drawn: the desktop sidebar, or the phone documents sheet. */
export type DecisionsPlacement = "sidebar" | "sheet";

/** What the sidebar and the documents sheet read and do in Decisions mode. */
export type SidebarDecisions = {
	/** Every open card, newest first: the switch counts these. */
	cards: readonly DecisionInboxCard[];
	/** The card the inbox shows. */
	currentKey?: string;
	onPages: (pages: number) => void;
	onQuery: (query: string) => void;
	onRetry: () => void;
	onSearchOpen: (open: boolean) => void;
	onStep: (card: DecisionInboxCard) => void;
	pages: number;
	query: string;
	searchOpen: boolean;
	searchRef?: Ref<HTMLInputElement>;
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

/**
 * Projects or Decisions, as two segments: the chosen one is the raised page surface. Decisions
 * carries the number of open cards, the length of the list it shows.
 */
export function SidebarModeSwitch(
	{ controls, count, mode, onMode, placement = "sidebar", shortcut }: {
		/** The id of the list the switch changes. */
		controls?: string;
		/** Open cards, once the list has been read. */
		count?: number;
		mode: SidebarMode;
		onMode: (mode: SidebarMode) => void;
		placement?: DecisionsPlacement;
		/** The registry's chord, said in the switch's tooltip. */
		shortcut?: string;
	},
) {
	let tabs = useRef<HTMLDivElement>(null);
	let choose = (next: SidebarMode) => {
		onMode(next);
		requestAnimationFrame(() =>
			tabs.current?.querySelector<HTMLElement>(`[data-sidebar-mode="${next}"]`)?.focus({
				preventScroll: true,
			})
		);
	};
	let onKeyDown = (event: KeyboardEvent) => {
		if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
		event.preventDefault();
		choose(mode === "projects" ? "decisions" : "projects");
	};
	let tab = (value: SidebarMode, icon: ReactNode, label: string, trailing?: ReactNode) => (
		<button
			aria-controls={controls}
			aria-label={value === "decisions" && count !== undefined
				? `${label}, ${openDecisionsLabel(count)}`
				: undefined}
			aria-selected={mode === value}
			className="sidebar-mode-tab"
			data-sidebar-mode={value}
			data-tooltip={placement === "sidebar" && shortcut ? label : undefined}
			data-tooltip-shortcut={placement === "sidebar" ? shortcut : undefined}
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
	return (
		<div
			aria-label="Show in sidebar"
			className="sidebar-mode-switch"
			data-placement={placement}
			onKeyDown={onKeyDown}
			ref={tabs}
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

/**
 * Search decisions: a sidebar action until it is used, then a field that filters the list as it
 * is typed. Escape clears it and gives the action back.
 */
export function DecisionSearch(
	{ hint, inputRef, onQuery, open, onOpen, query }: {
		hint?: string;
		inputRef?: Ref<HTMLInputElement>;
		onOpen: (open: boolean) => void;
		onQuery: (query: string) => void;
		open: boolean;
		query: string;
	},
) {
	let button = useRef<HTMLButtonElement>(null);
	let field = useRef<HTMLInputElement | null>(null);
	let closing = useRef(false);
	useEffect(() => {
		if (open) field.current?.focus({ preventScroll: true });
		else if (closing.current) {
			closing.current = false;
			button.current?.focus({ preventScroll: true });
		}
	}, [open]);
	if (!open) {
		return (
			<button
				className="project-sidebar-primary-action"
				onClick={() => onOpen(true)}
				ref={button}
				type="button"
			>
				<SearchIcon aria-hidden="true" size={12} />
				<span>Search decisions</span>
				{hint && <kbd aria-hidden="true" className="project-sidebar-hint">{hint}</kbd>}
			</button>
		);
	}
	return (
		<label className="decisions-search">
			<SearchIcon aria-hidden="true" size={12} />
			<span className="sr-only">Search decisions</span>
			<input
				autoComplete="off"
				className="field"
				enterKeyHint="search"
				onBlur={() => {
					if (!query.trim()) onOpen(false);
				}}
				onChange={event => onQuery(event.target.value)}
				onKeyDown={event => {
					if (event.key !== "Escape") return;
					event.preventDefault();
					event.stopPropagation();
					onQuery("");
					closing.current = true;
					onOpen(false);
				}}
				placeholder="Search decisions"
				ref={node => {
					field.current = node;
					if (typeof inputRef === "function") inputRef(node);
					else if (inputRef) inputRef.current = node;
				}}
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

/**
 * The open decisions, newest first. Arrow keys move along the rows and show each in the inbox, as
 * K and J do there; a row opens its card on its own address.
 */
export function DecisionRows(
	{
		cards,
		currentKey,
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
		id?: string;
		now?: Date;
		/** A plain press of a row; without it the link is followed as any other. */
		onOpen?: (card: DecisionInboxCard) => void;
		onPages: (pages: number) => void;
		onRetry: () => void;
		/** An arrow key moved to this row. */
		onStep?: (card: DecisionInboxCard) => void;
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
	let follow = (card: DecisionInboxCard) => (event: MouseEvent<HTMLAnchorElement>) => {
		if (
			!onOpen || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey
			|| event.shiftKey || event.altKey
		) return;
		event.preventDefault();
		onOpen(card);
	};
	let onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
		if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
		let rows = [...list.current?.querySelectorAll<HTMLElement>("[data-decision-row]") ?? []];
		let at = rows.indexOf(document.activeElement as HTMLElement);
		if (at === -1) return;
		let next = rows[at + (event.key === "ArrowDown" ? 1 : -1)];
		event.preventDefault();
		if (!next) return;
		next.focus();
		let card = cards.find(value => cardKey(value) === next.dataset.decisionRow);
		if (card) onStep?.(card);
	};
	let projects = projectCount(cards);
	let heading = searching
		? `${cards.length} of ${total} match`
		: total > 0
		? `${total} open in ${projects} ${projects === 1 ? "project" : "projects"}`
		: undefined;
	return (
		<div className="decision-rows" data-placement={placement} id={id}>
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
			{status === "ready" && total === 0 && (
				<div className="decision-rows-empty">
					<p className="decision-rows-empty-title">No open decisions</p>
					<p>Questions waiting on an answer in any of your projects appear here, newest first.</p>
				</div>
			)}
			{searching && cards.length === 0 && total > 0 && (
				<p className="decision-rows-empty">No decisions match “{query.trim()}”</p>
			)}
			{shown > 0 && (
				<div aria-labelledby={headingId} onKeyDown={onKeyDown} ref={list} role="group">
					{dayGroups(cards.slice(0, shown), now).map(group => (
						<section aria-label={group.label} className="decision-rows-group" key={group.label}>
							<h3 aria-hidden="true" className="decision-rows-day">{group.label}</h3>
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
												onClick={follow(card)}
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
						</section>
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
		</div>
	);
}
