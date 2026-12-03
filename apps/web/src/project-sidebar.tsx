import { SidebarAccount } from "./account-menu";
import chopinIcon from "./assets/figma/navigation/chopin.svg";
import collapseIcon from "./assets/icons/panel-close.svg";
import documentActionsIcon from "./assets/figma/navigation/document-actions.svg";
import { unansweredDecisionsLabel, useDecisionAttention } from "./decision-view-control";
import { mayDeleteDocument } from "@chopin/protocol/document-delete";
import { DocumentActionsMenu } from "./document-actions-menu";
import { addressOfHref, documentIntent, DWELL_MS } from "./document-intent";
import { IconButton } from "./icon-button";
import { AiAccountsEntry } from "./ai-accounts/entry";
import { MachinesEntry } from "./machines-entry";
import { ProjectSidebarSkeleton } from "./project-sidebar-chrome";
import { motionContract } from "./motion-contract";
import { motionImmediately } from "./motion-input";
import { documentGroups } from "./documents-sheet-model";
import { filterCards } from "./decisions/inbox-model";
import { canManageProject } from "./navigation-model";
import { currentShortcutPlatform, shortcutLabel } from "./shortcuts";
import { Count } from "@chopin/editor/count";
import { MotionDisclosure, MotionDisclosureIcon } from "@chopin/editor/disclosure-motion";
import { documentPath } from "@chopin/protocol/document-url";
import { useSidebarRowPresence } from "./sidebar-row-presence";
import {
	DecisionFilter,
	DecisionRows,
	SidebarModePanel,
	SidebarModeSwitch,
	switchCount,
} from "./decisions/decision-list";

import { useEffect, useId, useRef, useState } from "react";
import { ArchiveIcon, ChevronIcon, DocumentIcon, PlusIcon, SearchIcon } from "@chopin/icons";
import type * as Api from "./api";

import type { AccountMenuState } from "./account-menu";
import type { DocumentAction } from "./document-actions-menu";
import type { ProjectDocuments } from "./document-actions";
import type { DocumentCreationPhase } from "./use-document-creation";
import type { FocusEvent, PointerEvent, ReactNode, Ref } from "react";
import type { SidebarDecisions } from "./decisions/decision-list";
import type { SidebarMode } from "./decisions/sidebar-mode";

export function NavigationIcon(
	{ alt = "", className, src }: { alt?: string; className?: string; src: string },
) {
	return <img alt={alt} className={className} height={14} src={src} width={14} />;
}

export function toggleCollapsedProjectIds(
	ids: ReadonlySet<string>,
	repositoryId: string,
): Set<string> {
	let next = new Set(ids);
	if (next.has(repositoryId)) next.delete(repositoryId);
	else next.add(repositoryId);
	return next;
}

function UnansweredCount({ unanswered }: { unanswered: number }) {
	let attention = useDecisionAttention(unanswered);
	if (unanswered <= 0) return null;
	return (
		<span aria-hidden="true" className="project-sidebar-count" data-sidebar-decision-count="">
			<Count
				appearance="quiet"
				typography="metadata"
				key={attention ? `attention-${unanswered}` : "settled"}
				motion={attention}
			>
				{unanswered}
			</Count>
		</span>
	);
}

function archiveFocusTarget(list: HTMLElement | null, documentId: string): HTMLElement | undefined {
	let row = [...list?.querySelectorAll<HTMLElement>(":scope > li[data-document-id]") ?? []]
		.find(item => item.dataset.documentId === documentId);
	if (!row || !list) return undefined;
	let links = [...list.querySelectorAll<HTMLElement>(
		":scope > li:not([data-exiting]) .project-sidebar-document-link",
	)].filter(link => !row.contains(link));
	return links.find(link => row.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING)
		?? links.at(-1)
		?? row.closest(".project-sidebar-project")?.querySelector<HTMLElement>(
			".project-sidebar-project-disclosure",
		) ?? undefined;
}

