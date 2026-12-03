import { useId, useMemo, useState } from "react";

import {
	DecisionFilter,
	DecisionRows,
	SidebarModePanel,
	SidebarModeSwitch,
} from "../../decisions/decision-list";
import { DecisionInboxContext } from "../../decisions/inbox-context";
import { cardKey, filterCards } from "../../decisions/inbox-model";
import { parseDecisionPath } from "../../decisions/inbox-path";
import DecisionInboxPage from "../../decisions/inbox-page";
import { AuditPlate, StateLabel } from "../frame";
import {
	historyFixtureCards,
	historyFixtureDetail,
	inboxFixtureCards,
	inboxFixtureDetail,
} from "./decisions-inbox-fixtures";
import { auditChannel, auditProject, AuditSidebarProject } from "./document-fixtures";

import type { ReactNode } from "react";
import type { DecisionHistoryCard, DecisionInboxCard } from "@chopin/protocol/decision-inbox";
import type { DecisionInboxHost } from "../../decisions/inbox-context";
import type { DecisionRoute } from "../../decisions/inbox-path";
import type { SidebarMode } from "../../decisions/sidebar-mode";
import type { DecisionHistory } from "../../decisions/use-decision-history";
import type { DecisionInbox, DecisionInboxStatus } from "../../decisions/use-decision-inbox";

// The page's own clock reads the ages on the inbox, so the rows read theirs from the same moment.
const NOW = new Date();
const CARDS = inboxFixtureCards(NOW);
const MANY = inboxFixtureCards(NOW, 30);
const PAST = historyFixtureCards(NOW);
const PROJECT_DOCUMENTS = [
	auditChannel("verify-order-list", "Verify order list", { unansweredDecisions: 1 }),
	auditChannel("verify-create-order", "Verify create order", { unansweredDecisions: 2 }),
];

function noop() {}

const NONE_DROPPED: ReadonlySet<string> = new Set();

function Sidebar({ children }: { children: ReactNode }) {
	return (
		<div className="project-sidebar design-audit-inbox-sidebar" data-tooltip-edge="">
			{children}
		</div>
	);
}

/** The switch over the panel it shows, as the sidebar draws them. */
function SwitchSpecimen(
	{ count, mode, onMode = noop }: {
		count?: number;
		mode: SidebarMode;
		onMode?: (mode: SidebarMode) => void;
	},
) {
	let panel = useId();
	return (
		<Sidebar>
			<SidebarModeSwitch count={count} mode={mode} onMode={onMode} panel={panel} />
			<SidebarModePanel id={panel} mode={mode}>
				<div className="px-2">
					{mode === "decisions"
						? (
							<DecisionRows
								cards={count === undefined ? [] : CARDS.slice(0, 2)}
								now={NOW}
								onPages={noop}
								onRetry={noop}
								pages={1}
								query=""
								status={count === undefined ? "loading" : "ready"}
								total={count === undefined ? 0 : 2}
								unseen={card => !card.seen}
							/>
						)
						: (
							<AuditSidebarProject
								entry={auditProject({ channels: PROJECT_DOCUMENTS, status: "ready" })}
							/>
						)}
				</div>
			</SidebarModePanel>
		</Sidebar>
	);
}

/** Past decisions as the list reads them, its first page shown until Show more reads the rest. */
function pastDecisions(
	status: DecisionHistory["status"],
	pages: number,
	onMore: () => void,
): DecisionHistory {
	return {
		status,
		cards: status === "ready" ? PAST.slice(0, pages > 1 ? PAST.length : 4) : [],
		more: pages === 1,
		moreStatus: "idle",
		onMore,
		onRetry: noop,
	};
}

function Rows(
	{
		cards,
		currentKey,
		currentPastKey,
		filter,
		history,
		onPages = noop,
		pages = 1,
		query = "",
		status = "ready",
		total,
	}: {
		cards: readonly DecisionInboxCard[];
		currentKey?: string;
		currentPastKey?: string;
		/** The list's search field above it, holding `query`. */
		filter?: (query: string) => void;
		history?: DecisionHistory;
		onPages?: (pages: number) => void;
		pages?: number;
		query?: string;
		status?: DecisionInboxStatus;
		total?: number;
	},
) {
	return (
		<Sidebar>
			<div className="px-2 py-2">
				{filter && <DecisionFilter onQuery={filter} query={query} />}
				<DecisionRows
					cards={cards}
					currentKey={currentKey}
					currentPastKey={currentPastKey}
					history={history}
					now={NOW}
					onPages={onPages}
					onRetry={noop}
					pages={pages}
					query={query}
					status={status}
					total={total ?? cards.length}
					unseen={card => !card.seen}
				/>
			</div>
		</Sidebar>
	);
}

