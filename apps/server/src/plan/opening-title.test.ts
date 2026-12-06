/**
 * Opening a document converts it to MDX once and parses it at most once.
 *
 * `openingTitle` decides from the projection `restoreProjected` already made. These compare it with
 * the step `open` took before, which projected the document again, parsed it twice to ask whether
 * its title was already normalized, and projected and parsed it once more for the title, over
 * stored documents with and without updates saved after their last checkpoint.
 */

import { describe, expect, it, spyOn } from "bun:test";
import * as dialect from "@chopin/dialect";
import {
	$createHeadingNode,
	$isHeadingNode,
	displayTitle,
	documentTitleText,
	normalizeDocumentTitleTree,
	parse,
	serialize,
} from "@chopin/dialect";
import { $createParagraphNode, $createTextNode, $getRoot } from "lexical";
import * as Y from "yjs";

import { MemoryStorage } from "../storage/memory/adapter";
import * as room from "./room";
import * as Service from "./service";

import type { Server } from "bun";
import type { SocketData } from "../wire";

type Stored = { epoch: string; checkpoint: Uint8Array; source: string; journal: Uint8Array[] };
type Channel = { titles: boolean; title: string; archived: boolean; implementing: boolean };
type Edit = (document: room.Document) => void;

const CLIENT = 7;

function retitle(text: string): Edit {
	return document =>
		document.editor.update(() => {
			let first = $getRoot().getFirstChild();
			let heading = $createHeadingNode("h1").append($createTextNode(text));
			if ($isHeadingNode(first) && first.getTag() === "h1") first.replace(heading);
			else if (first) first.insertBefore(heading);
			else $getRoot().append(heading);
		}, { discrete: true });
}

const append: Edit = document =>
	document.editor.update(() => {
		$getRoot().append($createParagraphNode().append($createTextNode("Added later.")));
	}, { discrete: true });

const untitle: Edit = document =>
	document.editor.update(() => {
		let first = $getRoot().getFirstChild();
		if ($isHeadingNode(first)) first.remove();
	}, { discrete: true });

/** A checkpoint of `source`, then each edit saved as its own journal update after it. */
async function stored(source: string, edits: Edit[]): Promise<Stored> {
	let document = await room.create(source);
	let checkpoint = Y.encodeStateAsUpdate(document.doc);
	let saved = { epoch: document.epoch, checkpoint, source: room.project(document) };
	let journal: Uint8Array[] = [];
	for (let edit of edits) {
		let vector = Y.encodeStateVector(document.doc);
		edit(document);
		await room.settle();
		journal.push(Y.encodeStateAsUpdate(document.doc, vector));
	}
	document.doc.destroy();
	return { ...saved, journal };
}

/** What `open` decided before: its title step as it was, after `restore` projected every update. */
async function before(saved: Stored, channel: Channel) {
	let document = await room.restore(saved.epoch, saved.checkpoint, saved.source, []);
	for (let update of saved.journal) {
		Y.applyUpdate(document.doc, update, "remote");
		await room.settle();
		room.project(document);
	}
	await room.settle();
	document.doc.clientID = CLIENT;
	let sourceBefore = room.project(document);
	let alreadyNormalized =
		serialize(normalizeDocumentTitleTree(parse(sourceBefore), channel.title)) === sourceBefore
		&& displayTitle(documentTitleText(parse(sourceBefore)) ?? "") === channel.title;
	let titleMode = channel.titles
		&& (!channel.implementing && !channel.archived || alreadyNormalized);
	let normalized = titleMode ? room.enableTitle(document, channel.title) : undefined;
	let title = displayTitle(documentTitleText(parse(room.project(document))) ?? "");
	let rewrite = titleMode && !channel.archived && !channel.implementing
		&& (!!normalized || title !== channel.title);
	let outcome = {
		restored: sourceBefore,
		titled: titleMode,
		normalized: normalized?.source,
		rewrite,
		revised: rewrite && sourceBefore !== room.project(document),
		source: room.project(document),
		state: Y.encodeStateAsUpdate(document.doc),
	};
	document.doc.destroy();
	return outcome;
}

