/**
 * Wires the document model to its rendering.
 *
 * `@chopin/dialect` stays headless so the server can use it, so decorator nodes
 * call out to whatever the UI registered. Importing this module is what makes
 * plan widgets render at all.
 */

import { setRenderer } from "@chopin/dialect";

import { renderDecision } from "./decision";
import { renderImage } from "./image";
import { renderQuestionnaire } from "./questionnaire";
import { renderResearch } from "./research";
import { renderExperiment } from "./experiment";
import { renderInvestigation } from "./investigation";
import type { ExperimentNode, InvestigationNode } from "@chopin/dialect";

import type { DecisionNode, ImageNode, QuestionnaireNode, ResearchNode } from "@chopin/dialect";

let registered = false;

/** Idempotent: importing this from several entry points must not double-register. */
export function register(): void {
	if (registered) return;
	registered = true;

	setRenderer<ImageNode>("plan-image", renderImage);
	setRenderer<QuestionnaireNode>("plan-questionnaire", renderQuestionnaire);
	setRenderer<DecisionNode>("plan-decision", renderDecision);
	setRenderer<ResearchNode>("plan-research", renderResearch);
	setRenderer<ExperimentNode>("plan-experiment", renderExperiment);
	setRenderer<InvestigationNode>("plan-investigation", renderInvestigation);
}

export { BlockHandlePlugin } from "./block-handle";
export { BlockKeysPlugin } from "./block-keys";
export { BlockSelectionPlugin } from "./block-selection";
export { CalloutPlugin } from "./callout";
export { CardGapPlugin } from "./card-gap";
export { CodeKeysPlugin } from "./code-keys";
export { CodePaintPlugin } from "./code-paint-plugin";
export { ColumnsPlugin } from "./columns";
export { DecisionDeletionPlugin } from "./decision-deletion";
export { DecoratorSelectionPlugin } from "./decorator-selection";
export { DetailsPlugin } from "./details";
export { DiscardedNavigationPlugin } from "./discarded-navigation";
export { EnterPlugin } from "./enter";
export { FigurePlugin } from "./figure";
export { InvestigationCard } from "./investigation";
export type { InvestigationCardProps } from "./investigation";
export { QuestionnaireCard } from "./questionnaire";
export type { QuestionnaireCardProps } from "./questionnaire";
export { PreviewPlugin } from "./render-blocks";
export {
	ResearchBrief,
	ResearchCard,
	ResearchComposer,
	ResearchDeletionPlugin,
	ResearchReference,
} from "./research";
export { TabKeyPlugin } from "./tab-key";
export { TabsPlugin } from "./tabs";
