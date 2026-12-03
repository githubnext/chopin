/**
 * Dev-only: open decision cards for the design audit's Decisions inbox specimens, in the inbox's
 * wire shapes (`@chopin/protocol/decision-inbox`), with the definition and shared draft each card
 * renders from, and past ones with the card each shows settled.
 */

import { create } from "@chopin/question";

import type {
	DecisionHistoryCard,
	DecisionHistoryDetail,
	DecisionInboxCard,
	DecisionInboxDetail,
} from "@chopin/protocol/decision-inbox";
import type { Question } from "@chopin/protocol";

type Fixture = {
	id: string;
	repository: "pet-store-example" | "chopin" | "design-system";
	document: string;
	header: string;
	prompt: string;
	options: string[];
	/** Minutes before now it was asked; absent for a card asked before the time was kept. */
	minutes?: number;
	questions?: number;
	seen?: boolean;
	origin?: DecisionInboxCard["origin"];
	askedBy?: string;
};

const FIXTURES: Fixture[] = [
	{
		id: "line-items",
		repository: "pet-store-example",
		document: "Verify order list",
		header: "Order line items",
		prompt: "Should GET /orders list each order's line items, or only its total?",
		options: ["Totals only", "Line items, paged", "Line items, all"],
		minutes: 0,
	},
	{
		id: "savings",
		repository: "pet-store-example",
		document: "Verify create promotion",
		header: "Promotion savings",
		prompt: "Are promotion savings worked out per unit or per order line?",
		options: ["Per unit", "Per order line"],
		minutes: 4,
		questions: 2,
	},
	{
		id: "empty-cart",
		repository: "pet-store-example",
		document: "Verify create order",
		header: "Empty cart",
		prompt: "What should `create_order` answer when the cart is empty?",
		options: ["400 with a reason", "201 with an empty order"],
		minutes: 12,
	},
	{
		id: "admin",
		repository: "pet-store-example",
		document: "Verify create category",
		header: "Who may edit categories",
		prompt: "Do category routes need the admin role, or any signed-in user?",
		options: ["Admin role", "Any signed-in user"],
		minutes: 38,
		seen: true,
		origin: "human",
		askedBy: "mona",
	},
	{
		id: "resources",
		repository: "chopin",
		document: "Machine resources",
		header: "Default memory limit",
		prompt: "Should a machine's agents share half its memory by default, as Docker does?",
		options: ["50% of the host", "75% of the host"],
		minutes: 60,
		seen: true,
	},
	{
		id: "unknown-path",
		repository: "pet-store-example",
		document: "Verify serve_frontend",
		header: "Paths outside the frontend's build folder",
		prompt: "What should `serve_frontend` answer for a path outside the frontend's dist folder?",
		options: ["404", "index.html"],
		minutes: 120,
		seen: true,
	},
	{
		id: "password",
		repository: "pet-store-example",
		document: "Verify login and register, with the password rules the signup form shows",
		header: "Password length",
		prompt: "What is the shortest password register accepts?",
		options: ["8 characters", "12 characters"],
		minutes: 180,
		questions: 3,
		seen: true,
	},
	{
		id: "density",
		repository: "chopin",
		document: "Decisions sidebar",
		header: "Row density",
		prompt: "Should a decision take one line in the sidebar, or two?",
		options: ["One line", "Two lines"],
		minutes: 300,
		seen: true,
	},
	{
		id: "banner",
		repository: "pet-store-example",
		document: "Verify get_banner",
		header: "No active banner",
		prompt: "What does `get_banner` return when no banner is active?",
		options: ["204", "The newest banner"],
		minutes: 60 * 26,
		seen: true,
	},
	{
		id: "signout",
		repository: "pet-store-example",
		document: "Verify Cart",
		header: "Cart after sign-out",
		prompt: "Does the cart keep its items after the person signs out?",
		options: ["Keep them", "Clear them"],
		minutes: 60 * 30,
		seen: true,
	},
	{
		id: "stock",
		repository: "pet-store-example",
		document: "Verify create order",
		header: "Last item in stock",
		prompt: "Two orders race for the last item: which one wins?",
		options: ["First to commit", "Both fail"],
		minutes: 60 * 24 * 2 + 300,
		seen: true,
	},
	{
		id: "tokens",
		repository: "design-system",
		document: "Count tokens",
		header: "Quiet count colour",
		prompt: "Should quiet counts use gray-50 or the page surface?",
		options: ["gray-50", "Page surface"],
		minutes: 60 * 24 * 4,
		seen: true,
	},
];

