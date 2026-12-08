import {
	Component,
	createContext,
	lazy,
	Suspense,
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
import type { Dispatch, SetStateAction } from "react";
import { flushSync } from "react-dom";
import { safeLocalStorage } from "@chopin/editor/browser-storage";
import { usePhone } from "@chopin/editor/pointer";
import { useTransitionPresence } from "@chopin/editor/transition-presence";
import { documentPath, documentsPath } from "@chopin/protocol/document-url";

import * as Api from "./api";
import {
	newestDocument,
	onlyDocumentTimeChanged,
	updateDocumentMetadata,
} from "./document-actions";
import { WorkspaceNotice } from "./workspace-notice";
import { documentRouteIdentity } from "./document-route-swap";
import type { DocumentAction } from "./document-actions-menu";
import type { NoticeOptions } from "./navigation-notice";
import { motionContract } from "./motion-contract";
import { useMenuDismissal } from "./menu-dismissal";
import { motionImmediately } from "./motion-input";
import {
	activeProject,
	canManageProject,
	documentCreationTarget,
	documentDestination,
	isDocumentWorkspaceRoute,
	landingDocument,
	NAVIGATION_MEDIA,
	navigationMode,
	researchChildNavigation,
} from "./navigation-model";
import {
	ProjectSidebarExpandButton,
	ProjectSidebarLoading,
	SIDEBAR_MAX,
	SIDEBAR_MIN,
	SIDEBAR_STORAGE_KEY,
	SidebarTrigger,
} from "./project-sidebar-chrome";
import { clearRepositoryCache } from "./repository-cache";
import { DecisionInboxContext } from "./decisions/inbox-context";
import { cardKey } from "./decisions/inbox-path";
import { readSidebarMode, writeSidebarMode } from "./decisions/sidebar-mode";
import { NavigationError } from "./navigation-error";
import { unreached } from "./navigation-failure";
import type { NavigationFailure } from "./navigation-failure";
import { useProjectDocuments } from "./use-project-documents";
import { useDocumentCreation } from "./use-document-creation";
import { requestTitleEdit } from "./title-edit";
import { onNewDocumentRequest } from "./new-document-request";
import type { RunnerOs } from "./chat/os-chip";

import type { Research } from "@chopin/protocol";
import type { ResearchOpener } from "@chopin/editor";
import type {
	ComponentProps,
	ComponentType,
	CSSProperties,
	MouseEvent as ReactMouseEvent,
	ReactNode,
} from "react";
import type { DocumentMetadata } from "./document-actions";
import type { DocumentRouteIdentity } from "./document-route-swap";
import type { ShortcutActions } from "./global-shortcuts";
import type { SidebarDecisions } from "./decisions/decision-list";
import type { SidebarMode } from "./decisions/sidebar-mode";
import type { DecisionHistory } from "./decisions/use-decision-history";
import type { DecisionInbox } from "./decisions/use-decision-inbox";
import type { NavigationMode, NavigationRoute } from "./navigation-model";

export type Navigate = (
	destination: string,
	options?: { opener?: ResearchOpener; replace?: boolean },
) => void;

class LazyDialogBoundary extends Component<
	{ children: ReactNode; onFailure: () => void },
	{ failed: boolean }
> {
	override state = { failed: false };

	static getDerivedStateFromError() {
		return { failed: true };
	}

	override componentDidCatch() {
		this.props.onFailure();
	}

	override render() {
		if (!this.state.failed) return <Suspense fallback={null}>{this.props.children}</Suspense>;
		return null;
	}
}

let NavigationNotice = lazy(() => import("./navigation-notice-view"));
// Asks which apps were connected from another browser after first paint, and says so only then.
let ConnectedAppsNotice = lazy(() => import("./connected-apps/notice"));
// Once prefetched, the sheet renders directly: lazy() would still suspend its first render.
let documentsSheet: typeof import("./documents-sheet") | undefined;
export let loadDocumentsSheet = () =>
	import("./documents-sheet").then(module => (documentsSheet = module));
let LazyDocumentsSheet = lazy(() =>
	loadDocumentsSheet().then(module => ({ default: module.DocumentsSheet }))
);
let NavigationDrawer = lazy(() =>
	import("./navigation-drawer").then(module => ({ default: module.NavigationDrawer }))
);

class SidebarFeatureBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
	override state = { failed: false };

	static getDerivedStateFromError() {
		return { failed: true };
	}

	override render() {
		return this.state.failed ? null : <Suspense fallback={null}>{this.props.children}</Suspense>;
	}
}

let ProjectSidebar = lazy(() =>
	import("./project-sidebar").then(module => ({ default: module.ProjectSidebar }))
);
let SidebarDecisionCounts = lazy(() => import("./sidebar-decision-counts"));
let DecisionInboxKeeper = lazy(() => import("./decisions/inbox-keeper"));
let SidebarResizeHandle = lazy(() =>
	import("./sidebar-resize-handle").then(module => ({ default: module.SidebarResizeHandle }))
);
let EmptyWorkspace = lazy(() =>
	import("./empty-workspace").then(module => ({ default: module.EmptyWorkspace }))
);
let AddProjectDialog = lazy(() =>
	import("./add-project-dialog").then(module => ({ default: module.AddProjectDialog }))
);
let NewDocumentDialog = lazy(() =>
	import("./new-document-dialog").then(module => ({ default: module.NewDocumentDialog }))
);
let DocumentSearchDialog = lazy(() =>
	import("./document-search-dialog").then(module => ({ default: module.DocumentSearchDialog }))
);
let DeleteDocumentDialog = lazy(() =>
	import("./delete-document-dialog").then(module => ({ default: module.DeleteDocumentDialog }))
);
let SignOutEverywhereDialog = lazy(() =>
	import("./sign-out-everywhere-dialog").then(module => ({
		default: module.SignOutEverywhereDialog,
	}))
);
let KeyboardShortcutsDialog = lazy(() =>
	import("./keyboard-shortcuts-dialog").then(module => ({
		default: module.KeyboardShortcutsDialog,
	}))
);

let NavigationDocument = createContext<{
	navigationRevision: number;
	channel?: Api.Channel;
	onDocumentChanged: (
		documentId: string,
		update: DocumentMetadata,
	) => void;
	onDocumentAction: (documentId: string, action: DocumentAction) => void;
	/** A document was deleted, by `by` (a login) when known: it leaves the page and the sidebar. */
	onDocumentDeleted: (documentId: string, by?: string) => void;
	onDocumentLoaded: (channel: Api.Channel, routeKey: DocumentRouteIdentity) => Promise<void>;
	onDocumentRouteSettled: (routeKey: DocumentRouteIdentity) => void;
	onProjectReveal: (repositoryId: string) => void;
	/** Counts the connection banners telling a lost connection (see `connection-speaking.ts`). */
	setBanners?: Dispatch<SetStateAction<number>>;
	onRepositoryAccessChanged: () => void;
	onResearchChildOpen: (
		parentId: string,
		child: Pick<Research.ReadyChild, "slug">,
		opener: ResearchOpener,
	) => void;
	onResearchChildPublished: (parentId: string, child: Pick<Research.ReadyChild, "slug">) => void;
}>({
	onDocumentChanged() {},
	navigationRevision: 0,
	onDocumentAction() {},
	onDocumentDeleted() {},
	async onDocumentLoaded() {},
	onDocumentRouteSettled() {},
	onProjectReveal() {},
	onRepositoryAccessChanged() {},
	onResearchChildOpen() {},
	onResearchChildPublished() {},
});