// The actions menu is portalled and restores focus to its own trigger, which is
// inside the row being removed, so focus is reclaimed once the menu has settled.
function reclaimFocus(target: HTMLElement) {
	let reclaim = () => {
		let active = document.activeElement;
		if (
			target.isConnected
			&& (!active || active === document.body || active.closest("[data-exiting], [inert]"))
		) target.focus({ preventScroll: true });
	};
	window.setTimeout(reclaim, 0);
	requestAnimationFrame(() => requestAnimationFrame(reclaim));
	window.setTimeout(reclaim, 120);
}

function DocumentRow(
	{ children, documentId, exiting, enter, onExited }: {
		children: ReactNode;
		documentId: string;
		enter: boolean;
		exiting: boolean;
		onExited: () => void;
	},
) {
	let item = useRef<HTMLLIElement>(null);
	let id = useId();
	let motion = motionContract("collapse");
	let [armed, setArmed] = useState(!enter);
	useEffect(() => {
		if (armed) return;
		let frame = requestAnimationFrame(() => setArmed(true));
		return () => cancelAnimationFrame(frame);
	}, [armed]);
	let finished = useRef(onExited);
	finished.current = onExited;
	useEffect(() => {
		if (!exiting) return;
		let timer = window.setTimeout(() => finished.current(), motion.closeDuration + 50);
		return () => window.clearTimeout(timer);
	}, [exiting, motion.closeDuration]);
	return (
		<li
			className="group/document"
			data-document-id={documentId}
			data-exiting={exiting ? "" : undefined}
			ref={item}
		>
			<MotionDisclosure
				id={id}
				immediately={motionImmediately()}
				motion={motion}
				open={armed && !exiting}
				surface="documents"
			>
				{children}
			</MotionDisclosure>
		</li>
	);
}

function noop() {}

/**
 * Starts reading a document when the reader shows signs of opening it: a pointer resting on its
 * row, or the keyboard focus resting there, for a moment (a sweep across the list or down it
 * starts nothing), or a press on it, which comes before the click does. Set on the list, so one
 * set of handlers serves every row.
 */
function useRowIntent() {
	let timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	let cancel = () => clearTimeout(timer.current);
	useEffect(() => cancel, []);
	// The row of the document that is open is not one the reader is about to open.
	let rowOf = (target: EventTarget) => {
		let link = target instanceof Element ? target.closest(".project-sidebar-document-link") : null;
		if (link?.getAttribute("aria-current")) return undefined;
		let address = addressOfHref(link?.getAttribute("href"));
		let documentId = link?.closest<HTMLElement>("[data-document-id]")?.dataset.documentId;
		return address && documentId ? { address, documentId } : undefined;
	};
	let rest = (target: EventTarget) => {
		cancel();
		let row = rowOf(target);
		if (row) {
			timer.current = setTimeout(() => documentIntent.start(row.address, row.documentId), DWELL_MS);
		}
	};
	return {
		onBlur: cancel,
		// The click is the opening the read was for, whatever is still waiting.
		onClick: cancel,
		// Pressing a row focuses it too, but that is the press's business, above; a read that began
		// after the click had used the first would be a second one.
		onFocus: (event: FocusEvent) => {
			if (event.target instanceof Element && event.target.matches(":focus-visible")) {
				rest(event.target);
			}
		},
		onPointerDown: (event: PointerEvent) => {
			cancel();
			let row = rowOf(event.target);
			if (row) documentIntent.start(row.address, row.documentId);
		},
		onPointerLeave: cancel,
		// A touch or a pen has no resting place before a press, which is the intent.
		onPointerOver: (event: PointerEvent) => {
			if (event.pointerType === "mouse") rest(event.target);
		},
	};
}

