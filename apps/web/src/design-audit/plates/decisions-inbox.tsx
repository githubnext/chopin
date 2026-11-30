import { useMemo, useState } from "react";

import { DecisionRows, SidebarModeSwitch } from "../../decisions/decision-list";
import { DecisionInboxContext } from "../../decisions/inbox-context";
import { cardKey, filterCards } from "../../decisions/inbox-model";
import { parseDecisionPath } from "../../decisions/inbox-path";
import DecisionInboxPage from "../../decisions/inbox-page";
import { AuditPlate, StateLabel } from "../frame";
import { inboxFixtureCards, inboxFixtureDetail } from "./decisions-inbox-fixtures";

import type { ReactNode } from "react";
import type { DecisionInboxCard } from "@chopin/protocol/decision-inbox";
import type { DecisionInboxHost } from "../../decisions/inbox-context";
import type { DecisionRoute } from "../../decisions/inbox-path";
import type { DecisionInbox, DecisionInboxStatus } from "../../decisions/use-decision-inbox";

// The page's own clock reads the ages on the inbox, so the rows read theirs from the same moment.
const NOW = new Date();
const CARDS = inboxFixtureCards(NOW);
const MANY = inboxFixtureCards(NOW, 30);

function noop() {}

function Sidebar({ children }: { children: ReactNode }) {
	return (
		<div className="project-sidebar design-audit-inbox-sidebar" data-tooltip-edge="">
			{children}
		</div>
	);
}

function Rows(
	{ cards, currentKey, onPages = noop, pages = 1, query = "", status = "ready", total }: {
		cards: readonly DecisionInboxCard[];
		currentKey?: string;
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
				<DecisionRows
					cards={cards}
					currentKey={currentKey}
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
	{ cardId, cards: initial = CARDS, label }: {
		cardId?: string;
		cards?: readonly DecisionInboxCard[];
		label: string;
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
					let card = cards.find(value => value.channelId === channelId && value.id === id);
					return card && inboxFixtureDetail(card);
				},
			},
		};
	}, [cards]);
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
	let current = CARDS[1]!;
	return (
		<AuditPlate
			description="The sidebar's Projects and Decisions switch, the open decisions newest first under Today, Yesterday and Earlier (unseen, current, several questions, long titles, Show more, search, loading, error and empty), and the inbox's main view with the real Decision card."
			item="decisions-inbox"
			title="Decisions inbox"
		>
			<div className="design-audit-inbox-grid">
				<div>
					<StateLabel>Switch, Decisions chosen</StateLabel>
					<Sidebar>
						<SidebarModeSwitch count={CARDS.length} mode={mode} onMode={setMode} />
					</Sidebar>
				</div>
				<div>
					<StateLabel>Switch, Projects chosen</StateLabel>
					<Sidebar>
						<SidebarModeSwitch count={CARDS.length} mode="projects" onMode={noop} />
					</Sidebar>
				</div>
				<div>
					<StateLabel>Switch, list not read yet</StateLabel>
					<Sidebar>
						<SidebarModeSwitch mode="decisions" onMode={noop} />
					</Sidebar>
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
						<StateLabel>Search</StateLabel>
						<Rows
							cards={filterCards(CARDS, "verify create")}
							query="verify create"
							total={CARDS.length}
						/>
					</div>
					<div>
						<StateLabel>Search, nothing matches</StateLabel>
						<Rows cards={[]} query="refund" total={CARDS.length} />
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
					<StateLabel>Inbox, no open decisions</StateLabel>
					<InboxSpecimen cards={[]} label="Inbox specimen, empty" />
				</div>
			</div>
		</AuditPlate>
	);
}