export function useNavigationDocument() {
	return useContext(NavigationDocument);
}

/** An open menu belongs to one visit, never to the route rendered underneath it next. */
export function useNavigationMenu() {
	let { navigationRevision } = useNavigationDocument();
	let [openedAt, setOpenedAt] = useState<number>();
	return [
		openedAt === navigationRevision,
		(open: boolean) => setOpenedAt(open ? navigationRevision : undefined),
	] as const;
}

function clamp(width: number): number {
	return Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, width));
}

function currentMode(): NavigationMode {
	return navigationMode(matchMedia);
}

function subscribeMode(notify: () => void): () => void {
	let query = matchMedia(NAVIGATION_MEDIA);
	query.addEventListener("change", notify);
	return () => query.removeEventListener("change", notify);
}

function useNavigationMode(): NavigationMode {
	return useSyncExternalStore(subscribeMode, currentMode, () => "inline");
}

function useSidebarWidth() {
	let [width, setWidth] = useState(() => {
		let stored = Number(safeLocalStorage.getItem(SIDEBAR_STORAGE_KEY));
		return Number.isFinite(stored) ? clamp(stored) : SIDEBAR_MIN;
	});

	useEffect(() => {
		safeLocalStorage.setItem(SIDEBAR_STORAGE_KEY, String(width));
	}, [width]);
	return [
		width,
		(delta: number) => setWidth(current => clamp(current + delta)),
		(value: number) => setWidth(clamp(value)),
	] as const;
}

