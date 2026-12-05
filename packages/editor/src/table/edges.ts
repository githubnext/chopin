/**
 * Marks which side of a wide table still hides columns, so the stylesheet can fade it, and in a
 * read-only document makes a table that hides any a tab stop, so a keyboard can scroll to them.
 */

import { useEffect } from "react";

import { hiddenSides, scrollEdges } from "../widgets/tab-edges";

import type { LexicalEditor } from "lexical";
import type { Table } from "./ops";

function mark(table: HTMLElement, reading: boolean): void {
	let more = hiddenSides(scrollEdges(table.scrollLeft, table.clientWidth, table.scrollWidth));
	// In an editable document the caret reaches every cell, and a tab stop there would pull focus
	// out of the editor and back on each click into the table.
	let stop = reading && more ? "0" : null;
	if (table.getAttribute("tabindex") !== stop) {
		if (stop) table.setAttribute("tabindex", stop);
		else table.removeAttribute("tabindex");
	}
	// Scroll fires every frame; an unchanged attribute should not restyle the table.
	if ((table.getAttribute("data-more") ?? undefined) === more) return;
	if (more) table.setAttribute("data-more", more);
	else table.removeAttribute("data-more");
}

function watch(table: HTMLElement, reading: boolean): () => void {
	let update = () => mark(table, reading);
	update();
	let observer = new ResizeObserver(update);
	observer.observe(table);
	// The row is what grows when a column widens; the table's own box may not.
	let body = table.querySelector("tbody");
	if (body) observer.observe(body);
	table.addEventListener("scroll", update, { passive: true });
	return () => {
		observer.disconnect();
		table.removeEventListener("scroll", update);
		table.removeAttribute("data-more");
		if (reading) table.removeAttribute("tabindex");
	};
}

/**
 * Keeps every table's `data-more` current, and while `reading`, its tab stop.
 *
 * Tables are found again on each editor update rather than once per structural
 * change, because Lexical can replace a table's element without the table's
 * shape changing, and a listener left on the old element would go quiet.
 */
export function useTableEdges(editor: LexicalEditor, tables: Table[], reading: boolean): void {
	useEffect(() => {
		let watched = new Map<HTMLElement, () => void>();
		let sync = () => {
			let live = new Set<HTMLElement>();
			for (let { key } of tables) {
				let element = editor.getElementByKey(key);
				let table = element?.matches("table") ? element : element?.querySelector("table");
				if (!table) continue;
				live.add(table);
				if (!watched.has(table)) watched.set(table, watch(table, reading));
			}
			for (let [table, stop] of watched) {
				if (live.has(table)) continue;
				stop();
				watched.delete(table);
			}
		};
		sync();
		let stop = editor.registerUpdateListener(sync);
		return () => {
			stop();
			for (let release of watched.values()) release();
		};
	}, [editor, reading, tables]);
}