/**
 * The inbox page on its fixtures, live within the specimen: stepping and saving move its own
 * address, and a saved card leaves its list, as they do in the navigation.
 */
function InboxSpecimen(
	{ cardId, cards: initial = CARDS, label, unreadable }: {
		cardId?: string;
		cards?: readonly DecisionInboxCard[];
		label: string;
		/** A listed card whose own read finds nothing, as when it closed between the two reads. */
		unreadable?: string;
	},
) {
	let [cards, setCards] = useState(initial);
	let [route, setRoute] = useState<DecisionRoute>(() => {
		let card = initial.find(value => value.id === cardId);
		return cardId ? { channelId: card?.channelId ?? "doc-gone", cardId } : {};
	});
	let host = useMemo<DecisionInboxHost>(() => {
		let inbox: DecisionInbox = {
			cards,
			documentChanged: noop,
			dropRepositories: noop,
			dropped: NONE_DROPPED,
			reads: 0,
			reload: noop,
			saved: card => setCards(current => current.filter(value => cardKey(value) !== cardKey(card))),
			seen: noop,
			status: "ready",
			unseen: card => !card.seen,
		};
		return {
			inbox,
			navigate: destination => setRoute(parseDecisionPath(destination) ?? {}),
			routes: {
				answer: async (_channelId, id) => ({
					ok: true,
					id,
					resolver: "olivia",
					answers: {},
					channelRevision: 8,
				}),
				detail: async (channelId, id) => {
					if (id === unreadable) return undefined;
					let card = cards.find(value => value.channelId === channelId && value.id === id);
					return card && inboxFixtureDetail(card);
				},
			},
		};
	}, [cards, unreadable]);
	return (
		<div aria-label={label} className="design-audit-inbox-frame" role="group">
			<DecisionInboxContext.Provider value={host}>
				<DecisionInboxPage route={route} self="olivia" />
			</DecisionInboxContext.Provider>
		</div>
	);
}

/** A past decision in the inbox, read from its fixture, or one whose read finds nothing. */
function PastSpecimen(
	{ card, label, missing = false }: { card: DecisionHistoryCard; label: string; missing?: boolean },
) {
	let host = useMemo<DecisionInboxHost>(() => ({
		inbox: {
			cards: CARDS,
			documentChanged: noop,
			dropRepositories: noop,
			dropped: NONE_DROPPED,
			reads: 0,
			reload: noop,
			saved: noop,
			seen: noop,
			status: "ready",
			unseen: () => false,
		},
		navigate: noop,
		routes: {
			answer: () => Promise.reject(new Error("a past decision is not answered")),
			detail: async () => undefined,
			past: async () => missing ? undefined : historyFixtureDetail(card, NOW),
		},
	}), [card, missing]);
	return (
		<div aria-label={label} className="design-audit-inbox-frame" role="group">
			<DecisionInboxContext.Provider value={host}>
				<DecisionInboxPage
					route={{ channelId: card.channelId, cardId: card.id, past: true }}
					self="olivia"
				/>
			</DecisionInboxContext.Provider>
		</div>
	);
}

/**
 * A past decision opened again since its row was read: its own read finds nothing, the list reads
 * its document again and finds it open, and the inbox goes to its open address.
 */
