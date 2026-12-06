import { expect, test } from "bun:test";
import { Menu } from "@base-ui/react/menu";
import { renderToStaticMarkup as render } from "react-dom/server";
import { INTERNAL } from "@chopin/protocol/plain-words";

import { offersSavedPoints } from "./chat";
import {
	keptSavedPoints,
	recheckSavedPoints,
	restoreSaid,
	SAVED_POINTS_NOTE,
	SAVED_POINTS_RECHECK_MS,
	SavedPointsList,
} from "./saved-points";

import type { ReactElement } from "react";

/** A menu's content as it draws open. */
function open(content: ReactElement) {
	return render(<Menu.Root open>{content}</Menu.Root>);
}

/** The words in `markup`, tags left out. */
function words(markup: string) {
	return markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();
}

let points = {
	savedPoints: [
		{ generation: 1, savedAt: "2026-12-06T10:01:00.000Z", turn: "t1" },
		{ generation: 2, savedAt: "2026-12-06T10:42:00.000Z", turn: "t2" },
		{ generation: 3, savedAt: "2026-12-06T11:05:00.000Z", turn: "t1", restoredFrom: 1 },
	],
	latest: 3,
};

test("the menu lists the Planner's saved points newest first, says which it restored, and keeps the latest out of reach", () => {
	let menu = open(<SavedPointsList onRestore={() => {}} points={points} timeZone="UTC" />);
	expect(words(menu)).toBe(
		`${SAVED_POINTS_NOTE} Saved point 3 Dec 6, 11:05 AM restored saved point 1 Latest Saved point 2 Dec 6, 10:42 AM Saved point 1 Dec 6, 10:01 AM`,
	);
	let items = [...menu.matchAll(/<div[^>]*role="menuitem"[^>]*>/g)].map(([item]) => item);
	expect(items).toHaveLength(3);
	expect(items[0]).toContain('aria-disabled="true"');
	expect(items[1]).not.toContain("aria-disabled");
});

test("a restore asked for says the Planner continues from it at its next message, and the latest is no longer out of reach", () => {
	let menu = open(
		<SavedPointsList
			onRestore={() => {}}
			points={{ ...points, restoring: 1 }}
			said={restoreSaid({ restoring: 1 })}
			timeZone="UTC"
		/>,
	);
	expect(words(menu)).toContain("Saved point 1 Dec 6, 10:01 AM Next message");
	expect(words(menu)).toContain("chopin starts again from saved point 1 at its next message.");
	expect(menu).toContain('role="status"');
	expect([...menu.matchAll(/aria-disabled="true"/g)]).toHaveLength(0);
});

test("the chip asks again while there is no saved point yet, or the list couldn't be read, so the first one shows with the composer open", () => {
	expect(SAVED_POINTS_RECHECK_MS).toBe(30_000);
	expect(recheckSavedPoints({ savedPoints: [] })).toBe(30_000);
	expect(recheckSavedPoints("unreadable")).toBe(30_000);
	// Once there is one, opening the menu reads it again; where this Chopin keeps none, nothing asks.
	expect(recheckSavedPoints(points)).toBeUndefined();
	expect(recheckSavedPoints(undefined)).toBeUndefined();
});

test("a refresh that fails keeps the saved points last read, so the chip stays, and a later one shows what it reads", () => {
	expect(keptSavedPoints(points, "unreadable")).toBe(points);
	expect(keptSavedPoints(undefined, "unreadable")).toBeUndefined();
	let later = { ...points, latest: 4 };
	expect(keptSavedPoints(points, later)).toBe(later);
	// Where this Chopin keeps none any more (snapshot images off), the chip goes.
	expect(keptSavedPoints(points, undefined)).toBeUndefined();
});

test("each refusal says what happened and what to do, in plain words", () => {
	expect(restoreSaid({ refused: "planner-busy" })).toBe(
		"chopin is working on a turn. Wait for it to finish, or stop it, then restore.",
	);
	expect(restoreSaid({ refused: "saved-points-busy" })).toBe(
		"Chopin is settling this document's saved files. Try again in a moment.",
	);
	expect(restoreSaid({ refused: "saved-point-not-found" })).toBe(
		"That saved point is gone. The list shows the ones left.",
	);
	expect(restoreSaid({ refused: "snapshot-images-off" })).toBe(
		"Saved points are off on this Chopin now. Ask its operator to turn snapshot images on.",
	);
	expect(restoreSaid({ refused: "request failed (500)" })).toBe(
		"Chopin couldn't restore the saved point. Try again in a moment.",
	);
	expect(restoreSaid({ latest: true })).toBe("That is chopin's latest saved point already.");
	for (
		let said of [
			SAVED_POINTS_NOTE,
			restoreSaid({ refused: "planner-busy" }),
			restoreSaid({ refused: "saved-points-busy" }),
			restoreSaid({ refused: "snapshot-images-off" }),
			restoreSaid({ restoring: 1 }),
		]
	) {
		expect([said, INTERNAL.test(said)]).toEqual([said, false]);
	}
});

test("the composer offers saved points to a writer once the Planner has started on Linux, in a document not archived", () => {
	let linux = { os: "linux" as const, fixed: true };
	expect(offersSavedPoints(linux, false, false)).toBe(true);
	expect(offersSavedPoints({ os: "windows", fixed: true }, false, false)).toBe(false);
	expect(offersSavedPoints({ os: "linux", fixed: false }, false, false)).toBe(false);
	expect(offersSavedPoints(undefined, false, false)).toBe(false);
	expect(offersSavedPoints(linux, true, false)).toBe(false);
	expect(offersSavedPoints(linux, false, true)).toBe(false);
});