const REPOSITORIES = {
	"pet-store-example": { id: "R_pet", position: 0 },
	chopin: { id: "R_chopin", position: 1 },
	"design-system": { id: "R_design", position: 2 },
} as const;

function slug(text: string): string {
	return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function channelId(fixture: Fixture): string {
	return `doc-${slug(fixture.document).slice(0, 24)}`;
}

function card(fixture: Fixture, now: Date): DecisionInboxCard {
	let repository = REPOSITORIES[fixture.repository];
	return {
		id: fixture.id,
		generation: 1,
		channelId: channelId(fixture),
		channelRevision: 7,
		documentTitle: fixture.document,
		path: `/documents/octo-org/${fixture.repository}/${slug(fixture.document)}`,
		repositoryId: repository.id,
		repositoryOwner: "octo-org",
		repositoryName: fixture.repository,
		projectPosition: repository.position,
		title: fixture.header,
		prompt: fixture.prompt,
		questions: fixture.questions ?? 1,
		unanswered: fixture.questions ?? 1,
		status: "open",
		...(fixture.minutes === undefined
			? {}
			: { askedAt: new Date(now.getTime() - fixture.minutes * 60_000).toISOString() }),
		origin: fixture.origin ?? "planner",
		...(fixture.askedBy ? { askedBy: fixture.askedBy } : {}),
		draft: false,
		canAnswer: true,
		seen: fixture.seen ?? false,
	};
}

/** Older cards, enough to page the sidebar's list. */
function earlier(index: number): Fixture {
	return {
		id: `earlier-${index}`,
		repository: index % 3 === 0 ? "design-system" : "pet-store-example",
		document: `Verify endpoint ${index + 1}`,
		header: `Endpoint ${index + 1} paging`,
		prompt: `Should endpoint ${index + 1} page its results?`,
		options: ["Page them", "Return them all"],
		minutes: 60 * 24 * (6 + index),
		seen: true,
	};
}

/** The specimen's open cards: today's, yesterday's and earlier ones, `total` in all. */
export function inboxFixtureCards(now: Date, total = FIXTURES.length): DecisionInboxCard[] {
	let fixtures = [...FIXTURES];
	for (let index = 0; fixtures.length < total; index++) fixtures.push(earlier(index));
	return fixtures.slice(0, total).map(fixture => card(fixture, now));
}

function fixtureOf(card: DecisionInboxCard): Fixture {
	let index = /^earlier-(\d+)$/.exec(card.id);
	return FIXTURES.find(fixture => fixture.id === card.id) ?? earlier(Number(index?.[1] ?? 0));
}

const SECOND_QUESTIONS = [
	{
		header: "Stacking",
		prompt: "Can two promotions apply to one order line?",
		options: ["Never", "When both allow it"],
	},
	{
		header: "Expiry",
		prompt: "Does a promotion that expires mid-checkout still apply?",
		options: ["Yes, as shown", "No, recalculate"],
	},
];

/** Everything the inbox's Decision card renders for one fixture card. */
export function inboxFixtureDetail(card: DecisionInboxCard): DecisionInboxDetail {
	let fixture = fixtureOf(card);
	let asked = [
		{ header: fixture.header, prompt: fixture.prompt, options: fixture.options },
		...SECOND_QUESTIONS,
	].slice(0, card.questions);
	let definition: Question.Definition = {
		questions: asked.map((question, index) => ({
			id: `q${index}`,
			header: question.header,
			question: question.prompt,
			multiple: false,
			options: question.options.map((label, option) => ({
				id: `q${index}o${option}`,
				label,
				description: "",
			})),
		})),
	};
	return {
		card: { ...card, revision: 3 },
		definition,
		model: Array.from(create(definition).toBinary()),
		meta: {
			status: "open",
			origin: card.origin,
			involved: [],
			history: [],
			optionOrigins: {},
			refining: false,
			hasProse: false,
			proseOrphaned: false,
		},
		value: {
			id: card.id,
			questions: asked.map((question, index) => ({
				id: `q${index}`,
				header: question.header,
				prompt: question.prompt,
				multiple: false,
				options: question.options.map((label, option) => ({ id: `q${index}o${option}`, label })),
			})),
			status: "open",
		},
	};
}

type Past = {
	id: string;
	repository: "chopin" | "design-system";
	document: string;
	header: string;
	status: DecisionHistoryCard["status"];
	/** What was asked, the answer among them for an answered one. */
	options: string[];
	answer?: string;
	minutes: number;
	questions?: number;
};

const PAST: Past[] = [
	{
		id: "past-density",
		repository: "chopin",
		document: "Decisions sidebar",
		header: "Sidebar density",
		status: "answered",
		options: [
			"Compact rows, comfortable section spacing",
			"Compact everywhere",
			"Comfortable everywhere",
		],
		answer: "Compact rows, comfortable section spacing",
		minutes: 60 * 24 * 2,
	},
	{
		id: "past-phone-density",
		repository: "chopin",
		document: "Phone documents sheet",
		header: "Card density on phones",
		status: "answered",
		options: ["Compact", "Comfortable"],
		answer: "Comfortable",
		minutes: 60 * 24 * 5,
		questions: 2,
	},
	{
		id: "past-table-density",
		repository: "design-system",
		document: "Count tokens",
		header: "Table density",
		status: "discarded",
		options: ["Compact", "Regular"],
		minutes: 60 * 24 * 9,
	},
	{
		id: "past-chart-density",
		repository: "design-system",
		document: "Chart tokens",
		header: "Chart label density",
		status: "expired",
		options: ["Every other tick", "Every tick"],
		minutes: 60 * 24 * 12,
	},
	{
		id: "past-list-density",
		repository: "chopin",
		document: "Machine resources",
		header: "Machine list density",
		status: "cancelled",
		options: ["Compact", "Comfortable"],
		minutes: 60 * 24 * 20,
	},
	{
		id: "past-menu-density",
		repository: "chopin",
		document: "Account menu",
		header: "Menu density",
		status: "answered",
		options: ["Match the sidebar", "Roomier than the sidebar"],
		answer: "Match the sidebar",
		minutes: 60 * 24 * 31,
	},
];

/** Past decisions a search for "density" finds: answered, discarded, expired and cancelled. */
export function historyFixtureCards(now: Date): DecisionHistoryCard[] {
	return PAST.map(past => ({
		id: past.id,
		channelId: `doc-${slug(past.document).slice(0, 24)}`,
		documentTitle: past.document,
		path: `/documents/octo-org/${past.repository}/${slug(past.document)}`,
		repositoryId: REPOSITORIES[past.repository].id,
		repositoryOwner: "octo-org",
		repositoryName: past.repository,
		title: past.header,
		prompt: `${past.header}?`,
		questions: past.questions ?? 1,
		status: past.status,
		...(past.answer ? { answer: past.answer } : {}),
		askedAt: new Date(now.getTime() - past.minutes * 60_000).toISOString(),
		origin: "planner",
	}));
}

/** A past card's second question, for the one that asked two. */
const ROW_HEIGHT = {
	header: "Row height",
	prompt: "How tall is a row on a phone?",
	options: ["44px", "52px"],
	answer: "44px",
};

const SHOWN_SETTLED = { answered: "decided", discarded: "discarded", expired: "expired" } as const;

/** Everything the inbox shows of one past fixture card: settled by olivia a day after it was asked. */
export function historyFixtureDetail(card: DecisionHistoryCard, now: Date): DecisionHistoryDetail {
	let past = PAST.find(value => value.id === card.id) ?? PAST[0]!;
	let asked = [
		{ header: past.header, prompt: card.prompt, options: past.options, answer: past.answer },
		ROW_HEIGHT,
	].slice(0, card.questions);
	let at = Math.floor((now.getTime() - (past.minutes - 60 * 24) * 60_000) / 1_000);
	let answered = card.status === "answered";
	let status = card.status === "cancelled" ? undefined : SHOWN_SETTLED[card.status];
	let resolver = card.status === "expired" ? undefined : "olivia";
	return {
		card,
		value: {
			id: card.id,
			...(status ? { status } : {}),
			...(resolver ? { by: resolver, at: new Date(at * 1_000).toISOString() } : {}),
			questions: asked.map((question, index) => {
				let chosen = question.answer ? question.options.indexOf(question.answer) : -1;
				return {
					id: `q${index}`,
					header: question.header,
					prompt: question.prompt,
					multiple: false,
					options: question.options.map((label, option) => ({ id: `q${index}o${option}`, label })),
					...(answered && question.answer
						? { answer: question.answer, choices: [`q${index}o${chosen}`] }
						: {}),
				};
			}),
		},
		meta: {
			status: card.status === "answered"
				? "decided"
				: card.status === "cancelled"
				? "discarded"
				: card.status,
			origin: card.origin,
			...(answered ? { owner: "olivia", decidedAt: at } : {}),
			...(resolver ? { resolver } : {}),
			involved: resolver ? [resolver] : [],
			history: [],
			optionOrigins: {},
			refining: false,
			hasProse: false,
			proseOrphaned: false,
		},
	};
}
