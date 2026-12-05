/** The component each node is written as, so the dialect's rules for components apply to nodes. */

import { ColumnNode, ColumnsNode } from "./columns";
import { CalloutNode, TabNode, TabsNode } from "./containers";
import { DecisionNode } from "./decision";
import { DetailsNode } from "./details";
import { ExperimentNode } from "./experiment";
import { FigureNode } from "./figure";
import { InvestigationNode } from "./investigation";
import { QuestionnaireNode } from "./questionnaire";
import { ResearchNode } from "./research";

import type { LexicalNode } from "lexical";

const COMPONENT_OF: ReadonlyMap<string, string> = new Map([
	[CalloutNode.getType(), "Callout"],
	[ColumnsNode.getType(), "Columns"],
	[ColumnNode.getType(), "Column"],
	[DecisionNode.getType(), "Decision"],
	[DetailsNode.getType(), "Details"],
	[ExperimentNode.getType(), "Experiment"],
	[FigureNode.getType(), "Figure"],
	[InvestigationNode.getType(), "Investigation"],
	[QuestionnaireNode.getType(), "Questionnaire"],
	[ResearchNode.getType(), "Research"],
	[TabsNode.getType(), "Tabs"],
	[TabNode.getType(), "Tab"],
]);

/** The component a block is written as, if it is written as one. */
export function componentOf(node: LexicalNode | null | undefined): string | undefined {
	return node ? COMPONENT_OF.get(node.getType()) : undefined;
}

/** The components a node sits in, outermost first. */
export function $componentsAround(node: LexicalNode): string[] {
	let names: string[] = [];
	for (let at = node.getParent(); at; at = at.getParent()) {
		let name = componentOf(at);
		if (name) names.unshift(name);
	}
	return names;
}
