/**
 * The composer's saved points chip, beside the OS chip, once a document's Planner has started on a
 * Linux pool machine that keeps saved points: a menu of the Planner's saved points, newest first, any
 * of which a writer restores. Restoring keeps every file: the Planner's runner saves what it has first,
 * and every later saved point stays. The Planner starts again from the chosen one's files at its next
 * message, which Chat says; programs it had running don't carry over. The chip shows only once the
 * Planner has a saved point: until then it asks again every 30 seconds, so the first one shows while
 * the composer stays open.
 */

import { Menu } from "@base-ui/react/menu";
import { ChevronIcon, ClockIcon } from "@chopin/icons";
import { useCallback, useEffect, useState } from "react";

import { PLANNER_NAME } from "@chopin/editor/people";

import { ApiError, response } from "../api";

/** A saved point of a document's Planner, as `GET /api/channels/:id/agent/saved-points` lists it. */
export type SavedPoint = {
	generation: number;
	/** When it was saved, as an ISO time. */
	savedAt: string;
	turn: string;
	/** The saved point it restored, where it was itself a restore. */
	restoredFrom?: number;
};
/** A document's Planner's saved points, oldest first, its latest, and one a writer asked to restore. */
export type SavedPoints = { savedPoints: SavedPoint[]; latest?: number; restoring?: number };

/** The saved points of `id`'s Planner, or none where this Chopin keeps none (snapshot images off). */
export async function savedPoints(id: string): Promise<SavedPoints | undefined> {
	try {
		return await response(`/api/channels/${encodeURIComponent(id)}/agent/saved-points`);
	} catch (error) {
		if (error instanceof ApiError && error.status === 404) return undefined;
		throw error;
	}
}

/**
 * Asks to restore `id`'s Planner to saved point `generation`: `restoring` once asked, `latest` where it
 * is the latest already. Refusals are `ApiError`s by their code (`planner-busy`,
 * `saved-point-not-found`, `saved-points-busy`, `snapshot-images-off`).
 */
export function restoreSavedPoint(
	id: string,
	generation: number,
): Promise<{ restoring?: number; latest?: number }> {
	return response(`/api/channels/${encodeURIComponent(id)}/agent/rollback`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ generation }),
	});
}

/** How long the chip waits before it asks again for a list that showed nothing. */
export const SAVED_POINTS_RECHECK_MS = 30_000;

/**
 * When the chip asks again for `found`: soon, while the Planner has no saved point yet or the list
 * couldn't be read; never once it has one (opening the menu reads it again) or where this Chopin
 * keeps none.
 */
export function recheckSavedPoints(
	found: SavedPoints | undefined | "unreadable",
): number | undefined {
	if (found === "unreadable") return SAVED_POINTS_RECHECK_MS;
	return found && !found.savedPoints.length ? SAVED_POINTS_RECHECK_MS : undefined;
}

/**
 * What the chip shows after a read that came to `found`: what it read, none where this Chopin keeps
 * none, and what it showed before where the read failed.
 */
export function keptSavedPoints(
	previous: SavedPoints | undefined,
	found: SavedPoints | undefined | "unreadable",
): SavedPoints | undefined {
	return found === "unreadable" ? previous : found;
}

/** What the menu says above the saved points. */
export const SAVED_POINTS_NOTE =
	`Restore ${PLANNER_NAME}'s files to a saved point. It starts again from there at its next message, and later saved points are kept. Programs it had running don't carry over.`;

/** A saved point's time in the reader's own time zone, as `Dec 6, 10:42 AM`. */
export function savedPointTime(savedAt: string, timeZone?: string) {
	return new Date(savedAt).toLocaleString("en-US", {
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
		...(timeZone ? { timeZone } : {}),
	});
}