export function NavigationShell(
	{
		children,
		connectedApps = false,
		navigate,
		navigationRevision,
		route,
		signOutEverywhere = false,
		user,
	}: {
		children?: ReactNode;
		/** People connect apps to this Chopin with OAuth: Connected apps, and the new-app notice. */
		connectedApps?: boolean;
		navigate: Navigate;
		navigationRevision: number;
		route: NavigationRoute;
		/** People sign in with GitHub, so they can end every sign-in of theirs at once. */
		signOutEverywhere?: boolean;
		user: Api.User;
	},
) {
	let [navigation, setNavigation] = useState<Api.Navigation>();
	let [countsReady, setCountsReady] = useState(false);
	useEffect(() => {
		let frame = requestAnimationFrame(() => {
			frame = requestAnimationFrame(() => setCountsReady(true));
		});
		return () => cancelAnimationFrame(frame);
	}, []);
	let navigationRef = useRef<Api.Navigation | undefined>(undefined);
	let navigationRequest = useRef<Promise<void> | undefined>(undefined);
	let navigationRefreshQueued = useRef(false);
	let pendingVisitedRepository = useRef<string | undefined>(undefined);
	let visitTail = useRef<Promise<void>>(Promise.resolve());
	let visitRevision = useRef(0);
	let latestVisitedDocument = useRef<string | undefined>(undefined);
	let catalogueRefreshes = useRef(new Map<string, number>([["navigation", Date.now()]]));
	let [error, setError] = useState<NavigationFailure>();
	// A connection banner in a room tells a lost connection; the same loss is not told again here.
	let [banners, setBanners] = useState(0);
	let [resolvedDocument, setResolvedDocument] = useState<{
		channel: Api.Channel;
		routeKey: DocumentRouteIdentity;
	}>();
	// Set wherever the state is, and ahead of it by the times of saves, which render nothing: a document
	// read later merges with the newest time the room has told, not the one last shown.
	let resolvedDocumentRef = useRef(resolvedDocument);
	let [collapsed, setCollapsed] = useState(() =>
		safeLocalStorage.getItem(`${SIDEBAR_STORAGE_KEY}:collapsed`) === "true"
	);
	let [drawerOpen, setDrawerOpen] = useState(false);
	let drawerOpener = useRef<HTMLButtonElement>(null);
	// The phone bar and the shell can each host the trigger; one leaving must not clear the other.
	let openerRef = useCallback((node: HTMLButtonElement | null) => {
		if (!node) return;
		drawerOpener.current = node;
		return () => {
			if (drawerOpener.current === node) drawerOpener.current = null;
		};
	}, []);
	let [catalogueMode, setCatalogueMode] = useState<"active" | "archived">("active");
	// Projects or Decisions, kept in this browser. Decisions always lists the active catalogue's.
	let [sidebarMode, setSidebarModeState] = useState<SidebarMode>(readSidebarMode);
	let setSidebarMode = useCallback((next: SidebarMode) => {
		setSidebarModeState(next);
		writeSidebarMode(next);
		if (next === "decisions") setCatalogueMode("active");
	}, []);
	// Kept by a component loaded after first paint; until it is, the list reads as loading.
	let [inbox, setInbox] = useState<DecisionInbox>();
	let [decisionHistory, setDecisionHistory] = useState<DecisionHistory>();
	let [decisionQuery, setDecisionQuery] = useState("");
	let [decisionPages, setDecisionPages] = useState(1);
	let [dialog, setDialog] = useState<
		| "add"
		| "new"
		| "search"
		| "shortcuts"
		| "sign-out-everywhere"
		| { channel: Api.Channel; type: "delete" }
	>();
	let [accountOpen, setAccountOpen] = useState(false);
	let [dialogLoadFailed, setDialogLoadFailed] = useState(false);
	let [settledRouteKey, setSettledRouteKey] = useState<DocumentRouteIdentity>();
	let [focusProjectId, setFocusProjectId] = useState<string>();
	let [notice, showNotice] = useState<NoticeOptions>();
	// Whether the new-app notice is up: a first visit's Add project waits for its first check, so
	// the picker never covers it.
	let [appsNotice, setAppsNotice] = useState<boolean | undefined>(
		connectedApps ? undefined : false,
	);
	let [reveal, setReveal] = useState<{ id: string; nonce: number }>();
	let [width, resize, setSidebarWidth] = useSidebarWidth();
	let sidebarFrame = useRef<HTMLDivElement>(null);
	let mode = useNavigationMode();
	let phone = usePhone();
	// Phones navigate from a bottom sheet; it stays mounted once loaded so it can animate out.
	// Chosen once when first opened, so a load finishing later never remounts an open sheet.
	let [Sheet, setSheet] = useState<
		ComponentType<ComponentProps<typeof import("./documents-sheet").DocumentsSheet>>
	>();
	if (phone && drawerOpen && !Sheet) {
		setSheet(() => documentsSheet?.DocumentsSheet ?? LazyDocumentsSheet);
	}
	let immediateMotion = motionImmediately();
	let previousMode = useRef(mode);
	let modeChanged = previousMode.current !== mode;
	useLayoutEffect(() => {
		previousMode.current = mode;
	}, [mode]);
	let sidebarMotion = motionContract("sidebar");
	let sidebarVisible = mode === "inline" && !collapsed;
	// The sidebar slides for its shortcut as for a click; only a layout change settles it at once.
	let sidebarPresence = useTransitionPresence(
		sidebarVisible ? true : undefined,
		sidebarMotion.closeDuration,
		modeChanged,
	);
	let drawerPresence = useTransitionPresence(
		mode === "drawer" && drawerOpen && !phone ? true : undefined,
		180,
		immediateMotion,
	);
	let dialogPresence = useTransitionPresence(dialog, 150, immediateMotion);
	let accountWrap = useRef<HTMLDivElement>(null);
	let accountTrigger = useRef<HTMLButtonElement>(null);
	let accountMenuId = useId();
	let closeAccount = (restoreFocus: boolean) => {
		setAccountOpen(false);
		if (restoreFocus) accountTrigger.current?.focus();
	};
	useMenuDismissal(accountOpen, [accountWrap], closeAccount);
	// Focus moves in as the menu mounts, not a frame later, so no key pressed meanwhile is lost.
	useLayoutEffect(() => {
		if (!accountOpen) return;
		accountWrap.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
	}, [accountOpen]);
	let accountPresence = useTransitionPresence(
		accountOpen ? true : undefined,
		150,
		immediateMotion,
	);
	let dialogMotion = dialogPresence.phase === "closed" ? undefined : dialogPresence;
	let presentedDialog = dialogMotion?.value;
	let [triggerClaims, setTriggerClaims] = useState(0);
	let claimTrigger = useCallback(() => {
		setTriggerClaims(count => count + 1);
		return () => setTriggerClaims(count => count - 1);
	}, []);
	let triggerVisible = !sidebarVisible && !drawerOpen && triggerClaims === 0;
	let resyncDecisions = useRef<(repositoryId: string) => void>(() => {});
	let {
		beginTotalRequest,
		loadMore,
		projects,
		refreshProject,
		removeDocument,
		updateDecisionCounts,
		updateDecisionSnapshot,
		updateDocument,
		upsertDocument,
	} = useProjectDocuments(
		navigation,
		catalogueMode === "archived",
		repositoryId => resyncDecisions.current(repositoryId),
	);
	let routeKey = isDocumentWorkspaceRoute(route)
		? documentRouteIdentity(route)
		: route.page === "repository"
		? `repository:${route.owner}/${route.repository}`
		: route.page;
	let currentRouteKey = useRef(routeKey);
	currentRouteKey.current = routeKey;
	let currentRoute = useRef(route);
	currentRoute.current = route;
	let resolvedChannel = resolvedDocument?.routeKey === routeKey
		? resolvedDocument.channel
		: undefined;
	let routedChannel = route.page === "document" || route.page === "child"
		? projects.flatMap(project => project.documents.channels).find(channel =>
			channel.repositoryOwner.toLocaleLowerCase() === route.owner.toLocaleLowerCase()
			&& channel.repositoryName.toLocaleLowerCase() === route.repository.toLocaleLowerCase()
			&& channel.slug === (route.page === "child" ? route.childSlug : route.slug)
		)
		: undefined;
	let currentDocumentId = route.page === "channel"
		? route.id
		: routedChannel?.id ?? resolvedChannel?.id;
	let refresh = useCallback((queue = true): Promise<void> => {
		let active = navigationRequest.current;
		if (active) {
			if (queue) navigationRefreshQueued.current = true;
			return active;
		}
		let request = (async () => {
			do {
				navigationRefreshQueued.current = false;
				setError(current => current?.retry === "visit" ? current : undefined);
				try {
					let visitsBeforeRequest = visitRevision.current;
					let next = await Api.navigation();
					let firstNavigation = navigationRef.current === undefined;
					if (visitRevision.current !== visitsBeforeRequest && latestVisitedDocument.current) {
						next = { ...next, lastDocumentId: latestVisitedDocument.current };
					}
					let refreshedAt = Date.now();
					catalogueRefreshes.current.set("navigation", refreshedAt);
					if (firstNavigation) {
						for (let project of next.projects) {
							catalogueRefreshes.current.set(project.repositoryId, refreshedAt);
						}
					}
					navigationRef.current = next;
					setNavigation(next);
					let visited = pendingVisitedRepository.current;
					if (visited) {
						pendingVisitedRepository.current = undefined;
						if (!next.projects.some(project => project.repositoryId === visited)) {
							navigationRefreshQueued.current = true;
						}
					}
				} catch (reason) {
					setError({ reason, retry: "refresh" });
				}
			} while (navigationRefreshQueued.current);
		})();
		navigationRequest.current = request;
		void request.finally(() => {
			if (navigationRequest.current === request) navigationRequest.current = undefined;
		});
		return request;
	}, []);
	let clearLastDocument = useCallback((documentId: string) => {
		if (latestVisitedDocument.current === documentId) latestVisitedDocument.current = undefined;
		let current = navigationRef.current;
		if (current?.lastDocumentId !== documentId) return;
		let next = { ...current };
		delete next.lastDocumentId;
		visitRevision.current++;
		navigationRef.current = next;
		setNavigation(next);
	}, []);
	let documentLoaded = useCallback(async (
		channel: Api.Channel,
		loadedRouteKey: DocumentRouteIdentity,
	) => {
		let resolved = resolvedDocumentRef.current;
		let loaded = {
			channel: resolved?.routeKey === loadedRouteKey && resolved.channel.id === channel.id
				? newestDocument(resolved.channel, channel)
				: channel,
			routeKey: loadedRouteKey,
		};
		resolvedDocumentRef.current = loaded;
		setResolvedDocument(loaded);
		upsertDocument(loaded.channel);
		if (loaded.channel.archivedAt) {
			clearLastDocument(channel.id);
			return;
		}
		let visited = visitTail.current.then(() => Api.visitDocument(channel.id));
		visitTail.current = visited.catch(() => {});
		try {
			await visited;
		} catch (reason) {
			if (currentRouteKey.current === loadedRouteKey) setError({ reason, retry: "visit" });
			return;
		}
		setError(current => current?.retry === "visit" ? undefined : current);
		if (
			resolvedDocumentRef.current?.channel.id === channel.id
			&& resolvedDocumentRef.current.channel.archivedAt
		) return;
		visitRevision.current++;
		latestVisitedDocument.current = channel.id;
		let current = navigationRef.current;
		if (!current) {
			pendingVisitedRepository.current = channel.repositoryId;
			return;
		}
		let next = { ...current, lastDocumentId: channel.id };
		navigationRef.current = next;
		setNavigation(next);
		if (!current.projects.some(project => project.repositoryId === channel.repositoryId)) {
			pendingVisitedRepository.current = channel.repositoryId;
			await refresh();
		}
	}, [clearLastDocument, refresh, upsertDocument]);
	let documentChanged = useCallback((
		documentId: string,
		update: DocumentMetadata,
	) => {
		let current = resolvedDocumentRef.current;
		let accepted: Api.Channel | undefined;
		if (current?.channel.id === documentId) {
			accepted = updateDocumentMetadata(current.channel, update);
			let next = accepted === current.channel ? current : { ...current, channel: accepted };
			resolvedDocumentRef.current = next;
			// A save moves only the time: it is kept for the next merge, here and in the catalogue, and
			// nothing is drawn again.
			if (!onlyDocumentTimeChanged(current.channel, accepted)) setResolvedDocument(next);
			upsertDocument(next.channel);
			let activeRoute = currentRoute.current;
			if (
				current.routeKey === currentRouteKey.current
				&& (activeRoute.page === "channel"
					|| activeRoute.page === "document")
			) {
				let path = documentPath(
					accepted.repositoryOwner,
					accepted.repositoryName,
					accepted.slug,
				);
				if (location.pathname !== path) {
					history.replaceState(null, "", `${path}${location.search}${location.hash}`);
				}
			}
		} else updateDocument(documentId, update);
		if (Object.hasOwn(update, "archivedAt")) {
			let archived = accepted ? accepted.archivedAt : update.archivedAt;
			if (archived) clearLastDocument(documentId);
		}
	}, [clearLastDocument, updateDocument, upsertDocument]);

	useEffect(() => {
		void refresh(false);
	}, [refresh]);

	useEffect(() => {
		safeLocalStorage.setItem(`${SIDEBAR_STORAGE_KEY}:collapsed`, String(collapsed));
	}, [collapsed]);

	useEffect(() => {
		if (mode === "inline") setDrawerOpen(false);
	}, [mode]);

	// The archived catalogue watches no repository, so the inbox may have missed changes.
	let watchedCatalogue = useRef(catalogueMode);
	useEffect(() => {
		let previous = watchedCatalogue.current;
		watchedCatalogue.current = catalogueMode;
		if (previous === "archived" && catalogueMode === "active") inbox?.reload();
	}, [catalogueMode, inbox?.reload]);

	// Opening the inbox, by a link or a reload, shows the list it belongs to.
	let inboxRoute = route.page === "decisions";
	useEffect(() => {
		if (inboxRoute) setSidebarMode("decisions");
	}, [inboxRoute, setSidebarMode]);

	useEffect(() => {
		if (
			route.page !== "channel" && route.page !== "document" && route.page !== "child"
			&& route.page !== "runners"
			&& route.page !== "ai-accounts"
			&& route.page !== "connected-apps"
			&& appsNotice === false
			&& navigation?.projects.length === 0
		) {
			showDialog("add");
		}
	}, [appsNotice, navigation?.projects.length, route.page]);

	let navigateToDocument = (documentId: string, path?: string) => {
		setError(undefined);
		setDialog(undefined);
		setDrawerOpen(false);
		navigate(documentDestination(projects, documentId, path));
	};

	let creation = useDocumentCreation({
		routeKey,
		navigationRevision,
		onCreated: upsertDocument,
		onNavigate: navigateToDocument,
		onAccessChanged: () => void refresh(),
	});
	useEffect(() => {
		if (route.page !== "repositories" || !navigation) return;
		// Catalogue updates from earlier creations must not compete with an explicit creation.
		if (creation.pending.size > 0 || creation.error) return;
		let destination = landingDocument(projects, navigation.lastDocumentId);
		if (destination) navigate(documentDestination(projects, destination), { replace: true });
	}, [creation.error, creation.pending.size, navigate, navigation, projects, route.page]);
	let createDocument = (project: Pick<Api.NavigationProject, "repositoryId">, os?: RunnerOs) => {
		let current = navigationRef.current?.projects.find(value =>
			value.repositoryId === project.repositoryId
		);
		if (current) void creation.create(current, os);
	};
	// A document whose OS is fixed asks for a new one on the other, made as New document makes one.
	let createDocumentRef = useRef(createDocument);
	createDocumentRef.current = createDocument;
	useEffect(
		() =>
			onNewDocumentRequest(({ repositoryId, os }) =>
				createDocumentRef.current({ repositoryId }, os)
			),
		[],
	);
	let retryProject = navigation?.projects.find(project =>
		project.repositoryId === creation.error?.project.repositoryId
		&& project.available && canManageProject(project)
	);
	// Trying a failed creation again asks for what it asked for, its OS included.
	let retryCreation = retryProject
		&& (() => void createDocument(retryProject, creation.error?.os));
	let documentRouteSettled = useCallback((key: DocumentRouteIdentity) => {
		if (currentRouteKey.current !== key) return;
		setSettledRouteKey(key);
		creation.settled(key);
	}, [creation.settled]);

	let active = activeProject(projects, currentDocumentId, resolvedChannel?.repositoryId);
	let creationTarget = documentCreationTarget(
		navigation?.projects,
		active,
		isDocumentWorkspaceRoute(route) && settledRouteKey !== routeKey,
	);
	let currentChannel = projects.flatMap(project => project.documents.channels)
		.find(channel => channel.id === currentDocumentId) ?? resolvedChannel;
	let currentChannelRef = useRef<Api.Channel | undefined>(undefined);
	currentChannelRef.current = currentChannel;
	let knownChannelsRef = useRef(new Map<string, Api.Channel>());
	knownChannelsRef.current = new Map(
		[
			...projects.flatMap(project => project.documents.channels),
			...(resolvedChannel ? [resolvedChannel] : []),
		].map(channel => [channel.id, channel]),
	);
	let currentDocumentIdRef = useRef(currentDocumentId);
	currentDocumentIdRef.current = currentDocumentId;
	let projectsRef = useRef(projects);
	projectsRef.current = projects;
	let refreshProjectRef = useRef(refreshProject);
	refreshProjectRef.current = refreshProject;
	let revalidateCatalogues = useCallback(() => {
		let now = Date.now();
		let navigationRefreshedAt = catalogueRefreshes.current.get("navigation") ?? 0;
		if (now - navigationRefreshedAt >= 30_000) {
			catalogueRefreshes.current.set("navigation", now);
			void refresh();
		}
		if (!active?.available) return;
		let projectRefreshedAt = catalogueRefreshes.current.get(active.repositoryId)
			?? navigationRefreshedAt;
		if (now - projectRefreshedAt < 30_000) {
			catalogueRefreshes.current.set(active.repositoryId, projectRefreshedAt);
			return;
		}
		catalogueRefreshes.current.set(active.repositoryId, now);
		refreshProject(active);
	}, [active, refresh, refreshProject]);
	useEffect(() => {
		revalidateCatalogues();
	}, [revalidateCatalogues, routeKey]);
	useEffect(() => {
		let visible = () => {
			if (document.visibilityState === "visible") revalidateCatalogues();
		};
		window.addEventListener("focus", revalidateCatalogues);
		document.addEventListener("visibilitychange", visible);
		return () => {
			window.removeEventListener("focus", revalidateCatalogues);
			document.removeEventListener("visibilitychange", visible);
		};
	}, [revalidateCatalogues]);
	let newDocument = () => {
		if (creationTarget.type === "loading") return;
		if (creationTarget.type === "project") createDocument(creationTarget.project);
		else showDialog("new");
	};

	let showDialog = useCallback((next: NonNullable<typeof dialog>) => {
		setDialogLoadFailed(false);
		setDrawerOpen(false);
		setAccountOpen(false);
		setDialog(next);
	}, []);
	let acceptChannel = useCallback((channel: Api.Channel) => {
		if (channel.archivedAt) {
			clearLastDocument(channel.id);
		}
		upsertDocument(channel);
		let current = resolvedDocumentRef.current;
		if (current?.channel.id !== channel.id) return;
		let next = { ...current, channel: newestDocument(current.channel, channel) };
		resolvedDocumentRef.current = next;
		setResolvedDocument(next);
	}, [clearLastDocument, upsertDocument]);
	/** The document whose deletion was last told, once however many of its sockets hear it. */
	let deletedNotice = useRef<string>(undefined);
	let documentDeleted = useCallback((documentId: string, by?: string) => {
		let known = knownChannelsRef.current;
		let channel = known.get(documentId);
		// Loaded on demand: forgetting a deleted document's recovery state is not first-paint work.
		if (channel) {
			void import("./channel-recovery").then(recovery => recovery.forgetChannel(user.id, channel));
		}
		// A child goes with its parent, and is told as its parent's deletion.
		let root = channel?.parentChannelId ? known.get(channel.parentChannelId) ?? channel : channel;
		if (root && deletedNotice.current !== root.id) {
			deletedNotice.current = root.id;
			showNotice({
				message: by === user.login
					? `Deleted ${root.title}`
					: by
					? `${by} deleted ${root.title}`
					: `${root.title} was deleted`,
				duration: 8000,
			});
		}
		removeDocument(documentId);
		clearLastDocument(documentId);
		let current = resolvedDocumentRef.current;
		if (current?.channel.id === documentId) {
			resolvedDocumentRef.current = undefined;
			setResolvedDocument(undefined);
		}
		setDialog(currentDialog =>
			typeof currentDialog === "object" && currentDialog.channel.id === documentId
				? undefined
				: currentDialog
		);
		// Whoever had it open goes to its project's list, which the sidebar shows.
		if (currentDocumentIdRef.current === documentId) {
			navigate(
				channel ? documentsPath(channel.repositoryOwner, channel.repositoryName) : "/",
				{ replace: true },
			);
		}
	}, [clearLastDocument, navigate, removeDocument, user.id, user.login]);
	let documentAction = useCallback((channel: Api.Channel, action: DocumentAction) => {
		setDrawerOpen(false);
		setAccountOpen(false);
		if (action === "copy-link") {
			let href =
				new URL(documentDestination(projectsRef.current, channel.id), location.origin).href;
			let written = (async () => navigator.clipboard.writeText(href))();
			void import("./copy-link").then(module => module.copyLink(written, showNotice));
			return;
		}
		if (action === "rename") {
			requestTitleEdit(channel.id, "rename");
			if (currentDocumentIdRef.current !== channel.id) {
				navigate(documentDestination(projectsRef.current, channel.id));
			}
			return;
		}
		if (action === "delete") {
			showDialog({ type: "delete", channel });
			return;
		}
		setError(undefined);
		let acceptTotal = beginTotalRequest(channel.repositoryId);
		let mutation = action === "archive"
			? Api.archiveChannel(channel.id)
			: Api.restoreChannel(channel.id);
		void mutation.then(detail => {
			acceptChannel(detail.channel);
			if (action === "archive") acceptTotal(detail.unansweredDecisions);
			if (action === "restore") setCatalogueMode("active");
			else {
				showNotice({
					message: `Archived ${detail.channel.title}`,
					action: {
						label: "Undo",
						onAction: () => {
							void Api.restoreChannel(detail.channel.id).then(restored => {
								flushSync(() => acceptChannel(restored.channel));
								let documentId = CSS.escape(restored.channel.id);
								let focusRestored = (tries = 0) => {
									if (
										tries > 0 && document.activeElement && document.activeElement !== document.body
									) return;
									let link = document.querySelector<HTMLElement>(
										`[data-project-sidebar] [data-document-id="${documentId}"] .project-sidebar-document-link`,
									);
									if (link) {
										link.focus({ preventScroll: true });
										return;
									}
									// An entering DocumentRow arms its disclosure on an animation frame before
									// mounting the link; wait for that row to open instead of falling back early.
									let enteringRow = document.querySelector<HTMLElement>(
										`[data-project-sidebar] [data-document-id="${documentId}"]`,
									);
									if (enteringRow && tries < 6) {
										requestAnimationFrame(() => focusRestored(tries + 1));
										return;
									}
									document.querySelector<HTMLElement>(
										"[aria-label^='Document:'] button[aria-label^='Actions for ']",
									)?.focus({ preventScroll: true });
								};
								focusRestored();
							}, reason => setError({ reason }));
						},
					},
					duration: 8000,
				});
			}
		}, reason => {
			setError({ reason });
		});
	}, [acceptChannel, beginTotalRequest, navigate, showDialog, showNotice]);
	let workspaceDocumentAction = useCallback((documentId: string, action: DocumentAction) => {
		let channel = knownChannelsRef.current.get(documentId);
		if (channel) documentAction(channel, action);
	}, [documentAction]);
	let researchChildOpen = useCallback((
		parentId: string,
		child: Pick<Research.ReadyChild, "slug">,
		opener: ResearchOpener,
	) => {
		let channel = knownChannelsRef.current.get(parentId);
		if (!channel) return;
		setError(undefined);
		setDialog(undefined);
		setDrawerOpen(false);
		let target = researchChildNavigation(channel, child, opener);
		navigate(target.destination, { opener: target.opener });
	}, [navigate]);
	let researchChildPublished = useCallback(
		(parentId: string, _child: Pick<Research.ReadyChild, "slug">) => {
			let channel = knownChannelsRef.current.get(parentId);
			if (!channel) return;
			let entry = projectsRef.current.find(value =>
				value.project.repositoryId === channel.repositoryId
			);
			if (!entry?.project.available) return;
			refreshProjectRef.current(entry.project);
		},
		[],
	);
	let repositoryAccessChanged = useCallback(() => {
		void refresh();
	}, [refresh]);
	let projectReveal = useCallback((id: string) => {
		setCollapsed(false);
		if (mode === "drawer") setDrawerOpen(true);
		setReveal(current => ({ id, nonce: (current?.nonce ?? 0) + 1 }));
	}, [mode]);
	let navigationDocument = useMemo(() => ({
		navigationRevision,
		channel: currentChannel,
		onDocumentAction: workspaceDocumentAction,
		onDocumentChanged: documentChanged,
		onDocumentDeleted: documentDeleted,
		onDocumentLoaded: documentLoaded,
		onDocumentRouteSettled: documentRouteSettled,
		onProjectReveal: projectReveal,
		setBanners,
		onRepositoryAccessChanged: repositoryAccessChanged,
		onResearchChildOpen: researchChildOpen,
		onResearchChildPublished: researchChildPublished,
	}), [
		navigationRevision,
		currentChannel,
		documentChanged,
		documentDeleted,
		documentLoaded,
		documentRouteSettled,
		projectReveal,
		repositoryAccessChanged,
		researchChildOpen,
		researchChildPublished,
		workspaceDocumentAction,
	]);

	// The Show sidebar button leaves as the sidebar arrives, so focus on it moves to Hide sidebar.
	let focusSidebar = useRef(false);
	let showSidebar = useCallback(() => {
		focusSidebar.current = !!drawerOpener.current?.contains(document.activeElement);
		setCollapsed(false);
	}, []);
	useLayoutEffect(() => {
		if (!sidebarVisible || !focusSidebar.current) return;
		focusSidebar.current = false;
		document.querySelector<HTMLElement>(".project-sidebar-frame [aria-label='Hide sidebar']")
			?.focus({ preventScroll: true });
	}, [sidebarVisible]);
	let expandSidebar = useCallback(
		() => mode === "drawer" ? setDrawerOpen(true) : showSidebar(),
		[mode, showSidebar],
	);

	// Signing out until a server has: it may wait out a writer's takeover, saying so where the page
	// shows it, with the menu and the drawer closed. One sign-out at a time, of this browser or
	// everywhere: pressing either again while one runs waits on that one, so no second one starts,
	// nor fails while the first may still land.
	let [signingOut, setSigningOut] = useState(false);
	let signingOutRun = useRef<Promise<void> | undefined>(undefined);
	let leave = (
		everywhere: boolean,
		options: { onWait?: (milliseconds: number) => void; retried?: boolean } = {},
	) =>
		signingOutRun.current ??= (async () => {
			try {
				// Every document kept in this browser goes before the session does: the room's
				// connection, refused once it is, reloads the page, which can come before anything after
				// this. The sign-in page clears again in case this one could not.
				await import("./document-cache").then(cache => cache.clearDocumentCache(), () => {});
				// The apps this browser approved go with its sign-out, every app the person approved with
				// signing out everywhere, and the sign-in page says which: kept before the sign-out for the
				// same reason, and forgotten if it fails.
				if (connectedApps || everywhere) {
					await import("./connected-apps/sign-out").then(
						apps => apps.beforeSignOut(everywhere),
						() => {},
					);
				}
				let outcome = await Api.logout({
					everywhere,
					...everywhere ? { as: user.id } : {},
					...options,
				});
				if (everywhere) {
					await import("./connected-apps/sign-out").then(
						apps => apps.settleSignOutEverywhere(outcome),
						() => {},
					);
				}
				clearRepositoryCache(user.id);
				location.assign("/");
			} catch (reason) {
				void import("./connected-apps/sign-out").then(
					apps => apps.forgetSignedOutApps(),
					() => {},
				);
				signingOutRun.current = undefined;
				throw reason;
			}
		})();
	let signOut = () => {
		closeAccount(false);
		setDrawerOpen(false);
		setSigningOut(true);
		return leave(false).catch(reason => {
			setSigningOut(false);
			setError({ reason, retry: "refresh" });
		});
	};

	let retryError = () => {
		if (error?.retry === "visit" && currentChannelRef.current && isDocumentWorkspaceRoute(route)) {
			void documentLoaded(currentChannelRef.current, documentRouteIdentity(route));
		} else void refresh();
	};
	// The connection is back: what failed while it was out is asked for again, so the notice goes
	// when the server answers, and stays only if it still does not.
	let lost = error && unreached(error);
	let shownError = banners && lost ? undefined : error;
	useEffect(() => {
		if (!banners && lost && error?.retry) retryError();
	}, [banners]);
	let focusDrawerOpener = () =>
		requestAnimationFrame(() => drawerOpener.current?.focus({ preventScroll: true }));
	let dismissDrawer = () => {
		setDrawerOpen(false);
		focusDrawerOpener();
	};
	let dismissDialog = () => setDialog(undefined);
	let [sidebarShortcut, setSidebarShortcut] = useState<string>();
	let [modeShortcuts, setModeShortcuts] = useState<Partial<Record<SidebarMode, string>>>({});
	let sidebarTrigger = useMemo(() => ({
		buttonRef: openerRef,
		claim: claimTrigger,
		onExpand: expandSidebar,
		shortcut: sidebarShortcut,
	}), [claimTrigger, expandSidebar, openerRef, sidebarShortcut]);
	let shortcutActions = useRef<ShortcutActions>({});
	// The sidebar comes into view for a shortcut that acts in it.
	let revealSidebar = () => {
		if (mode === "drawer") setDrawerOpen(true);
		else if (collapsed) showSidebar();
	};
	shortcutActions.current = {
		search: () => showDialog("search"),
		"new-document": newDocument,
		shortcuts: () => showDialog("shortcuts"),
		"show-decisions": () => {
			revealSidebar();
			setSidebarMode("decisions");
		},
		"show-projects": () => {
			revealSidebar();
			setSidebarMode("projects");
		},
		"toggle-sidebar": () => {
			if (mode === "drawer") return setDrawerOpen(true);
			if (collapsed) return showSidebar();
			let inside = document.activeElement?.closest(".project-sidebar-frame");
			setCollapsed(true);
			if (inside) focusDrawerOpener();
		},
	};
	// The listener and its registry load after first paint; the shell only names its actions.
	useEffect(() => {
		let stop: (() => void) | undefined;
		let live = true;
		void import("./global-shortcuts").then(module => {
			if (!live) return;
			stop = module.listenForShortcuts(() => shortcutActions.current);
			setSidebarShortcut(module.shortcutHint("toggle-sidebar"));
			setModeShortcuts({
				decisions: module.shortcutHint("show-decisions"),
				projects: module.shortcutHint("show-projects"),
			});
		});
		return () => {
			live = false;
			stop?.();
		};
	}, []);
	let collapseSidebar = () => {
		setCollapsed(true);
		dismissDrawer();
	};
	let navigateLink = (event: ReactMouseEvent<HTMLDivElement>) => {
		if (
			event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey
			|| event.shiftKey || event.altKey
		) return;
		let target = event.target;
		if (!(target instanceof Element)) return;
		let link = target.closest<HTMLAnchorElement>("a[href]");
		if (!link || link.hasAttribute("download") || (link.target && link.target !== "_self")) return;
		let destination = new URL(link.href, location.href);
		if (destination.origin !== location.origin) return;
		// A section of this page is the page's own to follow (`section-links.ts`), loaded with it.
		if (
			destination.hash && destination.pathname === location.pathname
			&& destination.search === location.search
		) return;
		if (
			destination.pathname !== "/"
			&& !/^\/(?:ai-accounts|channels|connect|connected-apps|decisions|documents|machines|repositories|runners)(?:\/|$)/
				.test(
					destination.pathname,
				)
		) return;
		event.preventDefault();
		// Menu links must receive their click so the owning menu can close. Stop editor links
		// before Lexical's clickable-link listener handles the route we have already claimed.
		if (!link.closest('[role="menu"]')) event.stopPropagation();
		setDrawerOpen(false);
		navigate(`${destination.pathname}${destination.search}${destination.hash}`);
	};
	let sidebarLoading = <ProjectSidebarLoading onCollapse={collapseSidebar} user={user} />;
	let inboxHost = useMemo(() => ({ inbox, navigate }), [inbox, navigate]);
	// What the Projects sidebar and the phone documents sheet both read and do.
	let decisions: SidebarDecisions = {
		cards: inbox?.cards ?? [],
		currentKey: route.page === "decisions" && !route.past && route.channelId && route.cardId
			? cardKey({ channelId: route.channelId, id: route.cardId })
			: undefined,
		currentPastKey: route.page === "decisions" && route.past && route.channelId && route.cardId
			? cardKey({ channelId: route.channelId, id: route.cardId })
			: undefined,
		history: decisionHistory,
		onPages: setDecisionPages,
		onQuery: query => {
			setDecisionQuery(query);
			setDecisionPages(1);
		},
		onRetry: () => inbox?.reload(),
		// Along the list from the inbox, each card takes the one before it in history; from anywhere
		// else the first step is a page of its own, so Back returns there.
		onStep: path => navigate(path, { replace: route.page === "decisions" }),
		pages: decisionPages,
		query: decisionQuery,
		status: inbox?.status ?? "loading",
		unseen: card => inbox?.unseen(card) ?? false,
	};
	let catalogue = {
		catalogueMode,
		currentDocumentId,
		decisions,
		onSidebarModeChange: setSidebarMode,
		sidebarMode,
		runnersCurrent: route.page === "runners",
		aiAccountsCurrent: route.page === "ai-accounts",
		onAddProject: () => showDialog("add"),
		onCatalogueModeChange: setCatalogueMode,
		onCreateDocument: (project: Api.NavigationProject) => void createDocument(project),
		onDocumentAction: documentAction,
		onLoadMore: loadMore,
		pendingCreations: creation.pending,
		projects,
		user,
	};
	let sidebar = (
		<Suspense fallback={sidebarLoading}>
			<ProjectSidebar
				{...catalogue}
				accountMenu={accountPresence.phase !== "closed" && {
					className: accountPresence.className,
					closing: accountPresence.phase === "closing",
					onDismiss: () => closeAccount(false),
					...(connectedApps ? { onConnectedApps: () => closeAccount(false) } : {}),
					onShortcuts: () => showDialog("shortcuts"),
					onSignOut: () => void signOut(),
					...(signOutEverywhere
						? { onSignOutEverywhere: () => showDialog("sign-out-everywhere") }
						: {}),
				}}
				accountMenuId={accountMenuId}
				accountMenuOpen={accountOpen}
				accountTriggerRef={accountTrigger}
				accountWrapRef={accountWrap}
				canCreateDocument={creationTarget.type !== "loading"}
				newDocumentPhase={creationTarget.type === "loading"
					? "loading"
					: creationTarget.type === "project"
					? creation.pending.get(creationTarget.project.repositoryId)
					: undefined}
				onAccount={() => setAccountOpen(open => !open)}
				focusProjectId={focusProjectId}
				onFocusedProject={() => setFocusProjectId(undefined)}
				onRevealed={() => setReveal(undefined)}
				reveal={reveal}
				onCollapse={collapseSidebar}
				onNewDocument={newDocument}
				onSearch={() => showDialog("search")}
				sidebarModeShortcuts={modeShortcuts}
			/>
		</Suspense>
	);
	let unknownRepository = route.page === "repository" && navigation
			&& !navigation.projects.some(project =>
				project.repositoryOwner.toLowerCase() === route.owner.toLowerCase()
				&& project.repositoryName.toLowerCase() === route.repository.toLowerCase()
			)
		? `${route.owner}/${route.repository}`
		: undefined;
	let content = (
		<>
			{dialogLoadFailed && (
				<NavigationError
					message="Could not load this dialog."
					onRetry={() => location.reload()}
					retryLabel="Reload"
				/>
			)}
			{connectedApps && (
				<Suspense>
					<ConnectedAppsNotice
						onReview={() => navigate("/connected-apps")}
						onShown={setAppsNotice}
						paused={route.page === "connected-apps"}
					/>
				</Suspense>
			)}
			{notice && (
				<Suspense>
					<NavigationNotice notice={notice} show={showNotice} />
				</Suspense>
			)}
			{signingOut && (
				<div className="navigation-creation-status" role="status">
					<p>Signing out…</p>
				</div>
			)}
			{!sidebarVisible && !drawerOpen && presentedDialog !== "new" && creation.pending.size > 0 && (
				<div className="navigation-creation-status" role="status">
					{[...creation.pending].map(([id, phase]) => (
						<p key={id}>
							{phase === "creating" ? "Creating document…" : "Opening document…"}{" "}
							{navigation?.projects.find(project => project.repositoryId === id)?.repositoryName}
						</p>
					))}
				</div>
			)}
			{creation.error && presentedDialog !== "new" && (
				<NavigationError
					message={creation.error.message}
					onRetry={retryCreation}
				/>
			)}
			{shownError !== undefined && (
				<NavigationError
					message={shownError.reason instanceof Error
						? shownError.reason.message
						: "Could not update navigation."}
					onRetry={shownError.retry ? retryError : undefined}
				/>
			)}
			<div className="navigation-body">
				<DecisionInboxContext.Provider value={inboxHost}>
					{children ?? (unknownRepository
						? (
							<WorkspaceNotice
								actions={
									<button
										className="btn btn-md btn-primary"
										onClick={() => showDialog("add")}
										type="button"
									>
										Add project
									</button>
								}
								body="Add it to open its documents."
								title={`${unknownRepository} isn't one of your projects`}
							/>
						)
						: (
							<Suspense fallback={null}>
								<EmptyWorkspace
									disabled={creationTarget.type === "loading" || creation.pending.size > 0}
									hasProjects={navigation?.projects.length !== 0}
									onAddProject={() => showDialog("add")}
									onNewDocument={newDocument}
								/>
							</Suspense>
						))}
				</DecisionInboxContext.Provider>
			</div>
		</>
	);

	return (
		<NavigationDocument.Provider value={navigationDocument}>
			<SidebarTrigger.Provider value={sidebarTrigger}>
				{countsReady && (
					<SidebarFeatureBoundary>
						<DecisionInboxKeeper
							onHistory={setDecisionHistory}
							onInbox={setInbox}
							query={decisionQuery}
							shown={sidebarMode === "decisions" && catalogueMode === "active"}
						/>
					</SidebarFeatureBoundary>
				)}
				{countsReady && (
					<SidebarFeatureBoundary>
						<SidebarDecisionCounts
							archived={catalogueMode === "archived"}
							onCards={change => inbox?.documentChanged(change.channelId)}
							onCatalogueChanged={() => inbox?.reload()}
							onCounts={updateDecisionCounts}
							onReconnect={() => inbox?.reload()}
							onUnwatched={repositoryIds => inbox?.dropRepositories(repositoryIds)}
							onSnapshot={updateDecisionSnapshot}
							priorityRepositoryId={active?.repositoryId}
							projects={projects}
							refreshProject={refreshProject}
							resync={resyncDecisions}
						/>
					</SidebarFeatureBoundary>
				)}
				<div
					className="navigation-shell"
					data-navigation-mode={mode}
					// The documents sheet is portalled out; the page beneath it is inert while it is up.
					inert={phone && drawerOpen}
					onClickCapture={navigateLink}
				>
					{sidebarPresence.phase !== "closed" && (
						<div
							aria-hidden={sidebarPresence.phase === "closing" ? "true" : undefined}
							className={`project-sidebar-frame ${sidebarMotion.className} ${sidebarPresence.className}`}
							inert={sidebarPresence.phase === "closing"}
							ref={sidebarFrame}
							style={{ "--project-sidebar-width": `${width}px` } as CSSProperties}
						>
							<div className="project-sidebar-motion-content">{sidebar}</div>
							<SidebarFeatureBoundary>
								<SidebarResizeHandle
									onCommit={setSidebarWidth}
									onResize={resize}
									// A drag moves the sidebar through its CSS variable and renders nothing until it ends.
									onShow={value =>
										sidebarFrame.current?.style.setProperty(
											"--project-sidebar-width",
											`${value}px`,
										)}
									width={width}
								/>
							</SidebarFeatureBoundary>
						</div>
					)}
					{triggerVisible && (
						<ProjectSidebarExpandButton
							buttonRef={openerRef}
							onExpand={expandSidebar}
							shortcut={sidebarShortcut}
						/>
					)}
					{(phone ? Sheet : drawerPresence.phase !== "closed") && (
						<LazyDialogBoundary
							onFailure={() => {
								dismissDrawer();
								setDialogLoadFailed(true);
							}}
						>
							{phone
								? (
									Sheet && (
										<Sheet
											{...catalogue}
											activeRepositoryId={active?.repositoryId}
											onNavigate={navigateToDocument}
											onOpenChange={setDrawerOpen}
											{...(connectedApps
												? {
													onConnectedApps: () => {
														setDrawerOpen(false);
														navigate("/connected-apps");
													},
												}
												: {})}
											onSignOut={signOut}
											{...(signOutEverywhere
												? { onSignOutEverywhere: () => showDialog("sign-out-everywhere") }
												: {})}
											open={drawerOpen}
											opener={drawerOpener}
										/>
									)
								)
								: (
									<NavigationDrawer
										motion={drawerPresence as Exclude<typeof drawerPresence, { phase: "closed" }>}
										onDismiss={dismissDrawer}
									>
										{sidebar}
									</NavigationDrawer>
								)}
						</LazyDialogBoundary>
					)}
					{children === undefined
						? (
							<main
								className="navigation-content"
								data-project-sidebar-trigger={triggerVisible || undefined}
							>
								{content}
							</main>
						)
						: (
							<div
								className="navigation-content"
								data-project-sidebar-trigger={triggerVisible || undefined}
							>
								{content}
							</div>
						)}
					{dialogMotion && presentedDialog === "add" && (
						<LazyDialogBoundary onFailure={() => setDialogLoadFailed(true)}>
							<AddProjectDialog
								added={navigation?.projects ?? []}
								motion={dialogMotion}
								onAdded={(project, closing) => {
									catalogueRefreshes.current.set(project.repositoryId, Date.now());
									// Focus moves to the new project only as the dialog closes; open, it keeps focus.
									if (closing) {
										setFocusProjectId(project.repositoryId);
									}
									setCollapsed(false);
									if (mode === "drawer") {
										setDrawerOpen(true);
									}
									void refresh();
								}}
								onDismiss={dismissDialog}
								onRemoved={repositoryId => {
									catalogueRefreshes.current.delete(repositoryId);
									void refresh();
								}}
								userId={user.id}
							/>
						</LazyDialogBoundary>
					)}
					{dialogMotion && presentedDialog === "new" && (
						<LazyDialogBoundary onFailure={() => setDialogLoadFailed(true)}>
							<Suspense fallback={null}>
								<NewDocumentDialog
									error={creation.error?.message}
									motion={dialogMotion}
									onAddProject={() =>
										showDialog("add")}
									onCreate={createDocument}
									onDismiss={() => {
										setDialog(undefined);
										if (mode === "drawer") {
											requestAnimationFrame(() => drawerOpener.current?.focus());
										}
									}}
									onRetry={retryCreation}
									pending={creation.pending}
									projects={navigation?.projects ?? []}
								/>
							</Suspense>
						</LazyDialogBoundary>
					)}
					{dialogMotion && presentedDialog === "search" && (
						<LazyDialogBoundary onFailure={() => setDialogLoadFailed(true)}>
							<DocumentSearchDialog
								includeArchived={catalogueMode === "archived"}
								motion={dialogMotion}
								onDismiss={dismissDialog}
								onSelect={navigateToDocument}
								projects={navigation?.projects ?? []}
								source={projects}
								userId={user.id}
							/>
						</LazyDialogBoundary>
					)}
					{dialogMotion && presentedDialog === "shortcuts" && (
						<LazyDialogBoundary onFailure={() => setDialogLoadFailed(true)}>
							<KeyboardShortcutsDialog motion={dialogMotion} onDismiss={dismissDialog} />
						</LazyDialogBoundary>
					)}
					{dialogMotion && presentedDialog === "sign-out-everywhere" && (
						<LazyDialogBoundary onFailure={() => setDialogLoadFailed(true)}>
							<SignOutEverywhereDialog
								login={user.login}
								motion={dialogMotion}
								onDismiss={dismissDialog}
								signOut={options =>
									leave(true, options)}
							/>
						</LazyDialogBoundary>
					)}
					{dialogMotion && typeof presentedDialog === "object"
						&& presentedDialog.type === "delete" && (
						<LazyDialogBoundary onFailure={() => setDialogLoadFailed(true)}>
							<DeleteDocumentDialog
								channel={presentedDialog.channel}
								known={knownChannelsRef.current}
								motion={dialogMotion}
								onDeleted={() =>
									documentDeleted(presentedDialog.channel.id, user.login)}
								onDismiss={dismissDialog}
							/>
						</LazyDialogBoundary>
					)}
				</div>
			</SidebarTrigger.Provider>
		</NavigationDocument.Provider>
	);
}