export function ProjectSidebarProject(
	{
		archiveMode,
		pendingCreations,
		currentDocumentId,
		entry,
		expanded,
		focus,
		onCreateDocument,
		onDocumentAction,
		onFocused,
		onLoadMore,
		onToggle,
		revealed,
		userId,
	}: {
		archiveMode: boolean;
		pendingCreations: ReadonlyMap<string, DocumentCreationPhase>;
		currentDocumentId?: string;
		entry: ProjectDocuments;
		expanded: boolean;
		focus: boolean;
		onCreateDocument: (project: Api.NavigationProject) => void;
		onDocumentAction: (channel: Api.Channel, action: DocumentAction) => void;
		onFocused: () => void;
		onLoadMore: (entry: ProjectDocuments) => void;
		onToggle: () => void;
		revealed: boolean;
		/** Who is reading, for who may delete a document. */
		userId: string;
	},
) {
	let item = useRef<HTMLLIElement>(null);
	let disclosure = useRef<HTMLButtonElement>(null);
	let [flash, setFlash] = useState(false);
	useEffect(() => {
		if (!focus) return;
		disclosure.current?.focus({ preventScroll: true });
		item.current?.scrollIntoView({ block: "nearest" });
		setFlash(true);
		onFocused();
	}, [focus, onFocused]);
	useEffect(() => {
		if (!flash) return;
		let timer = setTimeout(setFlash, 900, false);
		return () => clearTimeout(timer);
	}, [flash]);
	let { documents, project } = entry;
	let groups = documentGroups(documents.channels, archiveMode);
	let presence = useSidebarRowPresence(groups, {
		immediately: motionImmediately(),
		ready: documents.status === "ready",
		scope: archiveMode ? "archived" : "active",
	});
	let label = project.repository?.name ?? project.repositoryName;
	let canManage = canManageProject(project);
	let documentUnanswered = (channel: Api.Channel) =>
		archiveMode ? 0 : channel.unansweredDecisions ?? 0;
	let projectUnanswered = archiveMode || documents.status === "unavailable"
		? 0
		: documents.unansweredDecisions ?? 0;
	let phase = pendingCreations.get(project.repositoryId);
	let contentId = useId();
	let collapseMotion = motionContract("collapse");
	let list = useRef<HTMLUListElement>(null);
	let intent = useRowIntent();
	let documentAction = (channel: Api.Channel, action: DocumentAction) => {
		let target = action === "archive" ? archiveFocusTarget(list.current, channel.id) : undefined;
		onDocumentAction(channel, action);
		if (target) reclaimFocus(target);
	};
	let projectContent = (
		<>
			{documents.status === "ready" && groups.length === 0 && !documents.nextCursor && (
				<p className="project-sidebar-empty">
					{archiveMode ? "No archived documents" : "No documents"}
				</p>
			)}
			{documents.status === "unavailable" && (
				<p className="project-sidebar-status" role="status">Access unavailable</p>
			)}
			{documents.status === "error" && (
				<p className="project-sidebar-status" role="status">{documents.message}</p>
			)}
			{documents.status === "loading" && groups.length === 0 && (
				<p className="project-sidebar-status" data-loading="" role="status">Loading documents…</p>
			)}
			{(groups.length > 0 || presence.rows.length > 0) && (
				<ul
					aria-busy={documents.status === "loading" || undefined}
					className="project-sidebar-documents"
					onBlur={intent.onBlur}
					onClick={intent.onClick}
					onFocus={intent.onFocus}
					onPointerDown={intent.onPointerDown}
					onPointerLeave={intent.onPointerLeave}
					onPointerOver={intent.onPointerOver}
					ref={list}
				>
					{presence.rows.map(({ enter, exiting, group: { children, parent: channel } }) => {
						let parentCurrent = currentDocumentId === channel.id;
						let childCurrent = children.some(child => child.id === currentDocumentId);
						let parentHref = documentPath(
							channel.repositoryOwner,
							channel.repositoryName,
							channel.slug,
						);
						return (
							<DocumentRow
								documentId={channel.id}
								enter={enter}
								exiting={exiting}
								key={channel.id}
								onExited={() => presence.finish(channel.id)}
							>
								<div
									className={`project-sidebar-document ${
										parentCurrent
											? "project-sidebar-document-current"
											: childCurrent
											? "project-sidebar-document-ancestor"
											: ""
									} ${enter && !parentCurrent ? "project-sidebar-document-new" : ""}`}
								>
									<a
										aria-current={parentCurrent ? "page" : undefined}
										aria-description={channel.description || undefined}
										aria-label={documentUnanswered(channel) > 0
											? unansweredDecisionsLabel(channel.title, documentUnanswered(channel))
											: undefined}
										className="project-sidebar-document-link"
										data-tooltip={channel.description || undefined}
										data-tooltip-side="right"
										data-tooltip-verbatim=""
										href={parentHref}
									>
										<span className="truncate">{channel.title}</span>
									</a>
									{canManage && (
										<div className="project-sidebar-document-actions">
											<DocumentActionsMenu
												channel={channel}
												deletable={!!project.repository
													&& mayDeleteDocument(channel, project.repository.permissions, userId)}
												iconButton
												onAction={action => documentAction(channel, action)}
												trigger={
													<NavigationIcon className="h-auto w-3" src={documentActionsIcon} />
												}
											/>
										</div>
									)}
									<UnansweredCount unanswered={documentUnanswered(channel)} />
								</div>
							</DocumentRow>
						);
					})}
				</ul>
			)}
			{documents.status === "ready" && documents.nextCursor && (
				<button
					aria-label={`Load more documents in ${label}`}
					className="project-sidebar-load-more"
					onClick={() => onLoadMore(entry)}
					type="button"
				>
					Load more
				</button>
			)}
		</>
	);
	return (
		<li
			className="project-sidebar-project group/project"
			data-project-id={project.repositoryId}
			ref={item}
			data-revealed={revealed || undefined}
			tabIndex={-1}
		>
			<div className="project-sidebar-project-row" data-flash={flash || undefined}>
				<button
					aria-controls={expanded ? contentId : undefined}
					aria-expanded={expanded}
					aria-label={projectUnanswered > 0
						? unansweredDecisionsLabel(label, projectUnanswered)
						: undefined}
					className="project-sidebar-project-disclosure flex min-w-0 flex-1 items-center gap-2 text-left"
					onClick={onToggle}
					ref={disclosure}
					type="button"
				>
					<span aria-hidden="true" className="project-sidebar-project-icon">
						<DocumentIcon className="project-sidebar-project-repository-icon" />
						<span className="project-sidebar-project-chevron">
							<MotionDisclosureIcon
								className="motion-feedback shrink-0"
								closed={<ChevronIcon size={12} />}
								open={expanded}
								opened={<ChevronIcon className="rotate-90" size={12} />}
							/>
						</span>
					</span>
					<span className="truncate text-xs font-bold">{label}</span>
				</button>
				{!archiveMode && project.available && canManage && (
					<IconButton
						aria-busy={!!phase}
						aria-label={`New document in ${label}`}
						glyph="compact"
						pending={!!phase}
						placement="sidebar"
						size="compact"
						tone="nested"
						data-tooltip="New document"
						disabled={!!phase}
						onClick={() => onCreateDocument(project)}
						title={`New document in ${label}`}
					>
						<PlusIcon size={12} />
					</IconButton>
				)}
				<UnansweredCount unanswered={projectUnanswered} />
			</div>
			<div
				className={phase ? "project-sidebar-status" : undefined}
				data-loading=""
				role="status"
			>
				{phase === "creating" ? "Creating document…" : phase ? "Opening document…" : ""}
			</div>
			<MotionDisclosure
				id={contentId}
				immediately={motionImmediately()}
				motion={collapseMotion}
				open={expanded}
				surface="projects"
			>
				<div className="project-sidebar-project-content">{projectContent}</div>
			</MotionDisclosure>
		</li>
	);
}

