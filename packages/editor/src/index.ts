export { SidecarCard } from "./card";
export type { SidecarCardProps } from "./card";
export { CardMetaStore, useCardMeta } from "./card-meta";
export { ChopinMark } from "./chopin-mark";
export { collaborationPlugin } from "./collaboration";
export type { CollaborationOptions } from "./collaboration";
export {
	CONNECTION_GRACE,
	CONNECTION_STALL,
	connectionGrace,
	isOffline,
	OFFLINE_BAR_GRACE,
	RETRY_AFTER_FAILURES,
	useConnectionNotice,
} from "./connection-notice";
export type { ConnectionNotice } from "./connection-notice";
export { ContentSwapLayer } from "./content-swap";
export type { ContentSwapLayerProps, ContentSwapMotion } from "./content-swap";
export { Count } from "./count";
export { color, cursor } from "./cursor";
export type { Cursor } from "./cursor";
export {
	advanceDecisionView,
	countUnanswered,
	decisionsDeck,
	documentHasPlanningContent,
	firstOpenDecision,
	selectDecisionView,
	visibleDecisionView,
} from "./decision-state";
export type { DecisionView, DecisionViewState, OpeningPhase } from "./decision-state";
export { DecisionSummaryCard } from "./decision-summary-card";
export { Decisions } from "./decisions";
export type { DecisionsProps } from "./decisions";
export { keepCollapsedView } from "./decisions-view";
export { Deck, DECK_FRONT_EVENT, revealDeckItem } from "./deck";
export type { DeckItem, DeckProps } from "./deck";
export {
	disclosureAccessibility,
	MotionDisclosure,
	MotionDisclosureIcon,
} from "./disclosure-motion";
export type { MotionDisclosureContract } from "./disclosure-motion";
export { displayName } from "./display-name";
export { documentEditMode, opensEditing, selectionOffer } from "./edit-mode";
export type { EditMode } from "./edit-mode";
export { AgentFace, Face } from "./face";
export type { FaceProps } from "./face";
export { GitHubReferencesProvider } from "./github-references";
export type { Refusal } from "./history";
export { usePendingWork } from "./pending-work";
export { isDemoHandle, personName, PLANNER_NAME, setFaceProfiles } from "./people";
export type { FaceProfile } from "./people";
export { PlanEditor } from "./plan-editor";
export type { PlanEditorProps, PlanState } from "./plan-editor";
export { isPhone, usePhone, usePointerCapabilities } from "./pointer";
export { usePopoverDismissal } from "./popover-dismissal";
export { MAX_FACES, PresenceFaces } from "./presence-faces";
export { PlanProvider } from "./provider";
export type { CachedDocument, DocumentCache, PlanProviderOptions } from "./provider";
export {
	QuestionnaireObserver,
	QuestionnaireStore,
	useHasPlanContent,
	useQuestionnaires,
} from "./questionnaires";
export type { PlanQuestionnaireState, QuestionnaireEntry } from "./questionnaires";
export { RepositoryLinksProvider, useLinkHref } from "./repository-links";
export type { LinkRepository } from "./repository-links";
export { MAX_RESEARCH_BRIEF, ResearchLauncher } from "./research-launcher";
export type { ResearchLaunchBlock, ResearchLaunchResult } from "./research-launcher";
export { ResolvedComment } from "./resolved-comment";
export type { ResolvedCommentProps } from "./resolved-comment";
export { DecisionSaveHost } from "./save-bar";
export { SendAction } from "./send-action";
export { PlanStatus } from "./status";
export type { PlanStatusProps } from "./status";
export { TableActionToolbarView } from "./table/action-toolbar";
export type { TableActionDockPlacement, TableActionGroup } from "./table/action-toolbar";
export type { Table as TableDescription } from "./table/ops";
export {
	handlesOpenComment,
	openCommentList,
	openCommentThread,
	openOutcome,
	openRequest,
	ThreadObserver,
	ThreadStore,
	useThreads,
} from "./threads";
export type { Draft, ThreadState, ThreadView } from "./threads";
export { ResearchDraftShell } from "./toolbar/research";
export {
	MENU_SURFACE,
	ROW as MENU_ROW,
	ROW_OFF as MENU_ROW_OFF,
	ROW_ON as MENU_ROW_ON,
} from "./toolbar/surface";
export { presenceClass, transitionPresence, useTransitionPresence } from "./transition-presence";
export type { PresenceAction, PresencePhase, TransitionPresence } from "./transition-presence";
export type { Connection, EarlyOpen, Transport, Unsubscribe } from "./transport";
export type {
	CommentPresentation,
	ExperimentResources,
	ExploreResources,
	GitHubReferenceEntry,
	GitHubReferenceStore,
	InvestigationResources,
	QuestionStepMotion,
	ResearchOpener,
	ResearchStore,
} from "./widget-options";
export {
	InvestigationCard,
	QuestionnaireCard,
	register as registerPlanWidgets,
	ResearchBrief,
	ResearchCard,
	ResearchComposer,
	ResearchReference,
} from "./widgets";
export type { InvestigationCardProps } from "./widgets";
export { DecisionCard } from "./widgets/decision";
export {
	ExploreMenu,
	FindingIcon,
	findingLine,
	findingMeta,
	runningFindings,
	waitingNames,
	waitingOn,
	WaitingStatus,
} from "./widgets/explore";
export { useQuestionPageDraft } from "./widgets/questionnaire";