function ReopenedSpecimen({ card, label }: { card: DecisionHistoryCard; label: string }) {
	let [cards, setCards] = useState<readonly DecisionInboxCard[]>(CARDS);
	let [route, setRoute] = useState<DecisionRoute>({
		channelId: card.channelId,
		cardId: card.id,
		past: true,
	});
	let reopened: DecisionInboxCard = {
		...CARDS[0]!,
		id: card.id,
		channelId: card.channelId,
		documentTitle: card.documentTitle,
		path: card.path,
		title: card.title,
		status: "reopened",
	};
	let host = useMemo<DecisionInboxHost>(() => ({
		inbox: {
			cards,
			documentChanged: channelId => {
				if (channelId === card.channelId) setCards(current => [...current, reopened]);
			},
			dropped: NONE_DROPPED,
			dropRepositories: noop,
			reads: 0,
			reload: noop,
			saved: noop,
			seen: noop,
			status: "ready",
			unseen: () => false,
		},
		navigate: destination => setRoute(parseDecisionPath(destination) ?? {}),
		routes: {
			answer: () => Promise.reject(new Error("not answered here")),
			detail: async () => ({
				...inboxFixtureDetail(CARDS[0]!),
				card: { ...reopened, revision: 3 },
			}),
			past: async () => undefined,
		},
	}), [cards, card]);
	return (
		<div aria-label={label} className="design-audit-inbox-frame" role="group">
			<DecisionInboxContext.Provider value={host}>
				<DecisionInboxPage route={route} self="olivia" />
			</DecisionInboxContext.Provider>
		</div>
	);
}