/** What `open` decides now, from the one projection `restoreProjected` made. */
async function after(saved: Stored, channel: Channel) {
	let { document, source } = await room.restoreProjected(
		saved.epoch,
		saved.checkpoint,
		saved.source,
		saved.journal.map(update => ({ epoch: saved.epoch, update })),
	);
	document.doc.clientID = CLIENT;
	let opening = Service.openingTitle(document, source, {
		titles: channel.titles,
		title: channel.title,
		active: !channel.archived && !channel.implementing,
	});
	let outcome = {
		restored: source,
		titled: opening.titled,
		normalized: opening.normalized?.source,
		rewrite: opening.rewrite,
		revised: opening.revised,
		source: room.project(document),
		state: Y.encodeStateAsUpdate(document.doc),
	};
	document.doc.destroy();
	return outcome;
}

async function hosted(source: string, title: string) {
	let storage = new MemoryStorage();
	let now = new Date();
	await storage.users.put({ id: "user", login: "user", avatarUrl: "", now });
	let channel = await storage.channels.create({
		id: crypto.randomUUID(),
		repositoryId: "repo",
		repositoryOwner: "owner",
		repositoryName: "repo",
		title,
		createdBy: "user",
		now,
		initial: await Service.initial(source),
	});
	let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
	let backend: Service.Backend = {
		documentTitles: true,
		storage,
		lease: () => lease,
		fatal: () => {},
	};
	let server = { publish() {} } as unknown as Server<SocketData>;
	return { storage, channel, backend, server };
}

/**
 * Save a paragraph per text as its own update, then stop as a process does before its next
 * checkpoint: only the updates are saved. Returns the document's source as it stopped.
 */
async function stopAfter(plan: Service.Plan, server: Server<SocketData>, texts: string[]) {
	for (let text of texts) {
		plan.document.editor.update(() => {
			$getRoot().append($createParagraphNode().append($createTextNode(text)));
		}, { discrete: true });
		await room.settle();
		await Service.publish(plan, server, plan.id, {
			update: Y.encodeStateAsUpdate(plan.document.doc),
			source: room.project(plan.document),
		});
	}
	let source = Service.source(plan);
	plan.persistence.closing = true;
	if (plan.persistence.checkpointTimer) clearTimeout(plan.persistence.checkpointTimer);
	plan.document.doc.destroy();
	return source;
}

const HEADS = [
	"# Release\n\n",
	"# Release notes\n\n",
	"",
	"# **Release**\n\n",
	"# Release *notes*\n\n",
	"## Release\n\n",
	"# \\*Release\\*\n\n",
	`# ${"Long title ".repeat(6).trim()}\n\n`,
	"#\n\n",
];
const BODY = "Body.\n\n# Second heading\n\nMore.\n";
const JOURNALS: Array<[string, Edit[]]> = [
	["no journal", []],
	["a body update", [append]],
	["a retitling update", [retitle("Renamed")]],
	["an update to the channel's title", [retitle("Release")]],
	["a title removed", [untitle]],
	["two updates, retitled then extended", [retitle("Release notes"), append]],
];
const TITLES = [
	"Release",
	"Release notes",
	"Untitled",
	"Long title Long title Long title Long title Long",
];
const MODES: Array<Omit<Channel, "title">> = [
	{ titles: false, archived: false, implementing: false },
	{ titles: true, archived: false, implementing: false },
	{ titles: true, archived: true, implementing: false },
	{ titles: true, archived: false, implementing: true },
];

