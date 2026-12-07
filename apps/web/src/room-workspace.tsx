import {
	useCallback,
	useContext,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { createPortal, flushSync } from "react-dom";
import { safeLocalStorage } from "@chopin/editor/browser-storage";
import { FollowLinkProvider } from "@chopin/editor/follow-link";
import { ImagePlace } from "@chopin/editor/image-place";
import { rememberAvatars } from "@chopin/editor/people";
import { mayDeleteDocument } from "@chopin/protocol/document-delete";
import { documentPath } from "@chopin/protocol/document-url";
import {
	ArchiveIcon,
	CheckIcon,
	ChevronIcon,
	ClockIcon,
	CloseIcon,
	DocumentIcon,
	EllipsisIcon,
	FitWidthIcon,
	MagnifierIcon,
	PencilIcon,
} from "@chopin/icons";
import { Badge } from "@chopin/visuals";
import {
	advanceDecisionView,
	CardMetaStore,
	countUnanswered,
	cursor,
	Decisions,
	DecisionSaveHost,
	documentEditMode,
	documentHasPlanningContent,
	Face,
	firstOpenDecision,
	GitHubReferencesProvider,
	isOffline,
	openCommentList,
	opensEditing,
	personName,
	PlanEditor,
	PlanStatus,
	QuestionnaireStore,
	RepositoryLinksProvider,
	ResearchLauncher,
	revealDeckItem,
	selectDecisionView,
	ThreadStore,
	useConnectionNotice,
	useHasPlanContent,
	useQuestionnaires,
	visibleDecisionView,
} from "@chopin/editor";

import { BuildGlyph, BuildPlanButton, useBuildPlan } from "./build-plan-button";
import { DocumentBanner } from "./document-banner";
import { buildBlockers } from "./build-blockers";
import { buildRun } from "./build-model";
import type { BuildBlocker } from "./build-blockers";
import {
	nextReading,
	plannerLastSeen,
	plannerMachineName,
	useMachinePlacement,
} from "./machine-placement";
import { plannerPresence, plannerStatus, plannerWithheld } from "./chat/planner-status";
import { machineFix } from "./machine-fix";
import {
	placementState,
	plannerSessionState,
	sessionStatus,
	spokenPlanner,
} from "./session-status";
import { useSessionStrip } from "./use-session-status";
import { machineLight, savedAnswerAsks, useMachineLight } from "./machine-light";
import {
	ConnectionAnnouncement,
	NO_TRANSCRIPT,
	useConnectionBanner,
} from "./chat/connection-banner";
import { plannerForBanner } from "./chat/connection-phase";
import type { TranscriptFacts } from "./chat/connection-banner";
import {
	plannerConnectionLost,
	plannerWordHeard,
	useSettledPlannerStatus,
} from "./chat/planner-settle";
import { pool as livePool, useLivePool } from "./pool-summary";
import { BuildView } from "./build-view";
import { PlanStateHeader, usePlanStateChange } from "./plan-state";
import { planStateLook } from "./plan-state-model";
import { Chat } from "./chat/chat";
import { ChildPhoneChromeContext, sameEditState } from "./child-phone-chrome";
import { ChildProvenance } from "./child-provenance";
import { ChildTitleContext } from "./child-title";
import { shouldShowResearchActionError, useResearchOfferLinks } from "./chat/research-offer";
import type { PlannerPlace } from "./chat/model-picker-state";
import type { PlannerView } from "./chat/planner-settle";
import type { ResearchDraftController } from "./chat/research-draft-controller";
import { useDocumentEditing } from "./document-editing";
import { advanceConversationAnnouncement } from "./conversation-plan/announcements";
import type { ConversationAnnouncementSummary } from "./conversation-plan/announcements";
import { evidenceRows, hasEvidence } from "./conversation-plan/evidence";
import { EvidencePopover } from "./conversation-plan/evidence-popover";
import { threadForCard } from "./conversation-plan/links";
import { JOB_RETRY_FAILED } from "./conversation-plan/planner-job-diagnostics";
import type { CardLink } from "./conversation-plan/links";
import type { ExcerptCorrectionAction } from "./conversation-plan/analysis-overview";
import { ConversationPlanStore, useConversationPlan } from "./conversation-plan/store";
import { rememberChannel } from "./channel-recovery";
import { QuestionMarkdownProvider } from "./question-markdown";
import {
	BUILD_UNAVAILABLE,
	DecisionViewControl,
	useDecisionAttention,
} from "./decision-view-control";
import {
	advanceDocumentActivity,
	ANSWER_FOLLOW_MS,
	documentActivity,
	QUIET_DOCUMENT,
} from "./document-activity";
import { newestDocumentMetadata, onlyTimeChanged } from "./document-actions";
import { DocumentActionsMenu } from "./document-actions-menu";
import { useDocumentWidth } from "./document-width";
import { setDocumentFullWidth } from "./api";
import { requestNewDocument } from "./new-document-request";
import { MenuSwitchItem } from "./menu-switch";
import { DocumentContents } from "./document-contents";
import { documentCache } from "./document-cache";
import { hide as hideFirstScreen } from "./first-screen";
import { APP_LINKS, useSectionLinks } from "./section-links";
import {
	DocumentHistoryPanel,
	DocumentVersionBar,
	DocumentVersionView,
} from "./document-history-panel";
import { DocumentRename } from "./document-rename";
import {
	LostEditsNotice,
	PASTE_TOO_LARGE,
	PasteTooLargeNotice,
	SavingPausedNotice,
	UNDO_REFUSALS,
	UndoRefusedNotice,
} from "./document-status-notices";
import { rememberOpened } from "./documents-sheet-model";
import { PhoneHeader, PhoneHeaderContent } from "./phone-header";
import { DocumentSkeleton } from "./phone-skeleton";
import { useEditorFocus, useKeyboardOpen } from "./keyboard-open";
import { motionContract } from "./motion-contract";
import { motionImmediately } from "./motion-input";
import { useNavigationDocument } from "./navigation-shell";
import { titleEdits } from "./title-edit";
import { useTitlingReport } from "./title-presence";
import { peopleHere, rememberMembers } from "./presence";
import {
	discardDecision,
	DiscardDecisionDialog,
	QuestionPageActions,
	QuestionPageContext,
	QuestionPagePanel,
	useQuestionPage,
} from "./question-page";
import { ResearchRequestStore } from "./research-requests";
import { GitHubReferenceCache } from "./github-references";
import { keepFocusAlive } from "./focus-keepalive";
import { Wire } from "./wire";
import { adoptEarlyRoom } from "./early-room";
import { readsConnected } from "./wire-loss";
import { ExperimentStore } from "./experiments/store";
import { InvestigationReference, removableInvestigation } from "./experiments/card";
import { EvidenceDecisions, ViewDecision } from "./experiments/evidence";
import { useWorkspaceIds, useWorkspaceLayout, useWorkspaceState, Workspace } from "./workspace";
import { initialDocumentView, presentWorkspace, workspaceProfile } from "./workspace-model";

import type {
	Chat as ChatWire,
	ConversationPlan,
	Plan,
	Question,
	Research,
	Session,
} from "@chopin/protocol";
import type {
	DecisionView,
	DecisionViewState,
	ExperimentResources,
	ExploreResources,
	InvestigationResources,
	PlanState,
	ResearchLaunchResult,
} from "@chopin/editor";
import type { DocumentMetadata } from "./document-actions";
import type { DocumentAction } from "./document-actions-menu";
import type { DocumentVersionSummary } from "./document-history";
import type { TitleEdit } from "./title-edit";
import type { HostedWorkspaceProps } from "./hosted";
import type { ReactNode } from "react";
import type { QuestionPageRoot } from "./question-page";
import type { Outage, Status, WireCallbacks } from "./wire";
import type { ChatDestination } from "./conversation-plan/source";
import type { SourceDestination } from "./conversation-plan/card-parts";
import type { WorkspaceDocumentView } from "./workspace-model";
import type { RunnerOs } from "./chat/os-chip";

type ManagedHello = Session.Hello & { archivedAt?: string; canManage: boolean };
type ManagedChannel = Session.Channel & { archivedAt?: string; canManage: boolean };
type ManagedAccess = Session.Access & { canManage: boolean };
type WorkspaceMetadata = DocumentMetadata;
/**
 * What asked for the document's machine from this page: a message, a comment, Build, Retry, a saved
 * answer, or one investigation run (each its own, as runs overlap).
 */
type MachineAsk =
	| "chat"
	| "comment"
	| "build"
	| "retry"
	| "decision"
	| `investigation ${number}`;
const NO_ASKS: ReadonlySet<MachineAsk> = new Set();

// Lives here rather than in `title-edit.ts` to keep it out of the initial bundle.
function claimTitleEdit(id: string): TitleEdit | undefined {
	let edit = titleEdits.get(id);
	// StrictMode renders twice in one task, and both renders must see the claim.
	if (edit) queueMicrotask(() => titleEdits.delete(id));
	return edit;
}

function settleMotionImmediately(): boolean {
	return motionImmediately();
}

const QUESTION_MOTION = {
	contract: motionContract("content-swap"),
	immediately: settleMotionImmediately,
};

export function RoomMembers(
	{ members, ring }: { members: Session.Member[]; ring: "ground" | "page" },
) {
	let people = peopleHere(members);
	return (
		<div
			aria-label={`People here: ${people.map(personName).join(", ")}`}
			className="room-members ml-auto flex shrink-0 items-center"
			role="group"
		>
			{people.map(handle => (
				<span
					className="room-member-face -ml-1.5 first:ml-0"
					data-tooltip={personName(handle)}
					data-tooltip-verbatim=""
					key={handle.toLowerCase()}
				>
					<Face handle={handle} ring={ring} size={24} textSize="2xs" titled={false} />
				</span>
			))}
			{people.length > 3 && (
				<span
					aria-hidden="true"
					className="room-member-overflow ml-1 hidden text-xs text-text-tertiary"
				>
					+{people.length - 3}
				</span>
			)}
			{/* A narrow title bar keeps one face and counts the rest. */}
			{people.length > 1 && (
				<span
					aria-hidden="true"
					className="room-member-overflow-narrow ml-1 hidden text-xs text-text-tertiary"
				>
					+{people.length - 1}
				</span>
			)}
		</div>
	);
}

type TitleProps = {
	archivedAt?: string;
	/** The reader may delete the document for good: its menu offers Delete. */
	canDelete?: boolean;
	canManage: boolean;
	editing?: TitleEdit;
	label: string;
	onAction: (action: DocumentAction) => void;
	onEditingChange: (editing?: TitleEdit) => void;
	onRenamed: (channel: DocumentMetadata) => void;
	project?: { id: string; name: string };
	room: string;
	/** Full width, the document's own layout, offered where it changes what the reader sees. */
	width?: { full: boolean; onChange: (full: boolean) => void };
};

/** An open Zoom child: this title becomes a crumb back, and the child's title follows it. */
type TitlePath = {
	child: string;
	onReturn: () => void;
	/** Set while the root shows another view: the child crumb then brings Document back. */
	onShowChild?: () => void;
	slot: (element: HTMLElement | null) => void;
};

/**
 * Titles renamed from their own field. A child's card is keyed by its slug, so a rename remounts
 * it; the new title takes the caret back on mount.
 */
let renamedFromField = new Map<string, number>();

/** The document's project, title, rename and actions menu, wherever its chrome puts them. */
export function DocumentTitle(
	{
		archivedAt,
		canDelete = false,
		canManage,
		decision,
		editing,
		icon,
		label,
		onAction,
		onEditingChange,
		onRenamed,
		path,
		project,
		room,
		width,
	}: TitleProps & { decision?: boolean; icon?: boolean; path?: TitlePath },
) {
	let group = useRef<HTMLDivElement>(null);
	let title = useRef<HTMLButtonElement>(null);
	let previousEdit = useRef(editing);
	useEffect(() => {
		let previous = previousEdit.current;
		previousEdit.current = editing;
		// Hand the caret back only when the field took it with it, not after a blur commit.
		if (!editing && previous && document.activeElement === document.body) title.current?.focus();
	}, [editing]);
	useEffect(() => {
		let renamed = renamedFromField.get(room);
		renamedFromField.delete(room);
		if (renamed === undefined || performance.now() - renamed > 2000) return;
		let active = document.activeElement;
		if (!active || active === document.body) title.current?.focus();
	}, [room]);
	// Also runs as a save starts, not after it: keys typed while the rename travels would
	// otherwise land in a field that is about to close.
	let handOff = () => {
		// Naming a new document leads into writing it, unless the user already clicked elsewhere.
		if (editing === "new" && group.current?.contains(document.activeElement)) {
			group.current.closest(".workspace-root")
				?.querySelector<HTMLElement>(".plan-content[contenteditable='true']")
				?.focus();
		}
	};
	let finishEdit = () => {
		handOff();
		onEditingChange();
	};
	let identity = (
		<div
			aria-label={`Document: ${label}`}
			className={`document-title flex min-w-0 items-center gap-0.5 ${
				path ? "flex-initial" : "flex-1"
			}`}
			ref={group}
			role="group"
		>
			{icon && <DocumentIcon className="shrink-0" />}
			{project && (
				<>
					<span className="document-project-prefix truncate text-xs font-medium">
						{project.name}
					</span>
					<span aria-hidden="true" className="document-project-separator text-xs">/</span>
				</>
			)}
			{path && (
				<button
					aria-label={`Back to ${label}`}
					className="document-title-crumb btn btn-xs btn-ghost min-w-0"
					onClick={path.onReturn}
					type="button"
				>
					<span className="truncate">{label}</span>
				</button>
			)}
			<div className="title-control min-w-0 text-xs font-medium" hidden={!!path}>
				{editing && canManage && !archivedAt
					? (
						<DocumentRename
							channel={{ id: room, title: label }}
							inline
							onCancel={finishEdit}
							// The body took focus as the save started; a refusal needs the field back.
							onErrorChange={error =>
								error !== undefined
								&& group.current?.querySelector<HTMLInputElement>(".document-title-input")
									?.focus()}
							onSavingChange={saving => {
								if (!saving) return;
								if (editing !== "new" && group.current?.contains(document.activeElement)) {
									renamedFromField.set(room, performance.now());
								}
								handOff();
							}}
							replay={editing === "new"}
							onRenamed={detail => {
								onRenamed(detail.channel);
								finishEdit();
							}}
						/>
					)
					: canManage && !archivedAt && !decision
					? (
						<button
							aria-label={`Rename ${label}`}
							className="title-control-label document-title-trigger"
							onClick={() => onEditingChange("rename")}
							onKeyDown={event => {
								if (event.key !== "F2") return;
								event.preventDefault();
								onEditingChange("rename");
							}}
							ref={title}
							type="button"
						>
							<span className="truncate">{label}</span>
						</button>
					)
					: (
						<span className="title-control-label">
							<span className="truncate">{label}</span>
						</span>
					)}
				{(canManage || decision) && (
					<DocumentActionsMenu
						openDocument
						align="start"
						channel={{ archivedAt, title: label }}
						className="title-control-action"
						decision={decision}
						deletable={canDelete && !decision}
						onAction={action => action === "rename" ? onEditingChange("rename") : onAction(action)}
						settings={width && !decision && !archivedAt && (
							<MenuSwitchItem checked={width.full} onChange={width.onChange}>
								<FitWidthIcon aria-hidden="true" size={16} />
								Full width
							</MenuSwitchItem>
						)}
						trigger={decision
							? <EllipsisIcon aria-hidden="true" size={14} />
							: (
								<ChevronIcon
									aria-hidden="true"
									className="rotate-90"
									size={12}
								/>
							)}
					/>
				)}
			</div>
			{archivedAt && (
				<span className="document-archived-status">
					<Badge icon={ArchiveIcon} label="Archived" size="sm" textSize="2xs" tone="warning" />
					{canManage && (
						<button
							className="btn btn-xs btn-outline"
							onClick={() => onAction("restore")}
							type="button"
						>
							Restore
						</button>
					)}
				</span>
			)}
		</div>
	);
	if (!path) return identity;
	// The child's title is its own Document group, beside the root's rather than inside it.
	return (
		<>
			{identity}
			<ChevronIcon aria-hidden="true" className="document-title-crumb-chevron" size={12} />
			{path.onShowChild && (
				<button
					aria-current="page"
					className="document-title-crumb document-title-child-crumb btn btn-xs btn-ghost min-w-0"
					onClick={path.onShowChild}
					type="button"
				>
					<span className="truncate">{path.child}</span>
				</button>
			)}
			<div className="document-child-title-slot" hidden={!!path.onShowChild} ref={path.slot} />
		</>
	);
}

/** The ground-level header of the compact workspace, which has no sheet to carry the title. */
export function Header(
	props: TitleProps & {
		members?: Session.Member[];
		/** Build plan or the build capsule, left of the people here. */
		build?: ReactNode;
	},
) {
	let members = props.members;
	return (
		<header className="room-header relative flex shrink-0 flex-nowrap items-center px-2 py-2 sm:px-5 sm:py-0">
			<DocumentTitle
				archivedAt={props.archivedAt}
				canDelete={props.canDelete}
				canManage={props.canManage}
				editing={props.editing}
				icon
				label={props.label}
				onAction={props.onAction}
				onEditingChange={props.onEditingChange}
				onRenamed={props.onRenamed}
				project={props.project}
				room={props.room}
				width={props.width}
			/>
			{(props.build || members) && (
				<div className="ml-auto flex shrink-0 items-center gap-3 pl-2">
					{props.build}
					{members && <RoomMembers members={members} ring="ground" />}
				</div>
			)}
		</header>
	);
}

export function RoomWorkspace(
	{
		agent = true,
		archivedAt,
		canEdit = true,
		canManage,
		createdBy,
		description,
		descriptionRevision,
		fullWidth,
		handle,
		label,
		onMetadataChanged,
		parentChannelId,
		presentation,
		repository,
		room,
		slug,
		updatedAt,
		userId,
	}: HostedWorkspaceProps,
) {
	let [wire, setWire] = useState<Wire>();
	// While this document is in view with focus, its runner stays awake; a hidden tab keeps nothing.
	// Each greeting from the room, a reconnect's included, reports at once.
	useEffect(() => {
		if (!wire) return;
		let keeper = keepFocusAlive(() => {
			if (!wire.connected) return false;
			wire.send("session:focus");
			return true;
		});
		let off = wire.on("session:hello", () => keeper.connected());
		return () => {
			off();
			keeper.stop();
		};
	}, [wire]);
	let [sourceDestination, setSourceDestination] = useState<ChatDestination | undefined>(undefined);
	let sourceToken = useRef(0);
	let conversationStore = useMemo(() => new ConversationPlanStore(room), [room]);
	let conversation = useConversationPlan(conversationStore);
	let conversationGeneration = conversationStore.generation;
	let [announcement, setAnnouncement] = useState({ text: "", sequence: 0 });
	let priorConversation = useRef<
		{
			store: ConversationPlanStore;
			generation: number;
			summary?: ConversationAnnouncementSummary;
		} | undefined
	>(undefined);
	let {
		channel: routeDocument,
		navigationRevision,
		onDocumentAction,
		onDocumentChanged,
		onDocumentDeleted,
		onRepositoryAccessChanged,
		onResearchChildOpen,
		onResearchChildPublished,
	} = useNavigationDocument();
	// Phones list a project's recently opened documents in the documents sheet.
	useEffect(() => {
		if (!archivedAt) rememberOpened(safeLocalStorage, userId, repository.id, room);
	}, [archivedAt, repository.id, room, userId]);
	let [status, setStatus] = useState<Status>("connecting");
	// Incremented on every "connected" callback so a direct S1 -> S2 make-before-break promotion
	// (where React batches reconnecting -> connected into one render) still triggers PlanEditor resume.
	let [connectionGeneration, setConnectionGeneration] = useState(0);
	// The room refused this reader before the server's answer arrived.
	let [refusedRoom, setRefusedRoom] = useState<string>();
	let [outage, setOutage] = useState<Outage>();
	let [planState, setPlanState] = useState<PlanState>({ synced: false });
	// Contents ticks sit in the document's margin. History slides over the views bar and document,
	// and an earlier session it names replaces the live document in place.
	let [activityOpen, setActivityOpen] = useState(false);
	let [activityClosing, setActivityClosing] = useState(false);
	let [historyReload, setHistoryReload] = useState(0);
	// Kept with its document, so a version chosen on one never shows over the next.
	let [viewed, setViewed] = useState<{ room: string; version: DocumentVersionSummary }>();
	let viewedVersion = viewed?.room === room ? viewed.version : undefined;
	let setViewedVersion = useCallback(
		(version: DocumentVersionSummary | undefined) =>
			setViewed(version ? { room, version } : undefined),
		[room],
	);
	let documentArea = useRef<HTMLDivElement>(null);
	let sidePanelId = useId();
	let activityId = `${sidePanelId}-activity`;
	let contentsRoot = useCallback(
		() =>
			documentArea.current?.querySelector(
				viewedVersion ? ".history-version" : "[data-live-document]",
			),
		[viewedVersion],
	);
	useEffect(() => {
		setActivityOpen(false);
		setActivityClosing(false);
		setViewed(undefined);
	}, [room]);
	let historyToggle = useRef<HTMLButtonElement>(null);
	let closeActivity = () => {
		setActivityClosing(true);
		setViewedVersion(undefined);
		// The panel covers its toggle and is about to unmount, so focus returns to the toggle.
		if (document.getElementById(activityId)?.contains(document.activeElement)) {
			historyToggle.current?.focus({ preventScroll: true });
		}
	};
	// Claimed while rendering, so a new document's title takes focus as soon as it mounts.
	let [titleEdit, setTitleEdit] = useState(() => claimTitleEdit(room));
	// A phone reads until its writer asks to edit. Local to this client and this document: it
	// survives tab changes and reconnects, and the next document opens reading again.
	let [editing, setEditing] = useState(() => opensEditing({ renaming: titleEdit === "new" }));
	let [formatDock, setFormatDock] = useState<HTMLElement | null>(null);
	// The dock's Insert or Text style panel stands where the keyboard was.
	let [formatPanel, setFormatPanel] = useState(false);
	let keyboardOpen = useKeyboardOpen();
	useEffect(() => {
		let listen = (event: Event) => {
			if ((event as CustomEvent<string>).detail !== room) return;
			let edit = claimTitleEdit(room);
			if (edit) setTitleEdit(edit);
		};
		addEventListener("title-edit", listen);
		return () => removeEventListener("title-edit", listen);
	}, [room]);
	// Controls dim only once a loss outlasts a blip; actions still read `status`.
	let treatAsConnected = useConnectionNotice(status !== "connected", wire?.restarting) === "none";
	// What the page draws holds through a restart it is waiting out in silence.
	let shownConnected = readsConnected(status, !!wire?.restarting, treatAsConnected);
	// What Chat's transcript tells the connection banner: a reply running, how many messages it
	// holds, and whether it is this socket's own.
	let [transcriptFacts, setTranscriptFacts] = useState<TranscriptFacts>(NO_TRANSCRIPT);
	// The last loss of unsent edits this person has dismissed.
	let [lostSeen, setLostSeen] = useState(0);
	let [members, setMembers] = useState<Session.Member[]>([]);
	let [effectiveCanEdit, setEffectiveCanEdit] = useState(canEdit && !archivedAt);
	let [effectiveCanManage, setEffectiveCanManage] = useState(canManage);
	let [deleted, setDeleted] = useState(false);
	let [chatReferences, setChatReferences] = useState<{ wire?: Wire; enabled: boolean }>({
		enabled: false,
	});
	// Reported only under the remote Planner harness; scoped to the socket that reported it.
	let [plannerAttachment, setPlannerAttachment] = useState<{
		wire?: Wire;
		planner?: Session.PlannerAttachment;
		placeholder?: boolean;
		/** Where the word arrived in the order of `nextReading`. */
		heard?: number;
	}>({});
	// Where the server runs a pool, the document's runner as the socket last said; scoped to it.
	// `current` is whether it said so since the socket last connected: a reconnect makes it stale
	// until the runner's next word, which the server sends after every hello.
	let [runner, setRunner] = useState<{ wire?: Wire; runner?: Session.Runner; current?: boolean }>(
		{},
	);
	// The person's own ask, from this page, for the document's machine: a message to chopin from
	// Chat's composer, a comment sent to chopin (its `thread`), Build, or Retry on the session strip.
	// The machine light shows only after one, never because the page opened, reconnected or the
	// document was edited, and the ask ends once the session runs, or its strip warns or fails.
	// Each kind of ask stands until its own action fails, or the session runs, warns or fails.
	let [asks, setAsks] = useState<ReadonlySet<MachineAsk>>(NO_ASKS);
	// The thread whose reply draws the light for a comment's ask, kept through the ready ring.
	let [askedThread, setAskedThread] = useState<string>();
	let askMachine = useCallback((kind: MachineAsk, thread?: string) => {
		setAsks(current => new Set(current).add(kind));
		if (thread) setAskedThread(thread);
	}, []);
	let endAsk = useCallback((kind: MachineAsk) => {
		setAsks(current => {
			if (!current.has(kind)) return current;
			let next = new Set(current);
			next.delete(kind);
			return next;
		});
	}, []);
	let askChat = useCallback(() => askMachine("chat"), [askMachine]);
	let endChatAsk = useCallback(() => endAsk("chat"), [endAsk]);
	let asked = asks.size > 0;
	useEffect(() => {
		setAsks(NO_ASKS);
		setAskedThread(undefined);
	}, [room]);
	let [chatSendAcks, setChatSendAcks] = useState<{ wire?: Wire; enabled: boolean }>({
		enabled: false,
	});
	// The caps on what a message may carry, told on joining and scoped to the socket that told them.
	let [chatAttachments, setChatAttachments] = useState<{
		wire?: Wire;
		settings?: Session.AttachmentSettings;
		transcription?: { provider: string; maxBytes: number };
	}>({});
	let [metadata, setMetadata] = useState<WorkspaceMetadata>({
		archivedAt,
		description,
		descriptionRevision,
		...(fullWidth ? { fullWidth } : {}),
		title: label,
		slug,
		updatedAt,
	});
	let metadataRef = useRef(metadata);
	let repositoryRef = useRef(repository);
	repositoryRef.current = repository;
	// This reader's copy of the document from an earlier visit, read while the room connects, and
	// kept at the address the room shows the document at, which follows a new name as it arrives.
	let cachedAt = useRef("");
	let shownAt = documentPath(repository.owner, repository.name, metadata.slug);
	cachedAt.current = shownAt;
	let cache = useMemo(() => documentCache(userId, room, () => cachedAt.current), [room, userId]);
	// Each address the room shows the document at names it from then on.
	useEffect(() => cache.at(shownAt), [cache, shownAt]);
	let user = useMemo(() => ({ name: personName(handle), color: cursor(handle).color }), [handle]);
	let { frame, mode, phone, space } = useWorkspaceLayout();
	let workspaceIds = useWorkspaceIds();
	let profile = workspaceProfile(presentation);
	let [implementation, setImplementation] = useState<Plan.ImplementationStatus>({
		revision: -1,
		locked: false,
		hasGraph: false,
	});
	let [showImplementation, setShowImplementation] = useState(false);
	/** Which end of the capsule-to-Build-tab link is hovered, so the other lights up. */
	let [buildHover, setBuildHover] = useState<"capsule" | "tab">();
	useEffect(() => {
		setImplementation({ revision: -1, locked: false, hasGraph: false });
		let update = (value: Plan.ImplementationStatus) => {
			setImplementation(current => value.revision >= current.revision ? value : current);
		};
		let offOpen = wire?.on<Plan.Open.Reply>("plan:open", message => {
			if (message.implementation) update(message.implementation);
		});
		let offChanged = wire?.on<Plan.ImplementationChanged>("plan:implementation", update);
		return () => {
			offOpen?.();
			offChanged?.();
		};
	}, [room, wire]);
	let researchEnabled = profile.research;
	let questionPage = useQuestionPage(room);
	let [workspace, dispatch] = useWorkspaceState(profile);
	// A `#task-` link waits for Build to be available, then opens it once.
	let [taskLink, setTaskLink] = useState(false);
	useEffect(() => {
		let followTask = () => {
			if (profile.implementation && location.hash.startsWith("#task-")) setTaskLink(true);
		};
		followTask();
		addEventListener("hashchange", followTask);
		return () => removeEventListener("hashchange", followTask);
	}, [profile.implementation]);
	let [questions] = useState(() => new QuestionnaireStore());
	let experiments = useMemo(
		() => new ExperimentStore(room, child => onResearchChildPublished(room, child)),
		[onResearchChildPublished, room],
	);
	useSyncExternalStore(experiments.subscribe, experiments.snapshot);
	useEffect(() => experiments.connect(wire), [experiments, wire]);
	let [cardMeta] = useState(() => new CardMetaStore());
	let [threads] = useState(() => new ThreadStore(room));
	let threadState = useSyncExternalStore(threads.subscribe, threads.snapshot, threads.snapshot);
	let [researchLauncher] = useState(() => new ResearchLauncher());
	let research = useMemo(
		() =>
			new ResearchRequestStore({
				channelId: room,
				onOpen: (child, opener) => onResearchChildOpen(room, child, opener),
				onPublished: child => onResearchChildPublished(room, child),
			}),
		[onResearchChildOpen, onResearchChildPublished, room],
	);
	let githubReferences = useMemo(() => new GitHubReferenceCache({ channelId: room }), [room]);
	let links = useMemo(
		() => ({ owner: repository.owner, name: repository.name, ref: repository.defaultBranch }),
		[repository.defaultBranch, repository.name, repository.owner],
	);
	// Wherever this room draws a link (the document, an earlier version, Chat, a decision card), a
	// path in the repository means a file there.
	let linked = (children: ReactNode) => (
		<RepositoryLinksProvider value={links}>
			<FollowLinkProvider value={APP_LINKS}>{children}</FollowLinkProvider>
		</RepositoryLinksProvider>
	);
	let researchLinks = useResearchOfferLinks(
		wire,
		status === "connected",
		conversation.state?.researchOffers ?? [],
	);
	let latestResearchLinks = useRef(researchLinks.links);
	latestResearchLinks.current = researchLinks.links;
	let pendingResearchActions = useRef(new Set<string>());
	let researchActionScope = useRef({
		room,
		wire,
		connected: status === "connected",
		generation: 0,
	});
	if (
		researchActionScope.current.room !== room
		|| researchActionScope.current.wire !== wire
		|| researchActionScope.current.connected !== (status === "connected")
	) {
		researchActionScope.current = {
			room,
			wire,
			connected: status === "connected",
			generation: researchActionScope.current.generation + 1,
		};
	}
	let [researchBusy, setResearchBusy] = useState<ReadonlySet<string>>(new Set());
	let [researchErrors, setResearchErrors] = useState<Record<string, string>>({});
	let [researchExecution, setResearchExecution] = useState(false);
	let researchDrafts = useMemo(() => new Map<string, ResearchDraftController>(), [room]);
	let [reveal, setReveal] = useState<{ widget: string; token: number; resume?: boolean }>();
	let [planScrollTop, setPlanScrollTop] = useState(0);
	let entries = useQuestionnaires(questions);
	let cardMetadata = useSyncExternalStore(cardMeta.subscribe, cardMeta.snapshot, cardMeta.snapshot);
	let unanswered = countUnanswered(entries, cardMetadata);
	let hasPlanProse = useHasPlanContent(questions);
	let hasPlanContent = documentHasPlanningContent(hasPlanProse);
	let [decisionView, setDecisionView] = useState<DecisionViewState>(() => {
		let stored = safeLocalStorage.getItem("chopin:view:document");
		return {
			phase: "initial",
			preferred: initialDocumentView(profile, stored),
		};
	});
	let typing = useDocumentEditing(room);
	// A disconnected Planner is as unable to take a message or draft tasks as a detached one.
	let plannerDetached = plannerAttachment.wire === wire && !!plannerAttachment.planner
		&& plannerAttachment.planner.state !== "attached";
	// Where the document's work runs, which names the machine in the Planner's status; nobody chooses it.
	let machinesEnabled = profile.implementation && !!effectiveCanEdit && !metadata.archivedAt;
	let machinePlacement = useMachinePlacement(room, machinesEnabled);
	// Whether the server runs a pool at all, which a spike needs.
	useLivePool();
	// What is not well with the Planner, told quietly: presence on chopin, its story and fix-it steps
	// in a refused message's How to fix. Which
	// machine it is on is said only once the person's machines are in, and read after the socket's
	// last word: null says nothing until then.
	let attachment = plannerAttachment.wire === wire ? plannerAttachment.planner : undefined;
	// A list read before the socket's last word describes the Planner as it was.
	let listCurrent = machinePlacement.read
		> (plannerAttachment.wire === wire ? plannerAttachment.heard ?? 0 : 0);
	let machineName = plannerMachineName(
		machinePlacement.state,
		attachment,
		handle,
		machinesEnabled,
		listCurrent,
	);
	let lastSeen = plannerLastSeen(machinePlacement.state);
	// The pool has no machine of the document's OS at all: its Planner waits for one, as Chat says.
	let noMachineFor = runner.wire === wire && runner.runner?.reason === "no-machine-for-os"
		? runner.runner.os
		: undefined;
	let plannerReal = useMemo(
		() => plannerStatus(attachment, machineName, lastSeen, Date.now(), noMachineFor),
		[attachment, machineName, lastSeen, noMachineFor],
	);
	let plannerWithheldNow = plannerWithheld(attachment, machineName);
	let plannerNote = useSettledPlannerStatus(
		plannerReal,
		plannerAttachment.placeholder,
		plannerWithheldNow,
	);
	// Where the document's session runs, as the strip on Chat's composer and Build plan say it. A
	// placeholder the room sends after a restart says nothing, as the Planner's own status does.
	let roomRunner = runner.wire === wire ? runner.runner : undefined;
	// How far the document's machine has come, only while the room is connected and has said so
	// since: the light on the composer and on a queued build's card follows nothing older.
	let livePhase = status === "connected" && runner.wire === wire && runner.current
		? runner.runner?.phase
		: undefined;
	let wake = useMemo(
		() => wire ? () => wire.ask<ChatWire.Woke>("chat:wake") : undefined,
		[wire],
	);
	let session = useSessionStrip({
		state: plannerAttachment.placeholder
			? { kind: "idle" }
			: plannerSessionState({ planner: attachment, runner: roomRunner }),
		unheld: !!agent && attachment?.state === "none",
		document: room,
		...(wake ? { wake } : {}),
	});
	// A build's or investigation's session waits on the same runner: where it stands, in the same words.
	let placement = useMemo(() => {
		let state = placementState(roomRunner);
		return state && sessionStatus(state);
	}, [roomRunner]);
	let sessionTone = session.status?.tone;
	let sessionRuns = attachment?.state === "attached";
	// The ask ends once the session runs or its machine is ready, and when its strip turns to a
	// warning or a failure. One made over a strip that already warns (Retry, or a message while new
	// starts are paused) stands until the session moves on.
	useEffect(() => {
		if (asked && (sessionRuns || livePhase === "ready")) setAsks(NO_ASKS);
	}, [asked, sessionRuns, livePhase]);
	let sessionFailing = sessionTone === "warning" || sessionTone === "danger";
	useEffect(() => {
		if (sessionFailing) setAsks(NO_ASKS);
	}, [sessionFailing]);
	useEffect(() => threads.onAsk(thread => askMachine("comment", thread)), [threads, askMachine]);
	// A saved answer the Planner acts on in a turn of its own asks for the machine too, as the
	// server's reply to this page alone says; an answer a turn waits for, or a person's card, doesn't.
	useEffect(
		() =>
			wire?.on<Question.Submit.Reply>("question:submit", reply => {
				if (savedAnswerAsks(reply)) askMachine("decision");
			}),
		[wire, askMachine],
	);
	// Running or retrying an investigation asks for the machine; a refused run ends its own ask only.
	useEffect(
		() =>
			experiments.onRun((event, attempt) =>
				event === "asked"
					? askMachine(`investigation ${attempt}`)
					: endAsk(`investigation ${attempt}`)
			),
		[experiments, askMachine, endAsk],
	);
	// A comment sent to chopin lights its reply's edge too, with the same words in the strip.
	let commentLight = useMachineLight(
		machineLight({
			phase: livePhase,
			tone: sessionTone,
			arrived: sessionRuns,
			connected: status === "connected",
			asked: asks.has("comment"),
		}),
	);
	useEffect(() => threads.lightReply(askedThread, commentLight), [
		threads,
		askedThread,
		commentLight,
	]);
	// Read where it runs again when the Planner moves to another machine.
	let refreshMachine = machinePlacement.refresh;
	useEffect(() => {
		refreshMachine();
	}, [plannerAttachment.planner, refreshMachine]);
	let planBuild = useBuildPlan({
		canEdit: effectiveCanEdit && !metadata.archivedAt && shownConnected,
		connected: shownConnected,
		enabled: profile.implementation,
		hasContent: hasPlanContent,
		planner: agent,
		room,
		userId,
		wire,
		onRefused: () => endAsk("build"),
	});
	// Build plan, Retry after a stopped build and building the changes are each the person's ask.
	let build = {
		...planBuild,
		press: () => {
			askMachine("build");
			planBuild.press();
		},
		rebuild: () => {
			askMachine("build");
			planBuild.rebuild();
		},
		// Giving up a Build kept until the session runs ends the ask it made.
		cancel: () => {
			endAsk("build");
			return planBuild.cancel();
		},
	};
	let namedBuildBlockers = useMemo(() => buildBlockers(build.snapshot), [build.snapshot]);
	let planChange = usePlanStateChange(room, build.snapshot, build.reload);
	let runningBuild = useMemo(() => buildRun(build.snapshot), [build.snapshot]);
	// Touch has no tooltips, so a phone tap on Build, or on the build slot, says why it can't open.
	let buildUnavailable = build.look.kind === "plan" && build.look.blocked
		? build.look.blocked
		: BUILD_UNAVAILABLE;
	let [buildHint, setBuildHint] = useState<{ text: string; at: number }>();
	useEffect(() => {
		if (!buildHint) return;
		let timer = window.setTimeout(() => setBuildHint(undefined), 4000);
		return () => window.clearTimeout(timer);
	}, [buildHint]);
	let explainBuild = (text = buildUnavailable) => setBuildHint({ text, at: Date.now() });
	// Build opens once there is a build; a reload may restore it before the first read.
	// A child someone opened is what they came to read, so a blank root's routing to Decisions
	// waits until it closes; an explicit choice of view still applies.
	let view: WorkspaceDocumentView = showImplementation && profile.implementation
			&& (build.tabReady || !build.snapshot)
		? "build"
		: presentation.type === "parent-with-child" && decisionView.phase !== "complete"
		? "plan"
		: visibleDecisionView(decisionView, hasPlanContent, unanswered, typing);
	let attention = useDecisionAttention(unanswered);
	let latestCanEdit = useRef(canEdit);
	let latestCanManage = useRef(canManage);
	let workspacePresentation = presentWorkspace(workspace, mode, view);
	let chatActive = workspacePresentation.chatVisible;
	// `loaded` once this socket's transcript arrived, so `busy` reflects the room.
	let [chatActivity, setChatActivity] = useState({
		unread: 0,
		busy: false,
		working: false,
		loaded: false,
	});
	// Chat's own mark says chopin is working only for a turn people watch; a quiet one (a background
	// job, a reply's after-answer check) still holds the document's and its decisions' state.
	let shownChatActivity = useMemo(
		() => ({ unread: chatActivity.unread, busy: chatActivity.working }),
		[chatActivity.unread, chatActivity.working],
	);
	let onChatActivity = useCallback(
		(event: { type: "message" | "working"; busy: boolean; working: boolean; history?: true }) => {
			setChatActivity(current => ({
				busy: event.busy,
				working: event.working,
				loaded: current.loaded || !!event.history,
				unread: event.type === "message" && !chatActive
					? current.unread + 1
					: current.unread,
			}));
		},
		[chatActive],
	);
	let planVisible = workspacePresentation.documentVisible && view === "plan";
	// A child is not inside a workspace frame of its own, so its own surface scopes its editor.
	let childSurface = useRef<HTMLDivElement>(null);
	let editorFocused = useEditorFocus(presentation.type === "child" ? childSurface : frame);
	let latestPlanVisible = useRef(planVisible);
	latestPlanVisible.current = planVisible;
	let latestBusy = useRef(chatActivity.busy);
	latestBusy.current = chatActivity.busy;
	// A running turn is what lets the document say decisions are being written up.
	useEffect(() => questions.setPlannerBusy(chatActivity.busy), [questions, chatActivity.busy]);
	let [documentWatch, setDocumentWatch] = useState(QUIET_DOCUMENT);
	// Read through a ref: the host's callback changes as its route does, and the socket below must
	// not reconnect (remounting the editor and losing its scroll) when a child opens over it.
	let latestMetadataChanged = useRef(onMetadataChanged);
	latestMetadataChanged.current = onMetadataChanged;
	let updateMetadata = useCallback((next: WorkspaceMetadata) => {
		let previous = metadataRef.current;
		let metadata = newestDocumentMetadata(previous, next);
		metadataRef.current = metadata;
		// Every save the document makes moves its time, and the server says so (`session:channel`)
		// every few keystrokes. Nothing shows the time: the copies of the metadata (this one, the
		// host's and the sidebar's) only compare it to keep the newest. So a save renders nothing,
		// here or there, but every copy still hears the time, or an older copy read in between could
		// win there later.
		let shown = !onlyTimeChanged(previous, metadata);
		let currentRepository = repositoryRef.current;
		if (shown) {
			setMetadata(metadata);
			if (metadata.slug !== previous.slug) {
				// A new name names the document before the address changes to it: a page left the moment
				// it has would otherwise never record it.
				let named = documentPath(currentRepository.owner, currentRepository.name, metadata.slug);
				cachedAt.current = named;
				cache.at(named);
			}
			rememberChannel(
				userId,
				{ id: room, title: metadata.title, slug: metadata.slug },
				currentRepository,
			);
		}
		onDocumentChanged(room, metadata);
		if (latestMetadataChanged.current) {
			latestMetadataChanged.current(metadata);
			return;
		}
		if (!shown) return;
		let previousPath = documentPath(
			currentRepository.owner,
			currentRepository.name,
			previous.slug,
		);
		let channelPath = `/channels/${encodeURIComponent(room)}`;
		if (location.pathname !== previousPath && location.pathname !== channelPath) return;
		let path = documentPath(currentRepository.owner, currentRepository.name, metadata.slug);
		if (location.pathname !== path) {
			history.replaceState(history.state, "", `${path}${location.search}${location.hash}`);
		}
	}, [cache, onDocumentChanged, room, userId]);

	// Focus alone never routes: only new decisions or new prose re-evaluate the opening.
	useEffect(() => {
		let next = advanceDecisionView(decisionView, hasPlanContent, unanswered, typing);
		if (next === decisionView) return;
		setDecisionView(state => (state === decisionView ? next : state));
		// oxlint-disable-next-line react-hooks/exhaustive-deps -- typing and decisionView are read, not triggers
	}, [hasPlanContent, unanswered]);

	// Announce the route only once it has applied: a tab choice in the same
	// batch makes the routing updater above a no-op.
	let routedPhase = useRef(decisionView.phase);
	useEffect(() => {
		let before = routedPhase.current;
		routedPhase.current = decisionView.phase;
		if (before !== "initial" || decisionView.phase !== "forced") return;
		setAnnouncement(current => ({
			text: `Showing Decisions: ${unanswered} to answer`,
			sequence: current.sequence + 1,
		}));
		// oxlint-disable-next-line react-hooks/exhaustive-deps -- the count is read when routing applies
	}, [decisionView.phase]);

	useEffect(() => {
		if (!taskLink || !hasPlanContent) return;
		setTaskLink(false);
		setShowImplementation(true);
		dispatch({ type: "set-chat", open: false });
	}, [taskLink, hasPlanContent, dispatch]);

	useEffect(() => {
		setChatActivity(current => current.loaded ? { ...current, loaded: false } : current);
	}, [wire]);

	useEffect(() => {
		if (!chatActive) return;
		setChatActivity(current => current.unread === 0 ? current : { ...current, unread: 0 });
	}, [chatActive]);

	useEffect(() => {
		if (planVisible) setDocumentWatch(state => advanceDocumentActivity(state, { type: "seen" }));
	}, [planVisible]);

	useEffect(() => {
		setDocumentWatch(state =>
			advanceDocumentActivity(state, { type: chatActivity.busy ? "started" : "idle" })
		);
	}, [chatActivity.busy]);

	useEffect(() => {
		if (documentWatch.following !== "awaiting") return;
		let timer = window.setTimeout(
			() => setDocumentWatch(state => advanceDocumentActivity(state, { type: "expired" })),
			ANSWER_FOLLOW_MS,
		);
		return () => window.clearTimeout(timer);
	}, [documentWatch.following]);

	useEffect(() => {
		if (!wire) return;
		let offChanges = wire.on<Plan.Changes>("plan:changes", () => {
			if (latestPlanVisible.current) return;
			setDocumentWatch(state =>
				advanceDocumentActivity(state, { type: "changes", busy: latestBusy.current })
			);
		});
		// Only this viewer's own answer resumes a turn worth following; a discard
		// or someone else's answer may start nothing.
		let offResolved = wire.on<Question.Resolved>("question:resolved", event => {
			if (event.status !== "answered" || event.resolver !== handle) return;
			if (latestPlanVisible.current) return;
			setDocumentWatch(state =>
				advanceDocumentActivity(state, { type: "answered", busy: latestBusy.current })
			);
		});
		return () => {
			offChanges();
			offResolved();
		};
	}, [wire, handle]);

	let selectView = (next: DecisionView, revealFirst = true) => {
		setDecisionView(state => selectDecisionView(state, next));
		if (hasPlanContent && profile.persistView) {
			safeLocalStorage.setItem("chopin:view:document", next);
		}
		if (next === "decisions" && revealFirst) {
			let first = firstOpenDecision(entries, cardMetadata);
			setReveal({ widget: first?.id ?? "", token: Date.now(), resume: true });
		}
	};

	let selectDestination = (destination: WorkspaceDocumentView) => {
		setShowImplementation(destination === "build");
		if (destination !== "build") selectView(destination, mode === "split");
		dispatch({ type: "set-chat", open: false });
	};
	let latestSelectDestination = useRef(selectDestination);
	latestSelectDestination.current = selectDestination;
	// Stable, because the editor rebuilds its plugins when a callback changes.
	let showDecision = useCallback((questionnaireId: string) => {
		latestSelectDestination.current("decisions");
		setReveal({ widget: questionnaireId, token: Date.now() });
	}, []);
	// A link to a section brings the document forward from Decisions, Build or a phone's Chat.
	let showDocument = useCallback(() => {
		if (latestPlanVisible.current) return false;
		latestSelectDestination.current("plan");
		return true;
	}, []);
	useSectionLinks({ area: documentArea, reveal: showDocument, room, root: contentsRoot });

	// Opened from the Decisions inbox at one card (`?decision=<id>`): the Decisions view, at that
	// card, once the document's decisions are read. A child has no Decisions view; its card is in
	// its prose. The address is put back without the card, so a reload opens the document plainly.
	// The link is read on each navigation while the route's document is this one, matched by its
	// identity rather than its address, which canonicalizing, a rename or closing a child rewrite in
	// place: so a link to a card of the document already open opens it too, and one to another
	// document, which this one may still be drawn under while that one loads, is left to it.
	let decisionLink = routeDocument?.id === room
		? new URLSearchParams(location.search).get("decision") ?? undefined
		: undefined;
	let decisionsRead = useSyncExternalStore(
		questions.subscribe,
		questions.readinessSnapshot,
		questions.readinessSnapshot,
	) === "ready";
	let decisionLinkShown = useRef<number | undefined>(undefined);
	useEffect(() => {
		if (!decisionLink || decisionLinkShown.current === navigationRevision || !decisionsRead) {
			return;
		}
		// A root under an open child leaves the child's address to the child.
		if (presentation.type === "parent-with-child") return;
		decisionLinkShown.current = navigationRevision;
		let url = new URL(location.href);
		url.searchParams.delete("decision");
		history.replaceState(history.state, "", `${url.pathname}${url.search}${url.hash}`);
		if (presentation.type !== "child") {
			showDecision(decisionLink);
			return;
		}
		requestAnimationFrame(() => {
			let card = documentArea.current?.querySelector<HTMLElement>(
				`[data-plan-sidecar-questionnaire="${CSS.escape(decisionLink)}"]`,
			);
			card?.scrollIntoView({ block: "center" });
		});
	}, [decisionLink, decisionsRead, navigationRevision, presentation.type, showDecision]);

	useEffect(() => {
		setSourceDestination(undefined);
	}, [room]);
	// Marked for a moment once Chat shows the message, however many pages it read to reach it; one it
	// never reaches (taken out) is let go in a while.
	let [sourceShown, setSourceShown] = useState<number>();
	useEffect(() => {
		if (!sourceDestination) return;
		let token = sourceDestination.token;
		let timeout = window.setTimeout(() => {
			setSourceDestination(current => current?.token === token ? undefined : current);
		}, sourceShown === token ? 3_000 : 30_000);
		return () => window.clearTimeout(timeout);
	}, [sourceDestination, sourceShown]);

	useEffect(() => {
		let previous = priorConversation.current;
		let sameScope = previous?.store === conversationStore
			&& previous.generation === conversationGeneration;
		let { summary, message } = advanceConversationAnnouncement(
			sameScope ? previous?.summary : undefined,
			conversation.state,
		);
		priorConversation.current = {
			store: conversationStore,
			generation: conversationGeneration,
			summary,
		};
		if (!sameScope || !conversation.state) {
			setAnnouncement(current => current.text ? { ...current, text: "" } : current);
		}
		if (message) {
			setAnnouncement(current => ({ text: message, sequence: current.sequence + 1 }));
		}
	}, [conversation.state, conversationStore, conversationGeneration]);

	let showDecisionCard = (questionnaireId: string) => {
		let entry = questions.snapshot().find(item => item.id === questionnaireId);
		let question = entry?.value.questions[0]?.id;
		if (entry && question) showPlan(entry.id, question);
	};

	// Stable, so the callbacks built on it, which the document hands its decision cards, stay
	// stable too: one that changed on every render drew every card again whenever the room rendered.
	let setDesktopChatOpen = useCallback((open: boolean) => {
		dispatch({ type: "set-desktop-chat", open });
		if (!open) dispatch({ type: "set-chat", open: false });
	}, [dispatch]);

	let showSource = useCallback((destination: SourceDestination) => {
		setSourceDestination({ ...destination, token: ++sourceToken.current });
		if (mode === "split") setDesktopChatOpen(true);
		else dispatch({ type: "set-chat", open: true });
	}, [dispatch, mode, setDesktopChatOpen]);
	let hasCardSource = useCallback((questionnaireId: string) => {
		let thread = conversation.state && threadForCard(conversation.state, questionnaireId);
		return !!thread?.questionSources[0];
	}, [conversation.state]);
	let showCardSource = useCallback((questionnaireId: string) => {
		let thread = conversation.state && threadForCard(conversation.state, questionnaireId);
		let source = thread?.questionSources[0];
		if (thread && source) showSource({ source, itemId: thread.id });
	}, [conversation.state, showSource]);
	let showEvidence = useCallback((questionnaireId: string) => {
		if (!workspacePresentation.documentVisible || workspacePresentation.documentView !== "plan") {
			return null;
		}
		let state = conversation.enabled ? conversation.state : undefined;
		let thread = state && threadForCard(state, questionnaireId);
		let meta = cardMetadata.get(questionnaireId);
		if (!thread || !meta || (meta.status !== "open" && meta.status !== "reopened")) {
			return null;
		}
		let options = entries.find(entry => entry.id === questionnaireId)
			?.value.questions[0]?.options;
		let rows = evidenceRows(thread, meta, options);
		return hasEvidence(rows) ? <EvidencePopover onSource={showSource} rows={rows} /> : null;
	}, [
		cardMetadata,
		conversation.enabled,
		conversation.state,
		entries,
		showSource,
		workspacePresentation.documentView,
		workspacePresentation.documentVisible,
	]);

	let retryAnalysis = async (
		messageId: string,
		actionId: string,
		lane?: "decision" | "research",
	) => {
		if (!wire || !workspaceCanEdit) throw new Error("This document is read-only.");
		try {
			await wire.ask("conversation-plan:retry", { messageId, actionId, ...(lane ? { lane } : {}) });
		} catch {
			throw new Error("The message could not be retried. Try again when connected.");
		}
	};
	let addExcerpt = async (action: ExcerptCorrectionAction) => {
		if (!wire || !workspaceCanEdit || status !== "connected") {
			throw new Error("This document is read-only or disconnected.");
		}
		try {
			await wire.ask<ConversationPlan.Corrected>("conversation-plan:correct", {
				actionId: action.actionId,
				threadId: action.threadId,
				expectedVersion: action.expectedVersion,
				change: action.change,
			});
		} catch {
			throw new Error("The excerpt could not be added. Check that the card is still open.");
		}
	};
	let retryJob = async (jobId: string) => {
		if (!wire || !workspaceCanEdit) throw new Error("This document is read-only.");
		try {
			let result = await wire.ask<ConversationPlan.RetriedJob>(
				"conversation-plan:retry-job",
				{ jobId },
			);
			if (!result.queued) throw new Error("job is no longer retryable");
		} catch {
			throw new Error(JOB_RETRY_FAILED);
		}
	};
	/**
	 * Set the document's OS, as the composer's OS chip asks: the room hears it back, so the chip shows
	 * what the server holds, and a refusal leaves it as it was.
	 */
	let chooseOs = (os: RunnerOs) => {
		void fetch(`/api/documents/${encodeURIComponent(room)}/needs`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ os }),
		}).catch(() => {});
	};
	let showCard = (link: CardLink) => {
		let thread = conversation.state?.threads.find(item => item.id === link.threadId);
		let entry = thread?.questionnaireId
			? questions.snapshot().find(item => item.id === thread.questionnaireId)
			: undefined;
		let question = entry?.value.questions[0]?.id;
		if (entry && question) showPlan(entry.id, question);
	};

	let showPlan = (widget: string, question: string) => {
		selectDestination("plan");
		requestAnimationFrame(() => {
			questions.reveal(widget, question);
			let card = document.querySelector<HTMLElement>(
				`[data-workspace-room="${
					CSS.escape(room)
				}"] [data-document-view="plan"] article[data-plan-sidecar-questionnaire="${
					CSS.escape(widget)
				}"]`,
			);
			if (!card) return;
			// A card behind the top of a deck is inert and cannot take focus.
			revealDeckItem(card);
			card.tabIndex = -1;
			card.focus();
		});
	};

	let showInvestigation = (id: string) => {
		let decision = [...cardMetadata].find(([, meta]) =>
			meta.status !== "discarded"
			&& meta.findings?.some(finding => finding.kind === "spike" && finding.ref === id)
		);
		if (decision && explore?.openPage) {
			void explore.openPage(decision[0]).catch(() => selectDestination("decisions"));
			return;
		}
		selectDestination("plan");
		requestAnimationFrame(() => {
			let card = document.querySelector<HTMLElement>(
				`[data-workspace-room="${CSS.escape(room)}"] [data-investigation="${CSS.escape(id)}"]`,
			);
			if (!card) return;
			card.scrollIntoView({ block: "center" });
			card.focus({ preventScroll: true });
		});
	};
	let showNamedBuildBlocker = (item: BuildBlocker) => showInvestigation(item.id);
	let showBuildBlocker = (reason: string) => {
		let investigation = build.snapshot?.buildInvestigations?.[0];
		if (investigation) {
			showInvestigation(investigation.id);
			return;
		}
		if (phone) explainBuild(reason);
	};

	let startResearch = async (brief: string): Promise<ResearchLaunchResult> => {
		let checked = researchLauncher.check(brief);
		if (!checked.ok) return checked;
		selectDestination("plan");
		// The document may have been hidden; open once it has laid out.
		await new Promise(resolve => requestAnimationFrame(resolve));
		return researchLauncher.open(brief);
	};
	let showResearchDraft = () => {
		selectDestination("plan");
		requestAnimationFrame(() => researchLauncher.reveal());
	};

	// The host's copy of the metadata can be older than the room's own, which the socket keeps: the
	// newer one is shown, and says whether the document is archived. A save moves only the time.
	useEffect(() => {
		let next: WorkspaceMetadata = {
			archivedAt,
			description,
			descriptionRevision,
			...(fullWidth ? { fullWidth } : {}),
			title: label,
			slug,
			updatedAt,
		};
		let previous = metadataRef.current;
		next = newestDocumentMetadata(previous, next);
		metadataRef.current = next;
		if (!onlyTimeChanged(previous, next)) setMetadata(next);
	}, [archivedAt, description, descriptionRevision, fullWidth, label, room, slug, updatedAt]);

	useEffect(() => {
		let editable = canEdit && !metadataRef.current.archivedAt;
		latestCanEdit.current = editable;
		latestCanManage.current = canManage;
		setEffectiveCanEdit(editable);
		setEffectiveCanManage(canManage);
	}, [archivedAt, canEdit, canManage, room]);
	// The switch moves when pressed; the server's answer, and every reader's, follow its broadcast.
	let [widthChoice, setWidthChoice] = useState<{ room: string; full: boolean; request: number }>();
	let widthRequests = useRef(0);
	let chooseWidth = useCallback((full: boolean) => {
		let request = ++widthRequests.current;
		setWidthChoice({ room, full, request });
		// A refusal puts the switch back: the document keeps the width the server holds.
		void setDocumentFullWidth(room, full).then(detail => updateMetadata(detail.channel), () => {})
			.finally(() => {
				setWidthChoice(current => current?.request === request ? undefined : current);
			});
	}, [room, updateMetadata]);
	let documentFull = widthChoice?.room === room ? widthChoice.full : !!metadata.fullWidth;
	// A phone's column is already the screen's.
	let shownFull = useDocumentWidth(documentArea, documentFull && !phone);

	useEffect(() => () => research.reset(), [research]);
	useEffect(() => {
		pendingResearchActions.current.clear();
		setResearchBusy(new Set());
		setResearchErrors({});
	}, [room, wire, status === "connected"]);
	useEffect(() => setResearchErrors({}), [conversation.state?.revision]);
	useEffect(() => {
		setResearchErrors(current => {
			let next = Object.fromEntries(
				Object.entries(current)
					.filter(([id]) => researchLinks.links[id]?.status !== "linked"),
			);
			return Object.keys(next).length === Object.keys(current).length ? current : next;
		});
	}, [researchLinks.links]);

	useEffect(() => {
		cardMeta.listen(undefined);
		setOutage(undefined);
		let plannerView: PlannerView = "unknown";
		let callbacks: WireCallbacks = {
			onAuthenticationRequired: () => location.reload(),
			onOutage: setOutage,
			onDeleted: by => {
				cache.refuse();
				setDeleted(true);
				onDocumentDeleted(room, by);
			},
			onStatus: next => {
				if (next === "connected") {
					conversationStore.reset();
					cardMeta.listen(undefined);
					setConnectionGeneration(generation => generation + 1);
				}
				if (next === "reconnecting") plannerView = plannerConnectionLost(plannerView);
				// Refused: this reader may no longer read the document, so its copy goes.
				if (next === "denied") {
					cache.refuse();
					setRefusedRoom(room);
				}
				setStatus(next);
			},
		};
		// The page may have opened this document's connection as it started; what arrived on it waits
		// for the effect below.
		let socket = adoptEarlyRoom(room, callbacks) ?? new Wire({ channelId: room, ...callbacks });
		setWire(socket);

		let off = [
			...(profile.chat ? [conversationStore.listen(socket)] : []),
			socket.on<ManagedHello>("session:hello", frame => {
				let editable = frame.canEdit && !frame.archivedAt;
				let accessChanged = latestCanEdit.current !== editable
					|| latestCanManage.current !== frame.canManage;
				latestCanEdit.current = editable;
				latestCanManage.current = frame.canManage;
				rememberMembers([frame.you, ...frame.members]);
				setMembers(frame.members);
				setEffectiveCanEdit(editable);
				setEffectiveCanManage(frame.canManage);
				setChatReferences({ wire: socket, enabled: frame.chatReferences === true });
				setChatSendAcks({ wire: socket, enabled: frame.chatSendAcks === true });
				setChatAttachments({
					wire: socket,
					settings: frame.attachments,
					transcription: frame.transcription,
				});
				setResearchExecution(frame.webResearch === true);
				setRunner(state => state.wire === socket ? { ...state, current: false } : state);
				updateMetadata(frame);
				if (accessChanged) onRepositoryAccessChanged();
			}),
			socket.on<ManagedChannel>("session:channel", frame => {
				if (frame.channelId !== room) return;
				let editable = !frame.archivedAt && frame.canManage;
				let accessChanged = latestCanEdit.current !== editable
					|| latestCanManage.current !== frame.canManage;
				latestCanEdit.current = editable;
				latestCanManage.current = frame.canManage;
				setEffectiveCanEdit(editable);
				setEffectiveCanManage(frame.canManage);
				updateMetadata(frame);
				if (accessChanged) onRepositoryAccessChanged();
			}),
			socket.on<Session.Presence>("session:presence", frame => {
				rememberMembers(frame.members);
				setMembers(frame.members);
			}),
			socket.on<Session.People>("session:people", frame => rememberAvatars(frame.people)),
			socket.on<Session.Planner>("session:planner", frame => {
				plannerView = plannerWordHeard(plannerView, frame.planner);
				setPlannerAttachment({
					wire: socket,
					planner: frame.planner,
					placeholder: plannerView === "returning",
					heard: nextReading(),
				});
			}),
			socket.on<Session.Runner>(
				"session:runner",
				frame => setRunner({ wire: socket, runner: frame, current: true }),
			),
			socket.on<ManagedAccess>("session:access", frame => {
				latestCanEdit.current = frame.canEdit;
				latestCanManage.current = frame.canManage;
				setEffectiveCanEdit(frame.canEdit);
				setEffectiveCanManage(frame.canManage);
				onRepositoryAccessChanged();
			}),
			socket.on<Research.Changed>("research:changed", frame => {
				if (researchEnabled) research.invalidate(frame.workspaceId);
			}),
			threads.listen(socket),
			cardMeta.listen(socket),
		];

		return () => {
			for (let unsubscribe of off) unsubscribe();
			cardMeta.listen(undefined);
			socket.dispose();
			setWire(undefined);
		};
	}, [
		cache,
		handle,
		onDocumentDeleted,
		onRepositoryAccessChanged,
		research,
		researchEnabled,
		room,
		profile.chat,
		profile.surface,
		threads,
		cardMeta,
		conversationStore,
		updateMetadata,
	]);

	let workspaceArchivedAt = metadata.archivedAt;
	let workspaceCanEdit = effectiveCanEdit && !workspaceArchivedAt;
	let titleBuildShown = profile.implementation
		&& (presentation.type !== "parent-with-child" || phone);
	let chatShowsBanner = profile.chat && workspacePresentation.chatVisible;
	// A lost connection is drawn once, by the offline bar: over Chat's transcript while Chat is on
	// screen, else at the top of the document; the Planner's state is spoken from the same place and
	// never drawn there. Decided here, above both, so a person switching between them neither waits
	// out the grace period again nor hears of it twice.
	let banner = useConnectionBanner({
		lost: isOffline(status, !!outage),
		failures: outage?.failures ?? 0,
		synced: planState.synced,
		unsaved: planState.unsaved ?? false,
		transcript: profile.chat ? transcriptFacts : NO_TRANSCRIPT,
		// With a pool, a Planner that runs nowhere is one whose runner was released, idle: its next turn
		// takes another, so there is nothing to tell.
		planner: profile.chat
			? plannerForBanner(
				spokenPlanner(plannerNote, session.status),
				runner.wire === wire && !!runner.runner,
			)
			: undefined,
		// Only the machine's own word on this socket is a return; a status that is withheld or from
		// another socket is not.
		plannerAttached: profile.chat && attachment?.state === "attached",
		lostEdits: planState.lost ?? 0,
		plannerHeld: plannerWithheldNow,
		reconnect: () => wire?.reconnect(),
	});
	let noteFix = machineFix(plannerNote);
	// Where the Planner is, for the composer's model pill to wait for its models or say why it can't:
	// read from the room's word alone, so it holds before the machine is named, and says nothing
	// before the room's first word.
	let plannerPlace: PlannerPlace | undefined = !agent
		? undefined
		: !attachment
		? undefined
		: attachment.state === "attached"
		? "attached"
		: attachment.state === "starting"
		? attachment.failure ? "failed" : "starting"
		: attachment.state === "held"
		? "held"
		: attachment.state === "disconnected"
		? "away"
		: "none";
	let presence = agent ? plannerPresence(attachment, plannerNote) : undefined;
	useTitlingReport({
		wire: workspaceCanEdit ? wire : undefined,
		room,
		open: !!titleEdit && effectiveCanManage && !workspaceArchivedAt,
		area: documentArea,
	});
	let editMode = documentEditMode({
		canEdit: !!workspaceCanEdit && !implementation.locked,
		editing,
		phone,
	});
	// An empty document has nothing to read, so it opens ready to write. Decided once, on arrival.
	let [arrived, setArrived] = useState(false);
	useEffect(() => {
		if (!planState.synced || arrived) return;
		setArrived(true);
		if (opensEditing({ empty: planState.empty })) setEditing(true);
	}, [arrived, planState.synced, planState.empty]);
	// A failed open says so instead; the lines would otherwise pulse beside it indefinitely.
	// A copy kept from an earlier visit is the document, readable, while the server is asked.
	let loading = !arrived && !planState.failed && !planState.restored;
	// The first screen drawn from that copy stands in until the editor shows it, in the same frame.
	useLayoutEffect(() => {
		if (!loading) hideFirstScreen(room);
	}, [loading, room]);
	useEffect(() => () => hideFirstScreen(room), [room]);
	// A child on a phone borrows its parent's tab bar (see child-phone-chrome.ts).
	let childChrome = useContext(ChildPhoneChromeContext);
	// Where this room's title goes when it is an open child, and where its own child's goes.
	let childTitle = useContext(ChildTitleContext);
	let [childTitleSlot, setChildTitleSlot] = useState<HTMLElement | null>(null);
	// Where an open question page's actions go in its parent's title bar.
	let [childActionsSlot, setChildActionsSlot] = useState<HTMLElement | null>(null);
	let [discarding, setDiscarding] = useState(false);
	let childRoom = presentation.type === "child";
	let childOpen = presentation.type === "parent-with-child";
	// A child opening over this document takes the pencil, so this one goes back to reading.
	useEffect(() => {
		if (childOpen) setEditing(false);
	}, [childOpen]);
	// Compact Chat covers the document; split views keep the reader's chosen destination.
	let requestedChild =
		presentation.type === "parent-with-child" && presentation.childState === "open"
			? presentation.childRequestKey
			: undefined;
	let previousChild = useRef<string | undefined>(undefined);
	useEffect(() => {
		let previous = previousChild.current;
		previousChild.current = requestedChild;
		if (mode !== "compact" || requestedChild === undefined) return;
		if (previous !== requestedChild) {
			latestSelectDestination.current("plan");
		}
	}, [mode, requestedChild]);
	let [childEdit, setChildEdit] = useState<{ docked: boolean; editing: boolean }>();
	let childToggle = useRef<() => void>(undefined);
	let reportChildEdit = useCallback(
		(state?: { docked: boolean; editing: boolean }, toggle?: () => void) => {
			childToggle.current = toggle;
			setChildEdit(current => sameEditState(current, state) ? current : state);
		},
		[],
	);
	// What this room's own editor shows: a child is on screen only while its parent's Document is.
	let shown = childRoom ? !!childChrome?.visible : planVisible && !childOpen;
	// Only the document's own keyboard gets formatting: never Chat, a comment reply, or the title.
	// A panel lets the keyboard go on purpose, so it keeps the dock up in the keyboard's place.
	let docked = editMode === "editing" && shown
		&& (formatPanel || (keyboardOpen && editorFocused));
	let toggleEditing = () => {
		// Synchronous, so the editor takes focus inside the tap and iOS raises the keyboard.
		flushSync(() => {
			setEditing(!editing);
			// Chat opens over the document without changing `view`, so ask what is on screen.
			if (editing || shown) return;
			if (childRoom) childChrome?.showDocument();
			else selectDestination("plan");
		});
	};
	let latestToggle = useRef(toggleEditing);
	latestToggle.current = toggleEditing;
	let reportEdit = childChrome?.report;
	useLayoutEffect(() => {
		reportEdit?.(
			editMode ? { docked, editing: editMode === "editing" } : undefined,
			() => latestToggle.current(),
		);
	}, [docked, editMode, reportEdit]);
	useEffect(() => () => reportEdit?.(undefined), [reportEdit]);
	let childChromeValue = useMemo(
		() => ({
			formatDock,
			report: reportChildEdit,
			showDocument: () => latestSelectDestination.current("plan"),
			visible: planVisible,
		}),
		[formatDock, planVisible, reportChildEdit],
	);
	// Last of this room's effects, and after its children's, so a connection opened as the page
	// started hands what arrived on it to every listener it has by then, in order.
	useEffect(() => wire?.release(), [wire]);
	let investigationsEditable = !!workspaceCanEdit && shownConnected;
	// Read through a ref so the editor keeps one stable set of resources while people come and go.
	let pageRequest = useRef(0);
	let exploreState = useRef({ cardMetadata, handle, members, presentation, wire });
	exploreState.current = { cardMetadata, handle, members, presentation, wire };
	let explore = useMemo<ExploreResources | undefined>(() => {
		if (!profile.research || !workspaceCanEdit) return undefined;
		let people = () => {
			let { cardMetadata, handle, members } = exploreState.current;
			let seen = new Set<string>(handle ? [handle.toLowerCase()] : []);
			let found: string[] = [];
			let add = (login: string) => {
				if (
					seen.has(login.toLowerCase())
					|| !/^(?:[A-Za-z0-9-]{1,39}|demo:[a-z0-9-]{1,32})$/.test(login)
				) return;
				seen.add(login.toLowerCase());
				found.push(login);
			};
			// A demo persona's handle is its roster id; the server checks it against the roster.
			for (let member of members) {
				if (!member.actor || member.handle.startsWith("demo:")) add(member.handle);
			}
			for (let card of cardMetadata.values()) card.involved.forEach(add);
			return found;
		};
		return {
			research: async (brief, requestId) => (await research.create(brief, requestId)).id,
			spike: async (brief, id) => {
				await experiments.action("", "", { id, brief });
				await experiments.action(id, "run", {});
			},
			spikeUnavailable: () => {
				let live = livePool.snapshot();
				return live.loaded && !live.pool ? "This Chopin server has no pool" : undefined;
			},
			people,
			openPage: async questionnaireId => {
				let { presentation, wire } = exploreState.current;
				if (!wire || presentation.type === "child") return;
				// Only the latest click may navigate; an older reply is dropped.
				let request = ++pageRequest.current;
				let reply = await wire.ask<Question.Explore.Paged>("question:page", { id: questionnaireId })
					.catch(() => undefined);
				if (request !== pageRequest.current) return;
				if (!reply?.ok) {
					throw new Error(reply?.message ?? "Couldn’t open this decision. Try again.");
				}
				// A page opens over the document, so leave Decisions for it.
				latestSelectDestination.current("plan");
				presentation.onChildOpen?.(reply.childId);
			},
			subscribe: listener => livePool.watch(listener),
		};
	}, [experiments, profile.research, research, workspaceCanEdit]);
	let investigations = useMemo<InvestigationResources>(() => ({
		create: (brief, requestId) => experiments.action("", "", { id: requestId, brief }),
		cancel: id => experiments.action(id, "cancel", {}),
		removable: id => removableInvestigation(experiments, id),
		render: (id, remove) => (
			<InvestigationReference
				store={experiments}
				id={id}
				placement={placement}
				userId={userId}
				canEdit={investigationsEditable}
				locked={implementation.locked}
				onRemove={remove}
				onApply={async () => {
					if (!wire?.connected) throw new Error("Chopin isn’t connected. Reconnect, then retry.");
					await wire.ask("chat:send", {
						requestId: crypto.randomUUID(),
						to: "planner",
						text:
							`Apply the completed findings from investigation ${id} to this document. Surface any necessary human decisions, then clear its Build requirement once the findings are handled.`,
					});
				}}
				onOpen={(child, opener) => onResearchChildOpen(room, child, { current: opener })}
			/>
		),
	}), [
		experiments,
		wire,
		userId,
		investigationsEditable,
		implementation.locked,
		onResearchChildOpen,
		room,
		placement,
	]);
	let experimentResources = useMemo<ExperimentResources>(() => ({
		subscribe: experiments.subscribe,
		snapshot: experiments.snapshot,
		get: id => experiments.get(id),
		load: id => experiments.load(id),
		change: (id, view, patch) => experiments.change(id, view, patch),
		place: (id, view, decision, remove) => experiments.place(id, view, decision, remove),
		actions: (id, view) => (
			<ViewDecision
				store={experiments}
				id={id}
				view={view}
				disabled={!investigationsEditable || implementation.locked}
			/>
		),
	}), [experiments, investigationsEditable, implementation.locked]);
	let actOnResearchOffer = (
		offerId: string,
		choice: "research" | "dismiss" | "resume",
	) => {
		if (!researchEnabled || !wire?.connected || status !== "connected" || !workspaceCanEdit) return;
		let offer = conversationStore.get().state?.researchOffers?.find(item => item.id === offerId);
		if (
			!offer || (choice === "resume" ? offer.status !== "accepted" : offer.status !== "offered")
		) {
			return;
		}
		if (
			choice === "resume"
			&& latestResearchLinks.current[offerId]?.status !== "pending"
			&& latestResearchLinks.current[offerId]?.status !== "unlinked"
		) return;
		if (pendingResearchActions.current.has(offerId)) return;
		pendingResearchActions.current.add(offerId);
		setResearchBusy(new Set(pendingResearchActions.current));
		setResearchErrors(current => {
			let next = { ...current };
			delete next[offerId];
			return next;
		});
		let payload = choice === "resume"
			? { offerId, choice }
			: { offerId, choice, actionId: crypto.randomUUID() };
		let generation = researchActionScope.current.generation;
		let currentScope = () => researchActionScope.current.generation === generation;
		void wire.ask<ConversationPlan.ResearchConsentResult>(
			"conversation-plan:research",
			payload,
		).then(result => {
			if (!currentScope()) return;
			if (result.offerId !== offerId) throw new Error("research action did not match the offer");
			if (result.status === "accepted") researchLinks.refresh(offerId, true);
		}).catch(() => {
			if (!currentScope()) return;
			let currentOffer = conversationStore.get().state?.researchOffers
				?.find(item => item.id === offerId);
			if (
				!shouldShowResearchActionError(
					choice,
					currentOffer?.status,
					latestResearchLinks.current[offerId]?.status,
				)
			) return;
			setResearchErrors(current => ({
				...current,
				[offerId]: "Research status could not be confirmed. Try again when connected.",
			}));
		}).finally(() => {
			if (!currentScope()) return;
			pendingResearchActions.current.delete(offerId);
			setResearchBusy(new Set(pendingResearchActions.current));
		});
	};
	// Hooks stay above every early return: a live delete must render the same hooks.
	let questionPageRoot = useMemo(
		() => ({
			entries,
			metadata: cardMetadata,
			wire,
			explore,
			investigations,
			self: handle,
			canEdit: !!workspaceCanEdit,
			connected: status === "connected",
		}),
		[cardMetadata, entries, explore, handle, investigations, status, wire, workspaceCanEdit],
	);
	if (deleted) {
		return (
			<div className="flex h-full items-center justify-center bg-ground p-4 text-sm text-text-secondary">
				<p role="status">This document was deleted.</p>
			</div>
		);
	}
	let acceptedComments =
		threadState.threads.filter(item => item.thread.status === "accepted" && !item.applied).length;
	// The threads a phone's list of comments can show: open, with a passage left to stand on.
	let openComments =
		threadState.threads.filter(item => item.thread.status === "open" && !item.drifted).length;

	// A connection that outlasts a blip is said once, at the top of the document's content, where
	// Chat is not on screen to say it at its composer.
	let documentBanner = chatShowsBanner
		? null
		: <DocumentBanner onRetry={banner.onRetry} view={banner.view} />;
	let statusNotices = (
		<>
			{!!planState.lost && planState.lost !== lostSeen && (
				<LostEditsNotice onDismiss={() => setLostSeen(planState.lost ?? 0)} />
			)}
			{planState.paused && <SavingPausedNotice />}
			{/* Apart from PlanStatus, which would announce its end as "Reconnected". */}
			{planState.refused && <UndoRefusedNotice reason={planState.refused.reason} />}
			{planState.tooLarge && <PasteTooLargeNotice />}
			<span aria-atomic="true" aria-live="polite" className="sr-only" role="status">
				{planState.refused && `Can't undo. ${UNDO_REFUSALS[planState.refused.reason]}`}
				{planState.tooLarge && `Can't paste. ${PASTE_TOO_LARGE}`}
			</span>
			<PlanStatus
				connection={status === "deleted" ? "closed" : treatAsConnected ? undefined : status}
				failed={planState.failed}
				synced={planState.synced}
			/>
		</>
	);
	let plan = (
		<GitHubReferencesProvider value={githubReferences}>
			<PlanEditor
				cache={cache}
				experiments={experimentResources}
				investigations={profile.research ? investigations : undefined}
				cardMeta={cardMeta}
				evidence={showEvidence}
				onCardSource={showCardSource}
				hasCardSource={hasCardSource}
				// A child has no Decisions pane to open, so its decisions stay inline.
				onShowDecision={presentation.type === "child" ? undefined : showDecision}
				planner={agent}
				commentPlanner={agent && !plannerDetached}
				commentPresentation={mode === "split" ? "popover" : "sheet"}
				connection={status === "deleted" ? "closed" : status}
				connectionGeneration={connectionGeneration}
				// A copy shown before a refusal goes with it: the editor is built again, without it.
				key={`${workspaceArchivedAt ? "archived" : "active"}${
					refusedRoom === room && !arrived ? ":refused" : ""
				}`}
				disclosureMotion={motionContract("collapse")}
				editMode={editMode}
				formatDock={docked ? childRoom ? childChrome?.formatDock : formatDock : undefined}
				onFormatPanel={setFormatPanel}
				motionImmediately={settleMotionImmediately}
				onScrollTop={setPlanScrollTop}
				onState={setPlanState}
				watchUnsaved={banner.view.phase === "resumed" && banner.view.layer !== "planner"}
				// The skeleton's lines continue in the column until the document first arrives; a
				// later reconnection keeps the document it already shows.
				preface={presentation.type === "child" && presentation.parent || loading
					? (
						<>
							{questionPage
								? (
									<QuestionPagePanel
										actions={!childTitle || childTitle.phone
											? (
												<QuestionPageActions
													entry={questionPage.entry}
													meta={questionPage.meta}
													// Only a compact layout has no child context (a phone's top bar carries the menu), so the
													// page's own menu shows there alone.
													onAction={childTitle || !workspaceCanEdit
														? undefined
														: action =>
															action === "discard-decision"
																? setDiscarding(true)
																: onDocumentAction(room, action)}
													root={questionPage.root}
												/>
											)
											: undefined}
										entry={questionPage.entry}
										meta={questionPage.meta}
										root={questionPage.root}
									/>
								)
								: presentation.type === "child" && presentation.parent && (
									<ChildProvenance channelId={room} parent={presentation.parent} />
								)}
							{loading && <DocumentSkeleton />}
						</>
					)
					: undefined}
				questionMotion={QUESTION_MOTION}
				questions={questions}
				readOnly={!workspaceCanEdit || implementation.locked}
				research={profile.research ? research : undefined}
				researchLauncher={researchLauncher}
				explore={explore}
				scrollTop={planScrollTop}
				threads={threads}
				user={user}
				wire={wire}
			/>
		</GitHubReferencesProvider>
	);
	let planArea = (
		<div className="history-layout">
			<div
				className="history-layout-main"
				data-document-width={shownFull ? "full" : undefined}
				ref={documentArea}
			>
				<div className="h-full" data-live-document hidden={!!viewedVersion}>{plan}</div>
				{viewedVersion && (
					<DocumentVersionView
						channelId={room}
						key={`${room}:${viewedVersion.id}`}
						version={viewedVersion}
					/>
				)}
				{!activityOpen && <DocumentContents area={documentArea} root={contentsRoot} />}
			</div>
			{activityOpen && (
				<DocumentHistoryPanel
					channelId={room}
					closing={activityClosing}
					id={activityId}
					key={room}
					onClose={closeActivity}
					onClosed={() => {
						setActivityOpen(false);
						setActivityClosing(false);
					}}
					onSelect={setViewedVersion}
					reload={historyReload}
					self={handle}
					{...(viewedVersion ? { selected: viewedVersion.id } : {})}
				/>
			)}
		</div>
	);
	// Who may delete it for good: its creator while they can write, or a repository admin. A child
	// goes with its parent and has no Delete of its own.
	let canDelete = effectiveCanManage && !!createdBy
		&& mayDeleteDocument({ createdBy, parentChannelId }, repository.permissions, userId);
	let titleProps: TitleProps = {
		archivedAt: workspaceArchivedAt,
		canDelete,
		canManage: effectiveCanManage,
		editing: titleEdit,
		label: metadata.title,
		onAction: action => onDocumentAction(room, action),
		onEditingChange: setTitleEdit,
		onRenamed: updateMetadata,
		project: { id: repository.id, name: repository.name },
		room,
		...(phone ? {} : { width: { full: documentFull, onChange: chooseWidth } }),
	};

	if (presentation.type === "child") {
		let childTitleControl = (
			<DocumentTitle
				{...titleProps}
				decision={!!questionPage && !!workspaceCanEdit}
				onAction={action =>
					action === "discard-decision" ? setDiscarding(true) : onDocumentAction(room, action)}
				project={undefined}
			/>
		);
		let pageActions = questionPage && (
			<QuestionPageActions
				entry={questionPage.entry}
				meta={questionPage.meta}
				root={questionPage.root}
			/>
		);
		// Beside its parent the bar holds them; a lifted sheet has its own bar; a phone has neither.
		let barActions = childTitle?.motion === "lift"
			? "own"
			: childTitle?.actions && !childTitle.phone
			? "parent"
			: undefined;
		return linked(
			<div
				className="child-document flex h-full min-h-0 flex-col bg-page"
				data-workspace-room={room}
				data-workspace-surface="child"
				ref={childSurface}
			>
				<p aria-live="polite" className="sr-only" role="status">
					<span key={announcement.sequence}>{announcement.text}</span>
				</p>
				<ConnectionAnnouncement spoken={banner.spoken} />
				{childTitle?.slot && (childTitle.phone
					? createPortal(
						<PhoneHeaderContent
							archivedAt={workspaceArchivedAt}
							canManage={questionPage ? !!workspaceCanEdit : effectiveCanManage}
							comments={openComments}
							decision={!!questionPage}
							editing={titleEdit}
							editingDocument={editMode === "editing"}
							label={metadata.title}
							members={members}
							onAction={action =>
								action === "discard-decision"
									? setDiscarding(true)
									: onDocumentAction(room, action)}
							onComments={() => {
								childChrome?.showDocument();
								openCommentList(room);
							}}
							onEditingChange={setTitleEdit}
							onRenamed={updateMetadata}
							lead={`in ${presentation.parent?.label ?? childTitle.parent}`}
							room={room}
						/>,
						childTitle.slot,
					)
					: createPortal(childTitleControl, childTitle.slot))}
				{questionPage && barActions === "parent" && childTitle?.actions
					&& createPortal(pageActions, childTitle.actions)}
				{questionPage && (
					<DiscardDecisionDialog
						onConfirm={async () => {
							await discardDecision(questionPage.root, questionPage.entry.id);
							setDiscarding(false);
							presentation.onClose?.();
						}}
						onDismiss={() => setDiscarding(false)}
						open={discarding}
					/>
				)}
				{childTitle?.motion === "lift" && (
					<div
						className="document-title-bar panel-header flex shrink-0 items-center px-(--panel-toolbar-padding-inline) hairline-b"
						data-child-title-bar
					>
						<span className="child-title-icon">
							<MagnifierIcon aria-hidden="true" size={16} />
						</span>
						<div className="document-title-slot">{childTitleControl}</div>
						{barActions === "own" && pageActions}
						<button
							aria-label={`Back to ${presentation.parent?.label ?? "parent document"}`}
							className="btn btn-icon btn-ghost shrink-0"
							data-tooltip={`Back to ${presentation.parent?.label ?? "parent document"}`}
							onClick={presentation.onClose}
							type="button"
						>
							<CloseIcon aria-hidden="true" size={16} />
						</button>
					</div>
				)}
				<div className="child-document-status">{statusNotices}</div>
				{documentBanner}
				<section
					aria-label="Document"
					className="child-document-scroll min-h-0 flex-1"
					data-document-view="plan"
				>
					{/* With no Decisions pane, a phone saves the child's cards from a bar of its own. */}
					<DecisionSaveHost phone={phone}>{plan}</DecisionSaveHost>
				</section>
			</div>,
		);
	}

	// Only the split workspace has title bars; compact and phones keep the stack bar.
	let zoomChild: TitlePath | undefined =
		presentation.type === "parent-with-child" && presentation.motion === "zoom" && mode === "split"
			? {
				child: presentation.path.at(-1)!.label,
				onReturn: presentation.onChildClose,
				// Off Document the child is out of sight, so its crumb leads back to it rather than
				// offering a rename that would act on a document the pane isn't showing.
				onShowChild: view === "plan" ? undefined : () => {
					selectDestination("plan");
					requestAnimationFrame(() => {
						document.querySelector<HTMLElement>(
							`[data-workspace-room="${room}"] .anchored-child-card:last-of-type`,
						)?.focus({ preventScroll: true });
					});
				},
				slot: setChildTitleSlot,
			}
			: undefined;
	// A phone's top bar takes the child's title, controls and people in place of this room's.
	let childTitleValue = presentation.type === "parent-with-child" && phone
		? { motion: "zoom" as const, parent: metadata.title, phone: true, slot: childTitleSlot }
		: presentation.type === "parent-with-child" && mode === "split"
		? {
			actions: zoomChild ? childActionsSlot : null,
			motion: presentation.motion,
			slot: zoomChild ? childTitleSlot : null,
		}
		: undefined;
	// Build plan or the build capsule sits beside the people here; a child open beside its parent
	// has no build of its own. A phone shows this room's bar only off Document, so it keeps it.
	let buildSlot = titleBuildShown
		&& (
			<BuildPlanButton
				blockers={namedBuildBlockers}
				onBlockerSelect={showNamedBuildBlocker}
				build={build}
				canEdit={!!workspaceCanEdit && shownConnected}
				compact={mode !== "split"}
				hot={buildHover === "tab"}
				onExplain={showBuildBlocker}
				phone={phone}
				onHover={on => setBuildHover(on ? "capsule" : undefined)}
				onOpen={() => selectDestination("build")}
				tabReady={build.tabReady}
			/>
		);
	// A draft plan says so beside Build plan, with a member's Mark ready; a ready one only while
	// nothing is built yet. A phone reads it in Build.
	let planMark = build.snapshot?.planState;
	let planLook = planMark && build.snapshot && !phone
		? planStateLook(
			planMark,
			build.snapshot.planRevision,
			Date.now(),
			!!workspaceCanEdit && shownConnected,
		)
		: undefined;
	let planHeader = planLook && (planLook.state === "draft" || build.look.kind === "plan")
		&& <PlanStateHeader look={planLook} onAction={planChange.request} />;
	let titleBuild = buildSlot && (
		<>
			{planHeader}
			{buildSlot}
		</>
	);

	// The tab bar's pencil edits the document on screen: an open child, or else this one.
	let barEdit = childOpen
		? childEdit && { ...childEdit, toggle: () => childToggle.current?.() }
		: editMode && { docked, editing: editMode === "editing", toggle: toggleEditing };

	return linked(
		<DecisionContexts document={room} page={questionPageRoot} title={metadata.title}>
			<ChildPhoneChromeContext.Provider value={childChromeValue}>
				<ChildTitleContext.Provider value={childTitleValue}>
					<p aria-live="polite" className="sr-only" role="status">
						<span key={announcement.sequence}>{announcement.text}</span>
					</p>
					<ConnectionAnnouncement spoken={banner.spoken} />
					<Workspace
						space={space}
						buildEnabled={build.tabReady}
						buildGlyph={<BuildGlyph blockers={namedBuildBlockers} look={build.look} />}
						buildHot={buildHover === "capsule"}
						buildUnavailable={buildUnavailable}
						onBuildHover={on => setBuildHover(on ? "tab" : undefined)}
						onBuildUnavailable={() => explainBuild()}
						phoneHint={buildHint?.text}
						frame={frame}
						chat={
							<Chat
								active={chatActive}
								agent={agent}
								offline={banner.offline}
								// Only while Chat is on screen: off screen it is still mounted, and the document draws
								// the offline bar at its top, so a second one in hidden Chat would be a second bar.
								banner={chatShowsBanner ? banner : undefined}
								machine={{ presence, fix: noteFix }}
								session={agent && session.status
									? {
										status: session.status,
										retryDisabled: session.retryDisabled,
										...(session.retry
											? {
												onRetry: () => {
													askMachine("retry");
													session.retry!();
												},
											}
											: {}),
										onRefused: session.refused,
									}
									: agent
									? { onRefused: session.refused }
									: undefined}
								plannerPlace={plannerPlace}
								runner={runner.wire === wire && runner.runner
									? {
										os: runner.runner.os,
										fixed: !!runner.runner.fixed,
										phase: livePhase,
										asked,
										onChooseOs: chooseOs,
										onNewDocument: os => requestNewDocument({ repositoryId: repository.id, os }),
									}
									: undefined}
								onTranscript={setTranscriptFacts}
								onAsk={askChat}
								onAskEnded={endChatAsk}
								focus={presentation.type === "parent-with-child" ? presentation.childId : undefined}
								onOpenChild={presentation.onChildOpen}
								connected={status === "connected"}
								readonly={!workspaceCanEdit}
								archived={!!workspaceArchivedAt}
								handle={handle}
								onActivity={onChatActivity}
								notice={workspaceArchivedAt
									? effectiveCanManage
										? "Archived. Restore it to keep chatting."
										: "This document is archived."
									: !workspaceCanEdit
									? "You have read-only access to this document."
									: undefined}
								build={runningBuild}
								placement={placement}
								onShowBuild={() => selectDestination("build")}
								onResearch={researchEnabled ? startResearch : undefined}
								onShowResearch={showResearchDraft}
								people={peopleHere(members)}
								conversationPlan={conversation.state}
								conversationPlanJobs={conversation.jobs}
								onCardLink={showCard}
								onAddExcerpt={addExcerpt}
								onRetryAnalysis={retryAnalysis}
								onRetryJob={retryJob}
								sourceDestination={sourceDestination}
								onSourceShown={setSourceShown}
								researchOffers={researchEnabled && conversation.enabled
									? {
										links: researchLinks.links,
										busy: researchBusy,
										errors: researchErrors,
										canAct: status === "connected" && !!wire?.connected && !!workspaceCanEdit,
										canCheckLink: status === "connected" && !!wire?.connected,
										canExecute: researchExecution,
										wire,
										controllers: researchDrafts,
										handle,
										onSource: source =>
											showSource({
												source: { ...source, role: "support" },
												itemId: source.messageId,
											}),
										store: research,
										onAction: actOnResearchOffer,
										onRetryLink: offerId => researchLinks.refresh(offerId, true),
									}
									: undefined}
								decisions={{
									questions,
									meta: cardMeta,
									wire,
									connected: treatAsConnected,
									canEdit: workspaceCanEdit,
									onOpenCard: showDecisionCard,
								}}
								referencesEnabled={chatReferences.wire === wire && chatReferences.enabled}
								attachments={chatAttachments.wire === wire ? chatAttachments.settings : undefined}
								transcription={chatAttachments.wire === wire
									? chatAttachments.transcription
									: null}
								repository={repository}
								room={room}
								sendAcknowledgements={chatSendAcks.wire === wire && chatSendAcks.enabled}
								wire={wire}
							/>
						}
						chatActivity={shownChatActivity}
						documentActivity={documentActivity(documentWatch, chatActivity.busy)}
						header={phone
							? (
								<PhoneHeader
									// The child's bar goes with its document: Chat, Decisions and Build are this room's.
									child={presentation.type === "parent-with-child" && planVisible
										? { onReturn: presentation.onChildClose, slot: setChildTitleSlot }
										: undefined}
									label={metadata.title}
									presentation={presentation}
								>
									<PhoneHeaderContent
										archivedAt={workspaceArchivedAt}
										canDelete={canDelete}
										canManage={effectiveCanManage}
										comments={openComments}
										context={buildSlot}
										editing={titleEdit}
										editingDocument={!childOpen && !!barEdit?.editing}
										label={metadata.title}
										members={members}
										onAction={action => onDocumentAction(room, action)}
										onComments={() => {
											// The list stands over the document, so it opens from any tab onto it.
											selectDestination("plan");
											openCommentList(room);
										}}
										onEditingChange={setTitleEdit}
										onRenamed={updateMetadata}
										lead={repository.name}
										room={room}
									/>
								</PhoneHeader>
							)
							: <Header {...titleProps} build={titleBuild} members={members} />}
						title={
							<DocumentTitle
								{...titleProps}
								icon
								path={zoomChild}
							/>
						}
						controls={
							<>
								{viewedVersion
									? (
										<DocumentVersionBar
											channelId={room}
											key={`${room}:${viewedVersion.id}`}
											onBack={() => setViewedVersion(undefined)}
											{...(effectiveCanEdit && !metadata.archivedAt
												? {
													onRestored: () => {
														setViewedVersion(undefined);
														setHistoryReload(count => count + 1);
													},
												}
												: {})}
											self={handle}
											version={viewedVersion}
										/>
									)
									: (
										<DecisionViewControl
											attention={attention}
											buildEnabled={profile.implementation ? build.tabReady : undefined}
											buildGlyph={<BuildGlyph blockers={namedBuildBlockers} look={build.look} />}
											buildHot={buildHover === "capsule"}
											onBuildHover={on => setBuildHover(on ? "tab" : undefined)}
											documentActivity={documentActivity(documentWatch, chatActivity.busy)}
											onView={selectDestination}
											unanswered={unanswered}
											view={view}
										/>
									)}
								<div className="views-bar-tools">
									<button
										aria-controls={activityOpen ? activityId : undefined}
										aria-expanded={activityOpen && !activityClosing}
										aria-label="History"
										className="btn btn-icon btn-ghost"
										ref={historyToggle}
										onClick={() => {
											if (activityOpen && !activityClosing) {
												closeActivity();
												return;
											}
											if (view !== "plan") selectDestination("plan");
											setActivityClosing(false);
											setActivityOpen(true);
										}}
										type="button"
									>
										<ClockIcon />
									</button>
								</div>
							</>
						}
						// Build plan or its capsule closes the status, so the rule before the faces follows it.
						status={
							<>
								{statusNotices}
								{mode === "split" && titleBuild}
								{zoomChild && <span className="child-actions-slot" ref={setChildActionsSlot} />}
							</>
						}
						ids={workspaceIds}
						notice={documentBanner}
						phoneAction={barEdit && (
							<button
								aria-label={barEdit.editing ? "Done editing" : "Edit document"}
								className="phone-tab-action"
								data-editing={barEdit.editing || undefined}
								onClick={barEdit.toggle}
								type="button"
							>
								<PencilIcon aria-hidden="true" data-edit-icon="edit" size={24} />
								<CheckIcon aria-hidden="true" data-edit-icon="done" size={24} />
							</button>
						)}
						// Formatting rides above the keyboard while typing. With the keyboard down the tabs
						// return, and a selection gets the ordinary bubble instead.
						phoneToolbar={barEdit?.docked && <div className="contents" ref={setFormatDock} />}
						identity={room}
						mode={mode}
						presence={<RoomMembers members={members} ring="page" />}
						phone={phone}
						onDesktopChatOpen={setDesktopChatOpen}
						onChatOpen={open => dispatch({ type: "set-chat", open })}
						onDestination={selectDestination}
						build={profile.implementation && (
							<BuildView
								active={workspacePresentation.documentVisible && view === "build"}
								build={build}
								placement={placement}
								runner={{
									phase: livePhase,
									connected: status === "connected",
									...(build.requested ? { requested: build.requested } : {}),
								}}
								canEdit={!!workspaceCanEdit && shownConnected}
								comments={acceptedComments}
								onPlanAction={planChange.request}
								onPlanExplain={phone ? explainBuild : undefined}
								onShowDocument={() => selectDestination("plan")}
								room={room}
								userId={userId}
							/>
						)}
						decisions={
							<Decisions
								explore={explore}
								key={room}
								additional={
									<EvidenceDecisions
										store={experiments}
										canEdit={!!workspaceCanEdit && shownConnected}
									/>
								}
								hasAdditional={[...experiments.values.values()].some(item =>
									item.decisions.length > 0
								)}
								cardMeta={cardMeta}
								canEdit={workspaceCanEdit}
								connected={treatAsConnected && workspaceCanEdit}
								headingId={workspaceIds.heading.decisions}
								motion={motionContract("collapse")}
								motionImmediately={settleMotionImmediately}
								onShowPlan={showPlan}
								planner={agent}
								questionMotion={QUESTION_MOTION}
								reveal={reveal}
								self={handle}
								store={questions}
								wire={wire}
							/>
						}
						plan={planArea}
						state={workspace}
						presentation={presentation}
						unanswered={unanswered}
						view={view}
					/>
					{planChange.dialog}
				</ChildTitleContext.Provider>
			</ChildPhoneChromeContext.Provider>
		</DecisionContexts>,
	);
}

/**
 * A decision's own page, card text read as Markdown with this document's images, and the
 * document's title, which the image viewer names as where its pictures are.
 */
function DecisionContexts(
	{ children, document, page, title }: {
		children: ReactNode;
		document: string;
		page: QuestionPageRoot | undefined;
		title: string;
	},
) {
	return (
		<QuestionPageContext.Provider value={page}>
			<ImagePlace.Provider value={title}>
				<QuestionMarkdownProvider document={document}>{children}</QuestionMarkdownProvider>
			</ImagePlace.Provider>
		</QuestionPageContext.Provider>
	);
}
