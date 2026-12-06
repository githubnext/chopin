/**
 * The plan MDX dialect: parsing, validation and canonical serialisation.
 *
 * Shared by the browser editor and the server so both agree on exactly what a
 * plan may contain and how it is written back out.
 */

export * as limits from "./limits";

export {
	CALLOUT_TYPES,
	climbsOutOfRepository,
	COMPONENT_NAMES,
	COMPONENTS,
	DETAILS_HOSTS,
	DIFF_LANGUAGE,
	FIGURE_HOSTS,
	HIDDEN_URL_CHARACTERS,
	HOSTED_IMAGE_PATH,
	IMAGE_PROTOCOLS,
	leavesRepository,
	LINK_PROTOCOLS,
	lookup,
	mayNest,
	MERMAID_LANGUAGE,
	SEECODE_LANGUAGE,
	WIREFRAME_LANGUAGE,
} from "./dialect";
export type { Attribute, Component, Content, Kind } from "./dialect";
export { BARE_EMAIL, repositoryLinkUrl } from "./repository-link";
export type { LinkRepository } from "./repository-link";

export { topLevelChunks } from "./chunk";
export type { MdxChunk } from "./chunk";
export { parse, PlanParseError } from "./parse";
export type { ParseOptions } from "./parse";
export { serialize } from "./serialize";
export {
	assert,
	assertIntroducedUrls,
	assertUrlsKnownOrSafe,
	PlanValidationError,
	urlCounts,
	validate,
} from "./validate";
export type { Issue, Options as ValidateOptions, Result as ValidateResult } from "./validate";

export {
	$createPlanNodes,
	$exportBlocks,
	$exportPlan,
	$exportPlanBlock,
	$exportPlanTree,
	$importPlan,
	exportPlan,
	importPlan,
} from "./convert";
export type { ConvertOptions } from "./convert";
export { plugins, registry, tablePlugin } from "./registry";
export type { Registry } from "./registry";

export { CAPTION, captionOf, FIGURE, holdsCaption, isFigureBody } from "./figure";

export { calloutFoldState } from "./nodes/callout-fold";
export {
	$createColumnNode,
	$createColumnsNode,
	$isColumnNode,
	$isColumnsNode,
	ColumnNode,
	ColumnsNode,
} from "./nodes/columns";
export { $componentsAround, componentOf } from "./nodes/components";
export {
	$createCalloutNode,
	$createTabNode,
	$createTabsNode,
	$isCalloutNode,
	$isTabNode,
	$isTabsNode,
	CalloutNode,
	TabNode,
	TabsNode,
} from "./nodes/containers";
export type { CalloutType } from "./nodes/containers";
export {
	$createCodeBlockNode,
	$createFootnoteDefinitionNode,
	$createFootnoteReferenceNode,
	$createImageNode,
	$createMathNode,
	$isCodeBlockNode,
	$isFootnoteDefinitionNode,
	$isFootnoteReferenceNode,
	$isImageNode,
	$isMathNode,
	CODE_NOWRAP,
	CodeBlockNode,
	codeScrolls,
	FootnoteDefinitionNode,
	FootnoteReferenceNode,
	ImageNode,
	MathNode,
	withCodeScroll,
} from "./nodes/content";
export { $createDetailsNode, $isDetailsNode, DETAILS, DetailsNode } from "./nodes/details";
export { $createExperimentNode, $isExperimentNode, ExperimentNode } from "./nodes/experiment";
export {
	$createFigureCaptionNode,
	$createFigureNode,
	$figureParts,
	$isBlankCaption,
	$isFigureBody,
	$isFigureCaptionNode,
	$isFigureNode,
	FigureCaptionNode,
	FigureNode,
} from "./nodes/figure";
export {
	$createInvestigationNode,
	$isInvestigationNode,
	InvestigationNode,
} from "./nodes/investigation";
export { $createResearchNode, $isResearchNode, ResearchNode } from "./nodes/research";
export type { SerializedResearch } from "./nodes/research";
export { $restate, PLAN_STATES, registerStateReading } from "./nodes/states";

export {
	$createQuestionnaireNode,
	$isQuestionnaireNode,
	cardStatus,
	QuestionnaireNode,
	toElement as questionnaireElement,
} from "./nodes/questionnaire";
export type {
	CardStatus,
	Criterion,
	Marks,
	Option,
	Previous,
	Question,
	Questionnaire,
} from "./nodes/questionnaire";

export { $createDecisionNode, $isDecisionNode, DecisionNode } from "./nodes/decision";
export type { Decision, Note } from "./nodes/decision";

/*
 * A `createState` handle is an identity, not a description: state written under
 * one is invisible to another built from the same arguments. The UI that edits
 * column alignment has to use this exact one, so it is exported rather than
 * redeclared.
 */
export { alignState } from "./nodes/table";
export type { Align } from "./nodes/table";

export { render, setRenderer } from "./nodes/render";
export type { Renderer } from "./nodes/render";

export { ULID, ulid } from "./ulid";

export { $createHeadingNode, $isHeadingNode } from "@lexical/rich-text";
export {
	boundDocumentTitle,
	displayTitle,
	documentBodySource,
	documentTitleText,
	MAX_TITLE_LENGTH,
	normalizeDocumentTitle,
	normalizeDocumentTitleTree,
	validDocumentTitleChange,
	validDocumentTitleText,
	withDocumentTitle,
} from "./title";