export function DecisionsInboxPlate() {
	let [mode, setMode] = useState<"projects" | "decisions">("decisions");
	let [pages, setPages] = useState(1);
	let [query, setQuery] = useState("verify create");
	let [pastQuery, setPastQuery] = useState("density");
	let [pastPages, setPastPages] = useState(1);
	let current = CARDS[1]!;
	return (
		<AuditPlate
			description="The sidebar's Projects and Decisions switch, the open decisions newest first under Today, Yesterday and Earlier (unseen, current, several questions, long titles, Show more, search, loading, error and empty), the past decisions under them with nothing typed and as a search narrows them (answered with the answer chosen, discarded, expired, cancelled, current, loading, searching, too long, failed), and the inbox's main view with the real Decision card, open to answer or past to read."
			item="decisions-inbox"
			title="Decisions inbox"
		>
			<div className="design-audit-inbox-grid">
				<div>
					<StateLabel>Switch, Decisions chosen</StateLabel>
					<SwitchSpecimen count={CARDS.length} mode={mode} onMode={setMode} />
				</div>
				<div>
					<StateLabel>Switch, Projects chosen</StateLabel>
					<SwitchSpecimen count={CARDS.length} mode="projects" />
				</div>
				<div>
					<StateLabel>Switch, list not read yet</StateLabel>
					<SwitchSpecimen mode="decisions" />
				</div>
			</div>
			<div className="design-audit-inbox-grid">
				<div>
					<StateLabel>Unseen, current, several questions, long titles</StateLabel>
					<Rows cards={CARDS} currentKey={cardKey(current)} />
				</div>
				<div>
					<StateLabel>Show more</StateLabel>
					<div className="design-audit-inbox-scroll">
						<Rows cards={MANY} onPages={setPages} pages={pages} />
					</div>
				</div>
				<div className="design-audit-inbox-stack">
					<div>
						<StateLabel>Filter</StateLabel>
						<Rows
							cards={filterCards(CARDS, query)}
							filter={setQuery}
							query={query}
							total={CARDS.length}
						/>
					</div>
					<div>
						<StateLabel>Filter, nothing matches</StateLabel>
						<Rows cards={[]} filter={noop} query="refund" total={CARDS.length} />
					</div>
					<div>
						<StateLabel>Loading</StateLabel>
						<Rows cards={[]} status="loading" />
					</div>
					<div>
						<StateLabel>Error</StateLabel>
						<Rows cards={[]} status="error" />
					</div>
					<div>
						<StateLabel>Empty</StateLabel>
						<Rows cards={[]} />
					</div>
				</div>
			</div>
			<div className="design-audit-inbox-grid">
				<div>
					<StateLabel>Past decisions under the open ones, one on screen</StateLabel>
					<Rows
						cards={CARDS.slice(0, 2)}
						currentPastKey={cardKey(PAST[2]!)}
						history={pastDecisions("ready", 1, noop)}
						total={2}
					/>
				</div>
				<div className="design-audit-inbox-stack">
					<div>
						<StateLabel>Past decisions loading</StateLabel>
						<Rows cards={CARDS.slice(0, 1)} history={pastDecisions("loading", 1, noop)} />
					</div>
					<div>
						<StateLabel>Past decisions couldn't load</StateLabel>
						<Rows cards={CARDS.slice(0, 1)} history={pastDecisions("error", 1, noop)} />
					</div>
				</div>
				<div>
					<StateLabel>No open decisions, past ones under them</StateLabel>
					<Rows cards={[]} history={pastDecisions("ready", 1, noop)} />
				</div>
			</div>
			<div className="design-audit-inbox-grid">
				<div>
					<StateLabel>Search, with past decisions</StateLabel>
					<Rows
						cards={filterCards(CARDS, pastQuery)}
						filter={value => {
							setPastQuery(value);
							setPastPages(1);
						}}
						history={pastDecisions("ready", pastPages, () => setPastPages(2))}
						query={pastQuery}
						total={CARDS.length}
					/>
				</div>
				<div className="design-audit-inbox-stack">
					<div>
						<StateLabel>Search, past decisions only</StateLabel>
						<Rows
							cards={[]}
							filter={noop}
							history={pastDecisions("ready", 2, noop)}
							query="density"
						/>
					</div>
				</div>
				<div className="design-audit-inbox-stack">
					<div>
						<StateLabel>Search, past decisions being searched</StateLabel>
						<Rows
							cards={[]}
							filter={noop}
							history={pastDecisions("loading", 1, noop)}
							query="cadence"
							total={CARDS.length}
						/>
					</div>
					<div>
						<StateLabel>Search, too long for past decisions</StateLabel>
						<Rows
							cards={[]}
							filter={noop}
							history={pastDecisions("over-limit", 1, noop)}
							query="one two three four five six seven eight nine ten eleven"
							total={CARDS.length}
						/>
					</div>
					<div>
						<StateLabel>Search, past decisions failed</StateLabel>
						<Rows
							cards={[]}
							filter={noop}
							history={pastDecisions("error", 1, noop)}
							query="cadence"
							total={CARDS.length}
						/>
					</div>
				</div>
			</div>
			<div className="design-audit-inbox-pages">
				<div>
					<StateLabel>Inbox, a card with two questions</StateLabel>
					<InboxSpecimen cardId={current.id} label="Inbox specimen" />
				</div>
				<div>
					<StateLabel>Inbox, a card that isn't open</StateLabel>
					<InboxSpecimen cardId="answered-already" label="Inbox specimen, not open" />
				</div>
				<div>
					<StateLabel>Inbox, a listed card that can't be read</StateLabel>
					<InboxSpecimen
						cardId={CARDS[2]!.id}
						label="Inbox specimen, can't be found"
						unreadable={CARDS[2]!.id}
					/>
				</div>
				<div>
					<StateLabel>Inbox, no open decisions</StateLabel>
					<InboxSpecimen cards={[]} label="Inbox specimen, empty" />
				</div>
				<div>
					<StateLabel>Inbox, a past decision answered</StateLabel>
					<PastSpecimen card={PAST[0]!} label="Past decision, answered" />
				</div>
				<div>
					<StateLabel>Inbox, a past decision with two questions</StateLabel>
					<PastSpecimen card={PAST[1]!} label="Past decision, two questions" />
				</div>
				<div>
					<StateLabel>Inbox, a past decision discarded</StateLabel>
					<PastSpecimen card={PAST[2]!} label="Past decision, discarded" />
				</div>
				<div>
					<StateLabel>Inbox, a past decision expired</StateLabel>
					<PastSpecimen card={PAST[3]!} label="Past decision, expired" />
				</div>
				<div>
					<StateLabel>Inbox, a past decision cancelled</StateLabel>
					<PastSpecimen card={PAST[4]!} label="Past decision, cancelled" />
				</div>
				<div>
					<StateLabel>Inbox, a past decision that can't be found</StateLabel>
					<PastSpecimen card={PAST[5]!} label="Past decision, not found" missing />
				</div>
				<div>
					<StateLabel>Inbox, a past decision opened again since</StateLabel>
					<ReopenedSpecimen card={PAST[0]!} label="Past decision, opened again" />
				</div>
			</div>
		</AuditPlate>
	);
}