export function ProjectSidebar(
	{
		accountMenu,
		accountMenuOpen,
		accountMenuId,
		accountTriggerRef,
		accountWrapRef,
		aiAccountsCurrent,
		canCreateDocument,
		decisions,
		newDocumentPhase,
		pendingCreations,
		currentDocumentId,
		onAccount,
		focusProjectId,
		machinesCurrent,
		onAddProject,
		onFocusedProject,
		onCollapse,
		onCreateDocument,
		onDocumentAction,
		onLoadMore,
		onNewDocument,
		onRevealed,
		onSearch,
		onCatalogueModeChange,
		onSidebarModeChange,
		projects,
		catalogueMode,
		reveal,
		sidebarMode = "projects",
		sidebarModeShortcuts,
		user,
	}: {
		accountMenu?: false | AccountMenuState;
		accountMenuOpen?: boolean;
		accountMenuId?: string;
		accountTriggerRef?: Ref<HTMLButtonElement>;
		accountWrapRef?: Ref<HTMLDivElement>;
		aiAccountsCurrent?: boolean;
		canCreateDocument: boolean;
		catalogueMode: "active" | "archived";
		/** The open decisions Decisions mode lists. */
		decisions?: SidebarDecisions;
		newDocumentPhase?: DocumentCreationPhase | "loading";
		pendingCreations: ReadonlyMap<string, DocumentCreationPhase>;
		currentDocumentId?: string;
		/** /machines is open, so the Machines entry is the current page. */
		machinesCurrent?: boolean;
		onAccount: () => void;
		focusProjectId?: string;
		onAddProject: () => void;
		onFocusedProject?: () => void;
		onCollapse: () => void;
		onCreateDocument: (project: Api.NavigationProject) => void;
		onDocumentAction: (channel: Api.Channel, action: DocumentAction) => void;
		onLoadMore: (entry: ProjectDocuments) => void;
		onNewDocument: () => void;
		onRevealed?: () => void;
		onSearch: () => void;
		onCatalogueModeChange: (mode: "active" | "archived") => void;
		onSidebarModeChange?: (mode: SidebarMode) => void;
		projects: ProjectDocuments[];
		reveal?: { id: string; nonce: number };
		/** Projects lists documents by project; Decisions lists every open decision. */
		sidebarMode?: SidebarMode;
		/** The registry's sequences that show each mode, said in the switch's tooltips. */
		sidebarModeShortcuts?: Partial<Record<SidebarMode, string>>;
		user: Api.User;
	},
) {
	let [collapsedProjectIds, setCollapsedProjectIds] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	useEffect(() => {
		let timer = window.setTimeout(() => {
			// A warm-up: a chunk or a request that cannot be had, as while the server is away, is not an error.
			void import("./dialog-prefetch")
				.then(module =>
					module.prefetchDialogs(
						user.id,
						projects.map(entry => entry.project),
						catalogueMode === "archived",
						projects,
					)
				)
				.catch(() => {});
		}, 1500);
		return () => window.clearTimeout(timer);
	}, [catalogueMode, projects, user.id]);
	let [revealedId, setRevealedId] = useState<string>();
	useEffect(() => {
		if (!reveal) return;
		setCollapsedProjectIds(current => {
			if (!current.has(reveal.id)) return current;
			let next = new Set(current);
			next.delete(reveal.id);
			return next;
		});
		setRevealedId(reveal.id);
		let frame = requestAnimationFrame(() => {
			let row = document.querySelector<HTMLElement>(
				`[data-project-id="${CSS.escape(reveal.id)}"] .project-sidebar-project-disclosure`,
			);
			row?.scrollIntoView({ block: "nearest" });
			row?.focus({ preventScroll: true });
		});
		let timer = setTimeout(() => {
			setRevealedId(undefined);
			onRevealed?.();
		}, 1400);
		return () => {
			cancelAnimationFrame(frame);
			clearTimeout(timer);
		};
	}, [reveal]);
	let archivedButton = useRef<HTMLButtonElement>(null);
	let allDocumentsButton = useRef<HTMLButtonElement>(null);
	let archiveMode = catalogueMode === "archived";
	let platform = currentShortcutPlatform();
	let actionsRef = useRef<HTMLDivElement>(null);
	let listRef = useRef<HTMLElement>(null);
	let decisionsMode = sidebarMode === "decisions" && !archiveMode && !!decisions;
	let switchMode: SidebarMode = decisionsMode ? "decisions" : "projects";
	// The switch's tabs show the actions and the list beneath them.
	let panelId = useId();
	// The archive is a page of Projects with its own way back (All documents), so it names itself
	// alone, without the switch, as the phone sheet's Archived page does.
	let switchShown = !!decisions && !!onSidebarModeChange && !archiveMode;
	let inPanel = (children: ReactNode) =>
		switchShown
			? <SidebarModePanel id={panelId} mode={switchMode}>{children}</SidebarModePanel>
			: children;
	let listMode = archiveMode ? "archived" : decisionsMode ? "decisions" : "projects";
	let shownMode = useRef(listMode);
	useEffect(() => {
		let previous = shownMode.current;
		if (previous === listMode) return;
		shownMode.current = listMode;
		// A switch made from the keyboard settles at once, as the other keyboard changes do.
		if (
			matchMedia("(prefers-reduced-motion: reduce)").matches
			|| (previous !== "archived" && listMode !== "archived" && motionImmediately())
		) return;
		let style = getComputedStyle(actionsRef.current ?? document.documentElement);
		let offset = listMode === "archived" || listMode === "decisions" ? "8px" : "-8px";
		for (let element of [actionsRef.current, listRef.current]) {
			element?.animate(
				[{ opacity: 0, transform: `translateX(${offset})` }, { opacity: 1, transform: "none" }],
				{
					duration: parseFloat(style.getPropertyValue("--duration-base")) || 200,
					easing: style.getPropertyValue("--motion-smooth-out").trim() || "ease-out",
				},
			);
		}
	}, [listMode]);
	let searchButton = (
		<button className="project-sidebar-primary-action" onClick={onSearch} type="button">
			<SearchIcon size={12} />
			<span>Search</span>
			<kbd aria-hidden="true" className="project-sidebar-hint">
				{shortcutLabel("search", platform)}
			</kbd>
		</button>
	);
	// Decisions mode has no actions of its own: its list's search is the field above it, and the
	// documents' search is still ⌘K.
	let primaryActions = !decisionsMode && (
		<div
			className="project-sidebar-primary-actions"
			ref={actionsRef}
		>
			{archiveMode
				? (
					<>
						<button
							className="project-sidebar-primary-action"
							onClick={() => {
								onCatalogueModeChange("active");
								requestAnimationFrame(() => archivedButton.current?.focus({ preventScroll: true }));
							}}
							ref={allDocumentsButton}
							type="button"
						>
							<ChevronIcon aria-hidden="true" className="rotate-180" size={16} />
							<span>All documents</span>
						</button>
						{searchButton}
					</>
				)
				: (
					<>
						<button
							aria-busy={!!newDocumentPhase}
							aria-label="New document"
							className="project-sidebar-primary-action"
							disabled={!canCreateDocument || !!newDocumentPhase}
							onClick={onNewDocument}
							type="button"
						>
							<PlusIcon />
							<span>
								{newDocumentPhase === "creating"
									? "Creating document…"
									: newDocumentPhase === "opening"
									? "Opening document…"
									: newDocumentPhase === "loading"
									? "Loading projects…"
									: "New document"}
							</span>
							{!newDocumentPhase && (
								<kbd aria-hidden="true" className="project-sidebar-hint">
									{shortcutLabel("new-document", platform)}
								</kbd>
							)}
						</button>
						<button
							className="project-sidebar-primary-action"
							onClick={onSearch}
							type="button"
						>
							<SearchIcon size={12} />
							<span>Search</span>
							<kbd aria-hidden="true" className="project-sidebar-hint">
								{shortcutLabel("search", platform)}
							</kbd>
						</button>
					</>
				)}
		</div>
	);
	let footer = (
		<div className="project-sidebar-footer-actions">
			{!archiveMode && (
				<button
					className="project-sidebar-primary-action"
					onClick={() => {
						if (decisionsMode) onSidebarModeChange?.("projects");
						onCatalogueModeChange("archived");
						requestAnimationFrame(() => allDocumentsButton.current?.focus({ preventScroll: true }));
					}}
					ref={archivedButton}
					type="button"
				>
					<ArchiveIcon />
					<span>Archived</span>
				</button>
			)}
			<MachinesEntry current={machinesCurrent} placement="sidebar" />
			<AiAccountsEntry current={aiAccountsCurrent} placement="sidebar" />
		</div>
	);
	return (
		<aside
			aria-label="Projects"
			className="project-sidebar"
			data-project-sidebar=""
			data-tooltip-edge=""
		>
			<div className="min-h-0 flex-1 overflow-y-auto">
				<header className="project-sidebar-header group/sidebar-header">
					<div className="flex items-center gap-2">
						<img alt="" height={14} src={chopinIcon} width={14} />
						<span className="text-xs font-semibold text-brand">Chopin</span>
					</div>
					<IconButton
						aria-label="Hide sidebar"
						placement="sidebar"
						size="compact"
						data-tooltip="Hide sidebar"
						data-tooltip-shortcut={shortcutLabel("toggle-sidebar", platform)}
						onClick={onCollapse}
					>
						<NavigationIcon src={collapseIcon} />
					</IconButton>
				</header>

				{switchShown && decisions && onSidebarModeChange && (
					<SidebarModeSwitch
						count={switchCount(decisions)}
						mode={switchMode}
						onMode={onSidebarModeChange}
						panel={panelId}
						shortcuts={sidebarModeShortcuts}
					/>
				)}

				{inPanel(
					<>
						{primaryActions}

						{decisionsMode && decisions
							? (
								<nav aria-label="Decisions" className="px-2 py-2" ref={listRef}>
									<DecisionFilter onQuery={decisions.onQuery} query={decisions.query} />
									<DecisionRows
										cards={filterCards(decisions.cards, decisions.query)}
										currentKey={decisions.currentKey}
										currentPastKey={decisions.currentPastKey}
										history={decisions.history}
										onPages={decisions.onPages}
										onRetry={decisions.onRetry}
										onStep={decisions.onStep}
										pages={decisions.pages}
										query={decisions.query}
										status={decisions.status}
										total={decisions.cards.length}
										unseen={decisions.unseen}
									/>
								</nav>
							)
							: (
								<nav
									className="px-2 py-2"
									aria-label={archiveMode ? "Archived documents" : "Projects"}
									ref={listRef}
								>
									<div className="project-sidebar-projects-heading group/projects-heading">
										<span>{archiveMode ? "Archived" : "Projects"}</span>
										{!archiveMode && (
											<IconButton
												aria-label="Add project"
												data-tooltip="Add project"
												glyph="compact"
												placement="sidebar"
												size="compact"
												onClick={onAddProject}
											>
												<PlusIcon size={12} />
											</IconButton>
										)}
									</div>
									{newDocumentPhase === "loading" && projects.length === 0
										&& <ProjectSidebarSkeleton />}
									<ul className="project-sidebar-projects gap-2">
										{[...projects].sort((first, second) =>
											first.project.position - second.project.position
										)
											.map(entry => (
												<ProjectSidebarProject
													archiveMode={archiveMode}
													pendingCreations={pendingCreations}
													currentDocumentId={currentDocumentId}
													entry={entry}
													expanded={!collapsedProjectIds.has(entry.project.repositoryId)}
													focus={focusProjectId === entry.project.repositoryId}
													key={entry.project.repositoryId}
													onCreateDocument={onCreateDocument}
													onDocumentAction={onDocumentAction}
													onFocused={onFocusedProject ?? noop}
													onLoadMore={onLoadMore}
													revealed={revealedId === entry.project.repositoryId}
													userId={user.id}
													onToggle={() =>
														setCollapsedProjectIds(current =>
															toggleCollapsedProjectIds(current, entry.project.repositoryId)
														)}
												/>
											))}
									</ul>
								</nav>
							)}
					</>,
				)}
			</div>
			{footer}
			<SidebarAccount
				menu={accountMenu}
				menuId={accountMenuId}
				onAccount={onAccount}
				open={accountMenuOpen}
				triggerRef={accountTriggerRef}
				user={user}
				wrapRef={accountWrapRef}
			/>
		</aside>
	);
}