describe("opening a stored document", () => {
	it(
		"decides its title exactly as it did when it projected and parsed the document again",
		async () => {
			let cases: Array<{ head: string; edits: number; saved: Stored; channel: Channel }> = [];
			for (let head of HEADS) {
				for (let [_, edits] of JOURNALS) {
					let saved = await stored(head + BODY, edits);
					for (let title of TITLES) {
						for (let mode of MODES) {
							cases.push({ head, edits: edits.length, saved, channel: { ...mode, title } });
						}
					}
				}
			}
			// Each case restores documents of its own; their mirrors settle together.
			let outcomes = await Promise.all(cases.map(async ({ saved, channel }) => ({
				expected: await before(saved, channel),
				actual: await after(saved, channel),
			})));
			let rewrites = 0;
			for (let [index, { head, edits, channel }] of cases.entries()) {
				let { expected, actual } = outcomes[index]!;
				expect({ head, edits, channel, ...actual }).toEqual({ head, edits, channel, ...expected });
				if (actual.rewrite) rewrites++;
			}
			expect(cases).toHaveLength(HEADS.length * JOURNALS.length * TITLES.length * MODES.length);
			// The corpus reaches both outcomes, so agreement says something about each.
			expect(rewrites).toBeGreaterThan(0);
			expect(rewrites).toBeLessThan(cases.length);
			// About 4 s of work, which a busy machine stretches.
		},
		60_000,
	);

	it("takes its one projection after the last update saved since the checkpoint", async () => {
		let saved = await stored("# Release\n\nBody.\n", [retitle("Renamed"), append]);
		let { document, source } = await room.restoreProjected(
			saved.epoch,
			saved.checkpoint,
			saved.source,
			saved.journal.map(update => ({ epoch: saved.epoch, update })),
		);
		try {
			expect(source).toBe("# Renamed\n\nBody.\n\nAdded later.\n");
			expect(room.project(document)).toBe(source);
		} finally {
			document.doc.destroy();
		}
	});

	it("converts the document to MDX once per open, plus once to check its checkpoint, and parses none of it", async () => {
		let { storage, channel, backend, server } = await hosted("# Release\n\nBody.\n", "Release");
		let plan = await Service.open(channel.id, backend, server);
		let expected = await stopAfter(plan, server, ["One.", "Two.", "Three."]);
		expect((await storage.collaboration.load(channel.id, new Date()))!.updates).toHaveLength(3);

		let projections = spyOn(room, "project");
		let parses = spyOn(dialect, "parse");
		try {
			let reopened = await Service.open(channel.id, backend, server);
			try {
				expect(projections).toHaveBeenCalledTimes(2);
				// Its title is read from the editor: what the first edit parses, it parses once.
				expect(parses).not.toHaveBeenCalled();
				expect(Service.source(reopened)).toBe(expected);
			} finally {
				await Service.close(reopened);
			}
		} finally {
			projections.mockRestore();
			parses.mockRestore();
		}
	});

	it("reads a title from the editor exactly as parsing the document reads it", async () => {
		// Words, and what Markdown or MDX would read as something else in a heading's text.
		const PIECES = [
			"Release",
			"notes",
			" ",
			"  ",
			"*",
			"_",
			"`",
			"#",
			"\\",
			"&",
			"&amp;",
			"<b>",
			"[x]",
			"!",
			"é",
			"😀",
			"{x}",
			"1.",
			"-",
			"~",
			"|",
			// Damaged text an older document may hold in its title: parsing reads a NUL as U+FFFD.
			"\u0000",
			"\u0001",
			"\t",
			"\uFFFD",
			"\uD800",
		];
		let state = 7;
		let next = () => (state = (state * 1_103_515_245 + 12_345) >>> 0) / 2 ** 32;
		let document = await room.create("# Release\n\nBody.\n");
		try {
			for (let attempt = 0; attempt < 200; attempt++) {
				let text = Array.from(
					{ length: 1 + Math.floor(next() * 6) },
					() => PIECES[Math.floor(next() * PIECES.length)]!,
				).join("");
				retitle(text)(document);
				await room.settle();
				let parsed = documentTitleText(parse(room.project(document)));
				expect({ text, title: room.titleText(document) }).toEqual({ text, title: parsed });
			}
		} finally {
			document.doc.destroy();
		}
	}, 30_000);

	it(
		"stores what it opens, so the document opens again the same after a rename and unsaved updates",
		async () => {
			let cases = HEADS.flatMap(head =>
				TITLES.flatMap(title =>
					[[], ["More."], ["More.", "And more."]].map(texts => ({ head, title, texts }))
				)
			);
			await Promise.all(cases.map(async ({ head, title, texts }) => {
				let { storage, channel, backend, server } = await hosted(head + BODY, "Release");
				let first = await Service.open(channel.id, backend, server);
				await stopAfter(first, server, texts);
				// Renamed while nobody had it open, so opening it has to settle its title again.
				await storage.channels.rename({ id: channel.id, title, now: new Date() });
				for (let open = 0; open < 2; open++) {
					let plan = await Service.open(channel.id, backend, server);
					try {
						expect({ head, title, texts, saved: plan.persistence.committedSource })
							.toEqual({ head, title, texts, saved: room.project(plan.document) });
					} finally {
						await Service.close(plan);
					}
				}
			}));
		},
		60_000,
	);
});
