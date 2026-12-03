/** Table behavior that exists independently of its responsive editing chrome. */

import { useEffect, useState } from "react";
import {
	$isTableNode,
	registerTableCellUnmergeTransform,
	registerTablePlugin,
	registerTableSelectionObserver,
} from "@lexical/table";
import { mergeRegister } from "lexical";

import { registerNodeList } from "../node-list";
import { $describe } from "./ops";

import type { LexicalEditor, LexicalNode } from "lexical";
import type { Table } from "./ops";

/** A table, wherever it is: a callout or a tab panel can hold one. */
function $table(node: LexicalNode): Table | undefined {
	return $isTableNode(node) ? $describe(node) : undefined;
}

function sameTable(before: Table, after: Table): boolean {
	return JSON.stringify(before) === JSON.stringify(after);
}

/** Project each column's recorded alignment onto its rendered cells. */
function paint(editor: LexicalEditor, tables: readonly Table[]): void {
	for (let table of tables) {
		for (let row of table.cells) {
			for (let column = 0; column < row.length; column++) {
				let element = editor.getElementByKey(row[column]!);
				if (!element) continue;
				// Empty rather than "start", so clearing an alignment hands the
				// column back to the stylesheet.
				element.style.textAlign = table.align[column] ?? "";
			}
		}
	}
}

/** Install Lexical's table behavior and expose the tables the chrome can use. */
export function useTableSupport(editor: LexicalEditor): Table[] {
	let [tables, setTables] = useState<Table[]>([]);

	useEffect(
		() =>
			mergeRegister(
				registerTablePlugin(editor),
				registerTableSelectionObserver(editor),
				registerTableCellUnmergeTransform(editor),
			),
		[editor],
	);

	useEffect(() => {
		// An update listener that throws takes every listener after it with it, including the one
		// that syncs to Yjs. Losing table decoration is the cheapest outcome available and the only
		// acceptable one.
		let report = (err: unknown) =>
			console.error("[plan] table support could not read the document", err);
		return registerNodeList(editor, {
			pick: $table,
			same: sameTable,
			onChange: next => {
				setTables([...next]);
				try {
					paint(editor, next);
				} catch (err) {
					report(err);
				}
			},
			onError: report,
		});
	}, [editor]);

	useEffect(() => {
		try {
			paint(editor, tables);
		} catch (err) {
			console.error("[plan] column alignment could not be painted", err);
		}
	}, [editor, tables]);

	return tables;
}