/** What restoring a saved point came to, in words for the person who asked. */
export function restoreSaid(
	outcome: { restoring: number } | { latest: true } | { refused: string },
) {
	if ("restoring" in outcome) {
		return `${PLANNER_NAME} starts again from saved point ${outcome.restoring} at its next message.`;
	}
	if ("latest" in outcome) return `That is ${PLANNER_NAME}'s latest saved point already.`;
	switch (outcome.refused) {
		case "planner-busy":
			return `${PLANNER_NAME} is working on a turn. Wait for it to finish, or stop it, then restore.`;
		case "saved-points-busy":
			return "Chopin is settling this document's saved files. Try again in a moment.";
		case "saved-point-not-found":
			return "That saved point is gone. The list shows the ones left.";
		case "snapshot-images-off":
			return "Saved points are off on this Chopin now. Ask its operator to turn snapshot images on.";
		default:
			return "Chopin couldn't restore the saved point. Try again in a moment.";
	}
}

/** The menu's content: the note, then each saved point, newest first. */
export function SavedPointsList(
	{ points, said, timeZone, onRestore }: {
		points: SavedPoints;
		said?: string;
		timeZone?: string;
		onRestore: (generation: number) => void;
	},
) {
	return (
		<Menu.Group>
			<Menu.GroupLabel className="composer-os-note">{SAVED_POINTS_NOTE}</Menu.GroupLabel>
			{points.savedPoints.toReversed().map(point => {
				let latest = point.generation === points.latest;
				let restoring = point.generation === points.restoring;
				let from = point.restoredFrom;
				return (
					<Menu.Item
						className="app-menu-item composer-os-item composer-saved-point"
						closeOnClick={false}
						disabled={latest && points.restoring === undefined}
						key={point.generation}
						onClick={() => onRestore(point.generation)}
					>
						<span className="composer-saved-point-name">Saved point {point.generation}</span>
						<span className="composer-saved-point-time">
							{savedPointTime(point.savedAt, timeZone)}
						</span>
						{from !== undefined && (
							<span className="composer-saved-point-detail">restored saved point {from}</span>
						)}
						{latest && <span className="composer-saved-point-detail">Latest</span>}
						{restoring && <span className="composer-saved-point-detail">Next message</span>}
					</Menu.Item>
				);
			})}
			{said && <p className="composer-os-note" role="status">{said}</p>}
		</Menu.Group>
	);
}

export function SavedPointsChip({ document, disabled }: { document: string; disabled: boolean }) {
	let [points, setPoints] = useState<SavedPoints>();
	let [said, setSaid] = useState<string>();
	let refresh = useCallback(async () => {
		let found = await savedPoints(document).catch(() => "unreadable" as const);
		// A read that failed keeps what was last read: the chip doesn't vanish for one failed refresh.
		setPoints(previous => keptSavedPoints(previous, found));
		return found;
	}, [document]);
	useEffect(() => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		let stopped = false;
		let check = async () => {
			let wait = recheckSavedPoints(await refresh());
			if (!stopped && wait !== undefined) timer = setTimeout(() => void check(), wait);
		};
		void check();
		return () => {
			stopped = true;
			clearTimeout(timer);
		};
	}, [refresh]);
	if (!points?.savedPoints.length) return null;
	let restore = async (generation: number) => {
		try {
			let answer = await restoreSavedPoint(document, generation);
			setSaid(
				answer.latest !== undefined
					? restoreSaid({ latest: true })
					: restoreSaid({ restoring: generation }),
			);
		} catch (error) {
			setSaid(restoreSaid({ refused: error instanceof ApiError ? error.message : "" }));
		}
		await refresh();
	};
	return (
		<Menu.Root
			onOpenChange={open => {
				if (!open) return;
				setSaid(undefined);
				void refresh();
			}}
		>
			<Menu.Trigger
				aria-label="Saved points"
				className="btn btn-sm btn-ghost composer-os-chip"
				data-press="none"
				disabled={disabled}
				title={`Restore ${PLANNER_NAME}'s files to a saved point`}
			>
				<ClockIcon size={14} />
				<span>Saved points</span>
				<ChevronIcon aria-hidden="true" className="composer-model-chevron" size={12} />
			</Menu.Trigger>
			<Menu.Portal>
				<Menu.Positioner align="start" className="composer-os-positioner" side="top" sideOffset={4}>
					<Menu.Popup className="composer-os-menu">
						<SavedPointsList onRestore={restore} points={points} {...said ? { said } : {}} />
					</Menu.Popup>
				</Menu.Positioner>
			</Menu.Portal>
		</Menu.Root>
	);
}
