import { expect, test } from "bun:test";
import { Menu } from "@base-ui/react/menu";
import { renderToStaticMarkup as render } from "react-dom/server";
import { INTERNAL } from "@chopin/protocol/plain-words";

import { offersSavedPoints } from "./chat";
import { restoreSaid, SAVED_POINTS_NOTE, SavedPointsList, savedPointTime } from "./saved-points";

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
		`${SAVED_POINTS_NOTE} Dec 6, 11:05 AM restored Dec 6, 10:01 AM Latest Dec 6, 10:42 AM Dec 6, 10:01 AM`,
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
			said={restoreSaid({ restoring: savedPointTime(points.savedPoints[0]!.savedAt, "UTC") })}
			timeZone="UTC"
		/>,
	);
	expect(words(menu)).toContain("Dec 6, 10:01 AM Next message");
	expect(words(menu)).toContain(
		"chopin continues from the saved point of Dec 6, 10:01 AM at its next message.",
	);
	expect(menu).toContain('role="status"');
	expect([...menu.matchAll(/aria-disabled="true"/g)]).toHaveLength(0);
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
			restoreSaid({ restoring: "Dec 6, 10:01 AM" }),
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
